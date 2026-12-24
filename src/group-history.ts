import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { cleanVisibleText, type LocalMessageSnapshot, summarizeMessageExcerpt } from "./message-normalizer.js";
import type { GroupUploadNotice, IncomingChatMessage } from "./onebot-server.js";

export interface GroupImageMeta {
	refId: string;
	messageId: string;
	index: number;
	url?: string;
	file?: string;
	name?: string;
}

export interface GroupFileMeta {
	refId: string;
	fileId?: string;
	file?: string;
	url?: string;
	name: string;
	size?: number;
	uploaderId?: string;
	uploaderName?: string;
}

export interface GroupForwardMeta {
	refId: string;
	forwardId: string;
	messageId?: string;
	inlineNodes?: unknown[];
}

export interface GroupHistoryEntry {
	seq: number;
	timestamp: number;
	kind: "message" | "bot_reply" | "group_upload";
	messageId?: string;
	senderId: string;
	senderName: string;
	replyToMessageId?: string;
	forSessionKey?: string;
	text: string;
	images?: GroupImageMeta[];
	files?: GroupFileMeta[];
	forwards?: GroupForwardMeta[];
}

export interface GroupHistoryOptions {
	historyDir: string;
	persistMax: number;
	singleMsgMaxChars: number;
}

interface PersistedGroupState {
	groupId: string;
	nextSeq: number;
	entries: GroupHistoryEntry[];
	indexedImages?: GroupImageMeta[];
	indexedFiles?: GroupFileMeta[];
}

interface CursorFile {
	lastSyncedSeq: number;
	updatedAt: number;
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_INDEXED_MEDIA = 300;

function assertGroupId(groupId: string): string {
	if (!groupId || !SAFE_ID_RE.test(groupId)) {
		throw new Error(`Invalid groupId: ${groupId}`);
	}
	return groupId;
}

function truncateText(text: string, maxChars: number): string {
	const cleaned = cleanVisibleText(text);
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars)}…(已截断)`;
}

function formatTimeHHMM(ts: number): string {
	const d = new Date(ts);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}

function formatSizeShort(bytes?: number): string {
	if (!bytes || bytes <= 0) return "";
	if (bytes < 1024) return ` ${bytes}B`;
	if (bytes < 1024 * 1024) return ` ${Math.max(1, Math.round(bytes / 1024))}KB`;
	return ` ${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
	const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	await fs.writeFile(tmpPath, JSON.stringify(data), "utf8");
	await fs.rename(tmpPath, filePath);
}

export interface FormatEntryOptions {
	byMessageId?: Map<string, GroupHistoryEntry>;
	showMsgId?: boolean;
}

export function formatEntry(entry: GroupHistoryEntry, opts?: FormatEntryOptions): string {
	const timeStr = `[${formatTimeHHMM(entry.timestamp)}]`;
	const msgIdSuffix = opts?.showMsgId && entry.messageId ? ` (#msg_${entry.messageId})` : "";

	if (entry.kind === "group_upload") {
		const f = entry.files?.[0];
		const fname = f?.name ?? "未知文件";
		const sizeStr = formatSizeShort(f?.size);
		const refTag = f?.refId ? ` #${f.refId}` : "";
		return `${timeStr} [${entry.senderName}(${entry.senderId}) 上传了群文件: ${fname}${sizeStr}${refTag}]${msgIdSuffix}`;
	}

	if (entry.kind === "bot_reply") {
		const singleLine = entry.text.replace(/\n+/g, " ");
		return `${timeStr} AI助手${msgIdSuffix}: ${singleLine}`;
	}

	let replyTag = "";
	if (entry.replyToMessageId) {
		const target = opts?.byMessageId?.get(entry.replyToMessageId);
		if (target) {
			const excerpt = summarizeMessageExcerpt(target, 40);
			replyTag = ` [回复 ${target.senderName}: "${excerpt}" (#msg_${entry.replyToMessageId})]`;
		} else {
			replyTag = ` [回复 #msg_${entry.replyToMessageId}（较早消息未在本地记录）]`;
		}
	}

	const pieces: string[] = [];
	if (entry.text) {
		pieces.push(entry.text.replace(/\n+/g, " "));
	}
	if (entry.forwards && entry.forwards.length > 0) {
		for (const fwd of entry.forwards) {
			pieces.push(`[合并转发 #${fwd.refId}]`);
		}
	}
	if (entry.images && entry.images.length > 0) {
		for (const img of entry.images) {
			pieces.push(`[图片 #${img.refId}]`);
		}
	}
	if (entry.files && entry.files.length > 0) {
		for (const f of entry.files) {
			pieces.push(`[文件: ${f.name}${formatSizeShort(f.size)} #${f.refId}]`);
		}
	}
	const body = pieces.join(" ").trim() || "[空消息]";
	return `${timeStr} ${entry.senderName}(${entry.senderId})${msgIdSuffix}${replyTag}: ${body}`;
}

