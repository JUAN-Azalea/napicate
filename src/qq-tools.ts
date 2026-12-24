import * as dns from "node:dns/promises";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { GroupFileMeta, GroupImageMeta } from "./group-history.js";
import { detectImageMime, sanitizeFilename } from "./onebot-server.js";
import { assertWithinQuota, resolveJailedPath } from "./sandbox/path-jail.js";

export interface QQMediaSender {
	sendImage: (buf: Buffer, caption?: string) => Promise<void>;
	sendFile: (buf: Buffer, fileName: string) => Promise<void>;
}

export interface QQGroupMediaTools {
	groupId: string;
	quotaRoot: string;
	quotaBytes: number;
	maxInlineImageBytes?: number;
	findImage: (refId: string) => Promise<GroupImageMeta | null>;
	findFile: (refId: string) => Promise<GroupFileMeta | null>;
	fetchImageBuffer: (meta: GroupImageMeta, maxBytes: number) => Promise<Buffer>;
	fetchFileBuffer: (meta: GroupFileMeta, maxBytes: number) => Promise<{ buf: Buffer; resolvedName?: string }>;
	readForward?: (refId: string) => Promise<{ text: string; nodeCount: number; truncated: boolean }>;
}

function isBlockedIpv4(ip: string): boolean {
	const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
		return true;
	}
	const [a, b] = parts;
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
	if (a === 169 && b === 254) return true; // Link-local / metadata
	if (a === 172 && b >= 16 && b <= 31) return true; // Docker / RFC1918
	if (a === 192 && b === 168) return true; // LAN
	if (a === 192 && b === 0 && parts[2] === 0) return true;
	if (a === 198 && (b === 18 || b === 19)) return true;
	if (a >= 224) return true; // Multicast / reserved
	return false;
}

function isBlockedIp(ip: string): boolean {
	const version = net.isIP(ip);
	if (version === 4) return isBlockedIpv4(ip);
	if (version !== 6) return true;

	const lower = ip.toLowerCase();
	if (lower === "::" || lower === "::1") return true;
	if (lower.startsWith("::ffff:")) {
		const mapped = lower.slice("::ffff:".length);
		if (net.isIPv4(mapped)) return isBlockedIpv4(mapped);
		const hexParts = mapped.split(":");
		if (hexParts.length === 2) {
			const hi = Number.parseInt(hexParts[0], 16);
			const lo = Number.parseInt(hexParts[1], 16);
			if (Number.isFinite(hi) && Number.isFinite(lo)) {
				const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
				return isBlockedIpv4(ipv4);
			}
		}
		return true;
	}
	if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA
	if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
		return true; // Link-local fe80::/10
	}
	if (lower.startsWith("ff")) return true; // Multicast
	return false;
}

