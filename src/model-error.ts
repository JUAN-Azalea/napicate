import type { AgentSessionEvent, PromptOptions } from "@earendil-works/pi-coding-agent";

export interface ModelLike {
	provider?: string;
	id?: string;
}

export interface AssistantContentBlockLike {
	type?: string;
	text?: string;
}

export interface SessionMessageLike {
	role?: string;
	content?: unknown;
	provider?: string;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	rawStopReason?: string;
}

export interface PromptableSessionLike {
	readonly messages: readonly SessionMessageLike[];
	readonly model?: ModelLike;
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	prompt(text: string, options?: PromptOptions): Promise<void>;
}

export type PromptTurnOutcome =
	| {
			status: "ok";
			text: string;
			stopReason: string;
			modelTag: string;
	  }
	| {
			status: "aborted";
			stopReason: "aborted";
			modelTag: string;
	  }
	| {
			status: "error";
			stopReason: string;
			modelTag: string;
			rawError: string;
			retryAttempts?: number;
	  };

const DEFAULT_HTML_MAX_CHARS = 4000;
const DEFAULT_ABSOLUTE_MAX_CHARS = 12000;

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redact API keys, Bearer tokens, and explicit runtime secrets while leaving
 * all other upstream error text completely untouched.
 */
export function redactSecrets(text: string, extraSecrets?: readonly string[]): string {
	let out = text;

	if (extraSecrets && extraSecrets.length > 0) {
		for (const secret of extraSecrets) {
			if (!secret || secret.length < 8) continue;
			out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED]");
		}
	}

	// Authorization scheme tokens (Bearer / Basic)
	out = out.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
	out = out.replace(/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]");

	// Common provider / platform secret prefixes (OpenAI / DeepSeek / Anthropic / OpenRouter / Google / GitHub / Slack)
	out = out.replace(/\bsk-(?:proj-|ant-|or-v1-|live-|test-)?[A-Za-z0-9._-]{12,}\b/g, "[REDACTED]");
	out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]");
	out = out.replace(/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED]");

	// Key-value style secrets in JSON, headers, or logs
	out = out.replace(
		/(["']?(?:api[_-]?key|apikey|onebot[_-]?token|access[_-]?token|auth[_-]?token|authorization|x-api-key|secret[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?([^\s"',;}{)\]]{8,})/gi,
		(match, prefix: string, val: string) => {
			if (val.startsWith("[REDACTED")) return match;
			return `${prefix}[REDACTED]`;
		},
	);

	// URL query string credentials
	out = out.replace(/([?&](?:api_key|apikey|access_token|token|key)=)([^&\s"']+)/gi, (match, prefix: string, val: string) => {
		if (val.startsWith("[REDACTED")) return match;
		return `${prefix}[REDACTED]`;
	});

	return out;
}

function safeSerializeValue(value: unknown): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "string") return value.trim();
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

/**
 * Extract full diagnostic details from a thrown error without dropping HTTP status,
 * provider error body, or nested cause details.
 */
export function extractThrownErrorDetails(err: unknown): string {
	if (typeof err === "string") return err.trim() || "Unknown error";
	if (!err || typeof err !== "object") return String(err ?? "Unknown error");

	const visited = new Set<unknown>();
	const sections: string[] = [];

	const collect = (node: unknown, depth: number): void => {
		if (!node || typeof node !== "object" || visited.has(node) || depth > 5) return;
		visited.add(node);

		const rec = node as Record<string, unknown>;
		const message = typeof rec.message === "string" ? rec.message.trim() : "";
		if (message && !sections.some((s) => s.includes(message))) {
			sections.push(depth === 0 ? message : `cause: ${message}`);
		}

		const metaParts: string[] = [];
		const status =
			rec.status ??
			rec.statusCode ??
			(rec.response && typeof rec.response === "object" ? (rec.response as Record<string, unknown>).status : undefined);
		if (status !== undefined && status !== null && !sections.some((s) => s.includes(String(status)))) {
			metaParts.push(`status=${String(status)}`);
		}
		for (const field of ["code", "type", "param", "request_id", "requestId"] as const) {
			const val = rec[field];
			if (val !== undefined && val !== null && String(val).trim()) {
				const token = `${field}=${String(val)}`;
				if (!sections.some((s) => s.includes(String(val)))) {
					metaParts.push(token);
				}
			}
		}
		if (metaParts.length > 0) {
			sections.push(metaParts.join(", "));
		}

		const responseObj = rec.response && typeof rec.response === "object" ? (rec.response as Record<string, unknown>) : undefined;
		const bodyCandidates = [rec.error, rec.body, rec.data, responseObj?.data, responseObj?.body];
		for (const candidate of bodyCandidates) {
			if (candidate === undefined || candidate === null || candidate === node) continue;
			const serialized = safeSerializeValue(candidate);
			if (serialized && !sections.some((s) => s.includes(serialized))) {
				sections.push(serialized);
			}
		}

		if (rec.cause !== undefined && rec.cause !== null) {
			if (typeof rec.cause === "string") {
				const c = rec.cause.trim();
				if (c && !sections.some((s) => s.includes(c))) sections.push(`cause: ${c}`);
			} else {
				collect(rec.cause, depth + 1);
			}
		}
	};

	collect(err, 0);
	return sections.join("\n").trim() || String(err);
}

function extractTextFromAssistantContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as AssistantContentBlockLike;
		if (item.type === "text" && typeof item.text === "string") {
			out += item.text;
		}
	}
	return out.trim();
}

