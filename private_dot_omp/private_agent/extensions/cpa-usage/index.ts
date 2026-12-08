import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageLimit, UsageReport, UsageStatus } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const CPA_BASE_URL = "http://127.0.0.1:8317";
const APP_CONFIG_PATH =
	process.platform === "darwin"
		? join(homedir(), "Library/Application Support/com.cpa.gui/config.toml")
		: join(homedir(), ".local/share/easycliproxyapi/config.toml");
const PROBE_TIMEOUT_MS = 8000;
const CREDS_TTL_MS = 2000;

// Identificadores de auth do CLIProxyAPI (sdk/auth/*.go). Provider sem credencial devolve null em fetchUsage, então registrar todos é barato.
const CPA_PROVIDERS = ["claude", "codex", "antigravity", "copilot", "devin", "kimi", "meta", "xai"] as const;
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
	status?: string;
	status_message?: string;
	next_retry_after?: string | null;
	access_token_expires_at?: string | null;
	requires_sign_in?: boolean;
	rate_limit_tier?: string | null;
	organization_type?: string | null;
	recent_requests?: { success?: number; failed?: number }[];
	cooldowns?: { retry_at?: string; scope?: string; model_key?: string | null }[];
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
	tier?: string,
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
		id: `cpa:${provider}:${win}${tier ? `:${tier}` : ""}`,
		label: winLabel,
		scope: { provider: providerId, accountId: who, windowId: win, ...(tier ? { tier } : {}) },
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
		// cedar_ember=1 faz a mesma resposta trazer os resets salvos (como o omp lê em claude-reset.ts), numa chamada só.
		url: "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
		header: {
			Authorization: "Bearer $TOKEN$",
			"anthropic-beta": "oauth-2025-04-20",
			Accept: "application/json",
		},
	})) as {
		cedar_ember?: { grants?: CedarGrant[] } | null;
		five_hour?: { utilization?: number; resets_at?: string };
		seven_day?: { utilization?: number; resets_at?: string };
		extra_usage?: { is_enabled?: boolean; utilization?: number | null };
		limits?: {
			kind?: string;
			percent_precise?: number;
			percent?: number;
			resets_at?: string;
			scope?: { model?: { display_name?: string | null } | null } | null;
		}[];
	} | null;
	if (!data) return [];
	if ("cedar_ember" in data) recordCedarResets(cred, data.cedar_ember);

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
	// Quotas por modelo (ex.: Fable) vêm separadas em limits[kind=weekly_scoped].
	for (const l of data.limits ?? []) {
		const name = l.kind === "weekly_scoped" ? l.scope?.model?.display_name?.trim().toLowerCase() : undefined;
		const pct = l.percent_precise ?? l.percent;
		if (!name || typeof pct !== "number") continue;
		limits.push(buildLimit("claude", who, "weekly", pct, parseTimestampMs(l.resets_at), 7 * 86400_000, undefined, undefined, name));
	}
	return limits;
}

// Plano por credencial (auth_index), aprendido nos probes de quota (Codex plan_type, tier do Muse).
const ACCOUNT_PLAN = new Map<string, string>();

// Resets salvos ("saved rate-limit resets") por credencial. O CPA não tem endpoint próprio (v8 só tem requests/api-call e routing/cooldown/reset, que limpa o estado local);
// o omp lê estes dados direto do upstream, então a extensão chama os mesmos endpoints via api-call.
const SAVED_RESETS = new Map<string, { count: number; expiresAt?: number; at: number }>();
// O endpoint de usage da Anthropic devolve 429 com chamadas frequentes: reaproveita o último resultado por 10 min.
const SAVED_RESETS_TTL_MS = 10 * 60_000;

interface CedarGrant {
	resets_left?: number;
	ends_at?: string;
}

// Só o programa "cedar_ember" (grants de reset). O programa "juniper_tide" exige outra chamada (?at_wall=1) e não é lido: o endpoint de usage dá 429 com chamadas frequentes.
function recordCedarResets(cred: CpaCredential, cedar: { grants?: CedarGrant[] } | null | undefined): void {
	if (!cred.auth_index) return;
	const now = Date.now();
	const grants = (cedar?.grants ?? []).filter(g => (g.resets_left ?? 0) > 0 && (parseTimestampMs(g.ends_at) ?? Number.POSITIVE_INFINITY) > now);
	const ends = grants.map(g => parseTimestampMs(g.ends_at)).filter((t): t is number => t !== undefined);
	SAVED_RESETS.set(cred.auth_index, { count: grants.reduce((sum, g) => sum + (g.resets_left ?? 0), 0), expiresAt: ends.length > 0 ? Math.min(...ends) : undefined, at: now });
}

