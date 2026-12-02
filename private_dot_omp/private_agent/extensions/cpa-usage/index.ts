import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageLimit, UsageReport, UsageStatus } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const CPA_BASE_URL = "http://127.0.0.1:8317";
const APP_CONFIG_PATH = join(homedir(), ".local/share/easycliproxyapi/config.toml");
const PROBE_TIMEOUT_MS = 8000;
const CREDS_TTL_MS = 2000;

const CPA_PROVIDERS = ["claude", "codex", "antigravity", "copilot"] as const;
type CpaProvider = (typeof CPA_PROVIDERS)[number];

interface CpaCredential {
	id?: string;
	auth_index?: string;
	name?: string;
	email?: string;
	provider?: string;
	project_id?: string;
	disabled?: boolean;
	quota_blocked?: boolean;
	quota?: {
		observed_at?: string;
		signals?: Record<string, string>;
	};
}

interface ApiCallResponse {
	status_code?: number;
	body?: string;
}

let cachedCreds: { at: number; promise: Promise<{ key: string; files: CpaCredential[] } | null> } | null = null;

async function readManagementKey(): Promise<string | null> {
	try {
		const raw = await readFile(APP_CONFIG_PATH, "utf8");
		const match = raw.match(/^\s*management-secret-key\s*=\s*"([^"]+)"/m);
		return match?.[1] ?? null;
	} catch {
		return null;
	}
}

function loadActiveCredentials(fetchFn: typeof fetch): Promise<{ key: string; files: CpaCredential[] } | null> {
	const now = Date.now();
	if (cachedCreds && now - cachedCreds.at < CREDS_TTL_MS) return cachedCreds.promise;
	const promise = (async () => {
		const key = await readManagementKey();
		if (!key) return null;
		try {
			const res = await fetchFn(`${CPA_BASE_URL}/v8/management/credentials`, {
				headers: { Authorization: `Bearer ${key}` },
				signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
			});
			if (!res.ok) return null;
			const payload = (await res.json()) as { files?: CpaCredential[] };
			const files = (Array.isArray(payload.files) ? payload.files : []).filter(c => !c.disabled);
			return { key, files };
		} catch {
			return null;
		}
	})();
	cachedCreds = { at: now, promise };
	return promise;
}

function toStatus(usedPct: number, blocked?: boolean, rawStatus?: string): UsageStatus {
	if (blocked || rawStatus === "rejected" || usedPct >= 100) return "exhausted";
	if (usedPct >= 80) return "warning";
	return "ok";
}

