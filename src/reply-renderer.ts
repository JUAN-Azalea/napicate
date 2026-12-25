import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import hljs from "highlight.js";
import katex from "katex";
import MarkdownIt from "markdown-it";
import { WebSocket } from "ws";
import type { RenderMode } from "./config.js";

const require = createRequire(import.meta.url);

export interface RenderTriggerOptions {
	mode: RenderMode;
	minChars: number;
	minLines: number;
}

export interface RenderTriggerDecision {
	shouldRender: boolean;
	reason: "empty" | "mode_off" | "mode_always" | "length" | "lines" | "code_block" | "table" | "math" | "short_text";
}

export interface ReplyRendererOptions {
	widthPx?: number;
	pageMaxHeightPx?: number;
	deviceScaleFactor?: number;
	idleTimeoutMs?: number;
	renderTimeoutMs?: number;
	chromeExecutablePath?: string;
}

export interface RenderedPageResult {
	pages: Buffer[];
	pageCount: number;
	blockedRequests: string[];
}

export interface SafeMarkdownHtmlResult {
	bodyHtml: string;
	hasMath: boolean;
}

const STRICT_CSP = [
	"default-src 'none'",
	"style-src 'unsafe-inline'",
	"font-src data:",
	"img-src 'none'",
	"script-src 'none'",
	"connect-src 'none'",
	"frame-src 'none'",
	"object-src 'none'",
	"media-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

let cachedKatexCss: string | null = null;

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * Load KaTeX CSS from local node_modules and inline its .woff2 font files as
 * data: URIs so rendering is 100% offline with zero network or file:// requests.
 */
export function getInlinedKatexCss(): string {
	if (cachedKatexCss !== null) return cachedKatexCss;
	const cssPath = require.resolve("katex/dist/katex.min.css");
	const katexDir = path.dirname(cssPath);
	const rawCss = readFileSync(cssPath, "utf8");

	const inlined = rawCss.replace(
		/src:url\(fonts\/([^)]+\.woff2)\) format\("woff2"\)(?:,url\(fonts\/[^)]+\) format\("[^"]+"\))*/g,
		(_match, fontFile: string) => {
			const safeName = path.basename(fontFile);
			const fullPath = path.join(katexDir, "fonts", safeName);
			if (!existsSync(fullPath)) return "";
			const b64 = readFileSync(fullPath).toString("base64");
			return `src:url("data:font/woff2;base64,${b64}") format("woff2")`;
		},
	);

	cachedKatexCss = inlined;
	return inlined;
}

/**
 * Split syntax-highlighted HTML into individual `.code-line` divs while keeping
 * nested `<span class="hljs-...">` tags balanced across line breaks.
 */
function wrapHighlightedLines(highlightedHtml: string): string {
	const rawLines = highlightedHtml.replace(/\r\n/g, "\n").split("\n");
	// Drop a single trailing empty line added by fenced block parser
	if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") {
		rawLines.pop();
	}

	const openTags: string[] = [];
	const out: string[] = [];

	for (const line of rawLines) {
		const prefix = openTags.join("");
		const tagRegex = /<\/?span\b[^>]*>/gi;
		let m: RegExpExecArray | null;
		while ((m = tagRegex.exec(line)) !== null) {
			const tag = m[0];
			if (tag.startsWith("</")) {
				openTags.pop();
			} else {
				openTags.push(tag);
			}
		}
		const suffix = "</span>".repeat(openTags.length);
		const content = prefix + line + suffix;
		out.push(`<div class="code-line">${content || "&nbsp;"}</div>`);
	}

	return out.join("");
}

/**
 * Validate whether `$...$` content is genuine inline math rather than currency
 * prose like "$100 和 $200" or "$50 to $80".
 */
function isValidInlineDollarMath(inner: string): boolean {
	if (!inner || /^\s|\s$/.test(inner) || inner.includes("\n")) return false;
	const strippedTextCommands = inner.replace(/\\(?:text|mathrm|operatorname|mbox)\{[^{}]*\}/g, "");
	// Reject CJK characters / fullwidth punctuation outside explicit \text{...}
	if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(strippedTextCommands)) return false;
	// Reject obvious currency fragments like "$100 USD and $200"
	if (/^\d[\d,.]*\s+[A-Za-z]/.test(strippedTextCommands) && !/[=+\-*/^_<>\\]/.test(strippedTextCommands)) {
		return false;
	}
	return true;
}

/**
 * Stronger check used by `auto` trigger heuristic: distinguish multi-term or
 * LaTeX-command math (e.g. `$E = mc^2$`, `$\frac{a}{b}$`, `$x_1 + x_2$`) from
 * trivial standalone symbols (`$x$`) or currency (`$100`).
 */
