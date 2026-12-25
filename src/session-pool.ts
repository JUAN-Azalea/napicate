import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type AgentSession,
	createAgentSession,
	createBashToolDefinition,
	createEditToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { BridgeConfig, RenderMode } from "./config.js";
import { formatForQQ } from "./format-qq.js";
import { type GroupFileMeta, GroupHistoryStore, type GroupImageMeta } from "./group-history.js";
import {
	countForwardNodes,
	type ExtractedMediaCollector,
	hasEffectivePayload,
	type HydrationBudgets,
	type MessageHydrationProvider,
	renderForwardTree,
	renderQuotedTree,
	resolveForwardTree,
	resolveMessageTree,
	stripTriggerPrefix,
} from "./message-normalizer.js";
import {
	extractThrownErrorDetails,
	formatModelErrorForQQ,
	type PromptableSessionLike,
	runPromptWithErrorCapture,
} from "./model-error.js";
import type { ChatTarget, GroupUploadNotice, IncomingChatMessage, OneBotServer } from "./onebot-server.js";
import { createQQCustomTools, type QQGroupMediaTools } from "./qq-tools.js";
import { ReplyRenderer, shouldRenderAsImage } from "./reply-renderer.js";
import { createBwrapBashOperations } from "./sandbox/bwrap-bash.js";
import {
	createJailedEditOperations,
	createJailedLsOperations,
	createJailedReadOperations,
	createJailedWriteOperations,
	getDirectorySizeBytes,
} from "./sandbox/path-jail.js";
import { migrateLegacyPrivateWorkspace, resolveSceneRouting } from "./workspace-routing.js";

interface PrivateMediaRegistry {
	images: Map<string, GroupImageMeta>;
	files: Map<string, GroupFileMeta>;
}

interface ManagedSession {
	key: string;
	target: ChatTarget;
	/** Per-user root directory for aggregated quota: <workspacesRoot>/users/u_<userId> */
	userRoot: string;
	/** Isolated workspace directory mounted as /workspace */
	workspaceDir: string;
	sessionDir: string;
	quotaBytes: number;
	session?: AgentSession;
	renderModeOverride?: RenderMode;
	privateMediaRegistry: PrivateMediaRegistry;
	busy: boolean;
	lastUsedAt: number;
}

export interface SessionPoolOptions {
	renderer?: ReplyRenderer;
	sessionFactory?: (entry: ManagedSession, forceFreshSession: boolean) => Promise<AgentSession>;
}

interface PromptImageAttachment {
	type: "image";
	data: string;
	mimeType: string;
}

const SLASH_COMMANDS = new Set(["/ping", "/help", "/status", "/files", "/clean", "/new", "/abort", "/reload", "/render"]);
const MAX_INLINE_VISION_IMAGES = 4;
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PRIVATE_INDEXED_MEDIA = 200;
const EMPTY_TRIGGER_REPLY =
	"你只 @ 了我但没有发具体内容（文字、图片、文件、引用或合并转发记录）。请在 @ 我时附上想问或想处理的内容，或发 /help 查看指令。";

function formatRenderModeLabel(mode: RenderMode): string {
	switch (mode) {
		case "auto":
			return "auto（长文/表格/代码/公式自动转图）";
		case "always":
			return "image（强制渲染图片）";
		case "off":
			return "text（纯文本直发）";
	}
}

export class SessionPool {
	private sessions = new Map<string, ManagedSession>();
	private hourlyCounts = new Map<string, { windowStart: number; count: number }>();
	private modelRuntime: ModelRuntime | null = null;
	private cleanupTimer: NodeJS.Timeout;
	readonly groupHistory: GroupHistoryStore;
	readonly replyRenderer: ReplyRenderer;
	private readonly customSessionFactory?: SessionPoolOptions["sessionFactory"];

	constructor(
		private readonly config: BridgeConfig,
		private readonly onebot: OneBotServer,
		options?: SessionPoolOptions,
	) {
		this.groupHistory = new GroupHistoryStore({
			historyDir: path.join(config.workspacesRoot, "group-history"),
			persistMax: config.groupHistoryPersistMax,
			singleMsgMaxChars: config.groupHistorySingleMsgMaxChars,
		});
		this.replyRenderer =
			options?.renderer ??
			new ReplyRenderer({
				widthPx: config.renderWidthPx,
				pageMaxHeightPx: config.renderPageMaxHeightPx,
				deviceScaleFactor: config.renderDeviceScaleFactor,
				chromeExecutablePath: config.chromeExecutablePath,
			});
		this.customSessionFactory = options?.sessionFactory;
		this.cleanupTimer = setInterval(() => this.evictIdleSessions(), 60_000);
	}

