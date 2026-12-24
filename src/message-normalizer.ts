/**
 * Isomorphic message normalization, recursive forward/reply resolution,
 * invisible-character sanitization, and tree rendering for OneBot v11 / NapCat.
 *
 * Single source of truth shared by `onebot-server.ts`, `group-history.ts`,
 * and `session-pool.ts`.
 */

export interface OneBotSegment {
	type: string;
	data: Record<string, unknown>;
}

export interface MediaImageRef {
	refId?: string;
	messageId?: string;
	index?: number;
	url?: string;
	file?: string;
	name?: string;
}

export interface MediaFileRef {
	refId?: string;
	fileId?: string;
	file?: string;
	url?: string;
	name?: string;
	size?: number;
}

export interface ForwardRef {
	refId?: string;
	forwardId: string;
	inlineNodes?: unknown[];
}

export interface NormalizedForwardNode {
	senderId?: string;
	senderName: string;
	timestamp?: number;
	message: NormalizedMessage;
}

export interface ResolvedForward {
	forwardId: string;
	refId?: string;
	nodes: NormalizedForwardNode[];
	truncated?: boolean;
	truncationReason?: "cycle_detected" | "node_limit" | "fetch_failed";
	error?: string;
}

export interface NormalizedMessage {
	messageId?: string;
	timestamp?: number;
	senderId?: string;
	senderName?: string;
	text: string;
	mentionedBot: boolean;
	replyId?: string;
	quoted?: NormalizedMessage;
	quoteMissingReason?: string;
	forwards: ForwardRef[];
	resolvedForwards?: ResolvedForward[];
	images: MediaImageRef[];
	files: MediaFileRef[];
}

export interface LocalMessageSnapshot {
	messageId?: string;
	timestamp?: number;
	senderId?: string;
	senderName: string;
	text: string;
	replyToMessageId?: string;
	images?: MediaImageRef[];
	files?: MediaFileRef[];
	forwards?: ForwardRef[];
}

export interface MessageHydrationProvider {
	lookupLocalMessage?: (messageId: string) => Promise<LocalMessageSnapshot | null>;
	fetchMessageById?: (messageId: string) => Promise<Record<string, unknown> | null>;
	fetchForwardById?: (forwardId: string) => Promise<unknown | null>;
}

export interface HydrationBudgets {
	replyMaxDepth: number;
	forwardMaxNodes: number;
	forwardMaxChars: number;
}

export interface ExtractedMediaCollector {
	images: Array<MediaImageRef & { refId: string }>;
	files: Array<MediaFileRef & { refId: string }>;
}

export interface ForwardResolveState {
	remainingNodes: number;
	visitedForwards: Set<string>;
	imgSeq: number;
	fileSeq: number;
}

// Zero-width, BOM, bidi, soft-hyphen, and invisible filler characters
const INVISIBLE_CHARS_RE =
	/[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0]/g;

// Non-ASCII space characters (NBSP, ideographic space, hair space, etc.)
const UNICODE_SPACES_RE = /[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g;

const CQ_CODE_RE = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^\]]*)?)\]/g;

export function cleanVisibleText(raw: string): string {
	if (!raw) return "";
	return raw
		.replace(/\r\n/g, "\n")
		.replace(INVISIBLE_CHARS_RE, "")
		.replace(UNICODE_SPACES_RE, " ")
		.trim();
}

export function stripTriggerPrefix(cleanedText: string): string {
	const text = cleanVisibleText(cleanedText);
	if (text.toLowerCase() === "/pi") return "";
	if (/^\/pi\s+/i.test(text)) {
		return cleanVisibleText(text.replace(/^\/pi\s+/i, ""));
	}
	return text;
}

export function hasEffectivePayload(msg: NormalizedMessage, effectiveTextOverride?: string): boolean {
	const text = cleanVisibleText(effectiveTextOverride ?? msg.text);
	if (text.length > 0) return true;
	if (msg.images.length > 0) return true;
	if (msg.files.length > 0) return true;
	if (msg.replyId || msg.quoted) return true;
	if (msg.forwards.length > 0) return true;
	if (msg.resolvedForwards && msg.resolvedForwards.length > 0) return true;
	return false;
}

