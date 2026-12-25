import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { BridgeConfig } from "../config.js";
import { GroupHistoryStore } from "../group-history.js";
import {
	cleanVisibleText,
	countForwardNodes,
	type ExtractedMediaCollector,
	hasEffectivePayload,
	type MessageHydrationProvider,
	parseOneBotSegments,
	renderForwardTree,
	renderQuotedTree,
	resolveForwardTree,
	resolveMessageTree,
	stripTriggerPrefix,
} from "../message-normalizer.js";
import type { IncomingChatMessage, OneBotServer } from "../onebot-server.js";
import { createQQCustomTools } from "../qq-tools.js";
import { SessionPool } from "../session-pool.js";
import { resolveSceneRouting } from "../workspace-routing.js";

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

async function withTempDir(prefix: string, fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	try {
		await fn(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

function makeTestConfig(workspacesRoot: string, overrides?: Partial<BridgeConfig>): BridgeConfig {
	return {
		listenHost: "127.0.0.1",
		listenPort: 0,
		wsPath: "/ws",
		onebotToken: "test-token-0123456789",
		piAgentDir: workspacesRoot,
		workspacesRoot,
		workspaceMode: "per_scene_user",
		groupTrigger: "at",
		defaultQuotaMB: 500,
		adminQuotaMB: 5120,
		maxUploadMB: 20,
		bashTimeoutSec: 10,
		bashMaxTimeoutSec: 30,
		sessionIdleMinutes: 30,
		rateLimitPerHour: 60,
		groupContextMaxMessages: 50,
		groupContextMaxChars: 10000,
		groupHistorySingleMsgMaxChars: 800,
		groupHistoryPersistMax: 500,
		forwardMaxNodes: 200,
		forwardMaxChars: 12000,
		replyMaxDepth: 4,
		renderMode: "auto",
		renderMinChars: 380,
		renderMinLines: 12,
		renderWidthPx: 780,
		renderPageMaxHeightPx: 2400,
		renderDeviceScaleFactor: 2,
		adminUsers: [],
		blockedUsers: [],
		blockedGroups: [],
		systemPromptExtra: "",
		...overrides,
	};
}

function makeMsgFromSegments(
	segments: unknown,
	overrides: Partial<IncomingChatMessage> & { messageId: string; userId: string },
): IncomingChatMessage {
	const selfId = overrides.selfId ?? "999999";
	const normalized = parseOneBotSegments(segments, selfId);
	normalized.messageId = overrides.messageId;
	normalized.timestamp = overrides.timestamp ?? Date.now();
	normalized.senderId = overrides.userId;
	normalized.senderName = overrides.senderName ?? `User_${overrides.userId}`;
	return {
		selfId,
		messageId: normalized.messageId,
		timestamp: normalized.timestamp,
		messageType: overrides.messageType ?? "group",
		userId: overrides.userId,
		groupId: overrides.groupId ?? "10001",
		senderName: normalized.senderName,
		rawText: normalized.text,
		mentionedBot: overrides.mentionedBot ?? normalized.mentionedBot,
		replyId: normalized.replyId,
		forwardIds: normalized.forwards.map((f) => f.forwardId),
		images: normalized.images,
		files: normalized.files,
		normalized,
	};
}

test("invisible character sanitization and hasEffectivePayload", () => {
	const invisible = "\u200b\u200c\u200d\ufeff\u2060\u00ad\u00a0\u3000\r\n   \t";
	assert.equal(cleanVisibleText(invisible), "");
	assert.equal(cleanVisibleText("  \u200b你好\u3000世界\ufeff "), "你好 世界");
	assert.equal(stripTriggerPrefix("/pi\u200b   "), "");
	assert.equal(stripTriggerPrefix("/pi \u200b帮我看看"), "帮我看看");

	const emptyAt = parseOneBotSegments([{ type: "at", data: { qq: "999999" } }, { type: "text", data: { text: invisible } }], "999999");
	assert.equal(emptyAt.mentionedBot, true);
	assert.equal(hasEffectivePayload(emptyAt), false);

	const atAllEmpty = parseOneBotSegments([{ type: "at", data: { qq: "all" } }, { type: "text", data: { text: " " } }], "999999");
	assert.equal(atAllEmpty.mentionedBot, false);
	assert.equal(hasEffectivePayload(atAllEmpty), false);

	const atWithReply = parseOneBotSegments([{ type: "reply", data: { id: "123" } }, { type: "at", data: { qq: "999999" } }], "999999");
	assert.equal(atWithReply.mentionedBot, true);
	assert.equal(hasEffectivePayload(atWithReply), true);

	const atWithImage = parseOneBotSegments([{ type: "at", data: { qq: "999999" } }, { type: "image", data: { file: "a.png" } }], "999999");
	assert.equal(hasEffectivePayload(atWithImage), true);

	const atWithFile = parseOneBotSegments([{ type: "at", data: { qq: "999999" } }, { type: "file", data: { name: "a.txt", file_id: "f1" } }], "999999");
	assert.equal(hasEffectivePayload(atWithFile), true);

	const atWithForward = parseOneBotSegments(
		[{ type: "at", data: { qq: "999999" } }, { type: "forward", data: { id: "fwd1" } }],
		"999999",
	);
	assert.equal(hasEffectivePayload(atWithForward), true);

	const multimsgCard = parseOneBotSegments(
		[
			{
				type: "json",
				data: {
					data: JSON.stringify({
						app: "com.tencent.multimsg",
						meta: { detail: { resid: "resid_abc", news: [{ text: "A: hi" }] } },
					}),
				},
			},
		],
		"999999",
	);
	assert.equal(multimsgCard.forwards[0]?.forwardId, "resid_abc");
	assert.equal(hasEffectivePayload(multimsgCard), true);
});

test("deeply nested merged forwards (5 levels, mixed node shapes, inline + remote, >12 nodes, >200 chars, media indexing)", async () => {
	const longLine = "L".repeat(320);
	const forwardsMap: Record<string, unknown> = {
		fwd_L1: {
			messages: [
				{
					sender: { nickname: "Alice", user_id: 1 },
					message: [{ type: "text", data: { text: `第一层长文本:${longLine}` } }],
				},
				...Array.from({ length: 14 }, (_, i) => ({
					type: "node",
					data: { nickname: `群友${i + 1}`, uin: String(100 + i), content: `第${i + 1}条普通记录` },
				})),
				{
					type: "node",
					data: {
						name: "Bob",
						user_id: "2",
						content: [{ type: "forward", data: { id: "fwd_L2" } }],
					},
				},
			],
		},
		fwd_L2: [
			{
				sender: { card: "Carol" },
				content: [
					{
						type: "forward",
						data: {
							id: "inline_L3",
							content: [
								{
									type: "node",
									data: {
										nickname: "Dave",
										content: [{ type: "forward", data: { id: "fwd_L4" } }],
									},
								},
							],
						},
					},
				],
			},
		],
		fwd_L4: {
			data: {
				messages: [
					{
						type: "node",
						data: {
							nickname: "Eve",
							content: [{ type: "forward", data: { id: "fwd_L5" } }],
						},
					},
				],
			},
		},
		fwd_L5: {
			messages: [
				{
					sender: { nickname: "Frank" },
					message: [
						{ type: "text", data: { text: "最深第五层真相" } },
						{ type: "image", data: { url: "https://example.com/deep.png", file: "deep.png" } },
						{ type: "file", data: { file_id: "deep_f1", name: "deep.pdf", size: 4096 } },
					],
				},
			],
		},
	};

	const provider: MessageHydrationProvider = {
		fetchForwardById: async (id) => forwardsMap[id] ?? null,
	};
	const collector: ExtractedMediaCollector = { images: [], files: [] };
	const resolved = await resolveForwardTree(
		{ refId: "fwd_99", forwardId: "fwd_L1" },
		provider,
		{ replyMaxDepth: 4, forwardMaxNodes: 200, forwardMaxChars: 20000 },
		{ refPrefix: "fwd_99", collector },
	);

	assert.equal(resolved.truncated, undefined);
	assert.ok(countForwardNodes(resolved) >= 20);
	assert.equal(collector.images.length, 1);
	assert.equal(collector.images[0].refId, "fwd_99_img_1");
	assert.equal(collector.files.length, 1);
	assert.equal(collector.files[0].refId, "fwd_99_file_1");

	const rendered = renderForwardTree(resolved, 20000);
	assert.equal(rendered.truncated, false);
	assert.match(rendered.text, new RegExp(longLine));
	assert.match(rendered.text, /第14条普通记录/);
	assert.match(rendered.text, /最深第五层真相/);
	assert.match(rendered.text, /\[图片 #fwd_99_img_1\]/);
	assert.match(rendered.text, /\[文件: deep\.pdf 4KB #fwd_99_file_1\]/);
});

test("forward cycle detection and node/char budget truncation", async () => {
	const cyclicMap: Record<string, unknown> = {
		fwd_A: {
			messages: [
				{ sender: { nickname: "A" }, message: [{ type: "text", data: { text: "start A" } }] },
				{ sender: { nickname: "A" }, message: [{ type: "forward", data: { id: "fwd_B" } }] },
			],
		},
		fwd_B: {
			messages: [
				{ sender: { nickname: "B" }, message: [{ type: "text", data: { text: "inside B" } }] },
				{ sender: { nickname: "B" }, message: [{ type: "forward", data: { id: "fwd_A" } }] },
			],
		},
	};
	const cycResolved = await resolveForwardTree(
		{ refId: "fwd_cyc", forwardId: "fwd_A" },
		{ fetchForwardById: async (id) => cyclicMap[id] ?? null },
		{ replyMaxDepth: 4, forwardMaxNodes: 50, forwardMaxChars: 5000 },
	);
	const cycText = renderForwardTree(cycResolved, 5000).text;
	assert.match(cycText, /检测到循环引用合并转发 #fwd_A/);

	// Node budget
	const manyNodes = {
		messages: Array.from({ length: 10 }, (_, i) => ({
			type: "node",
			data: { nickname: "U", content: `消息内容${i}_${"X".repeat(30)}` },
		})),
	};
	const nodeLimited = await resolveForwardTree(
		{ refId: "fwd_lim", forwardId: "many" },
		{ fetchForwardById: async () => manyNodes },
		{ replyMaxDepth: 4, forwardMaxNodes: 3, forwardMaxChars: 5000 },
	);
	assert.equal(nodeLimited.truncated, true);
	assert.equal(nodeLimited.truncationReason, "node_limit");
	const nodeLimitedRendered = renderForwardTree(nodeLimited, 5000);
	assert.equal(nodeLimitedRendered.truncated, true);
	assert.match(nodeLimitedRendered.text, /已达节点数预算上限/);

	// Char budget
	const charLimited = renderForwardTree(nodeLimited, 90);
	assert.equal(charLimited.truncated, true);
	assert.match(charLimited.text, /已达字符预算上限 90/);
});

test("recursive reply: quoting merged forward, multi-hop chain, reply cycle, local fallback, and missing quote notice", async () => {
	const msgMap: Record<string, Record<string, unknown>> = {
		m_fwd_quote: {
			message_id: "m_fwd_quote",
			sender: { nickname: "Alice" },
			message: [{ type: "forward", data: { id: "qf1" } }],
		},
		m_chain_3: {
			message_id: "m_chain_3",
			sender: { nickname: "C" },
			message: [{ type: "reply", data: { id: "m_chain_2" } }, { type: "text", data: { text: "第三层回复" } }],
		},
		m_chain_2: {
			message_id: "m_chain_2",
			sender: { nickname: "B" },
			message: [{ type: "reply", data: { id: "m_chain_1" } }, { type: "text", data: { text: "第二层回复" } }],
		},
		m_chain_1: {
			message_id: "m_chain_1",
			sender: { nickname: "A" },
			message: [{ type: "reply", data: { id: "m_chain_0" } }, { type: "text", data: { text: "第一层原始" } }],
		},
		m_chain_0: {
			message_id: "m_chain_0",
			sender: { nickname: "Z" },
			message: [{ type: "text", data: { text: "超层消息" } }],
		},
		m_cyc_1: {
			message_id: "m_cyc_1",
			sender: { nickname: "X" },
			message: [{ type: "reply", data: { id: "m_cyc_2" } }, { type: "text", data: { text: "X说" } }],
		},
		m_cyc_2: {
			message_id: "m_cyc_2",
			sender: { nickname: "Y" },
			message: [{ type: "reply", data: { id: "m_cyc_1" } }, { type: "text", data: { text: "Y说" } }],
		},
	};
	const fwdMap: Record<string, unknown> = {
		qf1: {
			messages: [{ type: "node", data: { nickname: "Bob", content: "被引用的聊天记录正文" } }],
		},
	};
	const provider: MessageHydrationProvider = {
		fetchMessageById: async (id) => msgMap[id] ?? null,
		fetchForwardById: async (id) => fwdMap[id] ?? null,
		lookupLocalMessage: async (id) =>
			id === "m_local_only"
				? { messageId: "m_local_only", senderName: "LocalUser", text: "本地历史兜底消息" }
				: null,
	};

	// 1. Quoting merged forward
	const qFwdMsg = parseOneBotSegments([{ type: "reply", data: { id: "m_fwd_quote" } }, { type: "text", data: { text: "总结" } }]);
	await resolveMessageTree(qFwdMsg, provider, { replyMaxDepth: 4, forwardMaxNodes: 50, forwardMaxChars: 4000 });
	const qFwdText = renderQuotedTree(qFwdMsg, 4000);
	assert.match(qFwdText, /被引用的聊天记录正文/);

	// 2. Multi-hop reply chain respects replyMaxDepth
	const chainMsg = parseOneBotSegments([{ type: "reply", data: { id: "m_chain_3" } }, { type: "text", data: { text: "看看" } }]);
	await resolveMessageTree(chainMsg, provider, { replyMaxDepth: 2, forwardMaxNodes: 50, forwardMaxChars: 4000 });
	const chainText = renderQuotedTree(chainMsg, 4000);
	assert.match(chainText, /第三层回复/);
	assert.match(chainText, /第二层回复/);
	assert.doesNotMatch(chainText, /超层消息/);
	assert.match(chainText, /最大层数上限/);

	// 3. Reply cycle stops cleanly
	const cycMsg = parseOneBotSegments([{ type: "reply", data: { id: "m_cyc_1" } }]);
	await resolveMessageTree(cycMsg, provider, { replyMaxDepth: 6, forwardMaxNodes: 50, forwardMaxChars: 4000 });
	const cycText = renderQuotedTree(cycMsg, 4000);
	assert.match(cycText, /循环引用/);

	// 4. Local fallback when get_msg misses
	const localMsg = parseOneBotSegments([{ type: "reply", data: { id: "m_local_only" } }]);
	await resolveMessageTree(localMsg, provider, { replyMaxDepth: 4, forwardMaxNodes: 50, forwardMaxChars: 4000 });
	assert.match(renderQuotedTree(localMsg, 4000), /本地历史兜底消息/);

	// 5. Explicit missing notice when both NapCat and local cache miss
	const missMsg = parseOneBotSegments([{ type: "reply", data: { id: "m_gone_999" } }]);
	await resolveMessageTree(missMsg, provider, { replyMaxDepth: 4, forwardMaxNodes: 50, forwardMaxChars: 4000 });
	assert.match(renderQuotedTree(missMsg, 4000), /无法拉取被引用消息 \(#msg_m_gone_999\)/);
});

test("group history reply alignment, forward placeholder, read_forward tool, nested media indexing, and cross-group guard", async () => {
	await withTempDir("pi-fwd-history-", async (root) => {
		const history = new GroupHistoryStore({
			historyDir: path.join(root, "group-history"),
			persistMax: 500,
			singleMsgMaxChars: 800,
		});

		await history.recordGroupMessage(
			makeMsgFromSegments([{ type: "text", data: { text: "今晚吃火锅吗" } }], {
				messageId: "u100",
				userId: "A",
				groupId: "C",
				senderName: "Alice",
			}),
		);
		await history.recordBotReply("C", "可以啊，几点去", { forSessionKey: "group_C_u_A", messageId: "bot200" });
		await history.recordGroupMessage(
			makeMsgFromSegments(
				[
					{ type: "reply", data: { id: "bot200" } },
					{ type: "text", data: { text: "七点见" } },
				],
				{ messageId: "u101", userId: "B", groupId: "C", senderName: "Bob" },
			),
		);
		await history.recordGroupMessage(
			makeMsgFromSegments(
				[
					{ type: "reply", data: { id: "u999_old" } },
					{ type: "text", data: { text: "回复更早的消息" } },
				],
				{ messageId: "u102", userId: "B", groupId: "C", senderName: "Bob" },
			),
		);
		const fwdEntry = await history.recordGroupMessage(
			makeMsgFromSegments([{ type: "forward", data: { id: "real_fwd_C" } }], {
				messageId: "u103",
				userId: "A",
				groupId: "C",
				senderName: "Alice",
			}),
		);
		// Add extra messages in Group D so D's forward refId doesn't collide with C's #fwd_5
		for (let i = 0; i < 6; i++) {
			await history.recordGroupMessage(
				makeMsgFromSegments([{ type: "text", data: { text: `D-${i}` } }], {
					messageId: `d_${i}`,
					userId: "B",
					groupId: "D",
				}),
			);
		}
		const fwdEntryD = await history.recordGroupMessage(
			makeMsgFromSegments([{ type: "forward", data: { id: "real_fwd_D" } }], {
				messageId: "d_fwd",
				userId: "B",
				groupId: "D",
			}),
		);

		const ctx = await history.buildContextBlock("C", { afterSeq: 0, maxMessages: 50, maxChars: 10000 });
		assert.match(ctx.text, /AI助手 \(#msg_bot200\): 可以啊，几点去/);
		assert.match(ctx.text, /\[回复 AI助手: "可以啊，几点去" \(#msg_bot200\)\]/);
		assert.match(ctx.text, /\[回复 #msg_u999_old（较早消息未在本地记录）\]/);
		assert.match(ctx.text, new RegExp(`\\[合并转发 #${fwdEntry.forwards![0].refId}\\]`));

		// read_forward expands nested forward and registers nested image/file for on-demand inspect_image / fetch_group_file
		const gCA = resolveSceneRouting(root, { messageType: "group", userId: "A", groupId: "C" });
		await fs.mkdir(gCA.workspaceDir, { recursive: true });
		const fwdRefC = fwdEntry.forwards![0].refId;
		const fwdRefD = fwdEntryD.forwards![0].refId;
		const tools = createQQCustomTools(
			gCA.workspaceDir,
			5,
			{ sendImage: async () => {}, sendFile: async () => {} },
			{
				groupId: "C",
				quotaRoot: gCA.userRoot,
				quotaBytes: 5 * 1024 * 1024,
				findImage: (refId) => history.findImage("C", refId),
				findFile: (refId) => history.findFile("C", refId),
				fetchImageBuffer: async () => PNG_1X1,
				fetchFileBuffer: async () => ({ buf: Buffer.from("nested file data"), resolvedName: "nested.txt" }),
				readForward: async (refId) => {
					const meta = await history.findForward("C", refId);
					if (!meta) throw new Error(`未在当前群历史记录中找到合并转发引用 ${refId}，无法读取`);
					const collector = { images: [] as Array<{ refId: string; messageId?: string; index?: number; url?: string; file?: string; name?: string }>, files: [] as Array<{ refId: string; fileId?: string; file?: string; url?: string; name?: string; size?: number }> };
					const resolved = await resolveForwardTree(
						{ refId: meta.refId, forwardId: meta.forwardId },
						{
							fetchForwardById: async (id) =>
								id === "real_fwd_C"
									? {
											messages: [
												{
													type: "node",
													data: {
														nickname: "InnerUser",
														content: [
															{ type: "text", data: { text: "转发里的图片和文件" } },
															{ type: "image", data: { url: "https://example.com/in.png", file: "in.png" } },
															{ type: "file", data: { file_id: "nf1", name: "nested.txt", size: 16 } },
														],
													},
												},
											],
										}
									: null,
						},
						{ replyMaxDepth: 4, forwardMaxNodes: 100, forwardMaxChars: 5000 },
						{ refPrefix: meta.refId, collector },
					);
					await history.registerExtractedMedia("C", {
						images: collector.images.map((im) => ({ ...im, messageId: im.messageId ?? "", index: im.index ?? 0 })),
						files: collector.files.map((fl) => ({ ...fl, name: fl.name ?? fl.refId })),
					});
					const rendered = renderForwardTree(resolved, 5000);
					return { text: rendered.text, nodeCount: countForwardNodes(resolved), truncated: rendered.truncated };
				},
			},
		);

		const readForward = tools.find((t) => t.name === "read_forward")!;
		const inspectImage = tools.find((t) => t.name === "inspect_image")!;
		const fetchGroupFile = tools.find((t) => t.name === "fetch_group_file")!;

		// Cross-group read_forward rejected
		await assert.rejects(
			() => readForward.execute("t1", { ref_id: `#${fwdRefD}` } as never, undefined, undefined, undefined as never),
			/未在当前群历史记录中找到合并转发引用/,
		);
		await assert.rejects(
			() => readForward.execute("t2", { ref_id: "real_fwd_D" } as never, undefined, undefined, undefined as never),
			/未在当前群历史记录中找到合并转发引用/,
		);

		// Valid read_forward succeeds and indexes nested media
		const rfRes = await readForward.execute("t3", { ref_id: `#${fwdRefC}` } as never, undefined, undefined, undefined as never);
		const rfText = (rfRes.content[0] as { text: string }).text;
		assert.match(rfText, /转发里的图片和文件/);
		assert.match(rfText, new RegExp(`#${fwdRefC}_img_1`));
		assert.match(rfText, new RegExp(`#${fwdRefC}_file_1`));

		const imgRes = await inspectImage.execute("t4", { ref_id: `#${fwdRefC}_img_1` } as never, undefined, undefined, undefined as never);
		assert.equal(imgRes.content.some((c) => c.type === "image"), true);

		const fileRes = await fetchGroupFile.execute("t5", { ref_id: `#${fwdRefC}_file_1` } as never, undefined, undefined, undefined as never);
		assert.match((fileRes.content[0] as { text: string }).text, /\/workspace\/inbox\//);
	});
});

test("SessionPool actively replies to empty @bot / invisible-char / bare /pi without consuming rate limit or cursor", async () => {
	await withTempDir("pi-empty-at-", async (root) => {
		const sent: string[] = [];
		let fetchMsgCalls = 0;

		const fakeOneBot = {
			fetchRawMessage: async () => {
				fetchMsgCalls++;
				return { message_id: "orig_1", sender: { nickname: "Alice" }, message: [{ type: "text", data: { text: "原消息" } }] };
			},
			fetchRawForward: async () => null,
			ingestIncomingMedia: async () => ({ savedFiles: [], failedNotes: [] }),
			sendText: async (_target: unknown, text: string) => {
				sent.push(text);
				return `bot_msg_${sent.length}`;
			},
			sendImage: async () => undefined,
			sendFile: async () => {},
			fetchImageBuffer: async () => PNG_1X1,
			fetchFileBuffer: async () => ({ buf: Buffer.alloc(0) }),
		} as unknown as OneBotServer;

		// rateLimitPerHour = 1 to prove empty triggers do NOT consume quota
		const pool = new SessionPool(makeTestConfig(root, { rateLimitPerHour: 1 }), fakeOneBot);
		try {
			const gCA = resolveSceneRouting(root, { messageType: "group", userId: "A", groupId: "C" });
			await pool.groupHistory.setCursor(gCA.sessionDir, 0);

			// 1. Bare @bot
			await pool.handleIncomingMessage(
				makeMsgFromSegments([{ type: "at", data: { qq: "999999" } }], {
					messageId: "e1",
					userId: "A",
					groupId: "C",
				}),
			);
			// 2. @bot + zero-width / spaces
			await pool.handleIncomingMessage(
				makeMsgFromSegments(
					[
						{ type: "at", data: { qq: "999999" } },
						{ type: "text", data: { text: "\u200b\u200d\ufeff\u3000 " } },
					],
					{ messageId: "e2", userId: "A", groupId: "C" },
				),
			);
			// 3. Bare /pi
			await pool.handleIncomingMessage(
				makeMsgFromSegments([{ type: "text", data: { text: "/pi\u200b" } }], {
					messageId: "e3",
					userId: "A",
					groupId: "C",
				}),
			);

			assert.equal(sent.length, 3);
			for (const msg of sent) {
				assert.match(msg, /只 @ 了我|没有发具体内容/);
			}
			// Cursor was NOT advanced by empty triggers
			assert.equal(await pool.groupHistory.getCursor(gCA.sessionDir), 0);

			// 4. @所有人 without text stays completely silent
			await pool.handleIncomingMessage(
				makeMsgFromSegments([{ type: "at", data: { qq: "all" } }], {
					messageId: "e4",
					userId: "A",
					groupId: "C",
				}),
			);
			assert.equal(sent.length, 3);

			// 5. @bot with ONLY a reply IS a valid trigger (fetches quoted msg, does NOT emit empty error, NOT rate-limited)
			await pool.handleIncomingMessage(
				makeMsgFromSegments(
					[
						{ type: "reply", data: { id: "orig_1" } },
						{ type: "at", data: { qq: "999999" } },
					],
					{ messageId: "v1", userId: "A", groupId: "C" },
				),
			);
			assert.equal(fetchMsgCalls, 1);
			assert.equal(sent.length, 4);
			assert.doesNotMatch(sent[3], /没有发具体内容/);
		} finally {
			pool.disposeAll();
		}
	});
});