	private async getModelRuntime(forceRefresh = false): Promise<ModelRuntime> {
		if (!this.modelRuntime || forceRefresh) {
			this.modelRuntime = await ModelRuntime.create({
				authPath: path.join(this.config.piAgentDir, "auth.json"),
				modelsPath: path.join(this.config.piAgentDir, "models.json"),
			});
		}
		return this.modelRuntime;
	}

	private getHydrationBudgets(): HydrationBudgets {
		return {
			replyMaxDepth: this.config.replyMaxDepth,
			forwardMaxNodes: this.config.forwardMaxNodes,
			forwardMaxChars: this.config.forwardMaxChars,
		};
	}

	private makeHydrationProvider(groupId?: string): MessageHydrationProvider {
		return {
			lookupLocalMessage: groupId ? (messageId) => this.groupHistory.findMessageById(groupId, messageId) : undefined,
			fetchMessageById: (messageId) => this.onebot.fetchRawMessage(messageId),
			fetchForwardById: (forwardId) => this.onebot.fetchRawForward(forwardId),
		};
	}

	private toGroupImageMeta(img: ExtractedMediaCollector["images"][number]): GroupImageMeta {
		return {
			refId: img.refId,
			messageId: img.messageId ?? "",
			index: img.index ?? 0,
			url: img.url,
			file: img.file,
			name: img.name,
		};
	}

	private toGroupFileMeta(f: ExtractedMediaCollector["files"][number]): GroupFileMeta {
		return {
			refId: f.refId,
			fileId: f.fileId,
			file: f.file,
			url: f.url,
			name: f.name || f.file || f.refId,
			size: f.size,
		};
	}

	private async registerCollectedMedia(entry: ManagedSession, collector: ExtractedMediaCollector): Promise<void> {
		if (collector.images.length === 0 && collector.files.length === 0) return;
		const images = collector.images.map((img) => this.toGroupImageMeta(img));
		const files = collector.files.map((f) => this.toGroupFileMeta(f));

		if (entry.target.type === "group" && entry.target.groupId) {
			await this.groupHistory.registerExtractedMedia(entry.target.groupId, { images, files });
			return;
		}

		for (const img of images) {
			entry.privateMediaRegistry.images.set(img.refId, img);
			if (entry.privateMediaRegistry.images.size > MAX_PRIVATE_INDEXED_MEDIA) {
				const oldest = entry.privateMediaRegistry.images.keys().next().value;
				if (oldest) entry.privateMediaRegistry.images.delete(oldest);
			}
		}
		for (const f of files) {
			entry.privateMediaRegistry.files.set(f.refId, f);
			if (entry.privateMediaRegistry.files.size > MAX_PRIVATE_INDEXED_MEDIA) {
				const oldest = entry.privateMediaRegistry.files.keys().next().value;
				if (oldest) entry.privateMediaRegistry.files.delete(oldest);
			}
		}
	}

	private shouldHandleMessage(msg: IncomingChatMessage): boolean {
		if (this.config.blockedUsers.includes(msg.userId)) return false;
		if (msg.groupId && this.config.blockedGroups.includes(msg.groupId)) return false;
		if (msg.messageType === "private") return true;
		if (this.config.groupTrigger === "always") return true;

		const cmd = msg.normalized.text.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
		return msg.mentionedBot || cmd === "/pi" || SLASH_COMMANDS.has(cmd);
	}

	private isAdmin(userId: string): boolean {
		return this.config.adminUsers.includes(userId);
	}

	private checkRateLimit(userId: string): boolean {
		if (this.isAdmin(userId)) return true;
		const now = Date.now();
		const entry = this.hourlyCounts.get(userId);
		if (!entry || now - entry.windowStart >= 3_600_000) {
			this.hourlyCounts.set(userId, { windowStart: now, count: 1 });
			return true;
		}
		if (entry.count >= this.config.rateLimitPerHour) {
			return false;
		}
		entry.count++;
		return true;
	}

	private async ensureEntry(msg: IncomingChatMessage): Promise<ManagedSession> {
		const routing = resolveSceneRouting(this.config.workspacesRoot, {
			messageType: msg.messageType,
			userId: msg.userId,
			groupId: msg.groupId,
		});
		const quotaMB = this.isAdmin(msg.userId) ? this.config.adminQuotaMB : this.config.defaultQuotaMB;
		const quotaBytes = quotaMB * 1024 * 1024;

		if (msg.messageType === "private") {
			await migrateLegacyPrivateWorkspace(routing.userRoot, routing.workspaceDir);
		}
		await fs.mkdir(path.join(routing.workspaceDir, "inbox"), { recursive: true });
		await fs.mkdir(routing.sessionDir, { recursive: true });

		let entry = this.sessions.get(routing.sessionKey);
		if (!entry) {
			entry = {
				key: routing.sessionKey,
				target: routing.target,
				userRoot: routing.userRoot,
				workspaceDir: routing.workspaceDir,
				sessionDir: routing.sessionDir,
				quotaBytes,
				privateMediaRegistry: { images: new Map(), files: new Map() },
				busy: false,
				lastUsedAt: Date.now(),
			};
			this.sessions.set(routing.sessionKey, entry);
		} else {
			entry.target = routing.target;
			entry.userRoot = routing.userRoot;
			entry.workspaceDir = routing.workspaceDir;
			entry.sessionDir = routing.sessionDir;
			entry.quotaBytes = quotaBytes;
			entry.lastUsedAt = Date.now();
		}
		return entry;
	}

