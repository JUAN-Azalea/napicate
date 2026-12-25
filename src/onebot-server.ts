import { timingSafeEqual } from "node:crypto";
import * as fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import * as path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { formatForQQ } from "./format-qq.js";
import {
	type MediaFileRef,
	type MediaImageRef,
	type NormalizedMessage,
	parseOneBotMessageObject,
	parseOneBotSegments,
} from "./message-normalizer.js";
import { assertWithinQuota } from "./sandbox/path-jail.js";

export type { MediaFileRef as IncomingFileRef, MediaImageRef as IncomingImageRef, OneBotSegment } from "./message-normalizer.js";

export interface IncomingChatMessage {
	selfId: string;
	messageId: string;
	timestamp: number;
	messageType: "private" | "group";
	userId: string;
	groupId?: string;
	senderName: string;
	rawText: string;
	mentionedBot: boolean;
	replyId?: string;
	forwardIds: string[];
	images: MediaImageRef[];
	files: MediaFileRef[];
	normalized: NormalizedMessage;
}

export interface GroupUploadNotice {
	groupId: string;
	userId: string;
	fileId: string;
	name: string;
	size?: number;
}

export interface SavedMediaItem {
	relPath: string;
	hostPath: string;
	kind: "image" | "file";
	mimeType?: string;
	bytes: number;
	fromQuote?: boolean;
}

export interface IngestMediaResult {
	savedFiles: SavedMediaItem[];
	failedNotes: string[];
}

export interface ChatTarget {
	type: "private" | "group";
	userId: string;
	groupId?: string;
}

interface PendingCall {
	resolve: (data: unknown) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
}

function safeTokenEqual(provided: string, expected: string): boolean {
	const a = Buffer.from(provided, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

function extractBearer(req: IncomingMessage): string {
	const auth = req.headers.authorization;
	if (typeof auth === "string") {
		if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
		return auth.trim();
	}
	const url = new URL(req.url ?? "/", "http://localhost");
	return url.searchParams.get("access_token") ?? "";
}

export function sanitizeFilename(name: string): string {
	const base = path.basename(name).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "_");
	return base.slice(0, 80) || "file.bin";
}

export function detectImageMime(buf: Buffer): { mimeType: string; ext: string } | null {
	if (buf.byteLength >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return { mimeType: "image/png", ext: ".png" };
	}
	if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return { mimeType: "image/jpeg", ext: ".jpg" };
	}
	if (buf.byteLength >= 6) {
		const head6 = buf.subarray(0, 6).toString("ascii");
		if (head6 === "GIF87a" || head6 === "GIF89a") {
			return { mimeType: "image/gif", ext: ".gif" };
		}
	}
	if (buf.byteLength >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
		return { mimeType: "image/webp", ext: ".webp" };
	}
	return null;
}

function splitChunks(text: string, maxLen = 1500): string[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	if (trimmed.length <= maxLen) return [trimmed];

	const chunks: string[] = [];
	let rest = trimmed;
	while (rest.length > maxLen) {
		let cut = rest.lastIndexOf("\n", maxLen);
		if (cut < maxLen * 0.4) cut = maxLen;
		chunks.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest) chunks.push(rest);
	return chunks;
}

function extractMessageId(res: unknown): string | undefined {
	if (!res || typeof res !== "object") return undefined;
	const mid = (res as Record<string, unknown>).message_id;
	if (mid === undefined || mid === null) return undefined;
	const str = String(mid).trim();
	return str || undefined;
}

export class OneBotServer {
	private wss: WebSocketServer;
	private activeWs: WebSocket | null = null;
	private pendingCalls = new Map<string, PendingCall>();
	private echoSeq = 0;
	private localMsgSeq = 0;

	constructor(
		private readonly host: string,
		private readonly port: number,
		private readonly wsPath: string,
		private readonly token: string,
		private readonly onMessage: (msg: IncomingChatMessage) => Promise<void>,
		private readonly onGroupUpload?: (ev: GroupUploadNotice) => Promise<void>,
	) {
		this.wss = new WebSocketServer({ host, port, path: wsPath });
		this.wss.on("connection", (ws, req) => this.handleConnection(ws, req));
		this.wss.on("error", (err) => {
			console.error("[onebot] wss error:", err.message);
		});
	}