export function hasLatexMath(text: string): boolean {
	// Strip fenced and inline code so code literals containing `$` don't trigger math detection
	const withoutCode = text
		.replace(/(^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]{0,3}\2[ \t]*(?=\n|$)/g, "\n")
		.replace(/`[^`\n]+`/g, "");

	// Display math: $$...$$ or \[...\]
	if (/(?<!\\)\$\$[\s\S]+?(?<!\\)\$\$/.test(withoutCode)) return true;
	if (/\\\[[\s\S]+?\\\]/.test(withoutCode)) return true;

	// Inline \( ... \)
	if (/\\\([\s\S]+?\\\)/.test(withoutCode)) return true;

	// Inline $...$ (multi-term / structured formula)
	const dollarRe = /(?<![\\$\d])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g;
	let match: RegExpExecArray | null;
	while ((match = dollarRe.exec(withoutCode)) !== null) {
		const expr = match[1];
		if (!isValidInlineDollarMath(expr)) continue;
		const hasCommand = /\\[a-zA-Z]{2,}/.test(expr);
		const hasSubSup = /[A-Za-z0-9)\]}]\s*[_^]\s*[\w({\\]/.test(expr);
		const hasMultiTermOp = /[A-Za-z0-9)\]}]\s*(?:[=+\-*/<>]|<=|>=|!=|±|×|÷|≤|≥|≠|≈|∈|∑|∫)\s*[A-Za-z0-9(\\[{]/.test(expr);
		if (hasCommand || hasSubSup || hasMultiTermOp) {
			return true;
		}
	}
	return false;
}

export function hasFencedCodeBlock(text: string): boolean {
	return /(^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]{0,3}\2[ \t]*(?=\n|$)/.test(text);
}

export function hasMarkdownTable(text: string): boolean {
	const withoutCode = text.replace(/(^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]{0,3}\2[ \t]*(?=\n|$)/g, "\n");
	const lines = withoutCode.split("\n");
	for (let i = 0; i < lines.length - 1; i++) {
		const header = lines[i];
		const divider = lines[i + 1];
		if (
			header.includes("|") &&
			/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(divider)
		) {
			return true;
		}
	}
	return false;
}

/**
 * Decide whether a reply should be rendered as beige eye-care card image(s)
 * or sent as plain QQ text.
 */
export function shouldRenderAsImage(rawText: string, options: RenderTriggerOptions): RenderTriggerDecision {
	const normalized = rawText.replace(/\r\n/g, "\n").trim();
	if (!normalized) return { shouldRender: false, reason: "empty" };
	if (options.mode === "off") return { shouldRender: false, reason: "mode_off" };
	if (options.mode === "always") return { shouldRender: true, reason: "mode_always" };

	if (normalized.length > options.minChars) return { shouldRender: true, reason: "length" };
	if (normalized.split("\n").length > options.minLines) return { shouldRender: true, reason: "lines" };
	if (hasFencedCodeBlock(normalized)) return { shouldRender: true, reason: "code_block" };
	if (hasMarkdownTable(normalized)) return { shouldRender: true, reason: "table" };
	if (hasLatexMath(normalized)) return { shouldRender: true, reason: "math" };

	return { shouldRender: false, reason: "short_text" };
}

/**
 * Register safe offline LaTeX block & inline rules onto a markdown-it instance.
 */
function applyKatexMathPlugin(md: InstanceType<typeof MarkdownIt>, onMathSeen: () => void): void {
	const renderKatex = (latex: string, displayMode: boolean): string => {
		onMathSeen();
		try {
			return katex.renderToString(latex.trim(), {
				displayMode,
				throwOnError: false,
				strict: "ignore",
				trust: false,
				maxExpand: 1000,
				output: "html",
			});
		} catch {
			return `<code class="math-fallback">${escapeHtml(latex)}</code>`;
		}
	};

	// Block math: $$...$$ and \[...\]
	md.block.ruler.after(
		"blockquote",
		"math_block",
		(state, startLine, endLine, silent) => {
			const startPos = state.bMarks[startLine] + state.tShift[startLine];
			const maxPos = state.eMarks[startLine];
			const firstLine = state.src.slice(startPos, maxPos);

			let openDelim = "";
			let closeDelim = "";
			if (firstLine.startsWith("$$")) {
				openDelim = "$$";
				closeDelim = "$$";
			} else if (firstLine.startsWith("\\[")) {
				openDelim = "\\[";
				closeDelim = "\\]";
			} else {
				return false;
			}

			// Single-line display math: $$ ... $$ or \[ ... \]
			const afterOpen = firstLine.slice(openDelim.length);
			const sameLineCloseIdx = afterOpen.indexOf(closeDelim);
			if (sameLineCloseIdx >= 0 && afterOpen.slice(sameLineCloseIdx + closeDelim.length).trim() === "") {
				const content = afterOpen.slice(0, sameLineCloseIdx).trim();
				if (!content) return false;
				if (silent) return true;
				const token = state.push("math_block", "math", 0);
				token.block = true;
				token.content = content;
				token.map = [startLine, startLine + 1];
				state.line = startLine + 1;
				return true;
			}

			// Multi-line display math
			let nextLine = startLine;
			let foundClose = false;
			const lines: string[] = [];
			if (afterOpen.trim()) lines.push(afterOpen);

			while (++nextLine < endLine) {
				const lineStart = state.bMarks[nextLine] + state.tShift[nextLine];
				const lineMax = state.eMarks[nextLine];
				const lineText = state.src.slice(lineStart, lineMax);
				const closeIdx = lineText.indexOf(closeDelim);
				if (closeIdx >= 0 && lineText.slice(closeIdx + closeDelim.length).trim() === "") {
					const beforeClose = lineText.slice(0, closeIdx);
					if (beforeClose.trim()) lines.push(beforeClose);
					foundClose = true;
					break;
				}
				lines.push(lineText);
			}

			if (!foundClose) return false;
			if (silent) return true;

			const token = state.push("math_block", "math", 0);
			token.block = true;
			token.content = lines.join("\n").trim();
			token.map = [startLine, nextLine + 1];
			state.line = nextLine + 1;
			return true;
		},
		{ alt: ["paragraph", "reference", "blockquote", "list"] },
	);

	// Inline math: $$...$$, \(...\), $...$
	md.inline.ruler.after("escape", "math_inline", (state, silent) => {
		const src = state.src;
		const pos = state.pos;
		const max = state.posMax;

		// 1. Inline \( ... \)
		if (src.startsWith("\\(", pos)) {
			const end = src.indexOf("\\)", pos + 2);
			if (end > pos + 2) {
				const content = src.slice(pos + 2, end).trim();
				if (content) {
					if (!silent) {
						const token = state.push("math_inline", "math", 0);
						token.content = content;
					}
					state.pos = end + 2;
					return true;
				}
			}
			return false;
		}

		// 2. Inline \[ ... \]
		if (src.startsWith("\\[", pos)) {
			const end = src.indexOf("\\]", pos + 2);
			if (end > pos + 2) {
				const content = src.slice(pos + 2, end).trim();
				if (content) {
					if (!silent) {
						const token = state.push("math_block", "math", 0);
						token.content = content;
					}
					state.pos = end + 2;
					return true;
				}
			}
			return false;
		}

		if (src[pos] !== "$") return false;
		// Skip escaped \$
		if (pos > 0 && src[pos - 1] === "\\") return false;

		// 3. Inline $$...$$
		if (src[pos + 1] === "$") {
			let end = pos + 2;
			while (end < max - 1) {
				if (src[end] === "$" && src[end + 1] === "$" && src[end - 1] !== "\\") {
					const content = src.slice(pos + 2, end).trim();
					if (content) {
						if (!silent) {
							const token = state.push("math_block", "math", 0);
							token.content = content;
						}
						state.pos = end + 2;
						return true;
					}
					return false;
				}
				end++;
			}
			return false;
		}

		// 4. Inline $...$
		if (pos > 0 && /\d/.test(src[pos - 1])) return false;
		let end = pos + 1;
		while (end < max) {
			if (src[end] === "\n") return false;
			if (src[end] === "$" && src[end - 1] !== "\\") {
				if (end + 1 < max && (src[end + 1] === "$" || /\d/.test(src[end + 1]))) {
					return false;
				}
				const inner = src.slice(pos + 1, end);
				if (!isValidInlineDollarMath(inner)) return false;
				if (!silent) {
					const token = state.push("math_inline", "math", 0);
					token.content = inner;
				}
				state.pos = end + 1;
				return true;
			}
			end++;
		}
		return false;
	});

	md.renderer.rules.math_block = (tokens, idx) => {
		const rendered = renderKatex(tokens[idx].content, true);
		return `<div class="math-block">${rendered}</div>\n`;
	};

	md.renderer.rules.math_inline = (tokens, idx) => {
		return `<span class="math-inline">${renderKatex(tokens[idx].content, false)}</span>`;
	};
}

/**
 * Convert untrusted LLM Markdown into sanitized HTML with offline syntax
 * highlighting and offline KaTeX math. Raw HTML is strictly disabled (`html: false`)
 * and Markdown images/unsafe protocols are neutralized before reaching Chrome.
 */
export function renderMarkdownToSafeHtml(rawMarkdown: string): SafeMarkdownHtmlResult {
	let hasMath = false;

	const md = new MarkdownIt({
		html: false,
		xhtmlOut: false,
		breaks: true,
		linkify: true,
		typographer: false,
	});

	// Only permit safe http(s) links (neutralizes javascript:, file:, data:, vbscript:)
	md.validateLink = (url: string) => /^https?:\/\//i.test(url.trim());

	// Neutralize Markdown images so model output can never trigger external or file:// loads
	md.renderer.rules.image = (tokens, idx) => {
		const token = tokens[idx];
		const alt = token.content?.trim() || "外部图片已省略";
		return `<span class="md-img-placeholder">[图片: ${escapeHtml(alt)}]</span>`;
	};

	// Wrap tables in a container for clean rounded borders & row-level pagination
	md.renderer.rules.table_open = () => '<div class="table-wrap"><table>';
	md.renderer.rules.table_close = () => "</table></div>\n";

	// Custom fenced code block renderer with offline highlight.js + per-line divs for clean pagination
	md.renderer.rules.fence = (tokens, idx) => {
		const token = tokens[idx];
		const info = token.info ? token.info.trim() : "";
		const lang = info.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
		const code = token.content;

		let highlighted: string;
		if (lang && hljs.getLanguage(lang)) {
			try {
				highlighted = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
			} catch {
				highlighted = escapeHtml(code);
			}
		} else {
			highlighted = escapeHtml(code);
		}

		const linesHtml = wrapHighlightedLines(highlighted);
		const safeLang = lang.replace(/[^a-zA-Z0-9_+#.-]/g, "").slice(0, 24);
		const headerHtml = safeLang ? `<div class="code-header"><span>${escapeHtml(safeLang)}</span></div>` : "";
		return `<pre class="code-block" data-lang="${escapeHtml(safeLang)}">${headerHtml}<code class="hljs">${linesHtml}</code></pre>\n`;
	};

	// Indented code block (same clean line-wrapped style)
	md.renderer.rules.code_block = (tokens, idx) => {
		const linesHtml = wrapHighlightedLines(escapeHtml(tokens[idx].content));
		return `<pre class="code-block"><code class="hljs">${linesHtml}</code></pre>\n`;
	};

	applyKatexMathPlugin(md, () => {
		hasMath = true;
	});

	const bodyHtml = md.render(rawMarkdown.replace(/\r\n/g, "\n"));
	return { bodyHtml, hasMath };
}

const CARD_BASE_CSS = `
:root {
	--bg-outer: #F3EFE6;
	--bg-card: #FAF7F0;
	--bg-code: #EFECE4;
	--bg-code-header: #E7E2D6;
	--bg-quote: #F4EFE4;
	--bg-table-head: #ECE4D5;
	--bg-table-stripe: #F5F0E6;
	--bg-inline-code: #EDE7DA;
	--border-card: #E5DDD0;
	--border-soft: #DFD7C8;
	--border-table: #DDD4C4;
	--text-primary: #2C2824;
	--text-heading: #1F1B17;
	--text-secondary: #6F6457;
	--text-muted: #8C7F70;
	--accent-brown: #8C5E3C;
	--accent-bar: #B9926A;
}

* {
	box-sizing: border-box;
}

html, body {
	margin: 0;
	padding: 0;
	background: var(--bg-outer);
	color: var(--text-primary);
	font-family: "Noto Sans CJK SC", "Noto Sans", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Color Emoji", sans-serif;
	font-size: 16px;
	line-height: 1.78;
	-webkit-font-smoothing: antialiased;
	text-rendering: optimizeLegibility;
}

.page-frame {
	width: var(--render-width, 780px);
	background: var(--bg-outer);
	padding: 22px 24px;
}

.card {
	background: var(--bg-card);
	border: 1px solid var(--border-card);
	border-radius: 16px;
	box-shadow: 0 6px 22px rgba(68, 55, 38, 0.065), 0 1px 3px rgba(68, 55, 38, 0.045);
	padding: 28px 34px 26px;
}

.card-body {
	overflow-wrap: anywhere;
	word-break: break-word;
}

.card-body > :first-child {
	margin-top: 0 !important;
}

.card-body > :last-child {
	margin-bottom: 0 !important;
}

h1, h2, h3, h4, h5, h6 {
	color: var(--text-heading);
	font-weight: 700;
	line-height: 1.42;
	margin: 20px 0 10px;
}

h1 {
	font-size: 22px;
	padding-bottom: 8px;
	border-bottom: 1.5px solid var(--border-card);
}

h2 {
	font-size: 19px;
	padding-left: 11px;
	border-left: 3.5px solid var(--accent-bar);
}

h3 {
	font-size: 17px;
	color: #362E26;
}

h4, h5, h6 {
	font-size: 15.5px;
	color: #463C32;
}

p {
	margin: 0 0 12px;
}

strong, b {
	color: #1F1B17;
	font-weight: 700;
}

em, i {
	color: #463D34;
}

a {
	color: var(--accent-brown);
	text-decoration: underline;
	text-decoration-color: rgba(140, 94, 60, 0.42);
	text-underline-offset: 3px;
}

hr {
	border: none;
	border-top: 1px solid var(--border-soft);
	margin: 18px 0;
}

ul, ol {
	margin: 0 0 12px;
	padding-left: 24px;
}

li {
	margin: 4px 0;
}

li::marker {
	color: var(--accent-brown);
	font-weight: 600;
}

li > p {
	margin: 0 0 6px;
}

li > p:last-child {
	margin-bottom: 0;
}

blockquote {
	margin: 12px 0;
	padding: 10px 16px;
	background: var(--bg-quote);
	border-left: 4px solid var(--accent-bar);
	border-radius: 0 8px 8px 0;
	color: #4D4339;
}

blockquote > :first-child {
	margin-top: 0;
}

blockquote > :last-child {
	margin-bottom: 0;
}

code {
	font-family: "Noto Sans Mono CJK SC", "Noto Sans Mono", "JetBrains Mono", Consolas, monospace;
}

:not(pre) > code {
	background: var(--bg-inline-code);
	color: #7A3D22;
	border: 1px solid #E2D9C7;
	border-radius: 5px;
	padding: 1px 6px;
	font-size: 0.87em;
}

pre.code-block {
	margin: 14px 0;
	background: var(--bg-code);
	border: 1px solid var(--border-soft);
	border-radius: 10px;
	overflow: hidden;
	font-size: 13.5px;
	line-height: 1.6;
}

.code-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 5px 14px;
	background: var(--bg-code-header);
	border-bottom: 1px solid var(--border-soft);
	color: var(--text-secondary);
	font-family: "Noto Sans Mono CJK SC", "Noto Sans Mono", monospace;
	font-size: 11.5px;
	font-weight: 600;
	letter-spacing: 0.04em;
	text-transform: uppercase;
}