	async handleGroupUpload(ev: GroupUploadNotice): Promise<void> {
		if (this.config.blockedGroups.includes(ev.groupId)) return;
		try {
			const rec = await this.groupHistory.recordGroupUpload(ev);
			const refId = rec.files?.[0]?.refId ?? "?";
			console.log(`[group_upload] recorded ${ev.name} (#${refId}) for group ${ev.groupId}`);
		} catch (err) {
			console.warn(`[group_upload] failed to record group ${ev.groupId} file ${ev.name}:`, (err as Error).message);
		}
	}

	private async sendTextAndRecord(entry: ManagedSession, text: string): Promise<void> {
		const messageId = await this.onebot.sendText(entry.target, text);
		if (entry.target.type === "group" && entry.target.groupId) {
			await this.groupHistory.recordBotReply(entry.target.groupId, formatForQQ(text), {
				forSessionKey: entry.key,
				messageId,
			});
		}
	}

	private getEffectiveRenderMode(entry: ManagedSession): RenderMode {
		return entry.renderModeOverride ?? this.config.renderMode;
	}

	private async deliverAssistantReply(entry: ManagedSession, rawReply: string): Promise<void> {
		const trimmed = rawReply.trim();
		if (!trimmed) {
			await this.sendTextAndRecord(entry, "（已处理完成，无额外文本回复）");
			return;
		}

		const decision = shouldRenderAsImage(trimmed, {
			mode: this.getEffectiveRenderMode(entry),
			minChars: this.config.renderMinChars,
			minLines: this.config.renderMinLines,
		});
		if (!decision.shouldRender) {
			await this.sendTextAndRecord(entry, trimmed);
			return;
		}

		try {
			const rendered = await this.replyRenderer.renderMarkdownToPngPages(trimmed);
			if (rendered.pages.length === 0) {
				throw new Error("Renderer produced 0 pages");
			}
			let lastMessageId: string | undefined;
			for (let i = 0; i < rendered.pages.length; i++) {
				const mid = await this.onebot.sendImage(entry.target, rendered.pages[i]);
				if (mid) lastMessageId = mid;
				if (i < rendered.pages.length - 1) {
					await new Promise((r) => setTimeout(r, 300));
				}
			}
			if (entry.target.type === "group" && entry.target.groupId) {
				await this.groupHistory.recordBotReply(entry.target.groupId, formatForQQ(trimmed), {
					forSessionKey: entry.key,
					messageId: lastMessageId,
				});
			}
		} catch (err) {
			console.warn(
				`[reply-renderer] render failed for ${entry.key} (reason=${decision.reason}), falling back to text:`,
				err,
			);
			await this.sendTextAndRecord(entry, trimmed);
		}
	}

	private buildSystemPrompt(entry: ManagedSession): string {
		const quotaMb = (entry.quotaBytes / (1024 * 1024)).toFixed(0);
		const isGroup = entry.target.type === "group";
		return [
			"你是运行在服务器上的 QQ AI 助手。",
			"",
			"【输出格式要求】",
			"1. 普通闲聊与简单问答保持 1~4 句话以内的干净纯文本，先给结论、少废话、不套模板、不自我重复。",
			"2. 当撰写长文、深度分析、对比表格、代码块或数学公式推导时，请正常使用标准 Markdown（标题、列表、表格、```lang 围栏代码块）与 LaTeX 数学公式（行内 $...$ 或块级 $$...$$），系统会自动将其渲染成高清护眼卡片图片发出。",
			"3. 不要向用户汇报你内部调用了什么工具、脚本或工作区路径，直接给最终结果。",
			"",
			"【工作区与图片/文件/转发能力】",
			`1. 每个（场景, 用户）拥有彼此完全隔离的独立 /workspace 工作区（该用户跨私聊与各群汇总配额 ${quotaMb} MB），你在其中拥有完整的读写、编辑、运行 bash / Python 的能力（bash 内默认断网；查公网请用 web_fetch）。`,
			"2. 当前消息直接附带或显式引用的图片已直接送入本次输入，你可以直接看图回答，完全不需要写 OCR/像素解析脚本；这些图片和文件也已保存到 /workspace/inbox/，需要裁剪/编辑/提取时可直接操作。",
			...(isGroup
				? [
						"3. 群聊天记录里出现的历史图片（如 [图片 #msg_xxx]）、群文件（如 [#file_xxx]）和合并转发（如 [合并转发 #fwd_xxx]）不会自动预下载/展开。只有当用户明确要求查看/分析某张图片、处理某个群文件或阅读某份历史聊天记录时，才分别调用 inspect_image / fetch_group_file / read_forward 按需拉取。",
						"4. 合并转发记录内出现的图片/文件（如 #fwd_xxx_img_1、#fwd_xxx_file_1）同样可通过 inspect_image / fetch_group_file 按需读取。",
					]
				: [
						"3. 合并转发记录内出现的图片/文件（如 #fwd_xxx_img_1、#fwd_xxx_file_1）不会自动下载，仅在用户需要查看时调用 inspect_image / fetch_group_file 按需拉取。",
					]),
			`${isGroup ? "5" : "4"}. 读取或处理文档时，bash 内可直接使用 pdftotext、pdfinfo、unzip 以及 Python3（已安装 PIL、pypdf、docx、openpyxl、pandas、matplotlib）。`,
			`${isGroup ? "6" : "5"}. 需要把生成的图片或结果文件发回 QQ 时，调用 send_image 或 send_file 工具。`,
			this.config.systemPromptExtra.trim(),
		]
			.filter(Boolean)
			.join("\n");
	}

