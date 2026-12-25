import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { BridgeConfig } from "../config.js";
import { formatEntry, GroupHistoryStore } from "../group-history.js";
import type { IncomingChatMessage, OneBotServer } from "../onebot-server.js";
import { createQQCustomTools } from "../qq-tools.js";
import { createBwrapBashOperations } from "../sandbox/bwrap-bash.js";
import { createJailedReadOperations, createJailedWriteOperations, resolveJailedPath } from "../sandbox/path-jail.js";
import { SessionPool } from "../session-pool.js";
import { migrateLegacyPrivateWorkspace, resolveSceneRouting } from "../workspace-routing.js";

// Valid 1x1 red PNG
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

function makeMsg(overrides: Partial<IncomingChatMessage> & { messageId: string; userId: string }): IncomingChatMessage {
	const rawText = overrides.rawText ?? "";
	const images = overrides.images ?? [];
	const files = overrides.files ?? [];
	const forwardIds = overrides.forwardIds ?? [];
	const mentionedBot = overrides.mentionedBot ?? false;
	const replyId = overrides.replyId;
	const timestamp = overrides.timestamp ?? Date.now();
	const senderName = overrides.senderName ?? `User_${overrides.userId}`;
	return {
		selfId: "999999",
		timestamp,
		messageType: "group",
		groupId: "10001",
		senderName,
		rawText,
		mentionedBot,
		replyId,
		forwardIds,
		images,
		files,
		normalized: overrides.normalized ?? {
			messageId: overrides.messageId,
			timestamp,
			senderId: overrides.userId,
			senderName,
			text: rawText,
			mentionedBot,
			replyId,
			forwards: forwardIds.map((forwardId) => ({ forwardId })),
			images,
			files,
		},
		...overrides,
	};
}

function makeTestConfig(workspacesRoot: string): BridgeConfig {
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
	};
}

test("6-context routing, physical workspace isolation (path-jail + bwrap), and legacy migration", async () => {
	await withTempDir("pi-routing-test-", async (root) => {
		const pA = resolveSceneRouting(root, { messageType: "private", userId: "A" });
		const pB = resolveSceneRouting(root, { messageType: "private", userId: "B" });
		const gCA = resolveSceneRouting(root, { messageType: "group", userId: "A", groupId: "C" });
		const gCB = resolveSceneRouting(root, { messageType: "group", userId: "B", groupId: "C" });
		const gDA = resolveSceneRouting(root, { messageType: "group", userId: "A", groupId: "D" });
		const gDB = resolveSceneRouting(root, { messageType: "group", userId: "B", groupId: "D" });

		const all = [pA, pB, gCA, gCB, gDA, gDB];
		assert.deepEqual(
			all.map((r) => r.sessionKey),
			["private_A", "private_B", "group_C_u_A", "group_C_u_B", "group_D_u_A", "group_D_u_B"],
		);
		assert.equal(new Set(all.map((r) => r.sessionDir)).size, 6);
		assert.equal(new Set(all.map((r) => r.workspaceDir)).size, 6);
		assert.equal(pA.userRoot, gCA.userRoot);
		assert.equal(gCA.userRoot, gDA.userRoot);
		assert.equal(pB.userRoot, gCB.userRoot);
		assert.equal(gCB.userRoot, gDB.userRoot);
		assert.notEqual(pA.userRoot, pB.userRoot);

		// Invalid IDs are rejected
		assert.throws(() => resolveSceneRouting(root, { messageType: "private", userId: "../evil" }));
		assert.throws(() => resolveSceneRouting(root, { messageType: "group", userId: "A", groupId: "C/../../x" }));

		// Populate secret files in each isolated dir
		for (const r of all) {
			await fs.mkdir(r.workspaceDir, { recursive: true });
			await fs.writeFile(path.join(r.workspaceDir, "secret.txt"), `SECRET_${r.sessionKey}`, "utf8");
		}

		// path-jail inside u_A/g_C blocks reading private, g_D, and u_B/g_C
		const readOps = createJailedReadOperations(gCA.workspaceDir);
		assert.equal((await readOps.readFile("secret.txt")).toString("utf8"), "SECRET_group_C_u_A");
		await assert.rejects(() => resolveJailedPath(gCA.workspaceDir, "../private/secret.txt"), /escapes|denied/i);
		await assert.rejects(() => resolveJailedPath(gCA.workspaceDir, "../g_D/secret.txt"), /escapes|denied/i);
		await assert.rejects(() => resolveJailedPath(gCA.workspaceDir, "../../u_B/g_C/secret.txt"), /escapes|denied/i);

		// bwrap-bash inside u_A/g_C only mounts g_C as /workspace
		const bash = createBwrapBashOperations(gCA.workspaceDir, {
			quotaBytes: 5 * 1024 * 1024,
			quotaRoot: gCA.userRoot,
			defaultTimeoutSec: 5,
			maxTimeoutSec: 10,
		});
		const chunks: Buffer[] = [];
		const res = await bash.exec(
			"cat /workspace/secret.txt; echo ''; ls -A /workspace; cat /workspace/../private/secret.txt 2>&1 || true; cat /workspace/../g_D/secret.txt 2>&1 || true",
			gCA.workspaceDir,
			{ onData: (d) => chunks.push(d) },
		);
		assert.equal(res.exitCode, 0);
		const out = Buffer.concat(chunks).toString("utf8");
		assert.match(out, /SECRET_group_C_u_A/);
		assert.doesNotMatch(out, /SECRET_private_A/);
		assert.doesNotMatch(out, /SECRET_group_D_u_A/);

		// Legacy migration moves old files/inbox into private/ without touching g_C/, and is idempotent
		const leg = resolveSceneRouting(root, { messageType: "private", userId: "legacy" });
		const legGroup = resolveSceneRouting(root, { messageType: "group", userId: "legacy", groupId: "99" });
		await fs.mkdir(path.join(leg.userRoot, "inbox"), { recursive: true });
		await fs.mkdir(legGroup.workspaceDir, { recursive: true });
		await fs.writeFile(path.join(leg.userRoot, "old_note.txt"), "LEGACY_NOTE", "utf8");
		await fs.writeFile(path.join(leg.userRoot, "inbox", "old.jpg"), "LEGACY_IMG", "utf8");
		await fs.writeFile(path.join(legGroup.workspaceDir, "group_file.txt"), "KEEP_IN_GROUP", "utf8");

		await migrateLegacyPrivateWorkspace(leg.userRoot, leg.workspaceDir);
		await migrateLegacyPrivateWorkspace(leg.userRoot, leg.workspaceDir); // idempotent

		assert.equal(await fs.readFile(path.join(leg.workspaceDir, "old_note.txt"), "utf8"), "LEGACY_NOTE");
		assert.equal(await fs.readFile(path.join(leg.workspaceDir, "inbox", "old.jpg"), "utf8"), "LEGACY_IMG");
		assert.equal(await fs.readFile(path.join(legGroup.workspaceDir, "group_file.txt"), "utf8"), "KEEP_IN_GROUP");
		await assert.rejects(() => fs.stat(path.join(leg.userRoot, "old_note.txt")));
	});
});