pre.code-block code.hljs {
	display: block;
	padding: 12px 16px;
	background: transparent;
	color: #2E2924;
	white-space: pre-wrap;
	word-break: break-word;
	tab-size: 4;
}

.code-line {
	min-height: 1.6em;
}

/* Warm eye-care light syntax highlighting palette */
.hljs-comment, .hljs-quote { color: #8A7F72; font-style: italic; }
.hljs-keyword, .hljs-selector-tag, .hljs-subst, .hljs-meta-keyword { color: #8E3B46; font-weight: 600; }
.hljs-string, .hljs-doctag, .hljs-regexp, .hljs-addition { color: #366B47; }
.hljs-number, .hljs-literal, .hljs-built_in, .hljs-builtin-name { color: #9C571E; }
.hljs-title, .hljs-section, .hljs-function .hljs-title, .hljs-class .hljs-title { color: #2D5A7B; font-weight: 600; }
.hljs-type, .hljs-attr, .hljs-attribute, .hljs-variable, .hljs-template-variable, .hljs-property { color: #6B4A78; }
.hljs-symbol, .hljs-bullet, .hljs-link, .hljs-meta { color: #7C5B2B; }
.hljs-deletion { color: #9F3A38; background: rgba(159, 58, 56, 0.08); }
.hljs-emphasis { font-style: italic; }
.hljs-strong { font-weight: 700; }

.table-wrap {
	margin: 14px 0;
	border: 1px solid var(--border-table);
	border-radius: 10px;
	overflow: hidden;
}

table {
	width: 100%;
	border-collapse: collapse;
	font-size: 14.5px;
	line-height: 1.62;
	table-layout: auto;
}

thead th {
	background: var(--bg-table-head);
	color: #362C23;
	font-weight: 700;
	text-align: left;
	padding: 9px 13px;
	border-bottom: 1px solid #D8CCB8;
	border-right: 1px solid #E3D9C7;
}

thead th:last-child, tbody td:last-child {
	border-right: none;
}

tbody td {
	padding: 8px 13px;
	border-bottom: 1px solid #EAE2D3;
	border-right: 1px solid #EFE8DA;
	vertical-align: top;
}

tbody tr:nth-child(even) td {
	background: var(--bg-table-stripe);
}

tbody tr:last-child td {
	border-bottom: none;
}

.math-block {
	margin: 14px 0;
	padding: 10px 14px;
	background: #F5F1E7;
	border: 1px solid #EAE2D2;
	border-radius: 8px;
	text-align: center;
	overflow: hidden;
}

.math-block .katex-display {
	margin: 0;
}

.math-inline .katex {
	font-size: 1.04em;
}

.md-img-placeholder {
	display: inline-block;
	padding: 1px 8px;
	border-radius: 6px;
	background: #EFE9DC;
	border: 1px dashed #CFC3AE;
	color: var(--text-secondary);
	font-size: 0.9em;
}

.page-footer {
	margin-top: 18px;
	padding-top: 10px;
	border-top: 1px solid #ECE5D8;
	text-align: right;
	font-size: 12px;
	font-weight: 500;
	letter-spacing: 0.08em;
	color: var(--text-muted);
	font-variant-numeric: tabular-nums;
}
`;

/**
 * Build a complete self-contained HTML document with strict CSP and warm beige
 * eye-care styling. All CSS & KaTeX fonts are embedded offline.
 */
export function buildCardDocumentHtml(rawMarkdown: string, widthPx = 780): string {
	const { bodyHtml, hasMath } = renderMarkdownToSafeHtml(rawMarkdown);
	const katexCss = hasMath ? getInlinedKatexCss() : "";
	return [
		"<!DOCTYPE html>",
		'<html lang="zh-CN">',
		"<head>",
		'<meta charset="utf-8">',
		`<meta http-equiv="Content-Security-Policy" content="${STRICT_CSP}">`,
		"<style>",
		`:root { --render-width: ${widthPx}px; }`,
		katexCss,
		CARD_BASE_CSS,
		"</style>",
		"</head>",
		"<body>",
		'<div id="measure-root" class="page-frame"><article class="card"><div class="card-body" id="source-content">',
		bodyHtml,
		"</div></article></div>",
		'<div id="pages-root"></div>',
		"</body>",
		"</html>",
	].join("\n");
}

interface CdpPending {
	resolve: (result: unknown) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
}

interface CdpEventMessage {
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
}

class CdpClient {
	private nextId = 1;
	private pending = new Map<number, CdpPending>();
	private eventHandlers = new Set<(ev: CdpEventMessage) => void>();
	private closed = false;

	constructor(private readonly ws: WebSocket) {
		ws.on("message", (raw) => {
			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
			} catch {
				return;
			}
			if (typeof msg.id === "number") {
				const entry = this.pending.get(msg.id);
				if (!entry) return;
				this.pending.delete(msg.id);
				clearTimeout(entry.timer);
				if (msg.error && typeof msg.error === "object") {
					const errObj = msg.error as Record<string, unknown>;
					entry.reject(new Error(`CDP error (${String(errObj.code ?? "")}): ${String(errObj.message ?? "unknown")}`));
				} else {
					entry.resolve(msg.result);
				}
				return;
			}
			if (typeof msg.method === "string") {
				const ev: CdpEventMessage = {
					method: msg.method,
					params: (msg.params as Record<string, unknown> | undefined) ?? undefined,
					sessionId: typeof msg.sessionId === "string" ? msg.sessionId : undefined,
				};
				for (const handler of this.eventHandlers) {
					handler(ev);
				}
			}
		});

		const failAll = (reason: string) => {
			this.closed = true;
			for (const entry of this.pending.values()) {
				clearTimeout(entry.timer);
				entry.reject(new Error(reason));
			}
			this.pending.clear();
		};
		ws.on("close", () => failAll("Chrome CDP WebSocket closed"));
		ws.on("error", (err) => failAll(`Chrome CDP WebSocket error: ${err.message}`));
	}

	isOpen(): boolean {
		return !this.closed && this.ws.readyState === WebSocket.OPEN;
	}

	onEvent(handler: (ev: CdpEventMessage) => void): () => void {
		this.eventHandlers.add(handler);
		return () => {
			this.eventHandlers.delete(handler);
		};
	}

	send<T = Record<string, unknown>>(
		method: string,
		params?: Record<string, unknown>,
		sessionId?: string,
		timeoutMs = 20_000,
	): Promise<T> {
		if (!this.isOpen()) {
			return Promise.reject(new Error("Chrome CDP connection is not open"));
		}
		const id = this.nextId++;
		const payload: Record<string, unknown> = { id, method };
		if (params) payload.params = params;
		if (sessionId) payload.sessionId = sessionId;

		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP timeout on ${method}`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => resolve(v as T),
				reject,
				timer,
			});
			this.ws.send(JSON.stringify(payload));
		});
	}

	async close(): Promise<void> {
		this.closed = true;
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(new Error("CDP client closed"));
		}
		this.pending.clear();
		if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
			await new Promise<void>((resolve) => {
				this.ws.once("close", () => resolve());
				this.ws.close();
				setTimeout(resolve, 1000);
			});
		}
	}
}

