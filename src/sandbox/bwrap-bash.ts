import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { assertWithinQuota, resolveJailedPath } from "./path-jail.js";

const OPTIONAL_RO_BINDS = [
	"/lib64",
	"/etc/alternatives",
	"/etc/ld.so.cache",
	"/etc/fonts",
	"/etc/matplotlibrc",
	"/etc/ssl",
	"/etc/ca-certificates",
];

export interface BwrapBashOptions {
	quotaBytes: number;
	quotaRoot?: string;
	defaultTimeoutSec: number;
	maxTimeoutSec: number;
	allowNetwork?: boolean;
}

export function createBwrapBashOperations(workspaceRoot: string, opts: BwrapBashOptions): BashOperations {
	return {
		async exec(command, cwd, options) {
			await assertWithinQuota(opts.quotaRoot ?? workspaceRoot, opts.quotaBytes);

			// Map requested cwd inside the workspace to `/workspace/...` inside bwrap.
			const realRoot = await fs.realpath(workspaceRoot);
			const safeHostCwd = await resolveJailedPath(realRoot, cwd || ".");
			const relCwd = path.relative(realRoot, safeHostCwd).split(path.sep).join("/");
			const containerCwd = relCwd ? `/workspace/${relCwd}` : "/workspace";

			const args: string[] = [
				"--die-with-parent",
				"--new-session",
				"--unshare-pid",
				"--unshare-ipc",
				"--unshare-uts",
				...(opts.allowNetwork ? [] : ["--unshare-net"]),
				"--proc", "/proc",
				"--dev", "/dev",
				"--tmpfs", "/tmp",
				"--ro-bind", "/usr", "/usr",
				"--ro-bind", "/bin", "/bin",
				"--ro-bind", "/lib", "/lib",
			];

			for (const p of OPTIONAL_RO_BINDS) {
				if (existsSync(p)) {
					args.push("--ro-bind", p, p);
				}
			}

			args.push(
				"--bind", workspaceRoot, "/workspace",
				"--chdir", containerCwd,
				"--clearenv",
				"--setenv", "HOME", "/workspace",
				"--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
				"--setenv", "LANG", "C.UTF-8",
				"/bin/bash", "-lc",
				`ulimit -u 64 2>/dev/null || true; ${command}`,
			);

			const effectiveTimeoutSec = Math.min(
				Math.max(1, options.timeout ?? opts.defaultTimeoutSec),
				opts.maxTimeoutSec,
			);

			return new Promise((resolve, reject) => {
				if (options.signal?.aborted) {
					reject(new Error("aborted"));
					return;
				}

				const child = spawn("/usr/bin/bwrap", args, {
					stdio: ["ignore", "pipe", "pipe"],
				});

				let timedOut = false;
				let settled = false;

				const timer = setTimeout(() => {
					timedOut = true;
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
				}, effectiveTimeoutSec * 1000);

				const onAbort = () => {
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
				};
				options.signal?.addEventListener("abort", onAbort, { once: true });

				const cleanup = () => {
					clearTimeout(timer);
					options.signal?.removeEventListener("abort", onAbort);
				};

				child.stdout?.on("data", (chunk: Buffer) => options.onData(chunk));
				child.stderr?.on("data", (chunk: Buffer) => options.onData(chunk));

				child.on("error", (err) => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(err);
				});

				child.on("close", (code, signal) => {
					if (settled) return;
					settled = true;
					cleanup();

					if (timedOut) {
						reject(new Error(`timeout:${effectiveTimeoutSec}`));
						return;
					}
					if (options.signal?.aborted) {
						reject(new Error("aborted"));
						return;
					}
					if (code === null && signal) {
						resolve({ exitCode: 128 + (signal === "SIGKILL" ? 9 : 15) });
						return;
					}
					resolve({ exitCode: code });
				});
			});
		},
	};
}