test("aggregated per-user quota is shared across private and groups, isolated across users", async () => {
	await withTempDir("pi-quota-test-", async (root) => {
		const pA = resolveSceneRouting(root, { messageType: "private", userId: "A" });
		const gCA = resolveSceneRouting(root, { messageType: "group", userId: "A", groupId: "C" });
		const gCB = resolveSceneRouting(root, { messageType: "group", userId: "B", groupId: "C" });
		await fs.mkdir(pA.workspaceDir, { recursive: true });
		await fs.mkdir(gCA.workspaceDir, { recursive: true });
		await fs.mkdir(gCB.workspaceDir, { recursive: true });

		const quotaBytes = 2048;
		const writePA = createJailedWriteOperations(pA.workspaceDir, quotaBytes, pA.userRoot);
		const writeGCA = createJailedWriteOperations(gCA.workspaceDir, quotaBytes, gCA.userRoot);
		const writeGCB = createJailedWriteOperations(gCB.workspaceDir, quotaBytes, gCB.userRoot);

		await writePA.writeFile("a.txt", "a".repeat(1200));
		await assert.rejects(() => writeGCA.writeFile("b.txt", "b".repeat(1000)), /quota exceeded/i);

		// Different user has independent quota
		await writeGCB.writeFile("b.txt", "b".repeat(1000));

		// Pushing A over quota via direct file makes bwrap-bash reject too
		await fs.writeFile(path.join(gCA.workspaceDir, "over.bin"), Buffer.alloc(1000));
		const bashGCA = createBwrapBashOperations(gCA.workspaceDir, {
			quotaBytes,
			quotaRoot: gCA.userRoot,
			defaultTimeoutSec: 5,
			maxTimeoutSec: 10,
		});
		await assert.rejects(
			() => bashGCA.exec("echo hi", gCA.workspaceDir, { onData: () => {} }),
			/quota exceeded/i,
		);
	});
});