function resolveChromeExecutable(preferred?: string): string {
	const candidates = [
		preferred,
		process.env.CHROME_PATH,
		...(process.platform === "win32"
			? [
					"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
					"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
					"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
					"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
				]
			: process.platform === "darwin"
				? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
				: [
						"/usr/bin/google-chrome",
						"/usr/bin/google-chrome-stable",
						"/usr/bin/chromium",
						"/usr/bin/chromium-browser",
					]),
	].filter((c): c is string => Boolean(c && c.trim()));

	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	throw new Error(`No Chrome/Chromium executable found (checked: ${candidates.join(", ")})`);
}

/**
 * Browser-side layout & block-boundary pagination script executed exclusively
 * via DevTools `Runtime.evaluate` while page script execution is disabled.
 */
function buildPaginationEvalScript(pageMaxHeightPx: number): string {
	return `(async () => {
		if (document.fonts && document.fonts.ready) {
			await document.fonts.ready;
		}
		const source = document.getElementById("source-content");
		const measureRoot = document.getElementById("measure-root");
		const pagesRoot = document.getElementById("pages-root");
		if (!source || !measureRoot || !pagesRoot) {
			const rect = document.body.getBoundingClientRect();
			return [{ x: 0, y: 0, width: Math.ceil(rect.width || 780), height: Math.max(100, Math.ceil(rect.height || 100)) }];
		}

		// Scale down any oversized display equation so it fits card inner width cleanly
		const innerWidth = source.clientWidth || 660;
		for (const mb of source.querySelectorAll(".math-block")) {
			const k = mb.querySelector(".katex-display, .katex");
			if (!k) continue;
			const kw = k.scrollWidth;
			const avail = Math.max(200, innerWidth - 28);
			if (kw > avail) {
				const ratio = Math.max(0.55, avail / kw);
				k.style.fontSize = (ratio * 100).toFixed(1) + "%";
			}
		}

		const PAGE_MAX_HEIGHT = ${Math.max(400, Math.floor(pageMaxHeightPx))};
		// Outer padding (44) + card padding (54) + border (2) + footer reserve (42)
		const CHROME_OVERHEAD = 144;
		const MAX_BODY_HEIGHT = Math.max(220, PAGE_MAX_HEIGHT - CHROME_OVERHEAD);

		const totalMeasureRect = measureRoot.getBoundingClientRect();
		// Fast path: fits comfortably on a single page without needing a page footer
		if (Math.ceil(totalMeasureRect.height) <= PAGE_MAX_HEIGHT) {
			return [{
				x: totalMeasureRect.left + window.scrollX,
				y: totalMeasureRect.top + window.scrollY,
				width: Math.ceil(totalMeasureRect.width),
				height: Math.ceil(totalMeasureRect.height),
			}];
		}

		const createPage = () => {
			const frame = document.createElement("div");
			frame.className = "page-frame";
			const card = document.createElement("article");
			card.className = "card";
			const body = document.createElement("div");
			body.className = "card-body";
			card.appendChild(body);
			frame.appendChild(card);
			pagesRoot.appendChild(frame);
			return { frame, card, body };
		};

		const pages = [createPage()];
		const currentPage = () => pages[pages.length - 1];
		const fits = (page) => page.body.scrollHeight <= MAX_BODY_HEIGHT;

		const isHeading = (el) => el && /^H[1-4]$/.test(el.tagName);

		const startNewPageWithOrphanGuard = () => {
			const prev = currentPage();
			let trailingHeading = null;
			if (prev.body.children.length > 1 && isHeading(prev.body.lastElementChild)) {
				trailingHeading = prev.body.lastElementChild;
				prev.body.removeChild(trailingHeading);
			}
			const next = createPage();
			pages.push(next);
			if (trailingHeading) {
				next.body.appendChild(trailingHeading);
			}
			return next;
		};

		const appendWithSplit = (node) => {
			let page = currentPage();
			page.body.appendChild(node);
			if (fits(page)) return;

			// Undo append; if page already has items, try on a fresh page first
			page.body.removeChild(node);
			if (page.body.children.length > 0) {
				page = startNewPageWithOrphanGuard();
				page.body.appendChild(node);
				if (fits(page)) return;
				page.body.removeChild(node);
			}

			// Oversized single element: split along clean structural boundaries
			if (node.tagName === "PRE" && node.classList.contains("code-block")) {
				const header = node.querySelector(".code-header");
				const codeEl = node.querySelector("code.hljs");
				const lines = codeEl ? Array.from(codeEl.children) : [];
				if (lines.length > 1) {
					const lang = node.getAttribute("data-lang") || "";
					let chunkIdx = 0;
					const makePre = () => {
						const pre = document.createElement("pre");
						pre.className = "code-block";
						pre.setAttribute("data-lang", lang);
						if (header) {
							const h = header.cloneNode(true);
							if (chunkIdx > 0) {
								const sp = h.querySelector("span");
								if (sp) sp.textContent = sp.textContent + " (续)";
							}
							pre.appendChild(h);
						}
						const code = document.createElement("code");
						code.className = "hljs";
						pre.appendChild(code);
						chunkIdx++;
						return { pre, code };
					};
					let cur = makePre();
					currentPage().body.appendChild(cur.pre);
					for (const line of lines) {
						cur.code.appendChild(line);
						if (!fits(currentPage()) && cur.code.children.length > 1) {
							cur.code.removeChild(line);
							const np = createPage();
							pages.push(np);
							cur = makePre();
							np.body.appendChild(cur.pre);
							cur.code.appendChild(line);
						}
					}
					return;
				}
			}

			if (node.classList && node.classList.contains("table-wrap")) {
				const table = node.querySelector("table");
				const thead = table && table.querySelector("thead");
				const tbody = table && table.querySelector("tbody");
				const rows = tbody ? Array.from(tbody.children) : [];
				if (rows.length > 1) {
					const makeWrap = () => {
						const wrap = document.createElement("div");
						wrap.className = "table-wrap";
						const tbl = document.createElement("table");
						if (thead) tbl.appendChild(thead.cloneNode(true));
						const tb = document.createElement("tbody");
						tbl.appendChild(tb);
						wrap.appendChild(tbl);
						return { wrap, tb };
					};
					let cur = makeWrap();
					currentPage().body.appendChild(cur.wrap);
					for (const row of rows) {
						cur.tb.appendChild(row);
						if (!fits(currentPage()) && cur.tb.children.length > 1) {
							cur.tb.removeChild(row);
							const np = createPage();
							pages.push(np);
							cur = makeWrap();
							np.body.appendChild(cur.wrap);
							cur.tb.appendChild(row);
						}
					}
					return;
				}
			}

			if (node.tagName === "UL" || node.tagName === "OL") {
				const items = Array.from(node.children);
				if (items.length > 1) {
					const tag = node.tagName.toLowerCase();
					let itemNumber = parseInt(node.getAttribute("start") || "1", 10) || 1;
					const makeList = (startAt) => {
						const list = document.createElement(tag);
						if (tag === "ol" && startAt > 1) list.setAttribute("start", String(startAt));
						return list;
					};
					let curList = makeList(itemNumber);
					currentPage().body.appendChild(curList);
					for (const li of items) {
						curList.appendChild(li);
						if (!fits(currentPage()) && curList.children.length > 1) {
							curList.removeChild(li);
							const np = createPage();
							pages.push(np);
							curList = makeList(itemNumber);
							np.body.appendChild(curList);
							curList.appendChild(li);
						}
						itemNumber++;
					}
					return;
				}
			}

			if (node.tagName === "BLOCKQUOTE" && node.children.length > 1) {
				const kids = Array.from(node.children);
				let curQ = document.createElement("blockquote");
				currentPage().body.appendChild(curQ);
				for (const kid of kids) {
					curQ.appendChild(kid);
					if (!fits(currentPage()) && curQ.children.length > 1) {
						curQ.removeChild(kid);
						const np = createPage();
						pages.push(np);
						curQ = document.createElement("blockquote");
						np.body.appendChild(curQ);
						curQ.appendChild(kid);
					}
				}
				return;
			}

			// Oversized plain paragraph without blank lines: split on natural character boundaries
			if (node.tagName === "P" && node.childElementCount === 0 && (node.textContent || "").length > 200) {
				let remaining = node.textContent || "";
				while (remaining.length > 0) {
					let lo = 1;
					let hi = remaining.length;
					let best = 1;
					const probe = document.createElement("p");
					currentPage().body.appendChild(probe);
					while (lo <= hi) {
						const mid = (lo + hi) >> 1;
						probe.textContent = remaining.slice(0, mid);
						if (fits(currentPage())) {
							best = mid;
							lo = mid + 1;
						} else {
							hi = mid - 1;
						}
					}
					// Prefer ending on punctuation or whitespace when not at full remaining length
					if (best < remaining.length) {
						const slice = remaining.slice(0, best);
						const niceCut = Math.max(
							slice.lastIndexOf("。"),
							slice.lastIndexOf("！"),
							slice.lastIndexOf("？"),
							slice.lastIndexOf("；"),
							slice.lastIndexOf(". "),
							slice.lastIndexOf(" "),
						);
						if (niceCut > best * 0.55) {
							best = niceCut + 1;
						}
					}
					probe.textContent = remaining.slice(0, best).trimEnd();
					remaining = remaining.slice(best).trimStart();
					if (remaining.length > 0) {
						const np = createPage();
						pages.push(np);
					}
				}
				return;
			}

			// Fallback: keep indivisible node intact on current page (host will safely tile if still > PAGE_MAX_HEIGHT)
			currentPage().body.appendChild(node);
		};

		const children = Array.from(source.children);
		for (const child of children) {
			appendWithSplit(child);
		}

		// Drop empty trailing pages if any
		while (pages.length > 1 && pages[pages.length - 1].body.children.length === 0) {
			const empty = pages.pop();
			empty.frame.remove();
		}

		if (pages.length > 1) {
			for (let i = 0; i < pages.length; i++) {
				const footer = document.createElement("footer");
				footer.className = "page-footer";
				footer.textContent = (i + 1) + " / " + pages.length;
				pages[i].card.appendChild(footer);
			}
		}

		measureRoot.remove();

		return pages.map((p) => {
			const r = p.frame.getBoundingClientRect();
			return {
				x: r.left + window.scrollX,
				y: r.top + window.scrollY,
				width: Math.ceil(r.width),
				height: Math.ceil(r.height),
			};
		});
	})()`;
}