function resolveModelTag(session: PromptableSessionLike, assistant?: SessionMessageLike): string {
	const provider = assistant?.provider || session.model?.provider || "unknown";
	const model = assistant?.model || session.model?.id || "unknown";
	return `${provider}/${model}`;
}

/**
 * Execute a single Pi SDK prompt turn while observing message_end & auto_retry_end events
 * and strictly slicing only messages added during THIS turn, so stopReason="error" is never
 * swallowed and old-turn assistant text is never echoed back.
 */
export async function runPromptWithErrorCapture(
	session: PromptableSessionLike,
	promptText: string,
	options?: PromptOptions,
): Promise<PromptTurnOutcome> {
	const prevLen = session.messages.length;
	const seenAssistantMessages: SessionMessageLike[] = [];
	let lastAutoRetryEnd: { success: boolean; attempt: number; finalError?: string } | undefined;
	let compactionError: string | undefined;

	const unsubscribe = session.subscribe((event) => {
		if (!event || typeof event !== "object") return;
		if (event.type === "message_end" && event.message && (event.message as SessionMessageLike).role === "assistant") {
			seenAssistantMessages.push(event.message as SessionMessageLike);
		} else if (event.type === "auto_retry_end") {
			lastAutoRetryEnd = {
				success: Boolean(event.success),
				attempt: Number(event.attempt ?? 0),
				finalError: typeof event.finalError === "string" ? event.finalError : undefined,
			};
		} else if (event.type === "compaction_end" && event.errorMessage && !event.willRetry) {
			compactionError = String(event.errorMessage);
		}
	});

	try {
		await session.prompt(promptText, options);
	} catch (err) {
		if (err instanceof Error && err.message === "NO_MODEL_CONFIGURED") {
			throw err;
		}
		return {
			status: "error",
			stopReason: "exception",
			modelTag: resolveModelTag(session),
			rawError: extractThrownErrorDetails(err),
		};
	} finally {
		unsubscribe();
	}

	// Collect ONLY assistant messages produced during this turn (never fall back to pre-turn messages)
	const newSlice = session.messages.length > prevLen ? session.messages.slice(prevLen) : [];
	const turnAssistants: SessionMessageLike[] = [];
	const seenSet = new Set<SessionMessageLike>();

	for (const msg of seenAssistantMessages) {
		if (!seenSet.has(msg)) {
			seenSet.add(msg);
			turnAssistants.push(msg);
		}
	}
	for (const msg of newSlice) {
		if (msg && msg.role === "assistant" && !seenSet.has(msg)) {
			seenSet.add(msg);
			turnAssistants.push(msg);
		}
	}

	const lastAssistant = turnAssistants.length > 0 ? turnAssistants[turnAssistants.length - 1] : undefined;
	const modelTag = resolveModelTag(session, lastAssistant);

	// 1. Explicit abort takes precedence over "Retry cancelled"
	if (lastAssistant?.stopReason === "aborted") {
		return {
			status: "aborted",
			stopReason: "aborted",
			modelTag,
		};
	}

	// 2. Auto-retry exhausted without recovery
	if (lastAutoRetryEnd && !lastAutoRetryEnd.success) {
		if (lastAutoRetryEnd.finalError === "Retry cancelled") {
			return {
				status: "aborted",
				stopReason: "aborted",
				modelTag,
			};
		}
		const rawError =
			lastAutoRetryEnd.finalError?.trim() ||
			lastAssistant?.errorMessage?.trim() ||
			extractTextFromAssistantContent(lastAssistant?.content) ||
			"模型自动重试后仍失败，上游未返回具体错误信息";
		return {
			status: "error",
			stopReason: lastAssistant?.stopReason || "error",
			modelTag,
			rawError,
			retryAttempts: lastAutoRetryEnd.attempt > 0 ? lastAutoRetryEnd.attempt : undefined,
		};
	}

	// 3. Final assistant message in this turn ended with stopReason === "error"
	if (lastAssistant?.stopReason === "error") {
		const rawError =
			lastAssistant.errorMessage?.trim() ||
			extractTextFromAssistantContent(lastAssistant.content) ||
			"模型返回 stopReason=error，但上游未提供 errorMessage";
		return {
			status: "error",
			stopReason: "error",
			modelTag,
			rawError,
		};
	}

	// 4. Compaction failure with no normal assistant reply produced in this turn
	if (!lastAssistant && compactionError) {
		return {
			status: "error",
			stopReason: "compaction_error",
			modelTag,
			rawError: compactionError,
		};
	}

	// 5. Normal turn completion: strictly read text from this turn's assistant messages only
	let replyText = "";
	for (let i = turnAssistants.length - 1; i >= 0; i--) {
		const candidate = turnAssistants[i];
		if (candidate.stopReason === "error" || candidate.stopReason === "aborted") continue;
		const text = extractTextFromAssistantContent(candidate.content);
		if (text) {
			replyText = text;
			break;
		}
	}

	return {
		status: "ok",
		text: replyText,
		stopReason: lastAssistant?.stopReason ?? "stop",
		modelTag,
	};
}