test("group history persists, truncates, rolls at persistMax, and syncs cursor incrementally", async () => {
	await withTempDir("pi-history-test-", async (root) => {
		const historyDir = path.join(root, "group-history");
		const store1 = new GroupHistoryStore({ historyDir, persistMax: 5, singleMsgMaxChars: 20 });

		const r1 = await store1.recordGroupMessage(
			makeMsg({
				messageId: "m1",
				userId: "A",
				groupId: "C",
				senderName: "Alice",
				rawText: "0123456789abcdefghijEXTRA_SHOULD_BE_TRUNCATED",
				images: [{ url: "https://example.com/1.png", file: "1.png" }],
			}),
		);
		assert.match(r1.text, /…\(已截断\)$/);
		assert.equal(r1.images?.[0].refId, "msg_m1");

		const r2 = await store1.recordGroupUpload({
			groupId: "C",
			userId: "A",
			fileId: "fid_1",
			name: "report.pdf",
			size: 2048,
		});
		assert.equal(r2.senderName, "Alice"); // remembered from message
		assert.equal(r2.files?.[0].refId, `file_${r2.seq}`);
		assert.match(formatEntry(r2), /Alice\(A\) 上传了群文件: report\.pdf 2KB #file_/);

		await store1.recordBotReply("C", "给A的回复", { forSessionKey: "group_C_u_A" });
		await store1.recordGroupMessage(makeMsg({ messageId: "m2", userId: "B", groupId: "C", senderName: "Bob", rawText: "B的消息1" }));
		await store1.recordBotReply("C", "给B的回复", { forSessionKey: "group_C_u_B" });

		// Rolling cap: adding 6th entry drops seq 1
		await store1.recordGroupMessage(makeMsg({ messageId: "m3", userId: "A", groupId: "C", senderName: "Alice", rawText: "最新消息" }));

		// Re-open with a fresh store instance (simulates restart)
		const store2 = new GroupHistoryStore({ historyDir, persistMax: 5, singleMsgMaxChars: 20 });
		const stats = await store2.getGroupStats("C");
		assert.equal(stats.count, 5);
		assert.equal(stats.latestSeq, 6);
		assert.equal(await store2.findImage("C", "msg_m1"), null); // rolled off

		// Incremental sync skips own bot replies when afterSeq > 0
		const sessionDirA = path.join(root, "sessions", "group_C_u_A");
		await store2.setCursor(sessionDirA, 2);
		assert.equal(await store2.getCursor(sessionDirA), 2);

		const inc = await store2.buildContextBlock("C", {
			afterSeq: 2,
			beforeSeq: 6,
			excludeSessionKey: "group_C_u_A",
			maxMessages: 50,
			maxChars: 10000,
		});
		assert.equal(inc.isInitial, false);
		assert.equal(inc.count, 2);
		assert.doesNotMatch(inc.text, /给A的回复/);
		assert.match(inc.text, /B的消息1/);
		assert.match(inc.text, /给B的回复/);

		// After /new (resetCursor), initial sync includes latest entries (including bot replies)
		await store2.resetCursor(sessionDirA);
		assert.equal(await store2.getCursor(sessionDirA), 0);
		const fresh = await store2.buildContextBlock("C", {
			afterSeq: 0,
			maxMessages: 3,
			maxChars: 10000,
		});
		assert.equal(fresh.isInitial, true);
		assert.equal(fresh.count, 3);
		assert.match(fresh.text, /最新消息/);

		// maxChars prioritizes newest lines
		const tight = await store2.buildContextBlock("C", {
			afterSeq: 0,
			maxMessages: 50,
			maxChars: 40,
		});
		assert.match(tight.text, /最新消息/);
		assert.doesNotMatch(tight.text, /给A的回复/);
	});
});

test("inspect_image and fetch_group_file enforce on-demand group scoping, size, and user quota", async () => {
	await withTempDir("pi-tools-test-", async (root) => {
		const history = new GroupHistoryStore({
			historyDir: path.join(root, "group-history"),
			persistMax: 100,
			singleMsgMaxChars: 800,
		});
		const gCA = resolveSceneRouting(root, { messageType: "group", userId: "A", groupId: "C" });
		const pA = resolveSceneRouting(root, { messageType: "private", userId: "A" });
		await fs.mkdir(gCA.workspaceDir, { recursive: true });
		await fs.mkdir(pA.workspaceDir, { recursive: true });

		// Record media in Group C and Group D
		await history.recordGroupMessage(
			makeMsg({
				messageId: "c_img_1",
				userId: "B",
				groupId: "C",
				rawText: "看图",
				images: [{ url: "https://example.com/c.png", file: "c.png", name: "chart.png" }],
			}),
		);
		await history.recordGroupMessage(
			makeMsg({
				messageId: "d_img_1",
				userId: "B",
				groupId: "D",
				rawText: "D群图片",
				images: [{ url: "https://example.com/d.png", file: "d.png", name: "d.png" }],
			}),
		);
		const fileC = await history.recordGroupUpload({
			groupId: "C",
			userId: "B",
			fileId: "fid_c",
			name: "notes.txt",
			size: 11,
		});
		// Add 3 extra messages in Group D so fileD gets #file_5 (not colliding with Group C's seq 1..3)
		for (const i of [2, 3, 4]) {
			await history.recordGroupMessage(
				makeMsg({
					messageId: `d_text_${i}`,
					userId: "B",
					groupId: "D",
					rawText: `D群普通消息${i}`,
				}),
			);
		}
		const fileD = await history.recordGroupUpload({
			groupId: "D",
			userId: "B",
			fileId: "fid_d",
			name: "secret_d.txt",
			size: 11,
		});
		const fileBig = await history.recordGroupUpload({
			groupId: "C",
			userId: "B",
			fileId: "fid_big",
			name: "huge.zip",
			size: 5 * 1024 * 1024,
		});

		let imageFetchCount = 0;
		let fileFetchCount = 0;
		const tools = createQQCustomTools(
			gCA.workspaceDir,
			1, // 1 MB maxUploadMB
			{
				sendImage: async () => {},
				sendFile: async () => {},
			},
			{
				groupId: "C",
				quotaRoot: gCA.userRoot,
				quotaBytes: 2048,
				findImage: (refId) => history.findImage("C", refId),
				findFile: (refId) => history.findFile("C", refId),
				fetchImageBuffer: async () => {
					imageFetchCount++;
					return PNG_1X1;
				},
				fetchFileBuffer: async () => {
					fileFetchCount++;
					return { buf: Buffer.from("hello group", "utf8"), resolvedName: "notes.txt" };
				},
			},
		);

		const inspectImage = tools.find((t) => t.name === "inspect_image")!;
		const fetchGroupFile = tools.find((t) => t.name === "fetch_group_file")!;
		assert.ok(inspectImage);
		assert.ok(fetchGroupFile);

		// Cross-group & unknown refs must fail WITHOUT calling fetchers
		await assert.rejects(
			() => inspectImage.execute("c1", { ref_id: "#msg_d_img_1" } as never, undefined, undefined, undefined as never),
			/未在当前群历史记录中找到图片引用/,
		);
		await assert.rejects(
			() => fetchGroupFile.execute("c2", { ref_id: `#${fileD.files![0].refId}` } as never, undefined, undefined, undefined as never),
			/未在当前群历史记录中找到群文件引用/,
		);
		await assert.rejects(
			() => fetchGroupFile.execute("c2b", { ref_id: "fid_d" } as never, undefined, undefined, undefined as never),
			/未在当前群历史记录中找到群文件引用/,
		);
		await assert.rejects(
			() => fetchGroupFile.execute("c3", { ref_id: "#file_nonexistent" } as never, undefined, undefined, undefined as never),
			/未在当前群历史记录中找到群文件引用/,
		);
		assert.equal(imageFetchCount, 0);
		assert.equal(fileFetchCount, 0);

		// Oversized file rejected before downloading
		await assert.rejects(
			() => fetchGroupFile.execute("c4", { ref_id: `#${fileBig.files![0].refId}` } as never, undefined, undefined, undefined as never),
			/文件过大/,
		);
		assert.equal(fileFetchCount, 0);

		// Valid image fetch saves into inbox/ and returns inline image content
		const imgRes = await inspectImage.execute("c5", { ref_id: "#msg_c_img_1" } as never, undefined, undefined, undefined as never);
		assert.equal(imageFetchCount, 1);
		assert.equal(imgRes.content.some((c) => c.type === "image" && c.mimeType === "image/png"), true);
		const savedImgs = await fs.readdir(path.join(gCA.workspaceDir, "inbox"));
		assert.equal(savedImgs.length, 1);

		// Valid file fetch saves into inbox/
		const fileRes = await fetchGroupFile.execute(
			"c6",
			{ ref_id: `#${fileC.files![0].refId}` } as never,
			undefined,
			undefined,
			undefined as never,
		);
		assert.equal(fileFetchCount, 1);
		assert.match((fileRes.content[0] as { text: string }).text, /\/workspace\/inbox\//);

		// Aggregated user quota blocks fetching when private workspace consumes quota
		await fs.writeFile(path.join(pA.workspaceDir, "fill.bin"), Buffer.alloc(2048));
		await assert.rejects(
			() => inspectImage.execute("c7", { ref_id: "msg_c_img_1" } as never, undefined, undefined, undefined as never),
			/quota exceeded/i,
		);
		await assert.rejects(
			() => fetchGroupFile.execute("c8", { ref_id: fileC.files![0].refId } as never, undefined, undefined, undefined as never),
			/quota exceeded/i,
		);
	});
});

test("SessionPool silently listens on group messages/uploads and isolates /clean and /new", async () => {
	await withTempDir("pi-pool-test-", async (root) => {
		let hydrateCalls = 0;
		let ingestCalls = 0;
		const sent: Array<{ target: { type: string; userId: string; groupId?: string }; text: string }> = [];

		const fakeOneBot = {
			hydrateMessage: async () => {
				hydrateCalls++;
			},
			ingestIncomingMedia: async () => {
				ingestCalls++;
				return { savedFiles: [], failedNotes: [] };
			},
			sendText: async (target: { type: string; userId: string; groupId?: string }, text: string) => {
				sent.push({ target, text });
			},
			sendImage: async () => {},
			sendFile: async () => {},
			fetchImageBuffer: async () => PNG_1X1,
			fetchFileBuffer: async () => ({ buf: Buffer.alloc(0) }),
		} as unknown as OneBotServer;

		const pool = new SessionPool(makeTestConfig(root), fakeOneBot);
		try {
			// 1. Non-@ group message with image: silently recorded, 0 API/LLM/download calls
			await pool.handleIncomingMessage(
				makeMsg({
					messageId: "silent_1",
					userId: "A",
					groupId: "C",
					senderName: "Alice",
					rawText: "随便聊聊",
					mentionedBot: false,
					images: [{ url: "https://example.com/s.png", file: "s.png" }],
				}),
			);
			await pool.handleGroupUpload({
				groupId: "C",
				userId: "B",
				fileId: "up_1",
				name: "slides.pptx",
				size: 1024,
			});

			assert.equal(hydrateCalls, 0);
			assert.equal(ingestCalls, 0);
			assert.equal(sent.length, 0);
			const stats = await pool.groupHistory.getGroupStats("C");
			assert.equal(stats.count, 2);

			// 2. /clean in group_C_u_A clears only u_A/g_C, preserving u_A/private and u_B/g_C
			const pA = resolveSceneRouting(root, { messageType: "private", userId: "A" });
			const gCA = resolveSceneRouting(root, { messageType: "group", userId: "A", groupId: "C" });
			const gCB = resolveSceneRouting(root, { messageType: "group", userId: "B", groupId: "C" });
			await fs.mkdir(pA.workspaceDir, { recursive: true });
			await fs.mkdir(gCA.workspaceDir, { recursive: true });
			await fs.mkdir(gCB.workspaceDir, { recursive: true });
			await fs.writeFile(path.join(pA.workspaceDir, "keep_pa.txt"), "ok", "utf8");
			await fs.writeFile(path.join(gCA.workspaceDir, "remove_gca.txt"), "bye", "utf8");
			await fs.writeFile(path.join(gCB.workspaceDir, "keep_gcb.txt"), "ok", "utf8");

			await pool.handleIncomingMessage(
				makeMsg({
					messageId: "cmd_clean",
					userId: "A",
					groupId: "C",
					rawText: "/clean",
					mentionedBot: true,
				}),
			);
			assert.equal(await fs.readFile(path.join(pA.workspaceDir, "keep_pa.txt"), "utf8"), "ok");
			assert.equal(await fs.readFile(path.join(gCB.workspaceDir, "keep_gcb.txt"), "utf8"), "ok");
			await assert.rejects(() => fs.stat(path.join(gCA.workspaceDir, "remove_gca.txt")));

			// 3. /new in group_C_u_A resets only group_C_u_A cursor, preserving group_C_u_B cursor
			await pool.groupHistory.setCursor(gCA.sessionDir, 42);
			await pool.groupHistory.setCursor(gCB.sessionDir, 42);
			await pool.handleIncomingMessage(
				makeMsg({
					messageId: "cmd_new",
					userId: "A",
					groupId: "C",
					rawText: "/new",
					mentionedBot: true,
				}),
			);
			assert.equal(await pool.groupHistory.getCursor(gCA.sessionDir), 0);
			assert.equal(await pool.groupHistory.getCursor(gCB.sessionDir), 42);
		} finally {
			pool.disposeAll();
		}
	});
});