export class ReplyRenderer {
	private readonly widthPx: number;
	private readonly pageMaxHeightPx: number;
	private readonly deviceScaleFactor: number;
	private readonly idleTimeoutMs: number;
	private readonly renderTimeoutMs: number;
	private readonly chromeExecutablePath?: string;

	private chromeProc: ChildProcess | null = null;
	private cdp: CdpClient | null = null;
	private tmpHomeDir: string | null = null;
	private idleTimer: NodeJS.Timeout | null = null;
	private renderQueue: Promise<unknown> = Promise.resolve();
	private activeRenders = 0;
	private disposed = false;

	constructor(options?: ReplyRendererOptions) {
		this.widthPx = options?.widthPx ?? 780;
		this.pageMaxHeightPx = options?.pageMaxHeightPx ?? 2400;
		this.deviceScaleFactor = options?.deviceScaleFactor ?? 2;
		this.idleTimeoutMs = options?.idleTimeoutMs ?? 180_000;
		this.renderTimeoutMs = options?.renderTimeoutMs ?? 30_000;
		this.chromeExecutablePath = options?.chromeExecutablePath;
	}

	isBrowserRunning(): boolean {
		return Boolean(this.chromeProc && !this.chromeProc.killed && this.cdp?.isOpen());
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
	}

