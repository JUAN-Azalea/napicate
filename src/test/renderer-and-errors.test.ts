import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { BridgeConfig } from "../config.js";
import {
	extractThrownErrorDetails,
	formatModelErrorForQQ,
	type PromptableSessionLike,
	redactSecrets,
	runPromptWithErrorCapture,
	type SessionMessageLike,
} from "../model-error.js";
import type { IncomingChatMessage, OneBotServer } from "../onebot-server.js";
import {
	buildCardDocumentHtml,
	hasLatexMath,
	ReplyRenderer,
	renderMarkdownToSafeHtml,
	shouldRenderAsImage,
} from "../reply-renderer.js";
import { SessionPool } from "../session-pool.js";
import { resolveSceneRouting } from "../workspace-routing.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(buf: Buffer): { width: number; height: number } {
	assert.ok(buf.byteLength >= 24, "Buffer too short to be a valid PNG");
	assert.equal(buf.subarray(0, 8).equals(PNG_MAGIC), true, "Invalid PNG magic header");
	return {
		width: buf.readUInt32BE(16),
		height: buf.readUInt32BE(20),
	};
}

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
		onebotToken: "super-secret-onebot-token-0123456789",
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

function makeGroupMsg(
	overrides: Partial<IncomingChatMessage> & { messageId: string; userId: string; rawText: string },
): IncomingChatMessage {
	const timestamp = overrides.timestamp ?? Date.now();
	const senderName = overrides.senderName ?? `User_${overrides.userId}`;
	return {
		selfId: "999999",
		timestamp,
		messageType: overrides.messageType ?? "group",
		groupId: overrides.messageType === "private" ? undefined : (overrides.groupId ?? "10001"),
		senderName,
		mentionedBot: overrides.mentionedBot ?? true,
		forwardIds: [],
		images: [],
		files: [],
		normalized: {
			messageId: overrides.messageId,
			timestamp,
			senderId: overrides.userId,
			senderName,
			text: overrides.rawText,
			mentionedBot: overrides.mentionedBot ?? true,
			forwards: [],
			images: [],
			files: [],
		},
		...overrides,
	};
}

class FakePiSession implements PromptableSessionLike {
	messages: SessionMessageLike[];
	model: { provider: string; id: string };
	private listeners = new Set<(ev: AgentSessionEvent) => void>();
	private readonly onPrompt: (
		promptText: string,
		emit: (ev: AgentSessionEvent) => void,
		messages: SessionMessageLike[],
	) => Promise<void>;

	constructor(
		initialMessages: SessionMessageLike[],
		onPrompt: (
			promptText: string,
			emit: (ev: AgentSessionEvent) => void,
			messages: SessionMessageLike[],
		) => Promise<void>,
		model = { provider: "openai-compat", id: "deepseek-v4.1-flash" },
	) {
		this.messages = [...initialMessages];
		this.onPrompt = onPrompt;
		this.model = model;
	}