async function probeSavedResets(fetchFn: typeof fetch, key: string, provider: string, cred: CpaCredential): Promise<void> {
	if (!cred.auth_index) return;
	const now = Date.now();
	const cached = SAVED_RESETS.get(cred.auth_index);
	if (cached && now - cached.at < SAVED_RESETS_TTL_MS) return;
	if (provider === "codex") {
		const data = (await cpaApiCall(fetchFn, key, {
			authIndex: cred.auth_index,
			method: "GET",
			url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
			header: { Authorization: "Bearer $TOKEN$", Accept: "application/json" },
		})) as { available_count?: number; credits?: { status?: string; expires_at?: string }[] } | null;
		if (!data) return;
		const available = (data.credits ?? []).filter(c => (c.status ?? "available") === "available");
		const expiries = available.map(c => parseTimestampMs(c.expires_at)).filter((t): t is number => t !== undefined && t > now);
		SAVED_RESETS.set(cred.auth_index, { count: data.available_count ?? available.length, expiresAt: expiries.length > 0 ? Math.min(...expiries) : undefined, at: now });
		return;
	}
}

async function probeCodex(fetchFn: typeof fetch, key: string, cred: CpaCredential, who: string): Promise<UsageLimit[]> {
	if (!cred.auth_index) return [];
	const data = (await cpaApiCall(fetchFn, key, {
		authIndex: cred.auth_index,
		method: "GET",
		url: "https://chatgpt.com/backend-api/wham/usage",
		header: { Authorization: "Bearer $TOKEN$", Accept: "application/json" },
	})) as {
		plan_type?: string;
		rate_limit?: {
			primary_window?: { used_percent?: number; limit_window_seconds?: number; reset_at?: number } | null;
			secondary_window?: { used_percent?: number; limit_window_seconds?: number; reset_at?: number } | null;
		};
	} | null;
	if (data?.plan_type && cred.auth_index) ACCOUNT_PLAN.set(cred.auth_index, data.plan_type);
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
	const families = new Map<string, { usedPct: number; resetsAt?: number }>();
	for (const [modelId, info] of Object.entries(models)) {
		const qi = info.quotaInfo;
		if (!qi || !qi.resetTime) continue;
		const lower = modelId.toLowerCase();
		// argon/fable têm quota própria: checar antes de gemini/claude.
		const family = ["argon", "fable", "claude", "gemini"].find(f => lower.includes(f));
		if (!family) continue;
		const resetsAt = parseTimestampMs(qi.resetTime);
		// A API omite remainingFraction quando a quota zerou.
		const usedPct = (1 - (qi.remainingFraction ?? 0)) * 100;
		const prev = families.get(family);
		if (!prev || usedPct > prev.usedPct || (usedPct === prev.usedPct && resetsAt && (!prev.resetsAt || resetsAt < prev.resetsAt))) {
			families.set(family, { usedPct, resetsAt });
		}
	}

	const limits: UsageLimit[] = [];
	for (const family of ["gemini", "claude", "argon", "fable"]) {
		const b = families.get(family);
		if (b) limits.push(buildLimit("antigravity", who, family, b.usedPct, b.resetsAt));
	}
	return limits;
}

const ANTIGRAVITY_HEADERS = {
	Authorization: "Bearer $TOKEN$",
	"Content-Type": "application/json",
	"User-Agent": "antigravity/hub/2.23.0 darwin/arm64",
};

interface AntigravityQuotaGroup {
	displayName?: string;
	buckets?: { window?: string; remainingFraction?: number; resetTime?: string }[];
}

// Com mais de um grupo, o grupo ("Gemini Models" → "gemini") vira o tier do limite, como o modelo nos semanais do Claude; 5h antes da semanal.
export function summarizeAntigravityQuota(groups: AntigravityQuotaGroup[], who: string): UsageLimit[] {
	return groups.flatMap(group => {
		const name = groups.length > 1 ? group.displayName?.trim().split(/\s+/)[0]?.toLowerCase() : undefined;
		return (group.buckets ?? [])
			.flatMap(b =>
				b.window
					? [buildLimit("antigravity", who, normalizeWindowLabel(b.window), (1 - (b.remainingFraction ?? 0)) * 100, parseTimestampMs(b.resetTime), undefined, undefined, undefined, name)]
					: [],
			)
			.sort((a, b) => (a.window?.durationMs ?? 0) - (b.window?.durationMs ?? 0));
	});
}

