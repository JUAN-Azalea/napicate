import { readFileSync } from "node:fs";

export type WorkspaceMode = "per_scene_user" | "per_user_private_shared_group" | "per_user_always";
export type GroupTriggerMode = "at" | "always";

export interface BridgeConfig {
	listenHost: string;
	listenPort: number;
	wsPath: string;
	onebotToken: string;
	piAgentDir: string;
	workspacesRoot: string;
	workspaceMode: WorkspaceMode;
	groupTrigger: GroupTriggerMode;
	defaultQuotaMB: number;
	adminQuotaMB: number;
	maxUploadMB: number;
	bashTimeoutSec: number;
	bashMaxTimeoutSec: number;
	sessionIdleMinutes: number;
	rateLimitPerHour: number;
	groupContextMaxMessages: number;
	groupContextMaxChars: number;
	groupHistorySingleMsgMaxChars: number;
	groupHistoryPersistMax: number;
	forwardMaxNodes: number;
	forwardMaxChars: number;
	replyMaxDepth: number;
	adminUsers: string[];
	blockedUsers: string[];
	blockedGroups: string[];
	systemPromptExtra: string;
}

const DEFAULT_CONFIG: BridgeConfig = {
	listenHost: "127.0.0.1",
	listenPort: 3002,
	wsPath: "/ws",
	onebotToken: "",
	piAgentDir: "/etc/napicate/pi-agent",
	workspacesRoot: "/var/lib/napicate/workspaces",
	workspaceMode: "per_scene_user",
	groupTrigger: "at",
	defaultQuotaMB: 500,
	adminQuotaMB: 5120,
	maxUploadMB: 20,
	bashTimeoutSec: 60,
	bashMaxTimeoutSec: 180,
	sessionIdleMinutes: 30,
	rateLimitPerHour: 60,
	groupContextMaxMessages: 50,
	groupContextMaxChars: 10000,
	groupHistorySingleMsgMaxChars: 800,
	groupHistoryPersistMax: 500,
	forwardMaxNodes: 200,
	forwardMaxChars: 12000,
	replyMaxDepth: 4,
	adminUsers: [],
	blockedUsers: [],
	blockedGroups: [],
	systemPromptExtra: "",
};

function positiveInt(value: unknown, fallback: number): number {
	const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	if (!Number.isFinite(num) || num <= 0) return fallback;
	return Math.floor(num);
}

export function loadConfig(
	configPath = process.env.NAPICATE_CONFIG ?? process.env.PI_BRIDGE_CONFIG ?? "/etc/napicate/config.json",
): BridgeConfig {
	const raw = readFileSync(configPath, "utf8");
	const parsed = JSON.parse(raw) as Partial<BridgeConfig>;
	const cfg: BridgeConfig = {
		...DEFAULT_CONFIG,
		...parsed,
		groupContextMaxMessages: positiveInt(parsed.groupContextMaxMessages, DEFAULT_CONFIG.groupContextMaxMessages),
		groupContextMaxChars: positiveInt(parsed.groupContextMaxChars, DEFAULT_CONFIG.groupContextMaxChars),
		groupHistorySingleMsgMaxChars: positiveInt(
			parsed.groupHistorySingleMsgMaxChars,
			DEFAULT_CONFIG.groupHistorySingleMsgMaxChars,
		),
		groupHistoryPersistMax: positiveInt(parsed.groupHistoryPersistMax, DEFAULT_CONFIG.groupHistoryPersistMax),
		forwardMaxNodes: positiveInt(parsed.forwardMaxNodes, DEFAULT_CONFIG.forwardMaxNodes),
		forwardMaxChars: positiveInt(parsed.forwardMaxChars, DEFAULT_CONFIG.forwardMaxChars),
		replyMaxDepth: positiveInt(parsed.replyMaxDepth, DEFAULT_CONFIG.replyMaxDepth),
		adminUsers: (parsed.adminUsers ?? []).map(String),
		blockedUsers: (parsed.blockedUsers ?? []).map(String),
		blockedGroups: (parsed.blockedGroups ?? []).map(String),
	};
	if (!cfg.onebotToken || cfg.onebotToken.length < 16) {
		throw new Error("Invalid config: onebotToken must be configured (>= 16 chars)");
	}
	return cfg;
}