	subscribe(listener: (ev: AgentSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	async prompt(text: string): Promise<void> {
		const emit = (ev: AgentSessionEvent) => {
			for (const l of this.listeners) l(ev);
		};
		await this.onPrompt(text, emit, this.messages);
	}

	dispose(): void {
		this.listeners.clear();
	}

	async abort(): Promise<void> {}
}

test("shouldRenderAsImage accurately triggers on length, lines, tables, code blocks, and LaTeX while ignoring short chat and prices", () => {
	const autoOpts = { mode: "auto" as const, minChars: 380, minLines: 12 };

	// Short casual chat -> text
	assert.deepEqual(shouldRenderAsImage("好的，没问题，一会儿帮你看看。", autoOpts), {
		shouldRender: false,
		reason: "short_text",
	});

	// Prices with $ must NOT trigger LaTeX rendering
	assert.equal(hasLatexMath("这件外套只要 $100，裤子 $200，一共 $300。"), false);
	assert.equal(hasLatexMath("价格在 $50 USD 到 $80 USD 之间"), false);
	assert.equal(shouldRenderAsImage("花了 $100 和 $200 买零食。", autoOpts).shouldRender, false);

	// Mode overrides
	assert.deepEqual(shouldRenderAsImage("短句", { ...autoOpts, mode: "always" }), {
		shouldRender: true,
		reason: "mode_always",
	});
	assert.deepEqual(shouldRenderAsImage("a".repeat(500), { ...autoOpts, mode: "off" }), {
		shouldRender: false,
		reason: "mode_off",
	});

	// Length threshold (> 380)
	assert.deepEqual(shouldRenderAsImage("测".repeat(381), autoOpts), {
		shouldRender: true,
		reason: "length",
	});

	// Line count threshold (> 12)
	const thirteenLines = Array.from({ length: 13 }, (_, i) => `第${i + 1}行`).join("\n");
	assert.deepEqual(shouldRenderAsImage(thirteenLines, autoOpts), {
		shouldRender: true,
		reason: "lines",
	});

	// Fenced code block
	const codeReply = "示例：\n```ts\nconst x = 1;\n```";
	assert.deepEqual(shouldRenderAsImage(codeReply, autoOpts), {
		shouldRender: true,
		reason: "code_block",
	});

	// Markdown table
	const tableReply = "| 方案 | 延迟 |\n| --- | --- |\n| A | 20ms |";
	assert.deepEqual(shouldRenderAsImage(tableReply, autoOpts), {
		shouldRender: true,
		reason: "table",
	});

	// LaTeX formulas: $$, \[, \(, and multi-term $...$
	assert.deepEqual(shouldRenderAsImage("推导如下：\n$$\\int_0^1 x^2 dx = \\frac{1}{3}$$", autoOpts), {
		shouldRender: true,
		reason: "math",
	});
	assert.deepEqual(shouldRenderAsImage("公式：\\[a^2 + b^2 = c^2\\]", autoOpts), {
		shouldRender: true,
		reason: "math",
	});
	assert.deepEqual(shouldRenderAsImage("根据质能方程 $E = mc^2$ 可得结论。", autoOpts), {
		shouldRender: true,
		reason: "math",
	});
	assert.deepEqual(shouldRenderAsImage("由 \\(x_1 + x_2 = 1\\) 推得。", autoOpts), {
		shouldRender: true,
		reason: "math",
	});
});

test("Markdown sanitizer blocks raw HTML, scripts, event handlers, javascript: links, and external/file images", () => {
	const hostileMd = [
		"# 注入测试",
		`<script>window.__xss=1;fetch("http://127.0.0.1:9999/xss")</script>`,
		`<img src="http://127.0.0.1:9999/ssrf.png" onerror="alert(1)">`,
		`<iframe src="file:///etc/passwd"></iframe>`,
		`![远程图](http://127.0.0.1:9999/md-ssrf.png)`,
		`![本地文件](file:///etc/passwd)`,
		`[恶意链接](javascript:alert(1))`,
		`[正常链接](https://example.com/docs)`,
	].join("\n\n");

	const { bodyHtml } = renderMarkdownToSafeHtml(hostileMd);
	assert.doesNotMatch(bodyHtml, /<script\b/i);
	assert.doesNotMatch(bodyHtml, /<img\b/i);
	assert.doesNotMatch(bodyHtml, /<iframe\b/i);
	assert.doesNotMatch(bodyHtml, /href="javascript:/i);
	assert.match(bodyHtml, /&lt;script&gt;/);
	assert.match(bodyHtml, /\[图片: 远程图\]/);
	assert.match(bodyHtml, /href="https:\/\/example\.com\/docs"/);

	const fullHtml = buildCardDocumentHtml(hostileMd, 780);
	assert.match(fullHtml, /Content-Security-Policy/);
	assert.match(fullHtml, /script-src 'none'/);
	assert.match(fullHtml, /img-src 'none'/);
	assert.match(fullHtml, /connect-src 'none'/);
});

test("ReplyRenderer renders real beige PNG cards at 2x DPR, auto-paginates long content, blocks SSRF/scripts in Chrome, and shuts down on idle", async () => {
	const renderer = new ReplyRenderer({
		widthPx: 780,
		pageMaxHeightPx: 900, // tighter height in test to reliably trigger multi-page splitting
		deviceScaleFactor: 2,
		idleTimeoutMs: 600,
	});

	// Ephemeral local HTTP trap server to verify Chrome NEVER makes outbound requests
	let trapHits = 0;
	const trapServer = http.createServer((_req, res) => {
		trapHits++;
		res.writeHead(200);
		res.end("TRAP_HIT");
	});
	await new Promise<void>((resolve) => trapServer.listen(0, "127.0.0.1", () => resolve()));
	const trapPort = (trapServer.address() as { port: number }).port;

	try {
		// 1. Rich single-page card (headings, table, highlighted code, KaTeX display & inline math)
		const richMd = [
			"# 架构升级验证卡片",
			"",
			"正文包含中文混排、**加粗要点**、行内代码 `renderMarkdownToSafeHtml()` 以及行内公式 $E = mc^2$。",
			"",
			"$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$",
			"",
			"| 模块 | 状态 | 说明 |",
			"| --- | --- | --- |",
			"| 米色护眼渲染 | 正常 | 离线 Markdown + Highlight + KaTeX |",
			"| 模型报错透传 | 正常 | 保留上游完整原文，仅打码密钥 |",
			"",
			"```typescript",
			"export function greet(name: string): string {",
			"  return `Hello, ${name}!`;",
			"}",
			"```",
		].join("\n");

		const single = await renderer.renderMarkdownToPngPages(richMd);
		assert.equal(single.pageCount, 1);
		assert.equal(single.pages.length, 1);
		const dims1 = readPngDimensions(single.pages[0]);
		assert.equal(dims1.width, 780 * 2);
		assert.ok(dims1.height > 200 && dims1.height <= 900 * 2, `Unexpected single-page height ${dims1.height}`);
		assert.equal(renderer.isBrowserRunning(), true);

		// 2. Oversized document with long prose + tall table + tall code block -> auto pagination
		const longSections: string[] = ["# 超长内容自动分页测试"];
		for (let i = 1; i <= 14; i++) {
			longSections.push(`## 第 ${i} 节：详细分析`);
			longSections.push(
				`这是第 ${i} 节的较长自然段，用来验证 Chrome 渲染器在达到单页高度上限时能够按照块级边界、表格行与代码行进行智能分页，避免文字被拦腰截断，并自动在每张卡片底部渲染极简页码。`,
			);
		}
		longSections.push("| 编号 | 指标 | 数值 |");
		longSections.push("| --- | --- | --- |");
		for (let r = 1; r <= 24; r++) {
			longSections.push(`| #${r} | 分页测试行项目 ${r} | ${(r * 3.14).toFixed(2)} ms |`);
		}
		longSections.push("```python");
		for (let l = 1; l <= 45; l++) {
			longSections.push(`def step_${l}(value: int) -> int: return value + ${l}`);
		}
		longSections.push("```");

		const multi = await renderer.renderMarkdownToPngPages(longSections.join("\n\n"));
		assert.ok(multi.pageCount >= 3, `Expected >= 3 pages, got ${multi.pageCount}`);
		for (const [idx, pageBuf] of multi.pages.entries()) {
			const dims = readPngDimensions(pageBuf);
			assert.equal(dims.width, 780 * 2, `Page ${idx + 1} width mismatch`);
			assert.ok(dims.height <= 900 * 2 + 4, `Page ${idx + 1} exceeded max height: ${dims.height}`);
		}

		// 3. Direct Chrome defense-in-depth test against raw hostile HTML with local HTTP trap & file://
		const hostileRawHtml = `<!DOCTYPE html><html><head>
			<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; script-src 'none'; connect-src 'none'; frame-src 'none';">
			<title>SAFE</title>
		</head><body>
			<p>Hostile payload test</p>
			<script>document.title = "PWNED"; fetch("http://127.0.0.1:${trapPort}/script-fetch");</script>
			<img src="http://127.0.0.1:${trapPort}/img-ssrf">
			<iframe src="file:///etc/passwd"></iframe>
		</body></html>`;

		const secRes = await renderer.renderHtmlDocument(hostileRawHtml, {
			paginate: false,
			inspectEval: "document.title",
		});
		assert.equal(secRes.inspectResult, "SAFE", "Injected <script> must NOT execute");
		assert.equal(trapHits, 0, "Chrome must NOT make any HTTP request to local trap server");

		// 4. Verify lazy idle auto-shutdown closes Chrome after idleTimeoutMs
		await new Promise((r) => setTimeout(r, 950));
		assert.equal(renderer.isBrowserRunning(), false, "Idle Chrome should auto-shutdown to free memory");
	} finally {
		await renderer.dispose();
		await new Promise<void>((resolve) => trapServer.close(() => resolve()));
	}
});

test("model-error redacts secrets while preserving full verbatim upstream errors and HTML safety cap", () => {
	const raw = [
		`HTTP 429 Too Many Requests {"error":{"message":"Quota exceeded for key sk-live-ABCDEF1234567890XYZ","type":"insufficient_quota","code":"quota_exceeded"}}`,
		`Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig`,
		`"apiKey": "my_secret_provider_key_987654321"`,
		`onebotToken=super-secret-onebot-token-0123456789`,
		`https://api.example.com/v1/chat?api_key=query_secret_12345678&model=test`,
	].join("\n");

	const redacted = redactSecrets(raw, ["super-secret-onebot-token-0123456789"]);
	assert.doesNotMatch(redacted, /sk-live-ABCDEF/);
	assert.doesNotMatch(redacted, /eyJhbGciOiJIUzI1Ni/);
	assert.doesNotMatch(redacted, /my_secret_provider_key_987654321/);
	assert.doesNotMatch(redacted, /super-secret-onebot-token-0123456789/);
	assert.doesNotMatch(redacted, /query_secret_12345678/);
	assert.match(redacted, /HTTP 429 Too Many Requests/);
	assert.match(redacted, /"code":"quota_exceeded"/);
	assert.match(redacted, /\[REDACTED\]/);
	assert.doesNotMatch(redacted, /\[REDACTED\]\]/);

	// Verbatim error > 300 chars is NOT truncated at 300 chars
	const longDetail = `Upstream 502 error details: ${"ERR_DETAIL_SEGMENT_".repeat(35)}`;
	const formatted = formatModelErrorForQQ({
		status: "error",
		stopReason: "error",
		modelTag: "openai-compat/deepseek-v4.1-flash",
		rawError: longDetail,
	});
	assert.ok(formatted.startsWith("[模型调用报错 | openai-compat/deepseek-v4.1-flash | stopReason=error]\n\n"));
	assert.ok(formatted.includes(longDetail), "Non-HTML error > 300 chars must remain completely verbatim");

	// Oversized HTML error page (> 4000 chars) is safely capped
	const bigHtml = `<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1><p>${"X".repeat(5000)}</p></body></html>`;
	const capped = formatModelErrorForQQ({
		status: "error",
		stopReason: "error",
		modelTag: "openai-compat/test",
		rawError: bigHtml,
	});
	assert.match(capped, /已安全截断至 4000 字符/);
	assert.ok(capped.length < 4300);

	// Thrown error extraction captures status, code, body, and cause chain
	const thrown = Object.assign(new Error("Request failed"), {
		status: 502,
		code: "BAD_GATEWAY",
		error: { upstream: "nginx", reason: "connect refused" },
		cause: new Error("ECONNREFUSED 10.0.0.1:443"),
	});
	const details = extractThrownErrorDetails(thrown);
	assert.match(details, /Request failed/);
	assert.match(details, /status=502/);
	assert.match(details, /BAD_GATEWAY/);
	assert.match(details, /connect refused/);
	assert.match(details, /ECONNREFUSED/);
});

test("runPromptWithErrorCapture captures stopReason=error (without throw), auto_retry_end failure, aborted, and never falls back to previous turn text", async () => {
	const oldAssistant: SessionMessageLike = {
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: "上一轮的旧回复绝对不能复读" }],
		provider: "openai-compat",
		model: "deepseek-v4.1-flash",
	};

	// 1. stopReason === "error" without throwing
	const errText = `429 {"error":{"message":"You exceeded your current quota, check billing details for key sk-proj-9999888877776666","type":"insufficient_quota"}}`;
	const s1 = new FakePiSession([oldAssistant], async (_prompt, emit, messages) => {
		const failedMsg: SessionMessageLike = {
			role: "assistant",
			stopReason: "error",
			errorMessage: errText,
			content: [],
			provider: "openai-compat",
			model: "deepseek-v4.1-flash",
		};
		messages.push({ role: "user", content: [{ type: "text", text: "hi" }] }, failedMsg);
		emit({ type: "message_end", message: failedMsg as never });
	});
	const o1 = await runPromptWithErrorCapture(s1, "hi");
	assert.equal(o1.status, "error");
	if (o1.status === "error") {
		assert.equal(o1.stopReason, "error");
		assert.equal(o1.rawError, errText);
		assert.equal(o1.modelTag, "openai-compat/deepseek-v4.1-flash");
	}

	// 2. auto_retry_end(success=false) even when failed attempt was omitted from session.messages
	const s2 = new FakePiSession([oldAssistant], async (_prompt, emit) => {
		emit({
			type: "auto_retry_end",
			success: false,
			attempt: 3,
			finalError: "503 Service Unavailable: upstream overloaded",
		});
	});
	const o2 = await runPromptWithErrorCapture(s2, "retry me");
	assert.equal(o2.status, "error");
	if (o2.status === "error") {
		assert.equal(o2.retryAttempts, 3);
		assert.equal(o2.rawError, "503 Service Unavailable: upstream overloaded");
	}

	// 3. stopReason === "aborted"
	const s3 = new FakePiSession([oldAssistant], async (_prompt, emit, messages) => {
		const abortedMsg: SessionMessageLike = {
			role: "assistant",
			stopReason: "aborted",
			content: [],
		};
		messages.push(abortedMsg);
		emit({ type: "message_end", message: abortedMsg as never });
	});
	const o3 = await runPromptWithErrorCapture(s3, "abort me");
	assert.equal(o3.status, "aborted");

	// 4. Empty current turn must NEVER echo oldAssistant from previous turn
	const s4 = new FakePiSession([oldAssistant], async (_prompt, emit, messages) => {
		const emptyMsg: SessionMessageLike = {
			role: "assistant",
			stopReason: "stop",
			content: [],
		};
		messages.push(emptyMsg);
		emit({ type: "message_end", message: emptyMsg as never });
	});
	const o4 = await runPromptWithErrorCapture(s4, "silent turn");
	assert.equal(o4.status, "ok");
	if (o4.status === "ok") {
		assert.equal(o4.text, "");
	}
});