	private handleConnection(ws: WebSocket, req: IncomingMessage): void {
		const provided = extractBearer(req);
		if (!safeTokenEqual(provided, this.token)) {
			console.warn(`[onebot] rejected unauthorized connection from ${req.socket.remoteAddress ?? "unknown"}`);
			ws.close(1008, "Unauthorized");
			return;
		}

		if (this.activeWs && this.activeWs.readyState === WebSocket.OPEN) {
			this.activeWs.close(1000, "Replaced by newer connection");
		}
		this.activeWs = ws;
		console.log(`[onebot] NapCat connected from ${req.socket.remoteAddress ?? "unknown"}`);

		ws.on("message", (raw) => {
			let payload: Record<string, unknown>;
			try {
				payload = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
			} catch {
				return;
			}

			if (typeof payload.echo === "string") {
				const pending = this.pendingCalls.get(payload.echo);
				if (pending) {
					this.pendingCalls.delete(payload.echo);
					clearTimeout(pending.timer);
					if (payload.status === "failed") {
						pending.reject(new Error(`OneBot API error: ${String(payload.wording || payload.message || payload.retcode)}`));
					} else {
						pending.resolve(payload.data);
					}
				}
				return;
			}

			if (payload.post_type === "message") {
				const parsed = this.parseMessageEvent(payload);
				if (parsed) {
					this.onMessage(parsed).catch((err) => {
						console.error("[onebot] message handler error:", err);
					});
				}
				return;
			}

			if (payload.post_type === "notice" && payload.notice_type === "group_upload" && this.onGroupUpload) {
				const file = (payload.file as Record<string, unknown> | undefined) ?? {};
				const groupId = String(payload.group_id ?? "");
				const userId = String(payload.user_id ?? "");
				const fileId = String(file.id ?? "");
				const name = String(file.name ?? "file.bin");
				const size = typeof file.size === "number" ? file.size : Number(file.size ?? 0) || undefined;
				if (groupId && fileId) {
					this.onGroupUpload({ groupId, userId, fileId, name, size }).catch((err) => {
						console.warn("[onebot] group_upload handler error:", (err as Error).message);
					});
				}
			}
		});

		ws.on("close", (code) => {
			if (this.activeWs === ws) this.activeWs = null;
			console.log(`[onebot] NapCat disconnected (code=${code})`);
		});

		ws.on("error", (err) => {
			console.error("[onebot] ws error:", err.message);
		});
	}

	private parseMessageEvent(ev: Record<string, unknown>): IncomingChatMessage | null {
		const msgType = ev.message_type;
		if (msgType !== "private" && msgType !== "group") return null;

		const selfId = String(ev.self_id ?? "");
		const userId = String(ev.user_id ?? "");
		if (!userId || userId === selfId) return null;

		const normalized = parseOneBotMessageObject(ev, selfId);
		if (!normalized.messageId) {
			normalized.messageId = `local_${Date.now()}_${++this.localMsgSeq}`;
		}
		if (normalized.timestamp === undefined) {
			normalized.timestamp = Date.now();
		}

		const groupId = msgType === "group" ? String(ev.group_id ?? "") : undefined;

		return {
			selfId,
			messageId: normalized.messageId,
			timestamp: normalized.timestamp,
			messageType: msgType,
			userId,
			groupId,
			senderName: normalized.senderName || userId,
			rawText: normalized.text,
			mentionedBot: normalized.mentionedBot,
			replyId: normalized.replyId,
			forwardIds: normalized.forwards.map((f) => f.forwardId),
			images: normalized.images,
			files: normalized.files,
			normalized,
		};
	}

	async fetchRawMessage(messageId: string): Promise<Record<string, unknown> | null> {
		try {
			const msgIdParam = /^-?\d+$/.test(messageId) ? Number(messageId) : messageId;
			const raw = await this.callApi("get_msg", { message_id: msgIdParam }, 10_000);
			if (raw && typeof raw === "object" && !Array.isArray(raw)) {
				return raw as Record<string, unknown>;
			}
			return null;
		} catch (err) {
			console.warn(`[onebot] get_msg(${messageId}) failed:`, (err as Error).message);
			return null;
		}
	}