	private scheduleIdleShutdown(): void {
		this.clearIdleTimer();
		if (this.idleTimeoutMs <= 0 || this.disposed) return;
		this.idleTimer = setTimeout(() => {
			if (this.activeRenders === 0) {
				void this.shutdownBrowser();
			}
		}, this.idleTimeoutMs);
		this.idleTimer.unref?.();
	}

	private async ensureBrowser(): Promise<CdpClient> {
		if (this.disposed) {
			throw new Error("ReplyRenderer has been disposed");
		}
		if (this.cdp?.isOpen() && this.chromeProc && this.chromeProc.exitCode === null) {
			return this.cdp;
		}
		await this.shutdownBrowser();

		const chromeBin = resolveChromeExecutable(this.chromeExecutablePath);
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "napicate-chrome-"));
		this.tmpHomeDir = tmpDir;

		const profileDir = path.join(tmpDir, "profile");
		const xdgConfig = path.join(tmpDir, ".config");
		const xdgCache = path.join(tmpDir, ".cache");
		const xdgData = path.join(tmpDir, ".local", "share");
		await Promise.all([
			fs.mkdir(profileDir, { recursive: true }),
			fs.mkdir(xdgConfig, { recursive: true }),
			fs.mkdir(xdgCache, { recursive: true }),
			fs.mkdir(xdgData, { recursive: true }),
		]);

		const args = [
			"--headless",
			"--disable-gpu",
			"--no-sandbox",
			"--disable-setuid-sandbox",
			"--disable-dev-shm-usage",
			"--disable-crash-reporter",
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-extensions",
			"--disable-background-networking",
			"--disable-sync",
			"--disable-translate",
			"--disable-default-apps",
			"--mute-audio",
			"--hide-scrollbars",
			"--font-render-hinting=none",
			"--renderer-process-limit=2",
			// Hard process-level DNS block so Chrome can never resolve external hosts
			"--host-resolver-rules=MAP * ~NOTFOUND",
			"--remote-debugging-port=0",
			`--user-data-dir=${profileDir}`,
			"about:blank",
		];

		const env: NodeJS.ProcessEnv = {
			...process.env,
			HOME: tmpDir,
			XDG_CONFIG_HOME: xdgConfig,
			XDG_CACHE_HOME: xdgCache,
			XDG_DATA_HOME: xdgData,
		};
		delete env.DBUS_SESSION_BUS_ADDRESS;

		const proc = spawn(chromeBin, args, {
			stdio: ["ignore", "ignore", "pipe"],
			env,
		});
		this.chromeProc = proc;

		let wsUrl: string;
		try {
			wsUrl = await new Promise<string>((resolve, reject) => {
				let stderrTail = "";
				const timer = setTimeout(() => {
					reject(new Error(`Timed out waiting for Chrome DevTools endpoint. stderr: ${stderrTail.slice(-500)}`));
				}, 15_000);

				const onData = (chunk: Buffer) => {
					const text = chunk.toString("utf8");
					stderrTail = (stderrTail + text).slice(-4000);
					const m = stderrTail.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
					if (m) {
						clearTimeout(timer);
						proc.stderr?.off("data", onData);
						proc.off("exit", onExit);
						proc.off("error", onErr);
						resolve(m[1]);
					}
				};
				const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
					clearTimeout(timer);
					reject(new Error(`Chrome exited before DevTools ready (code=${code}, signal=${signal}): ${stderrTail.slice(-500)}`));
				};
				const onErr = (err: Error) => {
					clearTimeout(timer);
					reject(err);
				};

				proc.stderr?.on("data", onData);
				proc.once("exit", onExit);
				proc.once("error", onErr);
			});

			const ws = await new Promise<WebSocket>((resolve, reject) => {
				const socket = new WebSocket(wsUrl);
				const timer = setTimeout(() => {
					socket.terminate();
					reject(new Error("Timed out connecting to Chrome CDP WebSocket"));
				}, 10_000);
				socket.once("open", () => {
					clearTimeout(timer);
					resolve(socket);
				});
				socket.once("error", (err) => {
					clearTimeout(timer);
					reject(err);
				});
			});

			this.cdp = new CdpClient(ws);
			proc.once("exit", () => {
				if (this.chromeProc === proc) {
					this.chromeProc = null;
					this.cdp = null;
				}
			});
			return this.cdp;
		} catch (err) {
			await this.shutdownBrowser();
			throw err;
		}
	}

	async renderMarkdownToPngPages(rawMarkdown: string): Promise<RenderedPageResult> {
		const html = buildCardDocumentHtml(rawMarkdown, this.widthPx);
		return this.renderHtmlDocument(html, { paginate: true });
	}

	/**
	 * Render an HTML document inside an isolated incognito Chrome context with
	 * script execution disabled and all network/file requests aborted via CDP Fetch.
	 */
	async renderHtmlDocument(
		html: string,
		options?: { paginate?: boolean; inspectEval?: string },
	): Promise<RenderedPageResult & { inspectResult?: unknown }> {
		const task = this.renderQueue.then(() => this.runRenderSerialized(html, options));
		this.renderQueue = task.catch(() => {});
		return task;
	}

	private async runRenderSerialized(
		html: string,
		options?: { paginate?: boolean; inspectEval?: string },
	): Promise<RenderedPageResult & { inspectResult?: unknown }> {
		this.clearIdleTimer();
		this.activeRenders++;
		let browserContextId: string | undefined;
		let targetId: string | undefined;
		let unsubscribeEvents: (() => void) | undefined;

		try {
			const cdp = await this.ensureBrowser();

			const ctxRes = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", {
				disposeOnDetach: true,
			});
			browserContextId = ctxRes.browserContextId;

			const targetRes = await cdp.send<{ targetId: string }>("Target.createTarget", {
				url: "about:blank",
				browserContextId,
			});
			targetId = targetRes.targetId;

			const attachRes = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
				targetId,
				flatten: true,
			});
			const sessionId = attachRes.sessionId;

			const blockedRequests: string[] = [];

			// Intercept and abort EVERY network / file request initiated by the document
			unsubscribeEvents = cdp.onEvent((ev) => {
				if (ev.sessionId !== sessionId) return;
				if (ev.method === "Fetch.requestPaused" && ev.params) {
					const requestId = String(ev.params.requestId ?? "");
					const req = (ev.params.request as Record<string, unknown> | undefined) ?? {};
					const url = String(req.url ?? "");
					if (url === "about:blank" || url.startsWith("data:font/")) {
						void cdp.send("Fetch.continueRequest", { requestId }, sessionId).catch(() => {});
					} else {
						blockedRequests.push(url);
						void cdp
							.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId)
							.catch(() => {});
					}
				}
			});

			await cdp.send("Page.enable", undefined, sessionId);
			await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
			await cdp.send("Emulation.setScriptExecutionDisabled", { value: true }, sessionId);
			await cdp.send(
				"Emulation.setDeviceMetricsOverride",
				{
					width: this.widthPx,
					height: 1000,
					deviceScaleFactor: this.deviceScaleFactor,
					mobile: false,
				},
				sessionId,
			);

			const frameTree = await cdp.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree", undefined, sessionId);
			const frameId = frameTree.frameTree.frame.id;
			await cdp.send("Page.setDocumentContent", { frameId, html }, sessionId, this.renderTimeoutMs);

			// Allow one animation frame for fonts & layout to settle
			const evalExpr = options?.paginate !== false ? buildPaginationEvalScript(this.pageMaxHeightPx) : `
				(async () => {
					if (document.fonts && document.fonts.ready) await document.fonts.ready;
					const r = document.body.getBoundingClientRect();
					return [{ x: 0, y: 0, width: ${this.widthPx}, height: Math.max(120, Math.ceil(r.height || 120)) }];
				})()
			`;

			const evalRes = await cdp.send<{
				result?: { value?: Array<{ x: number; y: number; width: number; height: number }> };
				exceptionDetails?: { text?: string };
			}>(
				"Runtime.evaluate",
				{
					expression: evalExpr,
					awaitPromise: true,
					returnByValue: true,
				},
				sessionId,
				this.renderTimeoutMs,
			);

			if (evalRes.exceptionDetails) {
				throw new Error(`Pagination layout error: ${evalRes.exceptionDetails.text ?? "unknown"}`);
			}

			let inspectResult: unknown;
			if (options?.inspectEval) {
				const inspectRes = await cdp.send<{ result?: { value?: unknown } }>(
					"Runtime.evaluate",
					{
						expression: options.inspectEval,
						awaitPromise: true,
						returnByValue: true,
					},
					sessionId,
					10_000,
				);
				inspectResult = inspectRes.result?.value;
			}

			const rects = evalRes.result?.value ?? [{ x: 0, y: 0, width: this.widthPx, height: 600 }];
			const pages: Buffer[] = [];

			for (const rect of rects) {
				const totalHeight = Math.max(80, Math.ceil(rect.height));
				const tileWidth = Math.max(100, Math.ceil(rect.width || this.widthPx));

				// Safety tile split if an indivisible single block still exceeds pageMaxHeightPx
				let offsetY = 0;
				while (offsetY < totalHeight) {
					const sliceHeight = Math.min(this.pageMaxHeightPx, totalHeight - offsetY);
					const shot = await cdp.send<{ data: string }>(
						"Page.captureScreenshot",
						{
							format: "png",
							fromSurface: true,
							captureBeyondViewport: true,
							clip: {
								x: rect.x,
								y: rect.y + offsetY,
								width: tileWidth,
								height: sliceHeight,
								scale: 1,
							},
						},
						sessionId,
						this.renderTimeoutMs,
					);
					pages.push(Buffer.from(shot.data, "base64"));
					offsetY += sliceHeight;
				}
			}

			return {
				pages,
				pageCount: pages.length,
				blockedRequests,
				inspectResult,
			};
		} finally {
			unsubscribeEvents?.();
			if (this.cdp?.isOpen()) {
				if (targetId) {
					await this.cdp.send("Target.closeTarget", { targetId }).catch(() => {});
				}
				if (browserContextId) {
					await this.cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
				}
			}
			this.activeRenders--;
			if (this.activeRenders === 0) {
				this.scheduleIdleShutdown();
			}
		}
	}

	async shutdownBrowser(): Promise<void> {
		this.clearIdleTimer();
		const cdp = this.cdp;
		const proc = this.chromeProc;
		const tmpDir = this.tmpHomeDir;
		this.cdp = null;
		this.chromeProc = null;
		this.tmpHomeDir = null;

		if (cdp) {
			await cdp.close().catch(() => {});
		}
		if (proc && proc.exitCode === null && !proc.killed) {
			await new Promise<void>((resolve) => {
				const killTimer = setTimeout(() => {
					try {
						proc.kill("SIGKILL");
					} catch {
						// ignore
					}
					resolve();
				}, 2000);
				proc.once("exit", () => {
					clearTimeout(killTimer);
					resolve();
				});
				try {
					proc.kill("SIGTERM");
				} catch {
					clearTimeout(killTimer);
					resolve();
				}
			});
		}
		if (tmpDir) {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.shutdownBrowser();
	}
}