function parseTimestampMs(raw?: string | number | null): number | undefined {
	if (raw == null || raw === "") return undefined;
	if (typeof raw === "number") {
		if (!Number.isFinite(raw) || raw <= 0) return undefined;
		return raw < 1e12 ? raw * 1000 : raw;
	}
	const num = Number(raw);
	if (Number.isFinite(num) && num > 0) return num < 1e12 ? num * 1000 : num;
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function windowNameFromSeconds(seconds?: number): string {
	if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "quota";
	if (seconds <= 6 * 3600) return "5h";
	if (seconds <= 8 * 86400) return "weekly";
	if (seconds <= 35 * 86400) return "monthly";
	return `${Math.round(seconds / 86400)}d`;
}

function durationMsFromWindow(win: string): number | undefined {
	const base = win.split("/")[0]?.toLowerCase();
	if (base === "5h") return 5 * 3600_000;
	if (base === "weekly") return 7 * 86400_000;
	if (base === "monthly") return 30 * 86400_000;
	return undefined;
}

function normalizeWindowLabel(raw: string): string {
	const k = raw.toLowerCase();
	if (k === "5h" || k === "five_hour") return "5h";
	if (k === "7d" || k === "seven_day" || k === "weekly") return "weekly";
	if (k === "30d" || k === "monthly") return "monthly";
	return raw;
}

function formatWindowTitle(win: string): string {
	if (win === "5h") return "5h";
	return win.charAt(0).toUpperCase() + win.slice(1);
}

function buildLimit(
	provider: string,
	who: string,
	win: string,
	usedPct: number,
	resetsAt?: number,
	durationMs?: number,
	blocked?: boolean,
	rawStatus?: string,
): UsageLimit {
	const pct = Math.max(0, Math.min(100, usedPct));
	const rounded = Math.round(pct * 10) / 10;
	const frac = pct / 100;
	const resolvedDuration = durationMs ?? durationMsFromWindow(win);
	const providerId = `cpa-${provider}`;
	const winLabel = formatWindowTitle(win);
	// Omit scope.sharedGroup (which collapseSharedUsageReports deduplicates within one report);
	// sharing limit.id + window.id lets renderUsageReports group accounts side-by-side in Details.
	return {
		id: `cpa:${provider}:${win}`,
		label: winLabel,
		scope: { provider: providerId, accountId: who, windowId: win },
		window: {
			id: win,
			label: winLabel,
			...(resolvedDuration ? { durationMs: resolvedDuration } : {}),
			...(resetsAt ? { resetsAt } : {}),
		},
		amount: {
			used: rounded,
			limit: 100,
			remaining: Math.round((100 - rounded) * 10) / 10,
			usedFraction: frac,
			remainingFraction: Math.max(0, 1 - frac),
			unit: "percent",
		},
		status: toStatus(pct, blocked, rawStatus),
	};
}

async function cpaApiCall(
	fetchFn: typeof fetch,
	key: string,
	payload: { authIndex: string; method: string; url: string; header: Record<string, string>; data?: string },
): Promise<unknown | null> {
	try {
		const res = await fetchFn(`${CPA_BASE_URL}/v8/management/requests/api-call`, {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		if (!res.ok) return null;
		const wrapped = (await res.json()) as ApiCallResponse;
		if (wrapped.status_code !== 200 || !wrapped.body) return null;
		return JSON.parse(wrapped.body);
	} catch {
		return null;
	}
}

async function probeClaude(fetchFn: typeof fetch, key: string, cred: CpaCredential, who: string): Promise<UsageLimit[]> {
	if (!cred.auth_index) return [];
	const data = (await cpaApiCall(fetchFn, key, {
		authIndex: cred.auth_index,
		method: "GET",
		url: "https://api.anthropic.com/api/oauth/usage",
		header: {
			Authorization: "Bearer $TOKEN$",
			"anthropic-beta": "oauth-2025-04-20",
			Accept: "application/json",
		},
	})) as {
		five_hour?: { utilization?: number; resets_at?: string };
		seven_day?: { utilization?: number; resets_at?: string };
		extra_usage?: { is_enabled?: boolean; utilization?: number | null };
	} | null;
	if (!data) return [];

	const limits: UsageLimit[] = [];
	if (typeof data.five_hour?.utilization === "number") {
		limits.push(buildLimit("claude", who, "5h", data.five_hour.utilization, parseTimestampMs(data.five_hour.resets_at), 5 * 3600_000));
	}
	if (typeof data.seven_day?.utilization === "number") {
		limits.push(buildLimit("claude", who, "weekly", data.seven_day.utilization, parseTimestampMs(data.seven_day.resets_at), 7 * 86400_000));
	}
	if (data.extra_usage?.is_enabled && typeof data.extra_usage.utilization === "number") {
		limits.push(buildLimit("claude", who, "monthly", data.extra_usage.utilization, undefined, 30 * 86400_000));
	}
	return limits;
}

async function probeCodex(fetchFn: typeof fetch, key: string, cred: CpaCredential, who: string): Promise<UsageLimit[]> {
	if (!cred.auth_index) return [];
	const data = (await cpaApiCall(fetchFn, key, {
		authIndex: cred.auth_index,
		method: "GET",
		url: "https://chatgpt.com/backend-api/wham/usage",
		header: { Authorization: "Bearer $TOKEN$", Accept: "application/json" },
	})) as {
		rate_limit?: {
			primary_window?: { used_percent?: number; limit_window_seconds?: number; reset_at?: number } | null;
			secondary_window?: { used_percent?: number; limit_window_seconds?: number; reset_at?: number } | null;
		};
	} | null;
	if (!data?.rate_limit) return [];

	const limits: UsageLimit[] = [];
	for (const w of [data.rate_limit.primary_window, data.rate_limit.secondary_window]) {
		if (!w || typeof w.used_percent !== "number" || !w.limit_window_seconds) continue;
		const win = windowNameFromSeconds(w.limit_window_seconds);
		limits.push(buildLimit("codex", who, win, w.used_percent, parseTimestampMs(w.reset_at), w.limit_window_seconds * 1000));
	}
	return limits;
}

export function summarizeAntigravityModels(
	models: Record<string, { quotaInfo?: { remainingFraction?: number; resetTime?: string } }>,
	who: string,
): UsageLimit[] {
	const families = new Map<"gemini" | "claude", { usedPct: number; resetsAt?: number }>();
	for (const [modelId, info] of Object.entries(models)) {
		const qi = info.quotaInfo;
		if (!qi || typeof qi.remainingFraction !== "number" || !qi.resetTime) continue;
		const lower = modelId.toLowerCase();
		const family: "gemini" | "claude" | null = lower.includes("claude")
			? "claude"
			: lower.includes("gemini")
				? "gemini"
				: null;
		if (!family) continue;
		const resetsAt = parseTimestampMs(qi.resetTime);
		const usedPct = (1 - qi.remainingFraction) * 100;
		const prev = families.get(family);
		if (!prev || usedPct > prev.usedPct || (usedPct === prev.usedPct && resetsAt && (!prev.resetsAt || resetsAt < prev.resetsAt))) {
			families.set(family, { usedPct, resetsAt });
		}
	}

	const limits: UsageLimit[] = [];
	for (const family of ["gemini", "claude"] as const) {
		const b = families.get(family);
		if (b) limits.push(buildLimit("antigravity", who, family, b.usedPct, b.resetsAt));
	}
	return limits;
}

async function probeAntigravity(fetchFn: typeof fetch, key: string, cred: CpaCredential, who: string): Promise<UsageLimit[]> {
	if (!cred.auth_index) return [];
	const data = (await cpaApiCall(fetchFn, key, {
		authIndex: cred.auth_index,
		method: "POST",
		url: "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
		header: {
			Authorization: "Bearer $TOKEN$",
			"Content-Type": "application/json",
			"User-Agent": "antigravity/1.15.8 darwin/arm64",
		},
		data: JSON.stringify({ project: cred.project_id ?? "" }),
	})) as {
		models?: Record<string, { quotaInfo?: { remainingFraction?: number; resetTime?: string } }>;
	} | null;
	if (!data?.models) return [];
	return summarizeAntigravityModels(data.models, who);
}

async function probeCopilot(fetchFn: typeof fetch, key: string, cred: CpaCredential, who: string): Promise<UsageLimit[]> {
	if (!cred.auth_index) return [];
	const data = (await cpaApiCall(fetchFn, key, {
		authIndex: cred.auth_index,
		method: "GET",
		url: "https://api.github.com/copilot_internal/user",
		header: {
			Authorization: "token $TOKEN$",
			"Editor-Version": "vscode/1.99.0",
			Accept: "application/json",
		},
	})) as {
		quota_reset_date?: string;
		quota_snapshots?: {
			premium_interactions?: { percent_remaining?: number; unlimited?: boolean };
		};
	} | null;
	const snap = data?.quota_snapshots?.premium_interactions;
	if (!snap || snap.unlimited || typeof snap.percent_remaining !== "number") return [];
	return [buildLimit("copilot", who, "monthly", 100 - snap.percent_remaining, parseTimestampMs(data?.quota_reset_date), 30 * 86400_000)];
}

export function extractPassiveLimits(cred: CpaCredential, provider: string, who: string): UsageLimit[] {
	const limits: UsageLimit[] = [];
	const signals = cred.quota?.signals ?? {};
	const lookup = (name: string): string | undefined => {
		const lower = name.toLowerCase();
		const key = Object.keys(signals).find(k => k.toLowerCase() === lower);
		return key ? signals[key] : undefined;
	};

	for (const [k, v] of Object.entries(signals)) {
		const m = k.match(/^Anthropic-Ratelimit-Unified-(.+)-Utilization$/i);
		if (!m) continue;
		const frac = Number(v);
		if (!Number.isFinite(frac)) continue;
		const rawWin = m[1];
		const win = normalizeWindowLabel(rawWin);
		const resetsAt = parseTimestampMs(lookup(`Anthropic-Ratelimit-Unified-${rawWin}-Reset`));
		const status = lookup(`Anthropic-Ratelimit-Unified-${rawWin}-Status`);
		limits.push(buildLimit(provider, who, win, frac * 100, resetsAt, undefined, false, status));
	}

	for (const slot of ["Primary", "Secondary"]) {
		const pctStr = lookup(`X-Codex-${slot}-Used-Percent`);
		if (pctStr == null) continue;
		const winMin = Number(lookup(`X-Codex-${slot}-Window-Minutes`) ?? "0");
		if (!Number.isFinite(winMin) || winMin <= 0) continue;
		const pct = Number(pctStr);
		if (!Number.isFinite(pct)) continue;
		const win = windowNameFromSeconds(winMin * 60);
		const resetsAt = parseTimestampMs(lookup(`X-Codex-${slot}-Reset-At`));
		limits.push(buildLimit(provider, who, win, pct, resetsAt, winMin * 60_000));
	}

	if (limits.length === 0 && cred.quota_blocked) {
		limits.push(buildLimit(provider, who, "blocked", 100, undefined, undefined, true));
	}
	return limits;
}

async function resolveCredentialLimits(fetchFn: typeof fetch, key: string, provider: CpaProvider, cred: CpaCredential): Promise<UsageLimit[]> {
	const who = cred.email || cred.name || cred.id || "account";
	let probed: UsageLimit[] = [];
	if (provider === "claude") probed = await probeClaude(fetchFn, key, cred, who);
	else if (provider === "codex") probed = await probeCodex(fetchFn, key, cred, who);
	else if (provider === "antigravity") probed = await probeAntigravity(fetchFn, key, cred, who);
	else if (provider === "copilot") probed = await probeCopilot(fetchFn, key, cred, who);
	return probed.length > 0 ? probed : extractPassiveLimits(cred, provider, who);
}

export default function cpaUsageExtension(pi: ExtensionAPI) {
	pi.setLabel("CPA Quota Usage");

	for (const upstream of CPA_PROVIDERS) {
		const providerId = `cpa-${upstream}`;
		pi.registerProvider(providerId, {
			apiKey: "cpa",
			usage: {
				id: providerId,
				cacheVersion: 8,
				async fetchUsage(_params, { fetch }) {
					const loaded = await loadActiveCredentials(fetch);
					if (!loaded) return null;
					const creds = loaded.files.filter(c => c.provider === upstream);
					if (creds.length === 0) return null;

					const settled = await Promise.allSettled(creds.map(c => resolveCredentialLimits(fetch, loaded.key, upstream, c)));
					const limits = settled.flatMap(r => (r.status === "fulfilled" ? r.value : []));
					if (limits.length === 0) return null;

					const report: UsageReport = {
						provider: providerId,
						fetchedAt: Date.now(),
						limits,
						metadata: { source: "cpa", upstream, activeCredentials: creds.length },
					};
					return report;
				},
			},
		});
	}
}