export class GroupHistoryStore {
	private cache = new Map<string, PersistedGroupState>();
	private writeChains = new Map<string, Promise<void>>();
	private senderNames = new Map<string, Map<string, string>>();

	constructor(private readonly opts: GroupHistoryOptions) {}

	private getGroupFilePath(groupId: string): string {
		const safeId = assertGroupId(groupId);
		return path.join(this.opts.historyDir, `g_${safeId}.json`);
	}

	private async loadState(groupId: string): Promise<PersistedGroupState> {
		const safeId = assertGroupId(groupId);
		const cached = this.cache.get(safeId);
		if (cached) return cached;

		const filePath = this.getGroupFilePath(safeId);
		let state: PersistedGroupState;
		try {
			const raw = await fs.readFile(filePath, "utf8");
			const parsed = JSON.parse(raw) as Partial<PersistedGroupState>;
			const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
			const maxEntrySeq = entries.reduce((acc, e) => (typeof e?.seq === "number" && e.seq > acc ? e.seq : acc), 0);
			const nextSeq = typeof parsed.nextSeq === "number" && parsed.nextSeq > maxEntrySeq ? parsed.nextSeq : maxEntrySeq + 1;
			state = {
				groupId: safeId,
				nextSeq,
				entries,
				indexedImages: Array.isArray(parsed.indexedImages) ? parsed.indexedImages : [],
				indexedFiles: Array.isArray(parsed.indexedFiles) ? parsed.indexedFiles : [],
			};
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				state = { groupId: safeId, nextSeq: 1, entries: [], indexedImages: [], indexedFiles: [] };
			} else {
				console.warn(`[group-history] failed to read ${filePath}, starting fresh:`, (err as Error).message);
				state = { groupId: safeId, nextSeq: 1, entries: [], indexedImages: [], indexedFiles: [] };
			}
		}

