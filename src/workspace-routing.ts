import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ChatTarget } from "./onebot-server.js";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const GROUP_DIR_RE = /^g_[a-zA-Z0-9_-]+$/;

export interface SceneRouting {
	sessionKey: string;
	/** User root directory used for aggregated quota checks: <workspacesRoot>/users/u_<userId> */
	userRoot: string;
	/** Isolated workspace mounted as /workspace: <userRoot>/private OR <userRoot>/g_<groupId> */
	workspaceDir: string;
	/** Session transcript & cursor directory: <workspacesRoot>/sessions/<sessionKey> */
	sessionDir: string;
	target: ChatTarget;
}

function assertSafeId(value: string | undefined, label: string): string {
	if (!value || !SAFE_ID_RE.test(value)) {
		throw new Error(`Invalid ${label}: ${String(value)}`);
	}
	return value;
}

export function resolveSceneRouting(
	workspacesRoot: string,
	input: { messageType: "private" | "group"; userId: string; groupId?: string },
): SceneRouting {
	const userId = assertSafeId(input.userId, "userId");
	const userRoot = path.join(workspacesRoot, "users", `u_${userId}`);

	if (input.messageType === "private") {
		const sessionKey = `private_${userId}`;
		return {
			sessionKey,
			userRoot,
			workspaceDir: path.join(userRoot, "private"),
			sessionDir: path.join(workspacesRoot, "sessions", sessionKey),
			target: { type: "private", userId },
		};
	}

	const groupId = assertSafeId(input.groupId, "groupId");
	const sessionKey = `group_${groupId}_u_${userId}`;
	return {
		sessionKey,
		userRoot,
		workspaceDir: path.join(userRoot, `g_${groupId}`),
		sessionDir: path.join(workspacesRoot, "sessions", sessionKey),
		target: { type: "group", userId, groupId },
	};
}

async function moveEntryIntoDir(src: string, dst: string): Promise<void> {
	let dstStat;
	try {
		dstStat = await fs.lstat(dst);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			await fs.rename(src, dst);
			return;
		}
		throw err;
	}

	const srcStat = await fs.lstat(src);
	if (srcStat.isDirectory() && dstStat.isDirectory() && !srcStat.isSymbolicLink() && !dstStat.isSymbolicLink()) {
		const children = await fs.readdir(src);
		for (const child of children) {
			await moveEntryIntoDir(path.join(src, child), path.join(dst, child));
		}
		const remaining = await fs.readdir(src);
		if (remaining.length === 0) {
			await fs.rmdir(src);
		}
		return;
	}

	const parent = path.dirname(dst);
	const base = path.basename(dst);
	const altDst = path.join(parent, `legacy_${Date.now()}_${base}`);
	await fs.rename(src, altDst);
}

/**
 * Smoothly and idempotently migrate legacy files directly under `users/u_<userId>/`
 * into `users/u_<userId>/private/` without touching `private/` or `g_<groupId>/`.
 */
export async function migrateLegacyPrivateWorkspace(userRoot: string, privateDir: string): Promise<void> {
	await fs.mkdir(privateDir, { recursive: true });
	let entries;
	try {
		entries = await fs.readdir(userRoot, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
		throw err;
	}

	for (const entry of entries) {
		if (entry.name === "private" || GROUP_DIR_RE.test(entry.name)) {
			continue;
		}
		const src = path.join(userRoot, entry.name);
		const dst = path.join(privateDir, entry.name);
		await moveEntryIntoDir(src, dst);
	}
}