	async fetchRawForward(forwardId: string): Promise<unknown | null> {
		try {
			const res = await this.callApi("get_forward_msg", { message_id: forwardId }, 15_000);
			return res ?? null;
		} catch (err) {
			console.warn(`[onebot] get_forward_msg(${forwardId}) failed:`, (err as Error).message);
			return null;
		}
	}

	async callApi(action: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> {
		if (!this.activeWs || this.activeWs.readyState !== WebSocket.OPEN) {
			throw new Error("NapCat WebSocket is not connected");
		}
		const echo = `pi_${++this.echoSeq}_${Date.now()}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pendingCalls.delete(echo);
				reject(new Error(`OneBot API timeout (${action})`));
			}, timeoutMs);
			this.pendingCalls.set(echo, { resolve, reject, timer });
			this.activeWs!.send(JSON.stringify({ action, params, echo }));
		});
	}

	async sendText(target: ChatTarget, text: string): Promise<string | undefined> {
		const cleaned = formatForQQ(text);
		return this.sendChunkedText(target, splitChunks(cleaned));
	}

	/**
	 * Send text verbatim without passing through formatForQQ() (used for raw model error pass-through).
	 */
	async sendRawText(target: ChatTarget, text: string): Promise<string | undefined> {
		const chunks = splitChunks(text, 1800);
		return this.sendChunkedText(target, chunks);
	}

	private async sendChunkedText(target: ChatTarget, chunks: string[]): Promise<string | undefined> {
		let lastMsgId: string | undefined;
		for (let i = 0; i < chunks.length; i++) {
			const res =
				target.type === "private"
					? await this.callApi("send_private_msg", {
							user_id: Number(target.userId),
							message: [{ type: "text", data: { text: chunks[i] } }],
						})
					: await this.callApi("send_group_msg", {
							group_id: Number(target.groupId),
							message: [{ type: "text", data: { text: chunks[i] } }],
						});
			const mid = extractMessageId(res);
			if (mid) lastMsgId = mid;
			if (i < chunks.length - 1) {
				await new Promise((r) => setTimeout(r, 350));
			}
		}
		return lastMsgId;
	}

	async sendImage(target: ChatTarget, buf: Buffer, caption?: string): Promise<string | undefined> {
		const segments = [{ type: "image", data: { file: `base64://${buf.toString("base64")}` } }];
		if (caption?.trim()) {
			segments.unshift({ type: "text", data: { text: `${formatForQQ(caption)}\n` } } as never);
		}
		const res =
			target.type === "private"
				? await this.callApi("send_private_msg", { user_id: Number(target.userId), message: segments }, 30_000)
				: await this.callApi("send_group_msg", { group_id: Number(target.groupId), message: segments }, 30_000);
		return extractMessageId(res);
	}

	async sendFile(target: ChatTarget, buf: Buffer, fileName: string): Promise<void> {
		const safeName = sanitizeFilename(fileName);
		const filePayload = `base64://${buf.toString("base64")}`;
		if (target.type === "private") {
			await this.callApi(
				"upload_private_file",
				{ user_id: Number(target.userId), file: filePayload, name: safeName },
				45_000,
			);
		} else {
			await this.callApi(
				"upload_group_file",
				{ group_id: Number(target.groupId), file: filePayload, name: safeName },
				45_000,
			);
		}
	}

	private async fetchBufferFromUrl(url: string, maxBytes: number): Promise<Buffer> {
		const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const cl = Number(res.headers.get("content-length") ?? 0);
		if (cl > maxBytes) throw new Error(`文件过大 (${(cl / 1024 / 1024).toFixed(1)} MB)`);
		const arr = new Uint8Array(await res.arrayBuffer());
		if (arr.byteLength > maxBytes) {
			throw new Error(`文件过大 (${(arr.byteLength / 1024 / 1024).toFixed(1)} MB)`);
		}
		return Buffer.from(arr);
	}

	private async tryFetchImageDirect(item: MediaImageRef, maxBytes: number): Promise<Buffer | null> {
		if (item.url && (item.url.startsWith("https://") || item.url.startsWith("http://"))) {
			try {
				return await this.fetchBufferFromUrl(item.url, maxBytes);
			} catch {
				// fallback to get_image below
			}
		}
		if (item.file) {
			try {
				const info = (await this.callApi("get_image", { file: item.file }, 15_000)) as Record<string, unknown> | undefined;
				if (info && typeof info.base64 === "string" && info.base64.length > 0) {
					const buf = Buffer.from(info.base64, "base64");
					if (buf.byteLength > maxBytes) throw new Error("图片超出大小限制");
					return buf;
				}
				if (info && typeof info.url === "string" && (info.url.startsWith("https://") || info.url.startsWith("http://"))) {
					return await this.fetchBufferFromUrl(info.url, maxBytes);
				}
			} catch (err) {
				if ((err as Error).message.includes("大小限制") || (err as Error).message.includes("文件过大")) {
					throw err;
				}
				// allow fallback to get_msg if provided
			}
		}
		return null;
	}

	async fetchImageBuffer(
		item: MediaImageRef,
		maxBytes: number,
		fallback?: { messageId?: string; imageIndex?: number; expectedGroupId?: string },
	): Promise<Buffer> {
		const direct = await this.tryFetchImageDirect(item, maxBytes);
		if (direct) return direct;

		if (fallback?.messageId) {
			const raw = await this.fetchRawMessage(fallback.messageId);
			if (raw) {
				if (fallback.expectedGroupId && String(raw.group_id ?? "") !== fallback.expectedGroupId) {
					throw new Error("跨群图片引用已被拒绝");
				}
				const parsed = parseOneBotSegments(raw.message ?? raw.content ?? [], "");
				const targetImg = parsed.images[fallback.imageIndex ?? 0];
				if (targetImg) {
					const retried = await this.tryFetchImageDirect(targetImg, maxBytes);
					if (retried) return retried;
				}
			}
		}

		throw new Error("无法获取图片下载链接");
	}

	async fetchFileBuffer(
		item: MediaFileRef,
		context: { messageType: "private" | "group"; groupId?: string },
		maxBytes: number,
	): Promise<{ buf: Buffer; resolvedName?: string }> {
		if (item.size && item.size > maxBytes) {
			throw new Error(`文件过大 (${(item.size / 1024 / 1024).toFixed(1)} MB)`);
		}

		if (item.url && (item.url.startsWith("https://") || item.url.startsWith("http://"))) {
			try {
				return { buf: await this.fetchBufferFromUrl(item.url, maxBytes), resolvedName: item.name };
			} catch {
				// fallback to OneBot file APIs
			}
		}

		// 1. Try NapCat direct file URL endpoints first (group / private)
		if (item.fileId) {
			try {
				const urlRes =
					context.messageType === "group" && context.groupId
						? ((await this.callApi(
								"get_group_file_url",
								{ group_id: Number(context.groupId), file_id: item.fileId },
								15_000,
							)) as Record<string, unknown> | undefined)
						: ((await this.callApi("get_private_file_url", { file_id: item.fileId }, 15_000)) as
								| Record<string, unknown>
								| undefined);
				if (urlRes && typeof urlRes.url === "string" && (urlRes.url.startsWith("https://") || urlRes.url.startsWith("http://"))) {
					return { buf: await this.fetchBufferFromUrl(urlRes.url, maxBytes), resolvedName: item.name };
				}
			} catch {
				// fallback to get_file
			}
		}

		// 2. Fallback to get_file (handles base64 or url)
		const getFileParams = item.fileId ? { file_id: item.fileId } : item.file ? { file: item.file } : null;
		if (getFileParams) {
			const info = (await this.callApi("get_file", getFileParams, 20_000)) as Record<string, unknown> | undefined;
			const resolvedName = (info && typeof info.file_name === "string" && info.file_name) || item.name;
			if (info && typeof info.base64 === "string" && info.base64.length > 0) {
				const buf = Buffer.from(info.base64, "base64");
				if (buf.byteLength > maxBytes) throw new Error("文件超出大小限制");
				return { buf, resolvedName };
			}
			if (info && typeof info.url === "string" && (info.url.startsWith("https://") || info.url.startsWith("http://"))) {
				return { buf: await this.fetchBufferFromUrl(info.url, maxBytes), resolvedName };
			}
		}

		throw new Error("NapCat 未返回可用下载链接或数据");
	}

	async ingestIncomingMedia(
		msg: IncomingChatMessage,
		workspaceDir: string,
		quotaBytes: number,
		maxUploadMB: number,
		quotaRoot = workspaceDir,
	): Promise<IngestMediaResult> {
		const savedFiles: SavedMediaItem[] = [];
		const failedNotes: string[] = [];
		const inboxDir = path.join(workspaceDir, "inbox");
		await fs.mkdir(inboxDir, { recursive: true });
		const maxBytes = maxUploadMB * 1024 * 1024;

		const imageTasks: Array<{ item: MediaImageRef; fromQuote: boolean; idx: number }> = [
			...msg.normalized.images.map((item, idx) => ({ item, fromQuote: false, idx })),
			...(msg.normalized.quoted?.images ?? []).map((item, idx) => ({ item, fromQuote: true, idx })),
		];

		for (const task of imageTasks) {
			try {
				const buf = await this.fetchImageBuffer(task.item, maxBytes);
				await assertWithinQuota(quotaRoot, quotaBytes, buf.byteLength);
				const detected = detectImageMime(buf);
				let safeName = sanitizeFilename(task.item.name ?? `image_${task.idx + 1}.png`);
				if (detected && !path.extname(safeName)) {
					safeName += detected.ext;
				}
				const fname = `${Date.now()}_${safeName}`;
				const hostPath = path.join(inboxDir, fname);
				await fs.writeFile(hostPath, buf);
				savedFiles.push({
					relPath: `inbox/${fname}`,
					hostPath,
					kind: "image",
					mimeType: detected?.mimeType ?? "image/png",
					bytes: buf.byteLength,
					fromQuote: task.fromQuote,
				});
			} catch (err) {
				const label = task.fromQuote ? "引用消息中的图片" : "图片";
				failedNotes.push(`${label}读取失败：${(err as Error).message}`);
			}
		}

		const fileTasks: Array<{ item: MediaFileRef; fromQuote: boolean; idx: number }> = [
			...msg.normalized.files.map((item, idx) => ({ item, fromQuote: false, idx })),
			...(msg.normalized.quoted?.files ?? []).map((item, idx) => ({ item, fromQuote: true, idx })),
		];

		for (const task of fileTasks) {
			try {
				const { buf, resolvedName } = await this.fetchFileBuffer(
					task.item,
					{ messageType: msg.messageType, groupId: msg.groupId },
					maxBytes,
				);
				await assertWithinQuota(quotaRoot, quotaBytes, buf.byteLength);
				const safeName = sanitizeFilename(resolvedName ?? task.item.name ?? `file_${task.idx + 1}.bin`);
				const fname = `${Date.now()}_${safeName}`;
				const hostPath = path.join(inboxDir, fname);
				await fs.writeFile(hostPath, buf);
				const detected = detectImageMime(buf);
				savedFiles.push({
					relPath: `inbox/${fname}`,
					hostPath,
					kind: detected ? "image" : "file",
					mimeType: detected?.mimeType,
					bytes: buf.byteLength,
					fromQuote: task.fromQuote,
				});
			} catch (err) {
				const label = task.item.name || `文件#${task.idx + 1}`;
				failedNotes.push(`${task.fromQuote ? "引用中的" : ""}文件 ${label} 下载失败：${(err as Error).message}`);
			}
		}

		return { savedFiles, failedNotes };
	}

	async close(): Promise<void> {
		for (const pending of this.pendingCalls.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error("Server shutting down"));
		}
		this.pendingCalls.clear();
		this.activeWs?.close(1000, "Server shutdown");
		await new Promise<void>((resolve) => this.wss.close(() => resolve()));
	}
}
