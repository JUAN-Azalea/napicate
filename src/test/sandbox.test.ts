import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { formatForQQ } from "../format-qq.js";
import { assertPublicUrl } from "../qq-tools.js";
import { createBwrapBashOperations } from "../sandbox/bwrap-bash.js";
import {
	createJailedEditOperations,
	createJailedLsOperations,
	createJailedReadOperations,
	createJailedWriteOperations,
	resolveJailedPath,
} from "../sandbox/path-jail.js";

async function withTempWorkspaces(fn: (ctx: { userWs: string; otherWs: string; outsideFile: string }) => Promise<void>): Promise<void> {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), "pi-jail-test-"));
	const userWs = path.join(base, "u_alice");
	const otherWs = path.join(base, "u_bob");
	const outsideFile = path.join(base, "host_secret.txt");
	await fs.mkdir(userWs, { recursive: true });
	await fs.mkdir(otherWs, { recursive: true });
	await fs.writeFile(outsideFile, "TOP_SECRET_OUTSIDE\n", "utf8");
	await fs.writeFile(path.join(otherWs, "bob.txt"), "BOB_SECRET\n", "utf8");
	try {
		await fn({ userWs, otherWs, outsideFile });
	} finally {
		await fs.rm(base, { recursive: true, force: true });
	}
}

test("path-jail allows relative and /workspace paths and blocks traversal/symlinks", async () => {
	await withTempWorkspaces(async ({ userWs, otherWs, outsideFile }) => {
		const writeOps = createJailedWriteOperations(userWs, 5 * 1024 * 1024);
		const readOps = createJailedReadOperations(userWs);
		const editOps = createJailedEditOperations(userWs, 5 * 1024 * 1024);
		const lsOps = createJailedLsOperations(userWs);

		await writeOps.writeFile("/workspace/notes/hello.txt", "hello world");
		const buf = await readOps.readFile("notes/hello.txt");
		assert.equal(buf.toString("utf8"), "hello world");

		await editOps.access("/workspace/notes/hello.txt");
		assert.equal(await lsOps.exists("/workspace/notes"), true);
		assert.deepEqual(await lsOps.readdir("notes"), ["hello.txt"]);

		await assert.rejects(() => resolveJailedPath(userWs, "../u_bob/bob.txt"), /escapes|denied/i);
		await assert.rejects(() => resolveJailedPath(userWs, outsideFile), /escapes|denied/i);
		await assert.rejects(() => readOps.readFile("/etc/passwd"), /escapes|denied/i);
		await assert.rejects(() => readOps.readFile(path.join(otherWs, "bob.txt")), /escapes|denied/i);

		await fs.symlink(outsideFile, path.join(userWs, "evil_link.txt"));
		await assert.rejects(() => readOps.readFile("evil_link.txt"), /escapes/i);
	});
});

test("path-jail enforces workspace quota", async () => {
	await withTempWorkspaces(async ({ userWs }) => {
		const writeOps = createJailedWriteOperations(userWs, 1024);
		await assert.rejects(() => writeOps.writeFile("big.txt", "x".repeat(2048)), /quota exceeded/i);
	});
});

test("bwrap-bash isolates filesystem, env secrets, network, and enforces timeout", async () => {
	await withTempWorkspaces(async ({ userWs, outsideFile }) => {
		process.env.NAPICATE_TEST_SECRET = "SHOULD_NOT_LEAK";
		const bash = createBwrapBashOperations(userWs, {
			quotaBytes: 5 * 1024 * 1024,
			defaultTimeoutSec: 5,
			maxTimeoutSec: 10,
		});

		const run = async (cmd: string, timeout?: number) => {
			const chunks: Buffer[] = [];
			const res = await bash.exec(cmd, userWs, {
				onData: (d) => chunks.push(d),
				timeout,
			});
			return { exitCode: res.exitCode, output: Buffer.concat(chunks).toString("utf8") };
		};

		// Workspace write/read + python inside bwrap works
		const okRes = await run("pwd && python3 -c \"open('/workspace/calc.txt','w').write(str(6*7))\" && cat calc.txt");
		assert.equal(okRes.exitCode, 0);
		assert.match(okRes.output, /^\/workspace\b/);
		assert.match(okRes.output, /42/);

		// Host secret file and host env are not visible inside bwrap
		const leakRes = await run(`cat ${outsideFile} 2>&1 || true; echo ENV_CHECK=$NAPICATE_TEST_SECRET`);
		assert.doesNotMatch(leakRes.output, /TOP_SECRET_OUTSIDE/);
		assert.doesNotMatch(leakRes.output, /SHOULD_NOT_LEAK/);

		// /home and /srv should not be bound
		const homeRes = await run("ls -A /home 2>/dev/null || true; ls -A /srv 2>/dev/null || true");
		assert.equal(homeRes.output.trim(), "");

		// --unshare-net blocks connecting to loopback
		const netRes = await run("python3 -c \"import socket; s=socket.socket(); s.settimeout(1); s.connect(('127.0.0.1', 22))\" 2>&1; echo RC=$?");
		assert.doesNotMatch(netRes.output, /RC=0/);

		// Timeout kills long process cleanly
		await assert.rejects(() => run("sleep 20", 1), /timeout:1/);
	});
});

test("web_fetch SSRF guard blocks loopback, private, CGNAT, and non-http protocols", async () => {
	const blocked = [
		"http://127.0.0.1:6099/",
		"http://localhost:8085/",
		"http://10.0.0.1/",
		"http://172.16.0.2:6099/",
		"http://192.168.1.1/",
		"http://169.254.169.254/latest/meta-data/",
		"http://100.64.0.1/",
		"http://[::1]/",
		"http://[::ffff:127.0.0.1]/",
		"file:///etc/passwd",
	];
	for (const url of blocked) {
		await assert.rejects(() => assertPublicUrl(url), new RegExp("Blocked|Unsupported|Invalid"), `Expected ${url} to be blocked`);
	}
	await assert.doesNotReject(() => assertPublicUrl("https://1.1.1.1/"));
});

test("formatForQQ strips Markdown while preserving readable text and snake_case", () => {
	const md = [
		"### 总结标题",
		"",
		"这是 **加粗** 和 `foo_bar_baz` 以及 [官网](https://example.com/a_b).",
		"---",
		"| 项目 | 状态 |",
		"| --- | :---: |",
		"| 图片 | 正常 |",
		"- 第一项",
		"```python",
		"print(1 + 2)",
		"```",
	].join("\n");

	const out = formatForQQ(md);
	assert.match(out, /【总结标题】/);
	assert.match(out, /这是 加粗 和 foo_bar_baz 以及 官网 \(https:\/\/example\.com\/a_b\)\./);
	assert.doesNotMatch(out, /\*\*/);
	assert.doesNotMatch(out, /```/);
	assert.doesNotMatch(out, /\| --- \|/);
	assert.match(out, /图片 \| 正常/);
	assert.match(out, /• 第一项/);
	assert.match(out, /print\(1 \+ 2\)/);
});