async function probeAntigravity(fetchFn: typeof fetch, key: string, cred: CpaCredential, who: string): Promise<UsageLimit[]> {
	const authIndex = cred.auth_index;
	if (!authIndex) return [];
	const call = (method: string) =>
		cpaApiCall(fetchFn, key, {
			authIndex,
			method: "POST",
			url: `https://daily-cloudcode-pa.googleapis.com/v1internal:${method}`,
			header: ANTIGRAVITY_HEADERS,
			data: JSON.stringify({ project: cred.project_id ?? "" }),
		});
	// retrieveUserQuotaSummary (o mesmo da GUI do CPA) traz cada janela (5h, semanal) por grupo;
	// fetchAvailableModels só dá a janela mais apertada de cada modelo e fica de reserva para resumo vazio.
	const summary = (await call("retrieveUserQuotaSummary")) as { groups?: AntigravityQuotaGroup[] } | null;
	const limits = summarizeAntigravityQuota(summary?.groups ?? [], who);
	if (limits.length > 0) return limits;
	const data = (await call("fetchAvailableModels")) as {
		models?: Record<string, { quotaInfo?: { remainingFraction?: number; resetTime?: string } }>;
	} | null;
	return data?.models ? summarizeAntigravityModels(data.models, who) : [];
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

// SuperGrok: mesmo endpoint de billing que o omp usa (cli-chat-proxy.grok.com/v1/billing). Só o semanal; o mensal de contas "unified" não é lido.
async function probeXai(fetchFn: typeof fetch, key: string, cred: CpaCredential, who: string): Promise<UsageLimit[]> {
	if (!cred.auth_index) return [];
	const data = (await cpaApiCall(fetchFn, key, {
		authIndex: cred.auth_index,
		method: "GET",
		url: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
		header: { Authorization: "Bearer $TOKEN$", Accept: "application/json", "X-XAI-Token-Auth": "xai-grok-cli" },
	})) as { config?: { creditUsagePercent?: number; currentPeriod?: { end?: string } } } | null;
	const resetsAt = parseTimestampMs(data?.config?.currentPeriod?.end);
	if (!data?.config || !resetsAt) return [];
	// Período semanal ativo sem creditUsagePercent = 0% (o omp assume o mesmo).
	return [buildLimit("xai", who, "weekly", data.config.creditUsagePercent ?? 0, resetsAt, 7 * 86400_000)];
}

interface MuseWindow {
	used_percent?: number;
	window_duration_mins?: number;
	resets_at?: string | number;
}
interface MuseKeyResponse {
	is_subs_active?: boolean;
	subs_tier_name?: string;
	subs_usage?: { window?: MuseWindow; weekly?: MuseWindow };
}

// Muse Code: o token DCA da credencial (arquivo de auth do CPA) troca por usage em api.meta.ai/muse-code/key, como o omp faz.
async function probeMuse(fetchFn: typeof fetch, key: string, cred: CpaCredential, who: string): Promise<UsageLimit[]> {
	if (!cred.name) return [];
	let dca: string | undefined;
	try {
		const file = await fetchFn(`${CPA_BASE_URL}/v0/management/auth-files/download?name=${encodeURIComponent(cred.name)}`, {
			headers: { Authorization: `Bearer ${key}` },
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		if (file.ok) {
			const body: { dca_token?: string } = await file.json();
			dca = body.dca_token?.trim();
		}
	} catch {
		return [];
	}
	if (!dca) return [];
	let payload: MuseKeyResponse;
	try {
		const res = await fetchFn("https://api.meta.ai/muse-code/key", {
			method: "POST",
			headers: { Authorization: `Bearer ${dca}`, "Content-Type": "application/json", Accept: "application/json", "x-api-version": "1.0.0" },
			body: JSON.stringify({ dca_token: dca }),
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		if (!res.ok) return [];
		payload = await res.json();
	} catch {
		return [];
	}
	if (payload.subs_tier_name && cred.auth_index) ACCOUNT_PLAN.set(cred.auth_index, payload.subs_tier_name.replace(/^Muse Code /, ""));
	if (payload.is_subs_active === false) return [];
	const usage = payload.subs_usage;
	if (!usage) {
		const idle = buildLimit("meta", who, "5h", 0, undefined, 5 * 3600_000);
		if (!cred.quota_blocked) return [idle];
		// Inferência: o CPA viu 429 de quota na credencial e a Meta reseta o semanal numa fronteira fixa semanal (segunda 00:00 UTC), então o bloqueio vale como semanal esgotado até o reset do cooldown.
		const retryAt = Math.min(...(cred.cooldowns ?? []).filter(c => c.scope === "credential").map(c => parseTimestampMs(c.retry_at) ?? Number.POSITIVE_INFINITY));
		return Number.isFinite(retryAt) ? [idle, buildLimit("meta", who, "weekly", 100, retryAt, 7 * 86400_000, true)] : [];
	}
	const limits: UsageLimit[] = [];
	if (typeof usage.window?.used_percent === "number") {
		const mins = usage.window.window_duration_mins ?? 300;
		limits.push(buildLimit("meta", who, windowNameFromSeconds(mins * 60), usage.window.used_percent, parseTimestampMs(usage.window.resets_at), mins * 60_000));
	}
	if (typeof usage.weekly?.used_percent === "number") {
		limits.push(buildLimit("meta", who, "weekly", usage.weekly.used_percent, parseTimestampMs(usage.weekly.resets_at), 7 * 86400_000));
	}
	return limits;
}

interface OpenCodeGoWindow {
	percent?: number;
	status?: string;
	resetsAt?: string;
}

// OpenCode Go (chave de API): GET opencode.ai/zen/go/v1/usage devolve rolling/weekly/monthly em porcentagem.
async function probeOpenCodeGo(fetchFn: typeof fetch, apiKey: string, who: string): Promise<UsageLimit[]> {
	try {
		const res = await fetchFn("https://opencode.ai/zen/go/v1/usage", {
			headers: { accept: "application/json", authorization: `Bearer ${apiKey}`, "x-opencode-session": "cpa-usage" },
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		if (!res.ok) return [];
		const body: { usage?: Record<string, OpenCodeGoWindow> } = await res.json();
		const limits: UsageLimit[] = [];
		for (const [field, win, durationMs] of [["rolling", "5h", 5 * 3600_000], ["weekly", "weekly", 7 * 86400_000], ["monthly", "monthly", 30 * 86400_000]] as const) {
			const w = body.usage?.[field];
			if (typeof w?.percent !== "number") continue;
			limits.push(buildLimit("opencode-go", who, win, w.percent, parseTimestampMs(w.resetsAt), durationMs, w.status === "rate-limited", w.status));
		}
		return limits;
	} catch {
		return [];
	}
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
		const retryAt = Math.min(...(cred.cooldowns ?? []).map(c => parseTimestampMs(c.retry_at) ?? Number.POSITIVE_INFINITY));
		limits.push(buildLimit(provider, who, "blocked", 100, Number.isFinite(retryAt) ? retryAt : undefined, undefined, true));
	}
	return limits;
}

async function resolveCredentialLimits(fetchFn: typeof fetch, key: string, provider: string, cred: CpaCredential): Promise<UsageLimit[]> {
	const who = cred.email || cred.name || cred.id || "account";
	let probed: UsageLimit[] = [];
	if (provider === "claude") probed = await probeClaude(fetchFn, key, cred, who);
	else if (provider === "codex") probed = await probeCodex(fetchFn, key, cred, who);
	else if (provider === "antigravity") probed = await probeAntigravity(fetchFn, key, cred, who);
	else if (provider === "copilot") probed = await probeCopilot(fetchFn, key, cred, who);
	else if (provider === "xai") probed = await probeXai(fetchFn, key, cred, who);
	else if (provider === "meta") probed = await probeMuse(fetchFn, key, cred, who);
	if (provider === "codex") await probeSavedResets(fetchFn, key, provider, cred);
	return probed.length > 0 ? probed : extractPassiveLimits(cred, provider, who);
}

function registerUsageProvider(pi: ExtensionAPI, upstream: CpaProvider) {
	const providerId = `cpa-${upstream}`;
	pi.registerProvider(providerId, {
		apiKey: "cpa",
		usage: {
			id: providerId,
			cacheVersion: 11,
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

// ── /quota: visão em caixas (uma caixa por provider, contas agrupadas dentro) ──
// O /usage nativo do omp não desenha caixas nem permite customizar; este comando monta a própria.
const BOX_MAX = 52;
const BOX_MIN = 44;
// SGR 0 apagaria a pen das bordas de célula; os resets daqui só desligam negrito/dim/cor.
const ANSI = { reset: "\x1b[22;39m", bold: "\x1b[1m", dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m" };
const PROVIDER_TITLES: Record<string, string> = {
	claude: "Claude",
	codex: "Codex",
	antigravity: "Antigravity",
	copilot: "Copilot",
	devin: "Devin",
	kimi: "Kimi",
	meta: "Muse",
	xai: "xAI",
};

type AccountState = "ok" | "blocked" | "error" | "none";

/** Linha informativa da conta; `tone` colore (ícone no texto acompanha, a cor não é o único sinal). */
interface Line {
	text: string;
	tone?: "bad" | "warn" | "good";
}

interface QuotaAccount {
	who: string;
	limits: UsageLimit[];
	state: AccountState;
	/** Plano, mostrado à direita do nome. */
	plan?: string;
	info: Line[];
}

interface QuotaProvider {
	name: string;
	accounts: QuotaAccount[];
}

function paint(code: string, text: string): string {
	return `${code}${text}${ANSI.reset}`;
}

function formatReset(resetsAt: number | undefined, now: number): string {
	if (!resetsAt || resetsAt <= now) return "";
	return `em ${formatIn(resetsAt - now)}`;
}

// Cor nunca é o único sinal: ícone + palavra acompanham a barra.
function statusOf(pct: number): { color: string; icon: string; word: string } {
	if (pct >= 100) return { color: ANSI.red, icon: "✖", word: "esgotado" };
	if (pct >= 80) return { color: ANSI.yellow, icon: "▲", word: "atenção" };
	return { color: ANSI.green, icon: "✓", word: "ok" };
}

interface Row {
	plain: string;
	colored: string;
}
type Dcs = (payload: string) => string;

function boxLine(inner: number, row: Row): string {
	const pad = Math.max(0, inner - [...row.plain].length);
	return `${paint(ANSI.dim, "│")}${row.colored}${" ".repeat(pad)}${paint(ANSI.dim, "│")}`;
}

// Bordas de célula (protocolo "cell-border" de joshka, rascunho v1): DCS 1 + b cell-border;OP;... ST.
// A borda é atributo da célula, então não gasta linha nem coluna. Máscaras de segmento: top 3, right 12, bottom 48, left 192.
const SEG = { top: 3, right: 12, bottom: 48, left: 192, all: 4095 };
const STROKE = "16;p8;0;0";

// Dentro do tmux o DCS vai embrulhado em passthrough (ESC duplicado). O spec desaconselha: o tmux redesenha o painel e apaga as bordas.
export function cellBorderDcs(payload: string, tmux: boolean): string {
	const seq = `\x1bP1+bcell-border;${payload}\x1b\\`;
	return tmux ? `\x1bPtmux;${seq.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : seq;
}

// A linha tem `inner` células: a primeira e a última (espaços) levam as bordas esquerda/direita; `top`/`bottom` põem a borda em todas.
function cellRow(inner: number, row: Row, dcs: Dcs, top: boolean, bottom: boolean): string {
	const edge = (top ? SEG.top : 0) | (bottom ? SEG.bottom : 0);
	const cells = row.colored + " ".repeat(Math.max(1, inner - [...row.plain].length));
	return (
		dcs(`pen;${SEG.left | edge};${STROKE}`) +
		" " +
		dcs(`pen-clear;${SEG.left}`) +
		cells.slice(1, -1) +
		dcs(`pen;${SEG.right | edge};${STROKE}`) +
		" " +
		dcs(`pen-clear;${SEG.all}`)
	);
}

// Em caixa estreita (<48) o rótulo e a barra encurtam. A palavra de status saiu: o ícone e a cor já dizem, a legenda explica.
function limitRow(inner: number, limit: UsageLimit, now: number): Row {
	const compact = inner < 48;
	const labelWidth = compact ? 12 : 14;
	const barWidth = compact ? 8 : 12;
	const pct = Math.round(limit.amount.used ?? 0);
	const st = statusOf(pct);
	const tier = limit.scope.tier ? ` ${limit.scope.tier}` : "";
	const label = `${limit.label}${tier}`.slice(0, labelWidth).padEnd(labelWidth);
	const filled = Math.round((Math.min(100, pct) / 100) * barWidth);
	const bar = "█".repeat(filled) + "░".repeat(barWidth - filled);
	const pctText = `${String(pct).padStart(3)}%`;
	const reset = formatReset(limit.window?.resetsAt, now);
	return {
		plain: `    ${st.icon} ${label} ${bar} ${pctText} ${reset}`,
		colored: `    ${paint(st.color, st.icon)} ${label} ${paint(st.color, bar)} ${paint(st.color, pctText)} ${paint(ANSI.dim, reset)}`,
	};
}

// Providers por chave de API (openai-compatibility e *-api-key). Só opencode-go tem endpoint de quota conhecido; as chaves ficam só em memória.
interface ApiKeyProvider {
	name: string;
	keys: number;
	secrets: string[];
	host?: string;
	models?: number;
	priority?: number;
}

async function loadApiKeyProviders(fetchFn: typeof fetch, key: string): Promise<ApiKeyProvider[]> {
	const get = async (path: string): Promise<Record<string, unknown> | null> => {
		try {
			const res = await fetchFn(`${CPA_BASE_URL}/v0/management/${path}`, {
				headers: { Authorization: `Bearer ${key}` },
				signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
			});
			return res.ok ? await res.json() : null;
		} catch {
			return null;
		}
	};
	const [cfg, compatBody] = await Promise.all([get("config"), get("openai-compatibility")]);
	const found: ApiKeyProvider[] = [];
	for (const [k, v] of Object.entries(cfg ?? {})) {
		if (k.endsWith("-api-key") && Array.isArray(v) && v.length > 0) found.push({ name: k.slice(0, -"-api-key".length), keys: v.length, secrets: [] });
	}
	const compatRaw: unknown = compatBody?.["openai-compatibility"];
	const compat: Record<string, unknown>[] = Array.isArray(compatRaw) ? compatRaw : [];
	for (const p of compat) {
		if (p.disabled === true || typeof p.name !== "string") continue;
		const entriesRaw: unknown = p["api-key-entries"];
		const entries: Record<string, unknown>[] = Array.isArray(entriesRaw) ? entriesRaw : [];
		const secrets = entries.map(e => e["api-key"]).filter((s): s is string => typeof s === "string" && s.length > 0);
		const baseUrl = typeof p["base-url"] === "string" ? p["base-url"] : undefined;
		const models: unknown = p.models;
		found.push({
			name: p.name,
			keys: entries.length,
			secrets,
			host: baseUrl ? URL.parse(baseUrl)?.host : undefined,
			models: Array.isArray(models) ? models.length : undefined,
			priority: typeof p.priority === "number" ? p.priority : undefined,
		});
	}
	return found;
}

// Todo provider presente no CPA: os de CPA_PROVIDERS primeiro, depois os demais com credencial, depois os de chave de API.
export async function fetchQuotaData(fetchFn: typeof fetch, now = Date.now()): Promise<QuotaProvider[]> {
	const loaded = await loadActiveCredentials(fetchFn);
	if (!loaded) throw new Error("CPA indisponível: não consegui ler as credenciais.");
	const present = new Set(loaded.files.map(c => c.provider ?? "outro"));
	const known = CPA_PROVIDERS as readonly string[];
	const providers = [...CPA_PROVIDERS.filter(p => present.has(p)), ...[...present].filter(p => !known.includes(p)).sort()];
	const fromCredentials = await Promise.all(
		providers.map(async (upstream): Promise<QuotaProvider> => {
			const creds = loaded.files.filter(c => (c.provider ?? "outro") === upstream);
			const results = await Promise.allSettled(creds.map(c => resolveCredentialLimits(fetchFn, loaded.key, upstream, c)));
			return {
				name: PROVIDER_TITLES[upstream] ?? upstream.charAt(0).toUpperCase() + upstream.slice(1),
				// describeAccount lê ACCOUNT_PLAN, preenchido pelos probes acima.
				accounts: creds.map((cred, i) => {
					const r = results[i];
					const limits = r?.status === "fulfilled" ? r.value : [];
					return { who: cred.email || cred.name || cred.id || "account", limits, ...describeAccount(cred, now, limits) };
				}),
			};
		}),
	);
	const fromApiKeys = await Promise.all(
		(await loadApiKeyProviders(fetchFn, loaded.key)).map(async (p): Promise<QuotaProvider> => {
			const detail = p.models !== undefined ? `${p.models} modelos` : "";
			const labels = p.secrets.length > 0 ? p.secrets.map((_, i) => (p.secrets.length > 1 ? `chave ${i + 1}` : "chave de API")) : [p.keys > 1 ? `${p.keys} chaves de API` : "chave de API"];
			const accounts = await Promise.all(
				labels.map(async (who, i): Promise<QuotaAccount> => {
					const secret = p.secrets[i];
					const limits = p.name === "opencode-go" && secret ? await probeOpenCodeGo(fetchFn, secret, who) : [];
					const alert = exhaustedLine(limits, now);
					const note = [detail, limits.length === 0 ? "sem API de quota" : ""].filter(Boolean).join(" · ");
					const state: AccountState = limits.length === 0 ? "none" : alert?.tone === "bad" ? "blocked" : alert ? "error" : "ok";
					return { who, limits, state, info: [...(alert ? [alert] : []), ...(note ? [{ text: note }] : [])] };
				}),
			);
			return { name: p.name, accounts };
		}),
	);
	return [...fromCredentials, ...fromApiKeys];
}

const CLAUDE_TIERS: Record<string, string> = { default_claude_max_5x: "Max 5x", default_claude_max_20x: "Max 20x", default_claude_pro: "Pro" };

// Duração curta: "33m", "10h", "4d9h".
function formatIn(ms: number): string {
	const min = Math.max(0, Math.round(ms / 60_000));
	if (min < 60) return `${min}m`;
	const h = Math.floor(min / 60);
	if (h < 48) return `${h}h${String(min % 60).padStart(2, "0")}`;
	return `${Math.floor(h / 24)}d${h % 24}h`;
}

// A mensagem de erro do CPA costuma ser JSON ({error:{message,type}}); mostra só o texto útil.
function shortError(raw: string): string {
	let text = raw;
	try {
		const parsed: { error?: { message?: string; type?: string; code?: string | number }; message?: string } = JSON.parse(raw);
		text = parsed.error?.message ?? parsed.message ?? parsed.error?.type ?? String(parsed.error?.code ?? raw);
	} catch {
		// JSON malformado (o CPA às vezes corta): tenta extrair só o campo message.
		const m = raw.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
		if (m?.[1]) text = m[1];
	}
	return text.replace(/\s+/g, " ").trim();
}

function ellipsize(text: string, width: number): string {
	const chars = [...text];
	return chars.length <= width ? text : `${chars.slice(0, Math.max(1, width - 1)).join("")}…`;
}

// Janelas com uso >= 100%: "✖" se todas esgotaram (bloqueada), "▲" se só algumas (o resto ainda serve).
function exhaustedLine(limits: UsageLimit[], now: number): Line | undefined {
	const spent = limits.filter(l => (l.amount.used ?? 0) >= 100);
	if (spent.length === 0) return undefined;
	const names = spent.map(l => `${l.label}${l.scope.tier ? ` ${l.scope.tier}` : ""}`).join(", ");
	const resets = spent.map(l => l.window?.resetsAt).filter((t): t is number => t !== undefined && t > now);
	const all = spent.length === limits.length;
	const when = resets.length > 0 ? ` · libera em ${formatIn(Math.min(...resets) - now)}` : "";
	return { tone: all ? "bad" : "warn", text: `${all ? "✖" : "▲"} ${names} ${spent.length > 1 ? "esgotadas" : "esgotada"}${when}` };
}

const TONE_COLOR = { bad: ANSI.red, warn: ANSI.yellow, good: ANSI.green };

// Só o que muda uma decisão: plano, alerta (bloqueada / modelo em espera, com quando libera) e resets salvos.
// Requisições recentes, expiração do token e textos de erro brutos ficaram de fora: não pedem ação do usuário.
function describeAccount(cred: CpaCredential, now: number, limits: UsageLimit[]): { state: AccountState; plan?: string; info: Line[] } {
	const info: Line[] = [];
	const plan =
		[
			cred.rate_limit_tier ? (CLAUDE_TIERS[cred.rate_limit_tier] ?? cred.rate_limit_tier) : undefined,
			cred.auth_index ? ACCOUNT_PLAN.get(cred.auth_index) : undefined,
			cred.organization_type?.replace(/^claude_/, ""),
		]
			.filter(Boolean)
			.join(" · ") || undefined;

	const cooldowns = cred.cooldowns ?? [];
	const earliest = (scope: string): number | undefined => {
		const times = cooldowns.flatMap(c => (c.scope === scope ? [parseTimestampMs(c.retry_at)] : [])).filter((t): t is number => t !== undefined && t > now);
		return times.length > 0 ? Math.min(...times) : undefined;
	};
	const when = (at: number | undefined) => (at ? ` · libera em ${formatIn(at - now)}` : "");

	const healthy = cred.status === "active" && !cred.quota_blocked;
	// "Bloqueada" = cooldown da credencial inteira, ou quota_blocked sem sobra em nenhuma janela. Cooldown só de modelo = "atenção" (o resto segue usável).
	const exhausted = limits.length === 0 || limits.every(l => (l.amount.used ?? 0) >= 100);
	const blocked = cooldowns.some(c => c.scope === "credential") || (Boolean(cred.quota_blocked) && exhausted);
	let state: AccountState = healthy ? "ok" : blocked ? "blocked" : "error";

	if (state === "blocked") {
		const retryAt = earliest("credential") ?? (cred.next_retry_after ? Date.parse(cred.next_retry_after) : undefined);
		info.push({ tone: "bad", text: `✖ bloqueada${when(retryAt !== undefined && retryAt > now ? retryAt : undefined)}` });
	} else if (state === "error") {
		const models = [...new Set(cooldowns.flatMap(c => (c.scope === "model" && c.model_key ? [c.model_key] : [])))];
		const names = models.length > 2 ? `${models[0]} +${models.length - 1}` : models.join(", ");
		const reason = names || (cred.status_message ? shortError(cred.status_message) : (cred.status ?? "indisponível"));
		info.push({ tone: "warn", text: `▲ ${reason}${when(earliest("model"))}` });
	}
	// Credencial saudável mas com janela esgotada (ex.: xAI Weekly 100%) também precisa de alerta e não conta como "ok".
	if (state === "ok") {
		const spent = exhaustedLine(limits, now);
		if (spent) {
			state = spent.tone === "bad" ? "blocked" : "error";
			info.push(spent);
		}
	}
	if (cred.requires_sign_in) info.push({ tone: "bad", text: "✖ precisa entrar de novo (login)" });

	const saved = cred.auth_index ? SAVED_RESETS.get(cred.auth_index) : undefined;
	if (saved && saved.count > 0) {
		const expiry = saved.expiresAt && saved.expiresAt > now ? ` · expira em ${formatIn(saved.expiresAt - now)}` : "";
		info.push({ tone: "good", text: `↻ ${saved.count} reset${saved.count > 1 ? "s" : ""} salvo${saved.count > 1 ? "s" : ""}${expiry}` });
	}
	return { state, plan, info };
}

export function summarize(providers: QuotaProvider[], width = Number.POSITIVE_INFINITY): string {
	const accounts = providers.flatMap(p => p.accounts);
	const count = (s: AccountState) => accounts.filter(a => a.state === s).length;
	const parts = [`${accounts.length} contas`, `${count("ok")} ok`];
	if (count("blocked") > 0) parts.push(`${count("blocked")} bloqueadas`);
	if (count("error") > 0) parts.push(`${count("error")} em atenção`);
	if (count("none") > 0) parts.push(`${count("none")} sem quota`);
	return paint(ANSI.dim, ellipsize(` ${parts.join(" · ")}`, width));
}

function renderBox(p: QuotaProvider, inner: number, now: number, dcs?: Dcs, minHeight = 0): string[] {
	const rows: Row[] = [];
	p.accounts.forEach((account, i) => {
		if (i > 0) rows.push({ plain: "", colored: "" });
		// Nome à esquerda, plano à direita.
		const plan = account.plan ? ellipsize(account.plan, 16) : "";
		const who = ellipsize(account.who, inner - 5 - [...plan].length);
		const gap = " ".repeat(Math.max(1, inner - 3 - [...who].length - [...plan].length));
		rows.push({ plain: `  ${who}${gap}${plan}`, colored: `  ${paint(ANSI.bold, who)}${gap}${paint(ANSI.dim, plan)}` });
		for (const line of account.info) {
			const text = ellipsize(line.text, inner - 4);
			rows.push({ plain: `    ${text}`, colored: `    ${paint(line.tone ? TONE_COLOR[line.tone] : ANSI.dim, text)}` });
		}
		if (account.limits.length === 0 && account.state !== "none") rows.push({ plain: "    sem dados de quota", colored: `    ${paint(ANSI.dim, "sem dados de quota")}` });
		for (const limit of account.limits) rows.push(limitRow(inner, limit, now));
	});
	// Preenche com linhas vazias até minHeight: as caixas de uma mesma linha da grade terminam alinhadas.
	while (rows.length + (dcs ? 1 : 2) < minHeight) rows.push({ plain: "", colored: "" });
	if (dcs) {
		const name = p.name.slice(0, inner - 2);
		const all = [{ plain: ` ${name}`, colored: ` ${paint(ANSI.bold + ANSI.cyan, name)}` }, ...rows];
		return all.map((row, i) => cellRow(inner, row, dcs, i === 0, i === all.length - 1));
	}
	const title = ` ${p.name} `.slice(0, inner - 3);
	const top = paint(ANSI.dim, "╭─") + paint(ANSI.bold + ANSI.cyan, title) + paint(ANSI.dim, `${"─".repeat(inner - 1 - title.length)}╮`);
	return [top, ...rows.map(row => boxLine(inner, row)), paint(ANSI.dim, `╰${"─".repeat(inner)}╯`)];
}

// Grade: as caixas viram linhas de `count` colunas; numa linha todas têm a mesma altura (topo e base alinhados).
// Ordem por altura decrescente para que cada linha junte caixas de tamanho parecido e sobre pouco espaço vazio.
export function layoutBoxes(providers: QuotaProvider[], columns: number, now = Date.now(), dcs?: Dcs): string[] {
	// Com bordas de célula a caixa não gasta colunas extras: largura = inner.
	const inner = Math.max(BOX_MIN, Math.min(BOX_MAX, columns - (dcs ? 0 : 2)));
	const outer = inner + (dcs ? 0 : 2);
	const sized = providers.map(p => ({ p, height: renderBox(p, inner, now, dcs).length })).sort((a, b) => b.height - a.height);
	const count = Math.max(1, Math.min(sized.length, Math.floor((columns + 1) / (outer + 1))));
	const out: string[] = [];
	for (let i = 0; i < sized.length; i += count) {
		const group = sized.slice(i, i + count);
		const height = group[0]!.height;
		const boxes = group.map(g => renderBox(g.p, inner, now, dcs, height));
		if (i > 0) out.push("");
		for (let r = 0; r < height; r++) out.push(boxes.map(b => b[r] ?? " ".repeat(outer)).join(" "));
	}
	return out;
}

export default function cpaUsageExtension(pi: ExtensionAPI) {
	pi.setLabel("CPA Quota Usage");
	for (const upstream of CPA_PROVIDERS) registerUsageProvider(pi, upstream);

	// CPA_CELL_BORDERS=1 liga as bordas de célula, =0 desliga; sem a variável a janela detecta suporte (query + DA1, como no spec).
	const forced = process.env.CPA_CELL_BORDERS;
	const tmux = Boolean(process.env.TMUX);
	const dcs: Dcs = payload => cellBorderDcs(payload, tmux);

	pi.registerCommand("quota", {
		description: "Quotas dos providers CPA em caixas lado a lado (janela: ↑↓ rola, r atualiza, q fecha)",
		async handler(_args, ctx) {
			await ctx.ui.custom<void>(
				(ui, _theme, _keybindings, done) => {
					let data: QuotaProvider[] | null = null;
					let error: string | undefined;
					let loading = false;
					let top = 0;
					let borders = forced === "1";
					let detecting = !forced;
					if (detecting) process.stdout.write("\x1bP1+bcell-border;q\x1b\\\x1b[c");
					const page = () => Math.max(1, ui.size().rows - 3);
					const load = () => {
						if (loading) return;
						loading = true;
						ui.requestRender();
						fetchQuotaData(fetch)
							.then(next => {
								data = next;
								error = undefined;
							})
							.catch((e: unknown) => {
								error = e instanceof Error ? e.message : String(e);
							})
							.finally(() => {
								loading = false;
								ui.requestRender();
							});
					};
					load();
					const body = () => {
						const cols = ui.size().columns;
						if (error) return [paint(ANSI.red, ellipsize(` erro: ${error}`, cols))];
						if (!data) return [paint(ANSI.dim, " carregando…")];
						return [summarize(data, cols), "", ...layoutBoxes(data, cols, Date.now(), borders ? dcs : undefined)];
					};
					return {
						render() {
							const lines = body();
							top = Math.max(0, Math.min(top, lines.length - page()));
							const end = Math.min(lines.length, top + page());
							const pos = lines.length > page() ? ` · ${top + 1}-${end}/${lines.length}` : "";
							const state = loading && data ? " · atualizando…" : "";
							const mode = borders ? " · bordas de célula" : "";
							const cols = ui.size().columns;
							const legend = paint(ANSI.dim, ellipsize(" ✓ ok · ▲ atenção · ✖ esgotado · ↻ reset salvo · em 3d = até resetar", cols));
							const help = paint(ANSI.dim, ellipsize(` ↑↓ rolar · r atualizar · q fechar${pos}${state}${mode}`, cols));
							// Preenche até a altura da tela: sem isso o host centraliza o conteúdo na vertical.
							const shown = lines.slice(top, end);
							const filler = Array<string>(Math.max(0, page() - shown.length)).fill("");
							return ["", ...shown, ...filler, legend, help];
						},
						handleInput(input) {
							if (detecting) {
								// Resposta de borda antes do DA1 = suporte; DA1 sozinho = sem suporte.
								const ok = input.indexOf("cell-border;ok");
								const da1 = input.search(/\x1b\[\?[\d;]*c/);
								if (ok !== -1 && (da1 === -1 || ok < da1)) {
									borders = true;
									detecting = false;
									ui.requestRender();
									return;
								}
								if (da1 !== -1) {
									detecting = false;
									return;
								}
							}
							if (input === "q" || input === "\x1b") return done();
							if (input === "\x1b[A" || input === "k") top -= 1;
							else if (input === "\x1b[B" || input === "j") top += 1;
							else if (input === "\x1b[5~") top -= page();
							else if (input === "\x1b[6~" || input === " ") top += page();
							else if (input === "g") top = 0;
							else if (input === "G") top = Number.MAX_SAFE_INTEGER;
							else if (input === "r") return load();
							ui.requestRender();
						},
					};
				},
				{ overlay: true, fullscreen: true },
			);
		},
	});
}