		// Warm in-memory senderName map from persisted entries
		const nameMap = this.senderNames.get(safeId) ?? new Map<string, string>();
		for (const e of state.entries) {
			if (e.kind === "message" && e.senderId && e.senderName) {
				nameMap.set(e.senderId, e.senderName);
			}
		}
		this.senderNames.set(safeId, nameMap);
		this.cache.set(safeId, state);
		return state;
	}

	private runSerialized<T>(groupId: string, task: () => Promise<T>): Promise<T> {
		const safeId = assertGroupId(groupId);
		const prev = this.writeChains.get(safeId) ?? Promise.resolve();
		const next = prev.then(task, task);
		this.writeChains.set(
			safeId,
			next.then(
				() => undefined,
				() => undefined,
			),
		);
		return next;
	}

	private async persistState(state: PersistedGroupState): Promise<void> {
		await fs.mkdir(this.opts.historyDir, { recursive: true, mode: 0o700 });
		if (state.entries.length > this.opts.persistMax) {
			state.entries = state.entries.slice(-this.opts.persistMax);
		}
		if (state.indexedImages && state.indexedImages.length > MAX_INDEXED_MEDIA) {
			state.indexedImages = state.indexedImages.slice(-MAX_INDEXED_MEDIA);
		}
		if (state.indexedFiles && state.indexedFiles.length > MAX_INDEXED_MEDIA) {
			state.indexedFiles = state.indexedFiles.slice(-MAX_INDEXED_MEDIA);
		}
		const filePath = this.getGroupFilePath(state.groupId);
		await atomicWriteJson(filePath, state);
	}

	private rememberSenderName(groupId: string, userId: string, senderName: string): void {
		if (!userId || !senderName) return;
		let map = this.senderNames.get(groupId);
		if (!map) {
			map = new Map<string, string>();
			this.senderNames.set(groupId, map);
		}
		map.set(userId, senderName);
	}

	private lookupSenderName(groupId: string, userId: string): string {
		return this.senderNames.get(groupId)?.get(userId) ?? `QQ:${userId}`;
	}

	async recordGroupMessage(msg: IncomingChatMessage): Promise<GroupHistoryEntry> {
		if (!msg.groupId) throw new Error("recordGroupMessage requires groupId");
		const groupId = assertGroupId(msg.groupId);

		return this.runSerialized(groupId, async () => {
			const state = await this.loadState(groupId);
			const seq = state.nextSeq++;
			const norm = msg.normalized;
			const messageId = norm.messageId ?? msg.messageId;

			this.rememberSenderName(groupId, msg.userId, msg.senderName);

			const text = truncateText(norm.text, this.opts.singleMsgMaxChars);

			const images: GroupImageMeta[] = norm.images.map((img, idx) => ({
				refId: norm.images.length === 1 ? `msg_${messageId}` : `msg_${messageId}_${idx + 1}`,
				messageId,
				index: idx,
				url: img.url,
				file: img.file,
				name: img.name,
			}));

			const files: GroupFileMeta[] = norm.files.map((f, idx) => ({
				refId: norm.files.length === 1 ? `file_${seq}` : `file_${seq}_${idx + 1}`,
				fileId: f.fileId,
				file: f.file,
				url: f.url,
				name: f.name || f.file || `file_${seq}`,
				size: f.size,
				uploaderId: msg.userId,
				uploaderName: msg.senderName,
			}));

			const forwards: GroupForwardMeta[] = norm.forwards.map((fw, idx) => ({
				refId: norm.forwards.length === 1 ? `fwd_${seq}` : `fwd_${seq}_${idx + 1}`,
				forwardId: fw.forwardId,
				messageId,
				...(fw.inlineNodes ? { inlineNodes: fw.inlineNodes } : {}),
			}));

			const entry: GroupHistoryEntry = {
				seq,
				timestamp: norm.timestamp ?? msg.timestamp ?? Date.now(),
				kind: "message",
				messageId,
				senderId: msg.userId,
				senderName: msg.senderName,
				...(norm.replyId ? { replyToMessageId: norm.replyId } : {}),
				text,
				...(images.length > 0 ? { images } : {}),
				...(files.length > 0 ? { files } : {}),
				...(forwards.length > 0 ? { forwards } : {}),
			};

			state.entries.push(entry);
			await this.persistState(state);
			return entry;
		});
	}

	async recordBotReply(
		groupId: string,
		text: string,
		opts?: { forSessionKey?: string; messageId?: string },
	): Promise<GroupHistoryEntry> {
		const safeId = assertGroupId(groupId);
		return this.runSerialized(safeId, async () => {
			const state = await this.loadState(safeId);
			const seq = state.nextSeq++;
			const entry: GroupHistoryEntry = {
				seq,
				timestamp: Date.now(),
				kind: "bot_reply",
				...(opts?.messageId ? { messageId: opts.messageId } : {}),
				senderId: "bot",
				senderName: "AI助手",
				...(opts?.forSessionKey ? { forSessionKey: opts.forSessionKey } : {}),
				text: truncateText(text, this.opts.singleMsgMaxChars),
			};
			state.entries.push(entry);
			await this.persistState(state);
			return entry;
		});
	}

	async recordGroupUpload(ev: GroupUploadNotice): Promise<GroupHistoryEntry> {
		const safeId = assertGroupId(ev.groupId);
		return this.runSerialized(safeId, async () => {
			const state = await this.loadState(safeId);
			const seq = state.nextSeq++;
			const uploaderName = this.lookupSenderName(safeId, ev.userId);
			const entry: GroupHistoryEntry = {
				seq,
				timestamp: Date.now(),
				kind: "group_upload",
				senderId: ev.userId,
				senderName: uploaderName,
				text: "",
				files: [
					{
						refId: `file_${seq}`,
						fileId: ev.fileId,
						name: ev.name,
						size: ev.size,
						uploaderId: ev.userId,
						uploaderName,
					},
				],
			};
			state.entries.push(entry);
			await this.persistState(state);
			return entry;
		});
	}

	async registerExtractedMedia(
		groupId: string,
		media: { images?: GroupImageMeta[]; files?: GroupFileMeta[] },
	): Promise<void> {
		const safeId = assertGroupId(groupId);
		const imgs = media.images ?? [];
		const files = media.files ?? [];
		if (imgs.length === 0 && files.length === 0) return;

		return this.runSerialized(safeId, async () => {
			const state = await this.loadState(safeId);
			if (!state.indexedImages) state.indexedImages = [];
			if (!state.indexedFiles) state.indexedFiles = [];

			const existingImgRefs = new Set(state.indexedImages.map((x) => x.refId));
			for (const img of imgs) {
				if (!existingImgRefs.has(img.refId)) {
					state.indexedImages.push(img);
					existingImgRefs.add(img.refId);
				}
			}

			const existingFileRefs = new Set(state.indexedFiles.map((x) => x.refId));
			for (const f of files) {
				if (!existingFileRefs.has(f.refId)) {
					state.indexedFiles.push(f);
					existingFileRefs.add(f.refId);
				}
			}

			await this.persistState(state);
		});
	}

	async findMessageById(groupId: string, messageId: string): Promise<LocalMessageSnapshot | null> {
		const safeId = assertGroupId(groupId);
		const targetId = messageId.trim().replace(/^#?msg_/, "");
		if (!targetId) return null;

		const state = await this.loadState(safeId);
		for (let i = state.entries.length - 1; i >= 0; i--) {
			const e = state.entries[i];
			if (e.messageId && e.messageId === targetId) {
				return {
					messageId: e.messageId,
					timestamp: e.timestamp,
					senderId: e.senderId,
					senderName: e.senderName,
					text: e.text,
					replyToMessageId: e.replyToMessageId,
					images: e.images?.map((img) => ({ ...img })),
					files: e.files?.map((f) => ({ ...f })),
					forwards: e.forwards?.map((fw) => ({ ...fw })),
				};
			}
		}
		return null;
	}

	async findForward(groupId: string, rawRefId: string): Promise<GroupForwardMeta | null> {
		const safeId = assertGroupId(groupId);
		const trimmed = rawRefId.trim();
		const norm = trimmed.replace(/^#/, "");
		if (!norm) return null;

		const state = await this.loadState(safeId);
		for (let i = state.entries.length - 1; i >= 0; i--) {
			const forwards = state.entries[i].forwards;
			if (!forwards || forwards.length === 0) continue;
			for (const fw of forwards) {
				if (fw.refId === norm || fw.forwardId === trimmed) {
					return fw;
				}
			}
		}
		return null;
	}

	async findImage(groupId: string, rawRefId: string): Promise<GroupImageMeta | null> {
		const safeId = assertGroupId(groupId);
		const norm = rawRefId.trim().replace(/^#/, "");
		if (!norm) return null;

		const state = await this.loadState(safeId);
		for (let i = state.entries.length - 1; i >= 0; i--) {
			const images = state.entries[i].images;
			if (!images || images.length === 0) continue;
			for (const img of images) {
				if (img.refId === norm) return img;
			}
			for (const img of images) {
				if (norm === `msg_${img.messageId}` || norm === img.messageId) {
					return img;
				}
			}
		}
		const indexed = state.indexedImages ?? [];
		for (let i = indexed.length - 1; i >= 0; i--) {
			if (indexed[i].refId === norm) return indexed[i];
		}
		return null;
	}

	async findFile(groupId: string, rawRefId: string): Promise<GroupFileMeta | null> {
		const safeId = assertGroupId(groupId);
		const trimmed = rawRefId.trim();
		const norm = trimmed.replace(/^#/, "");
		if (!norm) return null;

		const state = await this.loadState(safeId);
		for (let i = state.entries.length - 1; i >= 0; i--) {
			const files = state.entries[i].files;
			if (!files || files.length === 0) continue;
			for (const f of files) {
				if (f.refId === norm || (f.fileId && f.fileId === trimmed)) {
					return f;
				}
			}
		}
		const indexed = state.indexedFiles ?? [];
		for (let i = indexed.length - 1; i >= 0; i--) {
			const f = indexed[i];
			if (f.refId === norm || (f.fileId && f.fileId === trimmed)) return f;
		}
		return null;
	}

	async getCursor(sessionDir: string): Promise<number> {
		const cursorPath = path.join(sessionDir, "group_cursor.json");
		try {
			const raw = await fs.readFile(cursorPath, "utf8");
			const parsed = JSON.parse(raw) as Partial<CursorFile>;
			if (typeof parsed.lastSyncedSeq === "number" && Number.isFinite(parsed.lastSyncedSeq) && parsed.lastSyncedSeq >= 0) {
				return Math.floor(parsed.lastSyncedSeq);
			}
			return 0;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
			return 0;
		}
	}

	async setCursor(sessionDir: string, lastSyncedSeq: number): Promise<void> {
		await fs.mkdir(sessionDir, { recursive: true });
		const cursorPath = path.join(sessionDir, "group_cursor.json");
		const payload: CursorFile = {
			lastSyncedSeq: Math.max(0, Math.floor(lastSyncedSeq)),
			updatedAt: Date.now(),
		};
		await atomicWriteJson(cursorPath, payload);
	}

	async resetCursor(sessionDir: string): Promise<void> {
		await this.setCursor(sessionDir, 0);
	}

	async getGroupStats(groupId: string): Promise<{ count: number; latestSeq: number }> {
		const state = await this.loadState(groupId);
		const last = state.entries[state.entries.length - 1];
		return { count: state.entries.length, latestSeq: last?.seq ?? 0 };
	}

	async buildContextBlock(
		groupId: string,
		opts: {
			afterSeq: number;
			beforeSeq?: number;
			excludeSessionKey?: string;
			maxMessages: number;
			maxChars: number;
		},
	): Promise<{ text: string; count: number; isInitial: boolean }> {
		const state = await this.loadState(groupId);
		const isInitial = opts.afterSeq <= 0;

		const filtered = state.entries.filter((e) => {
			if (e.seq <= opts.afterSeq) return false;
			if (opts.beforeSeq !== undefined && e.seq >= opts.beforeSeq) return false;
			if (!isInitial && opts.excludeSessionKey && e.forSessionKey === opts.excludeSessionKey) {
				return false;
			}
			return true;
		});

		const sliced = filtered.slice(-Math.max(1, opts.maxMessages));
		if (sliced.length === 0) {
			return { text: "", count: 0, isInitial };
		}

		const byMessageId = new Map<string, GroupHistoryEntry>();
		for (const e of state.entries) {
			if (e.messageId) byMessageId.set(e.messageId, e);
		}
		const referencedMsgIds = new Set<string>();
		for (const e of sliced) {
			if (e.replyToMessageId) referencedMsgIds.add(e.replyToMessageId);
		}

		const formatted = sliced.map((entry) =>
			formatEntry(entry, {
				byMessageId,
				showMsgId: Boolean(entry.messageId && referencedMsgIds.has(entry.messageId)),
			}),
		);
		const kept: string[] = [];
		let totalChars = 0;

		for (let i = formatted.length - 1; i >= 0; i--) {
			const line = formatted[i];
			const added = line.length + (kept.length > 0 ? 1 : 0);
			if (kept.length > 0 && totalChars + added > opts.maxChars) {
				break;
			}
			if (kept.length === 0 && line.length > opts.maxChars) {
				kept.push(`${line.slice(0, Math.max(1, opts.maxChars - 1))}…`);
				break;
			}
			kept.push(line);
			totalChars += added;
		}
		kept.reverse();

		const header = isInitial
			? `[本群最近 ${kept.length} 条聊天记录（历史图片/群文件/合并转发未预展开，如需查看请调用 inspect_image / fetch_group_file / read_forward）]`
			: `[自上次对话以来本群新增 ${kept.length} 条消息（历史图片/群文件/合并转发未预展开，如需查看请调用 inspect_image / fetch_group_file / read_forward）]`;

		return {
			text: `${header}\n${kept.join("\n")}\n[群记录结束]`,
			count: kept.length,
			isInitial,
		};
	}
}