function unescapeCqValue(val: string): string {
	return val
		.replace(/&#44;/g, ",")
		.replace(/&#91;/g, "[")
		.replace(/&#93;/g, "]")
		.replace(/&amp;/g, "&");
}

function parseCqStringToSegments(raw: string): OneBotSegment[] {
	const segments: OneBotSegment[] = [];
	let lastIndex = 0;
	CQ_CODE_RE.lastIndex = 0;
	let match: RegExpExecArray | null;

	while ((match = CQ_CODE_RE.exec(raw)) !== null) {
		if (match.index > lastIndex) {
			segments.push({ type: "text", data: { text: raw.slice(lastIndex, match.index) } });
		}
		const type = match[1];
		const rawParams = match[2] ?? "";
		const data: Record<string, unknown> = {};
		if (rawParams.startsWith(",")) {
			for (const pair of rawParams.slice(1).split(",")) {
				const eq = pair.indexOf("=");
				if (eq > 0) {
					const k = pair.slice(0, eq).trim();
					const v = unescapeCqValue(pair.slice(eq + 1));
					data[k] = v;
				}
			}
		}
		segments.push({ type, data });
		lastIndex = match.index + match[0].length;
	}

	if (lastIndex < raw.length) {
		segments.push({ type: "text", data: { text: raw.slice(lastIndex) } });
	}
	return segments;
}

function parseSizeNumber(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
	if (typeof raw === "string") {
		const n = Number(raw);
		if (Number.isFinite(n) && n > 0) return n;
	}
	return undefined;
}

function parseTimestampMs(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
		return raw > 1e12 ? raw : raw * 1000;
	}
	if (typeof raw === "string") {
		const n = Number(raw);
		if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
	}
	return undefined;
}

export function parseJsonCardSummary(rawData: unknown): { summary: string | null; forwardResid?: string } {
	let obj: Record<string, unknown> | null = null;
	if (typeof rawData === "string") {
		try {
			obj = JSON.parse(rawData) as Record<string, unknown>;
		} catch {
			return { summary: null };
		}
	} else if (rawData && typeof rawData === "object" && !Array.isArray(rawData)) {
		obj = rawData as Record<string, unknown>;
	}
	if (!obj) return { summary: null };

	const app = typeof obj.app === "string" ? obj.app : "";
	const prompt = typeof obj.prompt === "string" ? cleanVisibleText(obj.prompt) : "";
	const meta = (obj.meta as Record<string, unknown> | undefined) ?? {};
	const detailObj = (meta.detail as Record<string, unknown> | undefined) ?? undefined;

	// Detect QQ multimsg (merged forward) JSON cards
	const resid = typeof detailObj?.resid === "string" ? detailObj.resid.trim() : "";
	if (resid && (app === "com.tencent.multimsg" || Array.isArray(detailObj?.news))) {
		return { summary: null, forwardResid: resid };
	}

	const detail =
		(meta.detail_1 as Record<string, unknown> | undefined) ??
		(meta.news as Record<string, unknown> | undefined) ??
		(meta.music as Record<string, unknown> | undefined) ??
		(meta.contact as Record<string, unknown> | undefined) ??
		detailObj;

	const title =
		typeof detail?.title === "string"
			? cleanVisibleText(detail.title)
			: typeof detail?.tag === "string"
				? cleanVisibleText(detail.tag)
				: "";
	const desc =
		typeof detail?.desc === "string"
			? cleanVisibleText(detail.desc)
			: typeof detail?.summary === "string"
				? cleanVisibleText(detail.summary)
				: "";
	const url =
		typeof detail?.qqdocurl === "string"
			? detail.qqdocurl
			: typeof detail?.jumpUrl === "string"
				? detail.jumpUrl
				: typeof detail?.musicUrl === "string"
					? detail.musicUrl
					: "";

	const parts = [title || prompt, desc && desc !== title ? desc : "", url].filter(Boolean);
	return { summary: parts.length > 0 ? `[卡片] ${parts.join(" - ")}` : null };
}

function isObjectRecord(v: unknown): v is Record<string, unknown> {
	return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isNodeLikeObject(v: unknown): boolean {
	if (!isObjectRecord(v)) return false;
	if (v.type === "node" && isObjectRecord(v.data)) return true;
	if (isObjectRecord(v.sender) && (v.message !== undefined || v.content !== undefined || v.raw_message !== undefined)) {
		return true;
	}
	return false;
}

export function parseOneBotSegments(input: unknown, selfId = ""): NormalizedMessage {
	let segments: unknown[] = [];

	if (Array.isArray(input)) {
		segments = input;
	} else if (typeof input === "string") {
		segments = input.includes("[CQ:") ? parseCqStringToSegments(input) : [{ type: "text", data: { text: input } }];
	} else if (isObjectRecord(input)) {
		segments = [input];
	}

	const textParts: string[] = [];
	const images: MediaImageRef[] = [];
	const files: MediaFileRef[] = [];
	const forwards: ForwardRef[] = [];
	const inlineNodeSegments: unknown[] = [];
	const seenForwardIds = new Set<string>();
	let mentionedBot = false;
	let replyId: string | undefined;

	const pushForward = (ref: ForwardRef) => {
		if (!ref.inlineNodes && ref.forwardId && seenForwardIds.has(ref.forwardId)) {
			return;
		}
		if (ref.forwardId) seenForwardIds.add(ref.forwardId);
		forwards.push(ref);
	};

	for (const rawSeg of segments) {
		if (typeof rawSeg === "string") {
			textParts.push(rawSeg);
			continue;
		}
		if (!isObjectRecord(rawSeg)) continue;

		// Handle raw node lists embedded directly inside a message/content array
		if (typeof rawSeg.type !== "string" && isNodeLikeObject(rawSeg)) {
			inlineNodeSegments.push(rawSeg);
			continue;
		}
		if (rawSeg.type === "node") {
			inlineNodeSegments.push(rawSeg);
			continue;
		}

		const type = String(rawSeg.type ?? "");
		const data = isObjectRecord(rawSeg.data) ? rawSeg.data : {};

		if (type === "text") {
			textParts.push(String(data.text ?? ""));
		} else if (type === "at") {
			const qq = String(data.qq ?? "");
			if (selfId && qq === selfId) {
				mentionedBot = true;
			} else if (qq && qq !== "all") {
				const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : qq;
				textParts.push(`@${name}`);
			}
		} else if (type === "reply") {
			const id = String(data.id ?? "").trim();
			if (id && !replyId) replyId = id;
		} else if (type === "image") {
			images.push({
				url: typeof data.url === "string" ? data.url : undefined,
				file: typeof data.file === "string" ? data.file : undefined,
				name:
					typeof data.filename === "string"
						? data.filename
						: typeof data.file === "string"
							? data.file
							: undefined,
			});
		} else if (type === "file") {
			const fileId =
				typeof data.file_id === "string"
					? data.file_id
					: typeof data.id === "string"
						? data.id
						: undefined;
			files.push({
				url: typeof data.url === "string" ? data.url : undefined,
				fileId,
				file: typeof data.file === "string" ? data.file : undefined,
				name:
					typeof data.name === "string"
						? data.name
						: typeof data.file_name === "string"
							? data.file_name
							: typeof data.file === "string"
								? data.file
								: undefined,
				size: parseSizeNumber(data.file_size ?? data.size),
			});
		} else if (type === "forward") {
			const fid = String(data.id ?? data.resid ?? "").trim();
			const inlineNodes = Array.isArray(data.content) && data.content.length > 0 ? data.content : undefined;
			if (fid || inlineNodes) {
				pushForward({
					forwardId: fid || `inline_${forwards.length + 1}`,
					...(inlineNodes ? { inlineNodes } : {}),
				});
			}
		} else if (type === "json") {
			const card = parseJsonCardSummary(data.data);
			if (card.forwardResid) {
				pushForward({ forwardId: card.forwardResid });
			}
			if (card.summary) {
				textParts.push(card.summary);
			}
		} else if (type === "mface") {
			const summary = typeof data.summary === "string" ? cleanVisibleText(data.summary) : "";
			textParts.push(summary || "[表情]");
		}
	}

	if (inlineNodeSegments.length > 0) {
		forwards.push({
			forwardId: `inline_${Date.now()}_${forwards.length + 1}`,
			inlineNodes: inlineNodeSegments,
		});
	}

	return {
		text: cleanVisibleText(textParts.join("")),
		mentionedBot,
		replyId,
		forwards,
		images,
		files,
	};
}

export function parseOneBotMessageObject(raw: Record<string, unknown>, selfId = ""): NormalizedMessage {
	const bodySource =
		raw.message !== undefined
			? raw.message
			: raw.content !== undefined
				? raw.content
				: typeof raw.raw_message === "string"
					? raw.raw_message
					: [];

	const parsed = parseOneBotSegments(bodySource, selfId);
	const sender = isObjectRecord(raw.sender) ? raw.sender : {};
	const senderIdRaw = raw.user_id ?? raw.uin ?? sender.user_id ?? sender.uin;
	const senderId = senderIdRaw !== undefined && senderIdRaw !== null && String(senderIdRaw).trim() !== "" ? String(senderIdRaw) : undefined;
	const senderName = String(sender.card || sender.nickname || raw.nickname || raw.name || senderId || "未知用户");
	const msgIdRaw = raw.message_id ?? raw.msg_id ?? raw.id;
	const messageId =
		msgIdRaw !== undefined && msgIdRaw !== null && String(msgIdRaw).trim() !== "" ? String(msgIdRaw) : undefined;
	const timestamp = parseTimestampMs(raw.time ?? raw.timestamp);

	return {
		...parsed,
		...(messageId ? { messageId } : {}),
		...(timestamp !== undefined ? { timestamp } : {}),
		...(senderId ? { senderId } : {}),
		senderName,
	};
}

export function extractRawForwardNodes(payload: unknown): unknown[] {
	if (Array.isArray(payload)) return payload;
	if (!isObjectRecord(payload)) return [];
	if (Array.isArray(payload.messages)) return payload.messages;
	if (Array.isArray(payload.message)) return payload.message;
	if (Array.isArray(payload.content)) return payload.content;
	if (isObjectRecord(payload.data)) {
		return extractRawForwardNodes(payload.data);
	}
	return [];
}

export function parseRawForwardNode(rawNode: unknown, selfId = ""): NormalizedForwardNode | null {
	if (!isObjectRecord(rawNode)) return null;

	// Shape 1: { type: "node", data: { nickname/name, uin/user_id, time, content/message } }
	if (rawNode.type === "node" && isObjectRecord(rawNode.data)) {
		const data = rawNode.data;
		const senderIdRaw = data.user_id ?? data.uin;
		const senderId =
			senderIdRaw !== undefined && senderIdRaw !== null && String(senderIdRaw).trim() !== "" ? String(senderIdRaw) : undefined;
		const senderName = String(data.nickname || data.name || senderId || "群友");
		const timestamp = parseTimestampMs(data.time);
		const body = data.content !== undefined ? data.content : data.message !== undefined ? data.message : "";
		const message = parseOneBotSegments(body, selfId);
		message.senderId = senderId;
		message.senderName = senderName;
		if (timestamp !== undefined) message.timestamp = timestamp;
		return { senderId, senderName, timestamp, message };
	}

	// Shape 2: { sender: { card, nickname, user_id }, user_id, time, message_id, message/content/raw_message }
	const message = parseOneBotMessageObject(rawNode, selfId);
	return {
		senderId: message.senderId,
		senderName: message.senderName || "群友",
		timestamp: message.timestamp,
		message,
	};
}

function createForwardResolveState(budgets: HydrationBudgets): ForwardResolveState {
	return {
		remainingNodes: Math.max(1, budgets.forwardMaxNodes),
		visitedForwards: new Set<string>(),
		imgSeq: 0,
		fileSeq: 0,
	};
}

function indexMessageMedia(
	msg: NormalizedMessage,
	refPrefix: string,
	state: ForwardResolveState,
	collector?: ExtractedMediaCollector,
): void {
	for (let i = 0; i < msg.images.length; i++) {
		const img = msg.images[i];
		const refId = `${refPrefix}_img_${++state.imgSeq}`;
		img.refId = refId;
		if (img.messageId === undefined && msg.messageId) {
			img.messageId = msg.messageId;
		}
		if (img.index === undefined) {
			img.index = i;
		}
		if (collector) {
			collector.images.push({ ...img, refId });
		}
	}
	for (const f of msg.files) {
		const refId = `${refPrefix}_file_${++state.fileSeq}`;
		f.refId = refId;
		if (collector) {
			collector.files.push({ ...f, refId });
		}
	}
}

export async function resolveForwardTree(
	fwdRef: ForwardRef,
	provider: MessageHydrationProvider,
	budgets: HydrationBudgets,
	opts?: {
		selfId?: string;
		refPrefix?: string;
		collector?: ExtractedMediaCollector;
		state?: ForwardResolveState;
	},
): Promise<ResolvedForward> {
	const selfId = opts?.selfId ?? "";
	const state = opts?.state ?? createForwardResolveState(budgets);
	const refPrefix = opts?.refPrefix ?? fwdRef.refId ?? `fwd_${fwdRef.forwardId}`;
	const hasRealId = Boolean(fwdRef.forwardId && !fwdRef.forwardId.startsWith("inline_"));

	if (hasRealId && state.visitedForwards.has(fwdRef.forwardId)) {
		return {
			forwardId: fwdRef.forwardId,
			refId: fwdRef.refId,
			nodes: [],
			truncated: true,
			truncationReason: "cycle_detected",
		};
	}

	if (hasRealId) {
		state.visitedForwards.add(fwdRef.forwardId);
	}

	let rawNodes: unknown[] = [];
	if (fwdRef.inlineNodes && fwdRef.inlineNodes.length > 0) {
		rawNodes = fwdRef.inlineNodes;
	} else if (hasRealId && provider.fetchForwardById) {
		try {
			const payload = await provider.fetchForwardById(fwdRef.forwardId);
			if (!payload) {
				return {
					forwardId: fwdRef.forwardId,
					refId: fwdRef.refId,
					nodes: [],
					truncated: true,
					truncationReason: "fetch_failed",
					error: "未返回聊天记录内容",
				};
			}
			rawNodes = extractRawForwardNodes(payload);
		} catch (err) {
			return {
				forwardId: fwdRef.forwardId,
				refId: fwdRef.refId,
				nodes: [],
				truncated: true,
				truncationReason: "fetch_failed",
				error: (err as Error).message,
			};
		}
	} else {
		return {
			forwardId: fwdRef.forwardId,
			refId: fwdRef.refId,
			nodes: [],
			truncated: true,
			truncationReason: "fetch_failed",
			error: "缺少可用的转发拉取接口",
		};
	}

	const nodes: NormalizedForwardNode[] = [];
	let truncated = false;
	let truncationReason: ResolvedForward["truncationReason"];

	for (const rawNode of rawNodes) {
		if (state.remainingNodes <= 0) {
			truncated = true;
			truncationReason = "node_limit";
			break;
		}
		const node = parseRawForwardNode(rawNode, selfId);
		if (!node) continue;

		state.remainingNodes--;
		indexMessageMedia(node.message, refPrefix, state, opts?.collector);

		if (node.message.forwards.length > 0) {
			const nestedResolved: ResolvedForward[] = [];
			for (const nestedRef of node.message.forwards) {
				nestedResolved.push(
					await resolveForwardTree(nestedRef, provider, budgets, {
						selfId,
						refPrefix,
						collector: opts?.collector,
						state,
					}),
				);
			}
			node.message.resolvedForwards = nestedResolved;
		}

		// Enrich lightweight reply reference inside forward nodes from local cache if available (no API storm)
		if (node.message.replyId && provider.lookupLocalMessage) {
			try {
				const local = await provider.lookupLocalMessage(node.message.replyId);
				if (local) {
					node.message.quoted = snapshotToNormalizedMessage(local);
				}
			} catch {
				// non-fatal
			}
		}

		nodes.push(node);
	}

	return {
		forwardId: fwdRef.forwardId,
		refId: fwdRef.refId,
		nodes,
		...(truncated ? { truncated, truncationReason } : {}),
	};
}

function snapshotToNormalizedMessage(snap: LocalMessageSnapshot): NormalizedMessage {
	return {
		...(snap.messageId ? { messageId: snap.messageId } : {}),
		...(snap.timestamp !== undefined ? { timestamp: snap.timestamp } : {}),
		...(snap.senderId ? { senderId: snap.senderId } : {}),
		senderName: snap.senderName || "未知用户",
		text: cleanVisibleText(snap.text),
		mentionedBot: false,
		...(snap.replyToMessageId ? { replyId: snap.replyToMessageId } : {}),
		images: (snap.images ?? []).map((img) => ({ ...img })),
		files: (snap.files ?? []).map((f) => ({ ...f })),
		forwards: (snap.forwards ?? []).map((fw) => ({ ...fw })),
	};
}

export async function resolveMessageTree(
	msg: NormalizedMessage,
	provider: MessageHydrationProvider,
	budgets: HydrationBudgets,
	opts?: {
		selfId?: string;
		collector?: ExtractedMediaCollector;
		refPrefixBase?: string;
	},
): Promise<void> {
	const selfId = opts?.selfId ?? "";
	const forwardState = createForwardResolveState(budgets);
	const basePrefix = opts?.refPrefixBase ?? `fwd_${msg.messageId ?? "msg"}`;

	const resolveForwardsOnMessage = async (target: NormalizedMessage, prefix: string): Promise<void> => {
		if (target.forwards.length === 0) return;
		const resolved: ResolvedForward[] = [];
		for (let i = 0; i < target.forwards.length; i++) {
			const fwdRef = target.forwards[i];
			const refPrefix = fwdRef.refId || (target.forwards.length === 1 ? prefix : `${prefix}_${i + 1}`);
			resolved.push(
				await resolveForwardTree(fwdRef, provider, budgets, {
					selfId,
					refPrefix,
					collector: opts?.collector,
					state: forwardState,
				}),
			);
		}
		target.resolvedForwards = resolved;
	};

	// 1. Resolve merged forwards attached directly to the main message
	await resolveForwardsOnMessage(msg, basePrefix);

	// 2. Recursively resolve reply chain (including merged forwards inside quotes)
	const visitedReplies = new Set<string>();
	if (msg.messageId) {
		visitedReplies.add(msg.messageId);
	}

	const resolveReplyChain = async (target: NormalizedMessage, depth: number): Promise<void> => {
		const replyId = target.replyId;
		if (!replyId) return;

		if (visitedReplies.has(replyId)) {
			target.quoteMissingReason = `引用链存在循环引用 (#msg_${replyId})，已停止展开`;
			return;
		}
		if (depth >= budgets.replyMaxDepth) {
			target.quoteMissingReason = `引用链已达最大层数上限 (${budgets.replyMaxDepth} 层)`;
			return;
		}
		visitedReplies.add(replyId);

		let quoted: NormalizedMessage | null = null;
		if (provider.fetchMessageById) {
			try {
				const raw = await provider.fetchMessageById(replyId);
				if (raw) {
					quoted = parseOneBotMessageObject(raw, selfId);
					if (!quoted.messageId) quoted.messageId = replyId;
				}
			} catch {
				// fallback to local history below
			}
		}

		if (provider.lookupLocalMessage) {
			try {
				const local = await provider.lookupLocalMessage(replyId);
				if (!quoted && local) {
					quoted = snapshotToNormalizedMessage(local);
				} else if (quoted && local && (!quoted.senderName || quoted.senderName === quoted.senderId || quoted.senderName === "未知用户")) {
					quoted.senderName = local.senderName;
				}
			} catch {
				// non-fatal
			}
		}

		if (!quoted) {
			target.quoteMissingReason = `无法拉取被引用消息 (#msg_${replyId})，可能已过期或超出缓存`;
			return;
		}

		target.quoted = quoted;

		// Expand merged forwards inside quoted message (supports arbitrary nesting)
		await resolveForwardsOnMessage(quoted, `${basePrefix}_q${depth + 1}`);

		// Recurse for chained replies
		if (quoted.replyId) {
			await resolveReplyChain(quoted, depth + 1);
		}
	};

	await resolveReplyChain(msg, 0);
}

export function summarizeMessageExcerpt(
	input: { text?: string; images?: unknown[]; files?: unknown[]; forwards?: unknown[] },
	maxLen = 40,
): string {
	const text = cleanVisibleText(input.text ?? "").replace(/\n+/g, " ");
	if (text) {
		return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
	}
	if (input.forwards && input.forwards.length > 0) return "[合并转发]";
	if (input.images && input.images.length > 0) return "[图片]";
	if (input.files && input.files.length > 0) return "[文件]";
	return "[空消息]";
}

function formatSizeShort(bytes?: number): string {
	if (!bytes || bytes <= 0) return "";
	if (bytes < 1024) return ` ${bytes}B`;
	if (bytes < 1024 * 1024) return ` ${Math.max(1, Math.round(bytes / 1024))}KB`;
	return ` ${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function formatForwardBodyLines(fwd: ResolvedForward, indent: string, out: string[]): void {
	if (fwd.truncationReason === "cycle_detected") {
		out.push(`${indent}[检测到循环引用合并转发 #${fwd.forwardId}，已跳过]`);
		return;
	}
	if (fwd.truncationReason === "fetch_failed") {
		out.push(`${indent}[无法拉取合并转发 #${fwd.forwardId}：${fwd.error || "未知原因"}]`);
		return;
	}

	for (let i = 0; i < fwd.nodes.length; i++) {
		const node = fwd.nodes[i];
		const isLast = i === fwd.nodes.length - 1 && !fwd.truncated;
		const branch = isLast ? "└─ " : "├─ ";
		const childIndent = `${indent}${isLast ? "   " : "│  "}`;
		const m = node.message;

		const parts: string[] = [];
		if (m.quoted) {
			parts.push(`[回复 ${m.quoted.senderName}: "${summarizeMessageExcerpt(m.quoted, 24)}"]`);
		} else if (m.replyId) {
			parts.push(`[回复 #msg_${m.replyId}]`);
		}
		if (m.text) {
			parts.push(m.text.replace(/\n/g, `\n${childIndent}`));
		}
		for (const img of m.images) {
			parts.push(img.refId ? `[图片 #${img.refId}]` : "[图片]");
		}
		for (const f of m.files) {
			const fname = f.name || f.file || "文件";
			parts.push(f.refId ? `[文件: ${fname}${formatSizeShort(f.size)} #${f.refId}]` : `[文件: ${fname}${formatSizeShort(f.size)}]`);
		}

		const header = `${indent}${branch}${node.senderName}:`;
		if (parts.length > 0) {
			out.push(`${header} ${parts.join(" ")}`);
		} else if (m.resolvedForwards && m.resolvedForwards.length > 0) {
			out.push(`${header} [嵌套合并转发]`);
		} else {
			out.push(`${header} [空消息]`);
		}

		if (m.resolvedForwards && m.resolvedForwards.length > 0) {
			for (const nested of m.resolvedForwards) {
				out.push(`${childIndent}[合并转发 #${nested.refId ?? nested.forwardId}]`);
				formatForwardBodyLines(nested, `${childIndent}  `, out);
			}
		}
	}

	if (fwd.truncationReason === "node_limit") {
		out.push(`${indent}└─ ...(已达节点数预算上限，其余节点已省略)`);
	}
}

export function countForwardNodes(fwd: ResolvedForward): number {
	let count = fwd.nodes.length;
	for (const node of fwd.nodes) {
		if (node.message.resolvedForwards) {
			for (const nested of node.message.resolvedForwards) {
				count += countForwardNodes(nested);
			}
		}
	}
	return count;
}

export function renderForwardTree(fwd: ResolvedForward, maxChars: number): { text: string; truncated: boolean } {
	const header = `[合并转发聊天记录 #${fwd.refId ?? fwd.forwardId}]`;
	const lines: string[] = [header];
	formatForwardBodyLines(fwd, "", lines);
	const full = lines.join("\n");
	let truncated = Boolean(fwd.truncated);

	if (full.length <= maxChars) {
		return { text: full, truncated };
	}

	truncated = true;
	const footer = `\n...(已达字符预算上限 ${maxChars}，剩余内容已省略)`;
	const budget = Math.max(1, maxChars - footer.length);
	let sliced = full.slice(0, budget);
	const lastNewline = sliced.lastIndexOf("\n");
	if (lastNewline > budget * 0.5) {
		sliced = sliced.slice(0, lastNewline);
	}
	return { text: `${sliced}${footer}`, truncated };
}

export function renderQuotedTree(msg: NormalizedMessage, maxChars: number): string {
	const lines: string[] = [];
	const budget = Math.max(200, maxChars);
	let remaining = budget;

	const appendLine = (line: string): boolean => {
		if (remaining <= 0) return false;
		if (line.length <= remaining) {
			lines.push(line);
			remaining -= line.length + 1;
			return true;
		}
		lines.push(`${line.slice(0, Math.max(1, remaining - 1))}…`);
		remaining = 0;
		return false;
	};

	const walk = (target: NormalizedMessage, depth: number): void => {
		const indent = "  ".repeat(depth);
		if (target.quoteMissingReason && !target.quoted) {
			appendLine(`${indent}[引用提示：${target.quoteMissingReason}]`);
			return;
		}
		const q = target.quoted;
		if (!q) return;

		const label = q.messageId ? `${q.senderName || "未知用户"} (#msg_${q.messageId})` : q.senderName || "未知用户";
		const tag = depth === 0 ? "引用消息" : "上层引用";
		const parts: string[] = [];
		if (q.text) parts.push(q.text);
		for (const img of q.images) {
			parts.push(img.refId ? `[图片 #${img.refId}]` : "[图片]");
		}
		for (const f of q.files) {
			const fname = f.name || f.file || "文件";
			parts.push(f.refId ? `[文件: ${fname} #${f.refId}]` : `[文件: ${fname}]`);
		}
		const body = parts.join(" ").trim() || (q.resolvedForwards && q.resolvedForwards.length > 0 ? "[合并转发]" : "[空]");

		if (!appendLine(`${indent}[${tag}（来自 ${label}）：${body}]`)) return;

		if (q.resolvedForwards && q.resolvedForwards.length > 0) {
			for (const fwd of q.resolvedForwards) {
				if (remaining <= 0) break;
				const rendered = renderForwardTree(fwd, remaining);
				for (const fl of rendered.text.split("\n")) {
					if (!appendLine(`${indent}  ${fl}`)) return;
				}
			}
		}

		if (q.quoted || q.quoteMissingReason) {
			walk(q, depth + 1);
		}
	};

	walk(msg, 0);
	return lines.join("\n");
}