test("SessionPool end-to-end: /render switching, image render + plain group history, fallback on error, and verbatim model error without advancing group cursor", async () => {
	await withTempDir("napicate-e2e-pool-", async (root) => {
		const sentText: Array<{ target: { type: string; userId: string; groupId?: string }; text: string }> = [];
		const sentRaw: Array<{ target: { type: string; userId: string; groupId?: string }; text: string }> = [];
		const sentImages: Array<{ target: { type: string; userId: string; groupId?: string }; buf: Buffer }> = [];

		const fakeOneBot = {
			ingestIncomingMedia: async () => ({ savedFiles: [], failedNotes: [] }),
			sendText: async (target: { type: string; userId: string; groupId?: string }, text: string) => {
				sentText.push({ target, text });
				return `bot_txt_${sentText.length}`;
			},
			sendRawText: async (target: { type: string; userId: string; groupId?: string }, text: string) => {
				sentRaw.push({ target, text });
				return `bot_raw_${sentRaw.length}`;
			},
			sendImage: async (target: { type: string; userId: string; groupId?: string }, buf: Buffer) => {
				sentImages.push({ target, buf });
				return `bot_img_${sentImages.length}`;
			},
			sendFile: async () => {},
			fetchRawMessage: async () => null,
			fetchRawForward: async () => null,
		} as unknown as OneBotServer;

		let nextBehavior: "short" | "markdown" | "sdk_error" | "throw_error" = "short";
		let failRender = false;
		const fakePng = Buffer.concat([PNG_MAGIC, Buffer.alloc(32)]);
		const fakeRenderer = {
			renderMarkdownToPngPages: async () => {
				if (failRender) throw new Error("Simulated Chrome crash");
				return { pages: [fakePng], pageCount: 1, blockedRequests: [] };
			},
			dispose: async () => {},
		} as unknown as ReplyRenderer;

		const pool = new SessionPool(makeTestConfig(root), fakeOneBot, {
			renderer: fakeRenderer,
			sessionFactory: async () =>
				new FakePiSession(
					[
						{
							role: "assistant",
							stopReason: "stop",
							content: [{ type: "text", text: "旧回合回答" }],
						},
					],
					async (_prompt, emit, messages) => {
						if (nextBehavior === "throw_error") {
							const e = Object.assign(
								new Error("Upstream bad gateway with key sk-ant-SECRETKEY1234567890"),
								{ status: 502, error: { detail: "gateway timeout raw payload" } },
							);
							throw e;
						}
						if (nextBehavior === "sdk_error") {
							const errMsg: SessionMessageLike = {
								role: "assistant",
								stopReason: "error",
								errorMessage:
									`HTTP 429 rate_limit_exceeded: ${"详细上游报错信息_".repeat(35)} Bearer secret_bearer_token_99999 onebotToken=super-secret-onebot-token-0123456789`,
								content: [],
								provider: "openai-compat",
								model: "deepseek-v4.1-flash",
							};
							messages.push(errMsg);
							emit({ type: "message_end", message: errMsg as never });
							return;
						}
						const replyText =
							nextBehavior === "markdown"
								? "### 分析结果\n\n| 项 | 值 |\n| --- | --- |\n| 渲染 | **成功** |"
								: "简单回复一下。";
						const okMsg: SessionMessageLike = {
							role: "assistant",
							stopReason: "stop",
							content: [{ type: "text", text: replyText }],
							provider: "openai-compat",
							model: "deepseek-v4.1-flash",
						};
						messages.push(okMsg);
						emit({ type: "message_end", message: okMsg as never });
					},
				) as unknown as AgentSession,
		});

		try {
			const gCA = resolveSceneRouting(root, { messageType: "group", userId: "A", groupId: "C" });

			// 1. Short reply in auto mode -> plain text
			nextBehavior = "short";
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m1", userId: "A", groupId: "C", rawText: "你好" }));
			assert.equal(sentText.length, 1);
			assert.equal(sentImages.length, 0);
			const cursorAfterM1 = await pool.groupHistory.getCursor(gCA.sessionDir);
			assert.ok(cursorAfterM1 > 0);

			// 2. Markdown table reply in auto mode -> rendered as image, while group-history records plain text summary!
			nextBehavior = "markdown";
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m2", userId: "A", groupId: "C", rawText: "列个表" }));
			assert.equal(sentImages.length, 1);
			const ctxBlock = await pool.groupHistory.buildContextBlock("C", { afterSeq: 0, maxMessages: 20, maxChars: 10000 });
			assert.match(ctxBlock.text, /【分析结果】/);
			assert.doesNotMatch(ctxBlock.text, /\[发送了图片\]/);

			// 3. /render text forces plain text even for Markdown table
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m3", userId: "A", groupId: "C", rawText: "/render text" }));
			const imgCountBefore = sentImages.length;
			const txtCountBefore = sentText.length;
			nextBehavior = "markdown";
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m4", userId: "A", groupId: "C", rawText: "再列个表" }));
			assert.equal(sentImages.length, imgCountBefore);
			assert.equal(sentText.length, txtCountBefore + 1);

			// 4. /render image forces image even for short reply (only for user A in group C, not user B!)
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m5", userId: "A", groupId: "C", rawText: "/render image" }));
			nextBehavior = "short";
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m6", userId: "A", groupId: "C", rawText: "短句转图" }));
			assert.equal(sentImages.length, imgCountBefore + 1);

			// User B in same group C is still on auto -> short reply stays plain text
			const txtBeforeB = sentText.length;
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m7", userId: "B", groupId: "C", rawText: "B发短句" }));
			assert.equal(sentText.length, txtBeforeB + 1);
			assert.equal(sentImages.length, imgCountBefore + 1);

			// 5. Render failure gracefully falls back to plain text without dropping reply
			failRender = true;
			const txtBeforeFallback = sentText.length;
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m8", userId: "A", groupId: "C", rawText: "降级测试" }));
			assert.equal(sentText.length, txtBeforeFallback + 1);
			assert.match(sentText[sentText.length - 1].text, /简单回复一下/);
			failRender = false;

			// 6. SDK stopReason === "error" (no throw): verbatim raw error, secrets redacted, cursor NOT advanced, history NOT polluted
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m9", userId: "A", groupId: "C", rawText: "/render auto" }));
			const cursorBeforeErr = await pool.groupHistory.getCursor(gCA.sessionDir);
			const statsBeforeErr = await pool.groupHistory.getGroupStats("C");
			nextBehavior = "sdk_error";
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m10", userId: "A", groupId: "C", rawText: "触发429" }));

			assert.equal(sentRaw.length, 1);
			const rawOut1 = sentRaw[0].text;
			assert.ok(rawOut1.startsWith("[模型调用报错 | openai-compat/deepseek-v4.1-flash | stopReason=error]\n\n"));
			assert.ok(rawOut1.length > 350, "Must not truncate error at 300 chars");
			assert.match(rawOut1, /HTTP 429 rate_limit_exceeded/);
			assert.doesNotMatch(rawOut1, /secret_bearer_token_99999/);
			assert.doesNotMatch(rawOut1, /super-secret-onebot-token-0123456789/);
			assert.doesNotMatch(rawOut1, /旧回合回答/);
			assert.equal(await pool.groupHistory.getCursor(gCA.sessionDir), cursorBeforeErr, "Cursor must NOT advance on SDK error");
			// Only user's incoming message m10 was recorded, NOT the error receipt!
			assert.equal((await pool.groupHistory.getGroupStats("C")).count, statsBeforeErr.count + 1);

			// 7. Thrown error from prompt(): verbatim raw error + status/body, secrets redacted, cursor NOT advanced
			nextBehavior = "throw_error";
			await pool.handleIncomingMessage(makeGroupMsg({ messageId: "m11", userId: "A", groupId: "C", rawText: "触发异常" }));
			assert.equal(sentRaw.length, 2);
			const rawOut2 = sentRaw[1].text;
			assert.match(rawOut2, /stopReason=exception/);
			assert.match(rawOut2, /status=502/);
			assert.match(rawOut2, /gateway timeout raw payload/);
			assert.doesNotMatch(rawOut2, /sk-ant-SECRETKEY1234567890/);
			assert.equal(await pool.groupHistory.getCursor(gCA.sessionDir), cursorBeforeErr, "Cursor must NOT advance on thrown error");
		} finally {
			await pool.shutdown();
		}
	});
});
