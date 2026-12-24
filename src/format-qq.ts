/**
 * Convert Markdown-heavy LLM output into clean plain text suitable for QQ mobile/desktop clients,
 * which do not render Markdown syntax.
 */
export function formatForQQ(raw: string): string {
	let text = raw.replace(/\r\n/g, "\n").trim();
	if (!text) return "";

	// 1. Strip fenced code block markers ```lang ... ``` while keeping inner code readable
	text = text.replace(/```[a-zA-Z0-9_+-]*\n?([\s\S]*?)```/g, (_m, inner: string) => {
		const cleaned = inner.replace(/^\n+|\n+$/g, "");
		return cleaned ? `\n${cleaned}\n` : "";
	});

	const lines = text.split("\n");
	const outLines: string[] = [];

	for (const line of lines) {
		// Drop Markdown horizontal rules (---, ***, ___)
		if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
			continue;
		}
		// Drop Markdown table divider rows (| --- | :---: |)
		if (/^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line)) {
			continue;
		}

		let l = line;

		// Convert Markdown table rows `| a | b |` -> `a | b`
		if (/^\s*\|.*\|\s*$/.test(l)) {
			l = l
				.trim()
				.replace(/^\|/, "")
				.replace(/\|$/, "")
				.split("|")
				.map((cell) => cell.trim())
				.join(" | ");
		}

		// Convert headings `### Title` -> `【Title】`
		l = l.replace(/^\s*#{1,6}\s+(.+?)\s*#*$/, "【$1】");

		// Convert blockquote `> text` -> `「text」` or plain `| text`
		l = l.replace(/^\s*>\s?(.*)$/, "│ $1");

		// Convert unordered list markers `- item` / `* item` -> `• item`
		l = l.replace(/^(\s*)[-*+]\s+/, "$1• ");

		// Convert Markdown links `[label](url)` -> `label (url)` (avoid duplicating when label == url)
		l = l.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label: string, url: string) => {
			const cleanLabel = label.trim();
			return cleanLabel === url ? url : `${cleanLabel} (${url})`;
		});

		// Strip Markdown bold / strikethrough / inline code (leave single underscores intact for snake_case & URLs)
		l = l.replace(/\*\*([^*\n]+?)\*\*/g, "$1");
		l = l.replace(/__([^_\n]+?)__/g, "$1");
		l = l.replace(/~~([^~\n]+?)~~/g, "$1");
		l = l.replace(/`([^`\n]+?)`/g, "$1");

		// Strip `*italic*` only when not touching spaces inside (avoids math like 2 * 3 * 4)
		l = l.replace(/(^|[\s(（【「])\*([^\s*][^*\n]*?[^\s*]|[^\s*])\*(?=[\s).,，。！？；：）】」]|$)/g, "$1$2");

		outLines.push(l.trimEnd());
	}

	return outLines
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