	private buildMediaToolsConfig(entry: ManagedSession): QQGroupMediaTools {
		const groupId = entry.target.type === "group" ? entry.target.groupId : undefined;
		if (groupId) {
			return {
				groupId,
				quotaRoot: entry.userRoot,
				quotaBytes: entry.quotaBytes,
				maxInlineImageBytes: MAX_INLINE_IMAGE_BYTES,
				findImage: (refId) => this.groupHistory.findImage(groupId, refId),
				findFile: (refId) => this.groupHistory.findFile(groupId, refId),
				fetchImageBuffer: (meta, maxBytes) =>
					this.onebot.fetchImageBuffer(meta, maxBytes, {
						messageId: meta.messageId || undefined,
						imageIndex: meta.index,
						expectedGroupId: groupId,
					}),
				fetchFileBuffer: (meta, maxBytes) =>
					this.onebot.fetchFileBuffer(meta, { messageType: "group", groupId }, maxBytes),
				readForward: async (refId) => {
					const meta = await this.groupHistory.findForward(groupId, refId);
					if (!meta) {
						throw new Error(`未在当前群历史记录中找到合并转发引用 ${refId}，无法读取`);
					}
					const collector: ExtractedMediaCollector = { images: [], files: [] };
					const budgets = this.getHydrationBudgets();
					const resolved = await resolveForwardTree(
						{
							refId: meta.refId,
							forwardId: meta.forwardId,
							inlineNodes: meta.inlineNodes,
						},
						this.makeHydrationProvider(groupId),
						budgets,
						{ refPrefix: meta.refId, collector },
					);
					await this.registerCollectedMedia(entry, collector);
					const rendered = renderForwardTree(resolved, budgets.forwardMaxChars);
					return {
						text: rendered.text,
						nodeCount: countForwardNodes(resolved),
						truncated: rendered.truncated,
					};
				},
			};
		}

		// Private chat: support inspect_image & fetch_group_file for media indexed from private forwards
		return {
			groupId: "",
			quotaRoot: entry.userRoot,
			quotaBytes: entry.quotaBytes,
			maxInlineImageBytes: MAX_INLINE_IMAGE_BYTES,
			findImage: async (refId) => entry.privateMediaRegistry.images.get(refId.trim().replace(/^#/, "")) ?? null,
			findFile: async (refId) => entry.privateMediaRegistry.files.get(refId.trim().replace(/^#/, "")) ?? null,
			fetchImageBuffer: (meta, maxBytes) =>
				this.onebot.fetchImageBuffer(meta, maxBytes, {
					messageId: meta.messageId || undefined,
					imageIndex: meta.index,
				}),
			fetchFileBuffer: (meta, maxBytes) =>
				this.onebot.fetchFileBuffer(meta, { messageType: "private" }, maxBytes),
		};
	}

	private async createPiSession(entry: ManagedSession, forceFreshSession = false): Promise<AgentSession> {
		if (this.customSessionFactory) {
			return this.customSessionFactory(entry, forceFreshSession);
		}
		const modelRuntime = await this.getModelRuntime();
		const available = await modelRuntime.getAvailable();
		if (available.length === 0) {
			throw new Error("NO_MODEL_CONFIGURED");
		}

		const settingsManager = SettingsManager.create(this.config.piAgentDir, this.config.piAgentDir);
		const sessionManager = forceFreshSession
			? SessionManager.create(entry.workspaceDir, entry.sessionDir)
			: SessionManager.continueRecent(entry.workspaceDir, entry.sessionDir);

		// Security: disable workspace extension/skill/context loading so untrusted files inside
		// a user's workspace cannot load code into the host bridge process.
		const resourceLoader = new DefaultResourceLoader({
			cwd: entry.workspaceDir,
			agentDir: this.config.piAgentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			systemPrompt: this.buildSystemPrompt(entry),
		});
		await resourceLoader.reload();

		const groupId = entry.target.type === "group" ? entry.target.groupId : undefined;
		const mediaToolsConfig = this.buildMediaToolsConfig(entry);

		const customTools = [
			createReadToolDefinition(entry.workspaceDir, {
				operations: createJailedReadOperations(entry.workspaceDir),
			}),
			createWriteToolDefinition(entry.workspaceDir, {
				operations: createJailedWriteOperations(entry.workspaceDir, entry.quotaBytes, entry.userRoot),
			}),
			createEditToolDefinition(entry.workspaceDir, {
				operations: createJailedEditOperations(entry.workspaceDir, entry.quotaBytes, entry.userRoot),
			}),
			createLsToolDefinition(entry.workspaceDir, {
				operations: createJailedLsOperations(entry.workspaceDir),
			}),
			createBashToolDefinition(entry.workspaceDir, {
				operations: createBwrapBashOperations(entry.workspaceDir, {
					quotaBytes: entry.quotaBytes,
					quotaRoot: entry.userRoot,
					defaultTimeoutSec: this.config.bashTimeoutSec,
					maxTimeoutSec: this.config.bashMaxTimeoutSec,
				}),
				exposeSessionEnvironment: false,
			}),
			...createQQCustomTools(
				entry.workspaceDir,
				this.config.maxUploadMB,
				{
					sendImage: async (buf, caption) => {
						const messageId = await this.onebot.sendImage(entry.target, buf, caption);
						if (groupId) {
							const note = caption?.trim() ? `[发送了图片] ${formatForQQ(caption)}` : "[发送了图片]";
							await this.groupHistory.recordBotReply(groupId, note, { forSessionKey: entry.key, messageId });
						}
					},
					sendFile: async (buf, fileName) => {
						await this.onebot.sendFile(entry.target, buf, fileName);
						if (groupId) {
							await this.groupHistory.recordBotReply(groupId, `[发送了文件: ${fileName}]`, {
								forSessionKey: entry.key,
							});
						}
					},
				},
				mediaToolsConfig,
			),
		] as unknown as ToolDefinition[];

		const { session } = await createAgentSession({
			cwd: entry.workspaceDir,
			agentDir: this.config.piAgentDir,
			modelRuntime,
			settingsManager,
			sessionManager,
			resourceLoader,
			noTools: "builtin",
			customTools,
		});

		return session;
	}

	private async listWorkspaceFiles(dir: string, prefix = "", depth = 0, out: string[] = []): Promise<string[]> {
		if (depth > 2 || out.length >= 40) return out;
		const items = await fs.readdir(dir, { withFileTypes: true });
		for (const item of items) {
			if (out.length >= 40) break;
			if (item.isSymbolicLink()) continue;
			const rel = prefix ? `${prefix}/${item.name}` : item.name;
			if (item.isDirectory()) {
				out.push(`${rel}/`);
				await this.listWorkspaceFiles(path.join(dir, item.name), rel, depth + 1, out);
			} else if (item.isFile()) {
				const st = await fs.lstat(path.join(dir, item.name));
				const kb = Math.max(1, Math.round(st.size / 1024));
				out.push(`${rel} (${kb} KB)`);
			}
		}
		return out;
	}

	private async handleSlashCommand(cmdLine: string, entry: ManagedSession): Promise<boolean> {
		const cmd = cmdLine.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
		if (!SLASH_COMMANDS.has(cmd)) return false;

		if (cmd === "/ping") {
			await this.sendTextAndRecord(entry, "pong（napicate 在线，工作区已就绪）");
			return true;
		}
		if (cmd === "/help") {
			await this.sendTextAndRecord(
				entry,
				[
					"可用指令（仅作用于当前场景与你的独立上下文）：",
					"/ping - 检查桥接连通性",
					"/status - 查看当前工作区占用、总配额、渲染模式与模型状态",
					"/render auto | text | image - 切换当前会话的回复渲染模式（自动/纯文本/图片）",
					"/files - 列出当前工作区文件",
					"/clean - 清空当前工作区文件（保留对话记录）",
					"/new - 开启全新对话上下文",
					"/abort - 中断当前正在执行的任务",
					"/reload - 重新加载 Pi 的 API/模型配置",
					"直接发消息、图片、文件、引用或合并转发聊天记录即可交互。",
				].join("\n"),
			);
			return true;
		}
		if (cmd === "/render") {
			const arg = cmdLine.trim().split(/\s+/)[1]?.toLowerCase();
			if (!arg) {
				const eff = this.getEffectiveRenderMode(entry);
				const source = entry.renderModeOverride ? `当前会话覆盖，全局默认 ${this.config.renderMode}` : "全局默认";
				await this.sendTextAndRecord(
					entry,
					`当前渲染模式：${formatRenderModeLabel(eff)}（${source}）\n用法：/render auto | text | image`,
				);
				return true;
			}
			if (arg === "auto") {
				entry.renderModeOverride = "auto";
				await this.sendTextAndRecord(entry, `已切换当前会话渲染模式为：${formatRenderModeLabel("auto")}`);
				return true;
			}
			if (arg === "text" || arg === "off") {
				entry.renderModeOverride = "off";
				await this.sendTextAndRecord(entry, `已切换当前会话渲染模式为：${formatRenderModeLabel("off")}`);
				return true;
			}
			if (arg === "image" || arg === "always") {
				entry.renderModeOverride = "always";
				await this.sendTextAndRecord(entry, `已切换当前会话渲染模式为：${formatRenderModeLabel("always")}`);
				return true;
			}
			await this.sendTextAndRecord(entry, "无效参数。用法：/render auto | text | image");
			return true;
		}
		if (cmd === "/status") {
			const wsUsed = await getDirectorySizeBytes(entry.workspaceDir);
			const userUsed = await getDirectorySizeBytes(entry.userRoot);
			const wsUsedMb = (wsUsed / (1024 * 1024)).toFixed(2);
			const userUsedMb = (userUsed / (1024 * 1024)).toFixed(2);
			const quotaMb = (entry.quotaBytes / (1024 * 1024)).toFixed(0);
			const rt = await this.getModelRuntime();
			const avail = await rt.getAvailable();
			const modelStr = entry.session?.model
				? `${entry.session.model.provider}/${entry.session.model.id}`
				: avail.length > 0
					? `就绪 (${avail.length} 个可用模型，默认 ${avail[0].provider}/${avail[0].id})`
					: "未配置 API（请管理员配置 Pi Agent 目录下的 models.json / auth.json）";
			const effRender = this.getEffectiveRenderMode(entry);
			const renderDesc = entry.renderModeOverride
				? `${formatRenderModeLabel(effRender)}（当前会话覆盖，全局默认 ${this.config.renderMode}）`
				: `${formatRenderModeLabel(effRender)}（全局默认）`;
			const lines = [
				`上下文：${entry.key}`,
				`当前工作区：${wsUsedMb} MB`,
				`用户总占用：${userUsedMb} MB / ${quotaMb} MB`,
				`当前状态：${entry.busy ? "执行中" : "空闲"}`,
				`渲染模式：${renderDesc}`,
				`模型状态：${modelStr}`,
			];
			if (entry.target.type === "group" && entry.target.groupId) {
				const stats = await this.groupHistory.getGroupStats(entry.target.groupId);
				const cursor = await this.groupHistory.getCursor(entry.sessionDir);
				lines.push(`群监听流：${stats.count} 条（游标 ${cursor} / 最新 ${stats.latestSeq}）`);
			}
			await this.sendTextAndRecord(entry, lines.join("\n"));
			return true;
		}
		if (cmd === "/files") {
			const files = await this.listWorkspaceFiles(entry.workspaceDir);
			const wsUsed = await getDirectorySizeBytes(entry.workspaceDir);
			const userUsed = await getDirectorySizeBytes(entry.userRoot);
			const wsUsedMb = (wsUsed / (1024 * 1024)).toFixed(2);
			const userUsedMb = (userUsed / (1024 * 1024)).toFixed(2);
			const quotaMb = (entry.quotaBytes / (1024 * 1024)).toFixed(0);
			const body = files.length > 0 ? files.join("\n") : "（工作区为空）";
			await this.sendTextAndRecord(
				entry,
				`当前工作区文件（${wsUsedMb} MB，用户总计 ${userUsedMb} / ${quotaMb} MB）：\n${body}`,
			);
			return true;
		}
		if (cmd === "/clean") {
			if (entry.busy) {
				await this.sendTextAndRecord(entry, "任务执行中，请先发 /abort 再清理工作区。");
				return true;
			}
			const items = await fs.readdir(entry.workspaceDir);
			for (const name of items) {
				await fs.rm(path.join(entry.workspaceDir, name), { recursive: true, force: true });
			}
			await fs.mkdir(path.join(entry.workspaceDir, "inbox"), { recursive: true });
			await this.sendTextAndRecord(entry, "已清空当前场景的工作区文件（其他场景与会话上下文均不受影响）。");
			return true;
		}
		if (cmd === "/new") {
			if (entry.busy && entry.session) {
				await entry.session.abort();
			}
			entry.session?.dispose();
			entry.session = undefined;
			entry.privateMediaRegistry.images.clear();
			entry.privateMediaRegistry.files.clear();
			if (entry.target.type === "group") {
				await this.groupHistory.resetCursor(entry.sessionDir);
			}
			try {
				entry.session = await this.createPiSession(entry, true);
				await this.sendTextAndRecord(entry, "已在当前上下文开启新对话。");
			} catch (err) {
				if ((err as Error).message === "NO_MODEL_CONFIGURED") {
					await this.sendTextAndRecord(entry, "会话状态已重置，但尚未配置 Pi API（请管理员配置 Pi Agent 目录下的 models.json / auth.json）。");
				} else {
					throw err;
				}
			}
			return true;
		}
		if (cmd === "/abort") {
			if (entry.busy && entry.session) {
				await entry.session.abort();
				await this.sendTextAndRecord(entry, "已发送中断信号。");
			} else {
				await this.sendTextAndRecord(entry, "当前没有正在运行的任务。");
			}
			return true;
		}
		if (cmd === "/reload") {
			const rt = await this.getModelRuntime(true);
			const avail = await rt.getAvailable();
			entry.session?.dispose();
			entry.session = undefined;
			await this.sendTextAndRecord(
				entry,
				`已重载 Pi 配置，当前可用模型数：${avail.length}${avail[0] ? `（默认 ${avail[0].provider}/${avail[0].id}）` : ""}`,
			);
			return true;
		}
		return false;
	}

	async handleIncomingMessage(msg: IncomingChatMessage): Promise<void> {
		if (msg.groupId && this.config.blockedGroups.includes(msg.groupId)) return;

		let recordedSeq: number | undefined;
		if (msg.messageType === "group" && msg.groupId) {
			const rec = await this.groupHistory.recordGroupMessage(msg);
			recordedSeq = rec.seq;
		}

		if (!this.shouldHandleMessage(msg)) return;

		const effectiveText = stripTriggerPrefix(msg.normalized.text);

		// Slash commands bypass payload/rate-limit checks and act strictly on current context
		if (effectiveText) {
			const cmd = effectiveText.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
			if (SLASH_COMMANDS.has(cmd)) {
				const entry = await this.ensureEntry(msg);
				await this.handleSlashCommand(effectiveText, entry);
				return;
			}
		}

		// Authoritative empty-trigger check (after stripping invisible/zero-width characters)
		if (!hasEffectivePayload(msg.normalized, effectiveText)) {
			if (msg.messageType === "group" && msg.groupId) {
				const messageId = await this.onebot.sendText(
					{ type: "group", userId: msg.userId, groupId: msg.groupId },
					EMPTY_TRIGGER_REPLY,
				);
				await this.groupHistory.recordBotReply(msg.groupId, EMPTY_TRIGGER_REPLY, {
					forSessionKey: `group_${msg.groupId}_u_${msg.userId}`,
					messageId,
				});
			}
			return;
		}

		const entry = await this.ensureEntry(msg);

		if (entry.busy) {
			await this.sendTextAndRecord(entry, "上一条任务还在跑，请稍等（或发 /abort 中断）。");
			return;
		}

		if (!this.checkRateLimit(msg.userId)) {
			await this.sendTextAndRecord(entry, `触发每小时调用上限（${this.config.rateLimitPerHour} 次），请稍后再试。`);
			return;
		}

		entry.busy = true;
		try {
			const budgets = this.getHydrationBudgets();
			const collector: ExtractedMediaCollector = { images: [], files: [] };
			const refPrefixBase = recordedSeq !== undefined ? `fwd_${recordedSeq}` : `fwd_${msg.messageId}`;
			await resolveMessageTree(msg.normalized, this.makeHydrationProvider(msg.groupId), budgets, {
				selfId: msg.selfId,
				collector,
				refPrefixBase,
			});
			await this.registerCollectedMedia(entry, collector);

			const { savedFiles, failedNotes } = await this.onebot.ingestIncomingMedia(
				msg,
				entry.workspaceDir,
				entry.quotaBytes,
				this.config.maxUploadMB,
				entry.userRoot,
			);

			if (!entry.session) {
				entry.session = await this.createPiSession(entry, false);
			}

			const promptImages: PromptImageAttachment[] = [];
			for (const item of savedFiles) {
				if (item.kind !== "image" || !item.mimeType) continue;
				if (promptImages.length >= MAX_INLINE_VISION_IMAGES) break;
				if (item.bytes > MAX_INLINE_IMAGE_BYTES) continue;
				try {
					const buf = await fs.readFile(item.hostPath);
					promptImages.push({
						type: "image",
						data: buf.toString("base64"),
						mimeType: item.mimeType,
					});
				} catch {
					// file remains accessible in inbox/
				}
			}

			const parts: string[] = [];
			if (msg.messageType === "group" && msg.groupId) {
				const lastSyncedSeq = await this.groupHistory.getCursor(entry.sessionDir);
				const ctxBlock = await this.groupHistory.buildContextBlock(msg.groupId, {
					afterSeq: lastSyncedSeq,
					beforeSeq: recordedSeq,
					excludeSessionKey: lastSyncedSeq > 0 ? entry.key : undefined,
					maxMessages: this.config.groupContextMaxMessages,
					maxChars: this.config.groupContextMaxChars,
				});
				if (ctxBlock.text) {
					parts.push(ctxBlock.text);
				}
				parts.push(`[当前触发消息 - 群成员 ${msg.senderName} (${msg.userId})]`);
			}

			const quotedRendered = renderQuotedTree(msg.normalized, budgets.forwardMaxChars);
			if (quotedRendered) {
				parts.push(quotedRendered);
			}

			if (msg.normalized.resolvedForwards && msg.normalized.resolvedForwards.length > 0) {
				for (const fwd of msg.normalized.resolvedForwards) {
					parts.push(renderForwardTree(fwd, budgets.forwardMaxChars).text);
				}
			}

			if (effectiveText) {
				parts.push(effectiveText);
			}
			if (savedFiles.length > 0) {
				const fileLines = savedFiles.map((f) => {
					const tag = `${f.fromQuote ? "引用中的" : ""}${f.kind === "image" ? "图片" : "文件"}`;
					return `- [${tag}] /workspace/${f.relPath} (${Math.max(1, Math.round(f.bytes / 1024))} KB)`;
				});
				parts.push(`\n[已保存到工作区的附件：\n${fileLines.join("\n")}\n]`);
			}
			if (failedNotes.length > 0) {
				parts.push(`\n[附件获取异常提示：\n${failedNotes.map((n) => `- ${n}`).join("\n")}\n]`);
			}

			const promptText = parts.join("\n");
			const outcome = await runPromptWithErrorCapture(
				entry.session as unknown as PromptableSessionLike,
				promptText,
				promptImages.length > 0 ? { images: promptImages } : undefined,
			);

			if (outcome.status === "error") {
				// Do NOT advance group cursor and do NOT pollute groupHistory with error receipts
				const errorMessage = formatModelErrorForQQ(outcome, {
					extraSecrets: [this.config.onebotToken],
				});
				console.error(`[session:${entry.key}] model error (${outcome.modelTag}, ${outcome.stopReason}):`, errorMessage);
				await this.onebot.sendRawText(entry.target, errorMessage);
				return;
			}

			if (outcome.status === "aborted") {
				await this.onebot.sendText(entry.target, "本次任务已中断（stopReason=aborted）。");
				return;
			}

			if (msg.messageType === "group" && recordedSeq !== undefined) {
				await this.groupHistory.setCursor(entry.sessionDir, recordedSeq);
			}

			await this.deliverAssistantReply(entry, outcome.text);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (message === "NO_MODEL_CONFIGURED") {
				await this.sendTextAndRecord(
					entry,
					"还没有给 Pi 配置大模型 API。\n请管理员配置 Pi Agent 目录下的 models.json / auth.json。\n配完后在 QQ 发 /reload 即可立刻开聊。",
				);
			} else {
				const modelTag = entry.session?.model
					? `${entry.session.model.provider}/${entry.session.model.id}`
					: "unknown/unknown";
				const formatted = formatModelErrorForQQ(
					{
						status: "error",
						stopReason: "exception",
						modelTag,
						rawError: extractThrownErrorDetails(err),
					},
					{ extraSecrets: [this.config.onebotToken] },
				);
				console.error(`[session:${entry.key}] error:`, formatted);
				await this.onebot.sendRawText(entry.target, formatted);
			}
		} finally {
			entry.busy = false;
			entry.lastUsedAt = Date.now();
		}
	}

	private evictIdleSessions(): void {
		const cutoff = Date.now() - this.config.sessionIdleMinutes * 60_000;
		for (const [key, entry] of this.sessions.entries()) {
			if (!entry.busy && entry.session && entry.lastUsedAt < cutoff) {
				entry.session.dispose();
				entry.session = undefined;
				this.sessions.delete(key);
			}
		}
	}

	disposeAll(): void {
		clearInterval(this.cleanupTimer);
		for (const entry of this.sessions.values()) {
			entry.session?.dispose();
		}
		this.sessions.clear();
		void this.replyRenderer.dispose();
	}

	async shutdown(): Promise<void> {
		clearInterval(this.cleanupTimer);
		for (const entry of this.sessions.values()) {
			entry.session?.dispose();
		}
		this.sessions.clear();
		await this.replyRenderer.dispose();
	}
}