export async function assertPublicUrl(rawUrl: string): Promise<URL> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error(`Invalid URL: ${rawUrl}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`Unsupported protocol: ${parsed.protocol}`);
	}
	const host = parsed.hostname.replace(/^\[|\]$/g, "");
	if (!host) throw new Error("Empty host");
	if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
		throw new Error(`Blocked internal hostname: ${host}`);
	}

	if (net.isIP(host)) {
		if (isBlockedIp(host)) throw new Error(`Blocked private/loopback IP: ${host}`);
		return parsed;
	}

	const records = await dns.lookup(host, { all: true });
	if (records.length === 0) {
		throw new Error(`DNS resolution returned no records for ${host}`);
	}
	for (const rec of records) {
		if (isBlockedIp(rec.address)) {
			throw new Error(`Blocked private/internal resolved IP (${rec.address}) for ${host}`);
		}
	}
	return parsed;
}

export async function safePublicFetch(rawUrl: string, maxBytes = 512 * 1024): Promise<{ status: number; contentType: string; text: string }> {
	let current = await assertPublicUrl(rawUrl);

	for (let hop = 0; hop <= 3; hop++) {
		const res = await fetch(current, {
			method: "GET",
			redirect: "manual",
			signal: AbortSignal.timeout(15_000),
			headers: { "User-Agent": "napicate/0.1" },
		});

		if (res.status >= 300 && res.status < 400) {
			const loc = res.headers.get("location");
			if (!loc) throw new Error(`Redirect (${res.status}) without Location header`);
			current = await assertPublicUrl(new URL(loc, current).toString());
			continue;
		}

		const contentType = res.headers.get("content-type") ?? "application/octet-stream";
		const reader = res.body?.getReader();
		if (!reader) {
			return { status: res.status, contentType, text: "" };
		}

		const chunks: Uint8Array[] = [];
		let total = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				chunks.push(value.subarray(0, Math.max(0, maxBytes - (total - value.byteLength))));
				await reader.cancel();
				break;
			}
			chunks.push(value);
		}
		const text = Buffer.concat(chunks).toString("utf8");
		return { status: res.status, contentType, text };
	}

	throw new Error("Too many HTTP redirects");
}

export function createQQCustomTools(
	workspaceRoot: string,
	maxUploadMB: number,
	sender: QQMediaSender,
	groupMedia?: QQGroupMediaTools,
): ToolDefinition[] {
	const maxBytes = maxUploadMB * 1024 * 1024;
	const maxInlineImageBytes = groupMedia?.maxInlineImageBytes ?? 5 * 1024 * 1024;

	const sendImageTool = defineTool({
		name: "send_image",
		label: "Send Image to QQ",
		description: "Send an image file from your workspace (PNG/JPG/GIF/WEBP) to the current QQ chat.",
		promptSnippet: "send_image: send an image file created in /workspace back to QQ",
		parameters: Type.Object({
			path: Type.String({ description: "Path to image inside workspace (relative or /workspace/...)" }),
			caption: Type.Optional(Type.String({ description: "Optional short caption text" })),
		}),
		async execute(_toolCallId, params) {
			const safe = await resolveJailedPath(workspaceRoot, params.path);
			const st = await fs.stat(safe);
			if (!st.isFile()) throw new Error(`Not a file: ${params.path}`);
			if (st.size > maxBytes) {
				throw new Error(`Image too large (${(st.size / 1024 / 1024).toFixed(1)} MB > ${maxUploadMB} MB)`);
			}
			const buf = await fs.readFile(safe);
			await sender.sendImage(buf, params.caption);
			return {
				content: [{ type: "text", text: `Image sent to QQ: ${path.basename(safe)} (${st.size} bytes)` }],
				details: { file: path.basename(safe), bytes: st.size },
			};
		},
	});

	const sendFileTool = defineTool({
		name: "send_file",
		label: "Send File to QQ",
		description: "Upload a file from your workspace to the current QQ chat.",
		promptSnippet: "send_file: send a file created in /workspace back to QQ",
		parameters: Type.Object({
			path: Type.String({ description: "Path to file inside workspace (relative or /workspace/...)" }),
			name: Type.Optional(Type.String({ description: "Optional filename shown in QQ" })),
		}),
		async execute(_toolCallId, params) {
			const safe = await resolveJailedPath(workspaceRoot, params.path);
			const st = await fs.stat(safe);
			if (!st.isFile()) throw new Error(`Not a file: ${params.path}`);
			if (st.size > maxBytes) {
				throw new Error(`File too large (${(st.size / 1024 / 1024).toFixed(1)} MB > ${maxUploadMB} MB)`);
			}
			const buf = await fs.readFile(safe);
			const fileName = params.name?.trim() || path.basename(safe);
			await sender.sendFile(buf, fileName);
			return {
				content: [{ type: "text", text: `File sent to QQ: ${fileName} (${st.size} bytes)` }],
				details: { file: fileName, bytes: st.size },
			};
		},
	});

	const webFetchTool = defineTool({
		name: "web_fetch",
		label: "Fetch Public Web Page",
		description: "Fetch a public HTTP/HTTPS web page or API (internal/private IPs are blocked).",
		promptSnippet: "web_fetch: fetch public HTTP/HTTPS content safely (since bash has no network)",
		parameters: Type.Object({
			url: Type.String({ description: "Public http:// or https:// URL" }),
		}),
		async execute(_toolCallId, params) {
			const res = await safePublicFetch(params.url);
			const preview = res.text.length > 24_000 ? `${res.text.slice(0, 24_000)}\n...(truncated)` : res.text;
			return {
				content: [{ type: "text", text: `HTTP ${res.status} (${res.contentType})\n\n${preview}` }],
				details: { status: res.status, contentType: res.contentType },
			};
		},
	});

	const tools: ToolDefinition[] = [sendImageTool, sendFileTool, webFetchTool] as ToolDefinition[];

	if (groupMedia) {
		const inspectImageTool = defineTool({
			name: "inspect_image",
			label: "Inspect Referenced Image",
			description:
				"On-demand fetch an image referenced in the current chat history or merged forward (e.g. #msg_12345 or #fwd_42_img_1), save it to /workspace/inbox/, and return it to vision. Only call when the user explicitly asks about a referenced image.",
			promptSnippet: "inspect_image: fetch a referenced image (#msg_xxx or #fwd_xxx_img_N) on demand and inspect it",
			parameters: Type.Object({
				ref_id: Type.String({ description: "Image reference ID from chat history or forward record, e.g. msg_12345 or fwd_42_img_1" }),
			}),
			async execute(_toolCallId, params) {
				const meta = await groupMedia.findImage(params.ref_id);
				if (!meta) {
					throw new Error(`未在当前群历史记录中找到图片引用 ${params.ref_id}，无法读取`);
				}
				const buf = await groupMedia.fetchImageBuffer(meta, maxBytes);
				await assertWithinQuota(groupMedia.quotaRoot, groupMedia.quotaBytes, buf.byteLength);
				const detected = detectImageMime(buf);
				if (!detected) {
					throw new Error(`拉取到的内容不是有效图片 (${params.ref_id})`);
				}

				const inboxDir = path.join(workspaceRoot, "inbox");
				await fs.mkdir(inboxDir, { recursive: true });
				let safeName = sanitizeFilename(meta.name ?? `${meta.refId}${detected.ext}`);
				if (!path.extname(safeName)) {
					safeName += detected.ext;
				}
				const fname = `${Date.now()}_${safeName}`;
				const hostPath = path.join(inboxDir, fname);
				await fs.writeFile(hostPath, buf);
				const relPath = `inbox/${fname}`;
				const kb = Math.max(1, Math.round(buf.byteLength / 1024));

				if (buf.byteLength <= maxInlineImageBytes) {
					return {
						content: [
							{ type: "text", text: `已按需拉取图片 ${meta.refId} 并保存到 /workspace/${relPath} (${kb} KB)` },
							{ type: "image", data: buf.toString("base64"), mimeType: detected.mimeType },
						],
						details: { refId: meta.refId, path: `/workspace/${relPath}`, bytes: buf.byteLength, inline: true },
					};
				}

				return {
					content: [
						{
							type: "text",
							text: `已按需拉取图片 ${meta.refId} 并保存到 /workspace/${relPath} (${kb} KB)，超过内联看图上限（5 MB），如需查看请先在 /workspace 内缩放后读取。`,
						},
					],
					details: { refId: meta.refId, path: `/workspace/${relPath}`, bytes: buf.byteLength, inline: false },
				};
			},
		});

		const fetchGroupFileTool = defineTool({
			name: "fetch_group_file",
			label: "Fetch Referenced File",
			description:
				"On-demand download a group file or merged-forward file referenced in the current chat history (e.g. #file_42 or #fwd_42_file_1) into /workspace/inbox/. Only call when the user explicitly asks to read or process that file.",
			promptSnippet: "fetch_group_file: download a referenced file (#file_xxx or #fwd_xxx_file_N) into /workspace/inbox/ on demand",
			parameters: Type.Object({
				ref_id: Type.String({ description: "File reference ID from chat history or forward record, e.g. file_42 or fwd_42_file_1" }),
			}),
			async execute(_toolCallId, params) {
				const meta = await groupMedia.findFile(params.ref_id);
				if (!meta) {
					throw new Error(`未在当前群历史记录中找到群文件引用 ${params.ref_id}，无法下载`);
				}
				if (meta.size && meta.size > maxBytes) {
					throw new Error(`文件过大 (${(meta.size / 1024 / 1024).toFixed(1)} MB > ${maxUploadMB} MB)`);
				}
				const { buf, resolvedName } = await groupMedia.fetchFileBuffer(meta, maxBytes);
				await assertWithinQuota(groupMedia.quotaRoot, groupMedia.quotaBytes, buf.byteLength);

				const inboxDir = path.join(workspaceRoot, "inbox");
				await fs.mkdir(inboxDir, { recursive: true });
				const safeName = sanitizeFilename(resolvedName ?? meta.name);
				const fname = `${Date.now()}_${safeName}`;
				const hostPath = path.join(inboxDir, fname);
				await fs.writeFile(hostPath, buf);
				const relPath = `inbox/${fname}`;
				const kb = Math.max(1, Math.round(buf.byteLength / 1024));

				return {
					content: [
						{ type: "text", text: `已按需下载文件 ${meta.name} (#${meta.refId}) 到 /workspace/${relPath} (${kb} KB)` },
					],
					details: { refId: meta.refId, path: `/workspace/${relPath}`, bytes: buf.byteLength },
				};
			},
		});

		tools.push(inspectImageTool as unknown as ToolDefinition, fetchGroupFileTool as unknown as ToolDefinition);

		if (groupMedia.readForward) {
			const readForwardFn = groupMedia.readForward;
			const readForwardTool = defineTool({
				name: "read_forward",
				label: "Read Group Forward Record",
				description:
					"On-demand recursively expand a merged forward chat record referenced in the current group history (e.g. #fwd_42). Any images or files inside the forward record are indexed so you can later inspect them via inspect_image / fetch_group_file.",
				promptSnippet: "read_forward: recursively expand a historical merged forward (#fwd_xxx) on demand",
				parameters: Type.Object({
					ref_id: Type.String({ description: "Forward chat record reference ID from group history, e.g. fwd_42 or #fwd_42" }),
				}),
				async execute(_toolCallId, params) {
					const res = await readForwardFn(params.ref_id);
					return {
						content: [{ type: "text", text: res.text }],
						details: { refId: params.ref_id, nodeCount: res.nodeCount, truncated: res.truncated },
					};
				},
			});
			tools.push(readForwardTool as unknown as ToolDefinition);
		}
	}

	return tools;
}
