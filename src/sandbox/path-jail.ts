import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { EditOperations, LsOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";

function makeError(code: string, message: string): NodeJS.ErrnoException {
	const err = new Error(message) as NodeJS.ErrnoException;
	err.code = code;
	return err;
}

/** Map `/workspace` virtual paths (from bwrap context) onto the host workspace root and reject escapes. */
export async function resolveJailedPath(workspaceRoot: string, rawPath: string): Promise<string> {
	if (!rawPath || rawPath.includes("\0")) {
		throw makeError("EACCES", `Invalid path: ${rawPath}`);
	}

	const realRoot = await fs.realpath(workspaceRoot);
	let normalizedInput = rawPath.trim();

	if (normalizedInput === "/workspace") {
		normalizedInput = ".";
	} else if (normalizedInput.startsWith("/workspace/")) {
		normalizedInput = normalizedInput.slice("/workspace/".length);
	}

	let candidate: string;
	if (path.isAbsolute(normalizedInput)) {
		const resolvedAbs = path.resolve(normalizedInput);
		const resolvedRoot = path.resolve(workspaceRoot);
		if (resolvedAbs === resolvedRoot || resolvedAbs.startsWith(resolvedRoot + path.sep)) {
			candidate = resolvedAbs;
		} else if (resolvedAbs === realRoot || resolvedAbs.startsWith(realRoot + path.sep)) {
			candidate = resolvedAbs;
		} else {
			throw makeError("EACCES", `Access denied outside workspace: ${rawPath}`);
		}
	} else {
		candidate = path.resolve(realRoot, normalizedInput);
	}

	// Walk up to the deepest existing ancestor to verify no symlink escapes workspaceRoot.
	const remainder: string[] = [];
	let probe = candidate;
	while (true) {
		try {
			const realProbe = await fs.realpath(probe);
			if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) {
				throw makeError("EACCES", `Symlink/path escapes workspace: ${rawPath}`);
			}
			const finalPath = remainder.length > 0 ? path.join(realProbe, ...remainder.reverse()) : realProbe;
			const finalResolved = path.resolve(finalPath);
			if (finalResolved !== realRoot && !finalResolved.startsWith(realRoot + path.sep)) {
				throw makeError("EACCES", `Resolved path escapes workspace: ${rawPath}`);
			}
			return finalResolved;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") {
				throw err;
			}
			const parent = path.dirname(probe);
			if (parent === probe) {
				throw makeError("EACCES", `Path escapes workspace: ${rawPath}`);
			}
			remainder.push(path.basename(probe));
			probe = parent;
		}
	}
}

export async function getDirectorySizeBytes(dir: string): Promise<number> {
	let total = 0;
	let entries;
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw err;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) {
			total += await getDirectorySizeBytes(full);
		} else if (entry.isFile()) {
			const st = await fs.lstat(full);
			total += st.size;
		}
	}
	return total;
}

export async function assertWithinQuota(quotaRoot: string, quotaBytes: number, extraBytes = 0): Promise<void> {
	const current = await getDirectorySizeBytes(quotaRoot);
	if (current + extraBytes > quotaBytes) {
		const usedMb = (current / (1024 * 1024)).toFixed(1);
		const quotaMb = (quotaBytes / (1024 * 1024)).toFixed(0);
		throw makeError(
			"ENOSPC",
			`Workspace quota exceeded (${usedMb} MB / ${quotaMb} MB). Run /clean or delete unused files first.`,
		);
	}
}

async function detectImageMimeFromMagic(filePath: string): Promise<string | null> {
	const fh = await fs.open(filePath, "r");
	try {
		const buf = Buffer.alloc(12);
		const { bytesRead } = await fh.read(buf, 0, 12, 0);
		if (bytesRead >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
			return "image/png";
		}
		if (bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
			return "image/jpeg";
		}
		if (bytesRead >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) {
			return "image/gif";
		}
		if (bytesRead >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
			return "image/webp";
		}
		return null;
	} finally {
		await fh.close();
	}
}

export function createJailedReadOperations(workspaceRoot: string): ReadOperations {
	return {
		async readFile(absolutePath: string): Promise<Buffer> {
			const safe = await resolveJailedPath(workspaceRoot, absolutePath);
			return fs.readFile(safe);
		},
		async access(absolutePath: string): Promise<void> {
			const safe = await resolveJailedPath(workspaceRoot, absolutePath);
			await fs.access(safe, fsConstants.R_OK);
		},
		async detectImageMimeType(absolutePath: string): Promise<string | null> {
			const safe = await resolveJailedPath(workspaceRoot, absolutePath);
			return detectImageMimeFromMagic(safe);
		},
	};
}

export function createJailedWriteOperations(
	workspaceRoot: string,
	quotaBytes: number,
	quotaRoot = workspaceRoot,
): WriteOperations {
	return {
		async writeFile(absolutePath: string, content: string): Promise<void> {
			const safe = await resolveJailedPath(workspaceRoot, absolutePath);
			await assertWithinQuota(quotaRoot, quotaBytes, Buffer.byteLength(content, "utf8"));
			await fs.mkdir(path.dirname(safe), { recursive: true });
			await fs.writeFile(safe, content, "utf8");
		},
		async mkdir(dir: string): Promise<void> {
			const safe = await resolveJailedPath(workspaceRoot, dir);
			await fs.mkdir(safe, { recursive: true });
		},
	};
}

export function createJailedEditOperations(
	workspaceRoot: string,
	quotaBytes: number,
	quotaRoot = workspaceRoot,
): EditOperations {
	return {
		async readFile(absolutePath: string): Promise<Buffer> {
			const safe = await resolveJailedPath(workspaceRoot, absolutePath);
			return fs.readFile(safe);
		},
		async writeFile(absolutePath: string, content: string): Promise<void> {
			const safe = await resolveJailedPath(workspaceRoot, absolutePath);
			await assertWithinQuota(quotaRoot, quotaBytes, Buffer.byteLength(content, "utf8"));
			await fs.writeFile(safe, content, "utf8");
		},
		async access(absolutePath: string): Promise<void> {
			const safe = await resolveJailedPath(workspaceRoot, absolutePath);
			await fs.access(safe, fsConstants.R_OK | fsConstants.W_OK);
		},
	};
}

export function createJailedLsOperations(workspaceRoot: string): LsOperations {
	return {
		async exists(absolutePath: string): Promise<boolean> {
			try {
				const safe = await resolveJailedPath(workspaceRoot, absolutePath);
				await fs.lstat(safe);
				return true;
			} catch {
				return false;
			}
		},
		async stat(absolutePath: string): Promise<{ isDirectory: () => boolean }> {
			const safe = await resolveJailedPath(workspaceRoot, absolutePath);
			return fs.lstat(safe);
		},
		async readdir(absolutePath: string): Promise<string[]> {
			const safe = await resolveJailedPath(workspaceRoot, absolutePath);
			return fs.readdir(safe);
		},
	};
}