/**
 * Format a captured model error verbatim for QQ delivery (bypassing formatForQQ),
 * redacting only secrets and capping extreme HTML error pages (>4000 chars).
 */
export function formatModelErrorForQQ(
	outcome: Extract<PromptTurnOutcome, { status: "error" }>,
	options?: {
		extraSecrets?: readonly string[];
		htmlMaxChars?: number;
		absoluteMaxChars?: number;
	},
): string {
	const retryPart = outcome.retryAttempts ? ` | retries=${outcome.retryAttempts}` : "";
	const header = `[模型调用报错 | ${outcome.modelTag} | stopReason=${outcome.stopReason}${retryPart}]`;
	let body = redactSecrets(outcome.rawError || "Unknown error", options?.extraSecrets);

	const htmlMax = options?.htmlMaxChars ?? DEFAULT_HTML_MAX_CHARS;
	const absMax = options?.absoluteMaxChars ?? DEFAULT_ABSOLUTE_MAX_CHARS;
	const looksLikeHtml = /<!doctype\s+html|<html[\s>]/i.test(body);

	if (looksLikeHtml && body.length > htmlMax) {
		const originalLen = body.length;
		body = `${body.slice(0, htmlMax)}\n\n[...上游 HTML 错误页原文共 ${originalLen} 字符，已安全截断至 ${htmlMax} 字符]`;
	} else if (body.length > absMax) {
		const originalLen = body.length;
		body = `${body.slice(0, absMax)}\n\n[...上游错误原文共 ${originalLen} 字符，已安全截断至 ${absMax} 字符]`;
	}

	return `${header}\n\n${body}`;
}
