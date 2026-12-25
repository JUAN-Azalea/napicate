import { loadConfig } from "./config.js";
import { OneBotServer } from "./onebot-server.js";
import { SessionPool } from "./session-pool.js";

async function main(): Promise<void> {
	const config = loadConfig();
	let pool!: SessionPool;

	const onebot = new OneBotServer(
		config.listenHost,
		config.listenPort,
		config.wsPath,
		config.onebotToken,
		async (msg) => pool.handleIncomingMessage(msg),
		async (ev) => pool.handleGroupUpload(ev),
	);
	pool = new SessionPool(config, onebot);

	console.log(`[napicate] listening on ws://${config.listenHost}:${config.listenPort}${config.wsPath}`);
	console.log(`[napicate] piAgentDir=${config.piAgentDir}, workspacesRoot=${config.workspacesRoot}`);

	const shutdown = async (signal: string) => {
		console.log(`[napicate] received ${signal}, shutting down...`);
		await pool.shutdown();
		await onebot.close();
		process.exit(0);
	};

	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
	console.error("[napicate] fatal error:", err);
	process.exit(1);
});
