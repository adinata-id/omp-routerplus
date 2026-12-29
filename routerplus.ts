/**
 * RouterPlus DeepSeek Pass catalog, API-key validation, and usage client.
 *
 * RouterPlus exposes an OpenAI-compatible gateway plus a public model catalog:
 * - `/v1/models`: descriptors with architecture and modalities
 * - `/api/models.json`: pricing, context, output limits, and display names
 *
 * Only the DeepSeek Pass model is exposed so `/model` stays focused on
 * pass-eligible requests. This module has no host imports so tests run
 * directly under `bun test`.
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const PROVIDER_ID = "routerplus";
export const PROVIDER_NAME = "RouterPlus";
export const BASE_URL = "https://api.routerplus.com/v1";
export const PUBLIC_MODELS_URL = "https://app.routerplus.com/api/models.json";
export const CONSOLE_KEYS_URL = "https://app.routerplus.com/console/keys";
export const DEEPSEEK_PASS_MODEL_ID = "deepseek/deepseek-v4.1-flash-1214";
export const FALLBACK_API_KEY_ENV = "TM_API_KEY";
export const CONSOLE_BILLING_URL = "https://app.routerplus.com/console/billing";
export const PASS_PLAN_ENV = "ROUTERPLUS_PASS_PLAN";
export const PASS_RENEWAL_DAY_ENV = "ROUTERPLUS_PASS_RENEWAL_DAY";
export const PASS_STATE_PATH_ENV = "ROUTERPLUS_PASS_STATE_PATH";

export const DEFAULT_EFFORTS = ["low", "high", "max"] as const;
export type RouterPlusEffort = (typeof DEFAULT_EFFORTS)[number];

export interface RouterPlusModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	supportsTools: boolean;
	omitMaxOutputTokens: boolean;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	thinking: { mode: "effort"; efforts: RouterPlusEffort[]; defaultLevel: RouterPlusEffort };
}

export type JsonRecord = Record<string, unknown>;

export interface RouterPlusUsageFetchParams {
	provider: string;
	credential: {
		type?: string;
		apiKey?: string;
		accessToken?: string;
	};
	accountKey?: string;
	baseUrl?: string;
	signal?: AbortSignal;
}

export interface RouterPlusUsageFetchContext {
	fetch: typeof fetch;
	onRateLimit?: (retryAfter: string | null) => void;
	previousReport?: RouterPlusUsageReport;
	logger?: {
		debug(message: string, meta?: Record<string, unknown>): void;
		warn(message: string, meta?: Record<string, unknown>): void;
	};
}

export type RouterPlusUsageStatus = "ok" | "warning" | "exhausted" | "unknown";

export interface RouterPlusUsageWindow {
	id: string;
	label: string;
	resetsAt?: number;
	durationMs?: number;
}

export interface RouterPlusUsageScope {
	provider: string;
	shared?: boolean;
	windowId?: string;
}

export interface RouterPlusUsageAmount {
	unit: "usd";
	used?: number;
	limit?: number;
	remaining?: number;
	usedFraction?: number;
	remainingFraction?: number;
}

export interface RouterPlusUsageLimit {
	id: string;
	label: string;
	scope: RouterPlusUsageScope;
	window?: RouterPlusUsageWindow;
	amount: RouterPlusUsageAmount;
	status?: RouterPlusUsageStatus;
	notes?: string[];
}

export interface RouterPlusUsageReport {
	provider: string;
	fetchedAt: number;
	limits: RouterPlusUsageLimit[];
	notes?: string[];
	metadata?: Record<string, unknown>;
	raw?: unknown;
}

export interface RouterPlusUsageProvider {
	id: string;
	cacheVersion?: number;
	validatesCredentials?: boolean;
	supports?(params: RouterPlusUsageFetchParams): boolean;
	fetchUsage(
		params: RouterPlusUsageFetchParams,
		ctx: RouterPlusUsageFetchContext,
	): Promise<RouterPlusUsageReport | null>;
}

export type RouterPlusPassPlanId = "pass" | "plus" | "max";

export interface RouterPlusPassPlan {
	id: RouterPlusPassPlanId;
	label: string;
	monthlyPriceUsd: number;
	monthlyAllowanceUsd: number;
	rpm: number;
	tpm: number;
	concurrency: number;
}

export const ROUTERPLUS_PASS_PLANS: Record<RouterPlusPassPlanId, RouterPlusPassPlan> = {
	pass: {
		id: "pass",
		label: "RouterPlus Pass",
		monthlyPriceUsd: 5,
		monthlyAllowanceUsd: 125,
		rpm: 60,
		tpm: 6_000_000,
		concurrency: 5,
	},
	plus: {
		id: "plus",
		label: "RouterPlus Pass Plus",
		monthlyPriceUsd: 10,
		monthlyAllowanceUsd: 260,
		rpm: 120,
		tpm: 12_000_000,
		concurrency: 10,
	},
	max: {
		id: "max",
		label: "RouterPlus Pass Max",
		monthlyPriceUsd: 50,
		monthlyAllowanceUsd: 1500,
		rpm: 300,
		tpm: 30_000_000,
		concurrency: 20,
	},
};

export interface RouterPlusPassAttemptEntry {
	key: string;
	atMs: number;
	costUsd: number;
	inputTokens: number;
	outputTokens: number;
}

export interface RouterPlusPassState {
	version: 1;
	plan?: RouterPlusPassPlanId;
	renewalDay?: number;
	periodStart?: string;
	baselineUsd?: number;
	baselineAtMs?: number;
	archivedUsd?: number;
	allowanceUsd?: number;
	attempts: RouterPlusPassAttemptEntry[];
}

export interface RouterPlusUsageOptions {
	env?: Record<string, string | undefined>;
	statePath?: string | null;
}

export interface RouterPlusPassRecentSummary {
	attempts: RouterPlusPassAttemptEntry[];
	count: number;
	totalUsd: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalRecentAttempts: number;
}

export interface RouterPlusPassBillingPeriod {
	periodStart: string;
	startMs: number;
	resetsAt: number;
	durationMs: number;
}

export class RouterPlusAuthError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "RouterPlusAuthError";
		this.status = status;
	}
}

const FALLBACK_NAME = "DeepSeek V4.1 Flash 1214";
const FALLBACK_CONTEXT_WINDOW = 1_040_000;
const FALLBACK_MAX_TOKENS = 393_216;
const FALLBACK_COST = { input: 0.14, output: 0.22, cacheRead: 0.006, cacheWrite: 0 };

function record(value: unknown): JsonRecord | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : undefined;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function usableApiKey(value: unknown): string | undefined {
	const key = text(value);
	return key === FALLBACK_API_KEY_ENV ? undefined : key;
}

function responseErrorMessage(payload: JsonRecord | undefined): string | undefined {
	return text(record(payload?.error)?.message) ?? text(payload?.message);
}

function signedAmount(value: unknown): number | undefined {
	const parsed =
		typeof value === "number"
			? value
			: typeof value === "string" && value.trim().length > 0
				? Number(value)
				: Number.NaN;
	return Number.isFinite(parsed) ? parsed : undefined;
}

function amount(value: unknown): number | undefined {
	const parsed = signedAmount(value);
	return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

function positive(value: unknown): number | undefined {
	const parsed = amount(value);
	return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function inputModalities(descriptor: JsonRecord | undefined): ("text" | "image")[] {
	const declared = record(descriptor?.architecture)?.input_modalities;
	if (!Array.isArray(declared)) return ["text", "image"];
	const input: ("text" | "image")[] = [];
	for (const modality of declared) {
		if ((modality === "text" || modality === "image") && !input.includes(modality)) input.push(modality);
	}
	if (!input.includes("text")) input.unshift("text");
	return input;
}

/** Build the DeepSeek Pass model from live descriptors and the public catalog. */
export function buildDeepSeekPassModel(
	descriptor: JsonRecord | undefined,
	catalog: JsonRecord | undefined,
): RouterPlusModel {
	const pricing = record(catalog?.pricing_usd_per_million);
	return {
		id: DEEPSEEK_PASS_MODEL_ID,
		name: text(catalog?.display_name) ?? FALLBACK_NAME,
		reasoning: true,
		input: inputModalities(descriptor),
		supportsTools: true,
		omitMaxOutputTokens: true,
		cost: {
			input: amount(pricing?.prompt) ?? FALLBACK_COST.input,
			output: amount(pricing?.completion) ?? FALLBACK_COST.output,
			cacheRead: amount(pricing?.cached_prompt) ?? FALLBACK_COST.cacheRead,
			cacheWrite: amount(pricing?.cache_write) ?? FALLBACK_COST.cacheWrite,
		},
		contextWindow: positive(catalog?.context_length) ?? FALLBACK_CONTEXT_WINDOW,
		maxTokens: positive(catalog?.max_output_tokens) ?? FALLBACK_MAX_TOKENS,
		thinking: {
			mode: "effort",
			efforts: [...DEFAULT_EFFORTS],
			defaultLevel: "high",
		},
	};
}

/** Offline fallback for a host that cannot reach either catalog. */
export const DEEPSEEK_PASS_FALLBACK_MODEL: RouterPlusModel = {
	id: DEEPSEEK_PASS_MODEL_ID,
	name: FALLBACK_NAME,
	reasoning: true,
	input: ["text", "image"],
	supportsTools: true,
	omitMaxOutputTokens: true,
	cost: { ...FALLBACK_COST },
	contextWindow: FALLBACK_CONTEXT_WINDOW,
	maxTokens: FALLBACK_MAX_TOKENS,
	thinking: {
		mode: "effort",
		efforts: [...DEFAULT_EFFORTS],
		defaultLevel: "high",
	},
};

export const FALLBACK_MODELS: RouterPlusModel[] = [DEEPSEEK_PASS_FALLBACK_MODEL];

async function fetchModelRows(
	url: string,
	headers: Record<string, string>,
	fetchImpl: typeof fetch,
	signal: AbortSignal,
): Promise<JsonRecord[]> {
	const response = await fetchImpl(url, { headers, signal });
	if (!response.ok) throw new Error(`GET ${url} failed (HTTP ${response.status})`);
	const payload = record(await response.json());
	const list = payload?.data ?? payload?.models;
	if (!Array.isArray(list)) return [];
	return list.map(record).filter((model): model is JsonRecord => model !== undefined);
}

/** Live DeepSeek Pass model. Throws when no catalog answers or the Pass model is absent. */
export async function fetchRouterPlusModels(
	apiKey?: string,
	fetchImpl: typeof fetch = fetch,
): Promise<RouterPlusModel[]> {
	const signal = AbortSignal.timeout(10_000);
	const key = usableApiKey(apiKey);
	const catalogPromise = fetchModelRows(PUBLIC_MODELS_URL, { Accept: "application/json" }, fetchImpl, signal);
	const descriptorPromise = key
		? fetchModelRows(
				`${BASE_URL}/models?output_modalities=text`,
				{ Accept: "application/json", Authorization: `Bearer ${key}` },
				fetchImpl,
				signal,
			)
		: undefined;

	const [catalogResult, descriptorResult] = await Promise.allSettled([
		catalogPromise,
		descriptorPromise ?? Promise.resolve<JsonRecord[]>([]),
	]);
	const attempted = descriptorPromise ? [catalogResult, descriptorResult] : [catalogResult];
	if (attempted.every(result => result.status === "rejected")) {
		throw new Error("RouterPlus model catalogs are unreachable");
	}

	const catalogRow =
		catalogResult.status === "fulfilled"
			? catalogResult.value.find(row => text(row.id) === DEEPSEEK_PASS_MODEL_ID)
			: undefined;
	const descriptorRow =
		descriptorResult.status === "fulfilled"
			? descriptorResult.value.find(row => text(row.id) === DEEPSEEK_PASS_MODEL_ID)
			: undefined;
	if (!catalogRow && !descriptorRow) {
		throw new Error(`RouterPlus catalog did not include ${DEEPSEEK_PASS_MODEL_ID}`);
	}
	return [buildDeepSeekPassModel(descriptorRow, catalogRow)];
}

/** Throws with RouterPlus's message when the key is rejected. */
export async function validateApiKey(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<void> {
	const response = await fetchImpl(`${BASE_URL}/models?output_modalities=text`, {
		headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
		signal: AbortSignal.timeout(10_000),
	});
	if (response.ok) return;
	const payload = record(await response.json().catch(() => undefined));
	const message = responseErrorMessage(payload);
	throw new Error(message ?? `RouterPlus rejected this key (HTTP ${response.status})`);
}

/** Next UTC reset timestamp for a RouterPlus spend-limit period. */
export function nextUtcResetMs(reset: string | undefined, nowMs: number): number | undefined {
	const now = new Date(nowMs);
	switch (reset?.trim().toLowerCase()) {
		case "daily":
			return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
		case "weekly": {
			const daysSinceMonday = (now.getUTCDay() + 6) % 7;
			return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + (7 - daysSinceMonday));
		}
		case "monthly":
			return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
		default:
			return undefined;
	}
}

const MAX_TRACKED_PASS_ATTEMPTS = 5000;

function roundUsd(value: number): number {
	return Math.round(value * 1_000_000) / 1_000_000;
}

export function parsePassPlanId(value: unknown): RouterPlusPassPlanId | undefined {
	if (typeof value !== "string") return undefined;
	switch (value.trim().toLowerCase()) {
		case "pass":
		case "routerplus-pass":
		case "standard":
			return "pass";
		case "plus":
		case "pass-plus":
		case "routerplus-pass-plus":
			return "plus";
		case "max":
		case "pass-max":
		case "routerplus-pass-max":
			return "max";
		default:
			return undefined;
	}
}

export function parseRenewalDay(value: unknown): number | undefined {
	const parsed =
		typeof value === "number"
			? value
			: typeof value === "string" && /^\d+$/.test(value.trim())
				? Number(value.trim())
				: Number.NaN;
	return Number.isInteger(parsed) && parsed >= 1 && parsed <= 31 ? parsed : undefined;
}

function daysInUtcMonth(year: number, monthIndex: number): number {
	return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

export function passBillingPeriod(renewalDay: number, nowMs: number): RouterPlusPassBillingPeriod {
	const day = Number.isFinite(renewalDay) ? Math.min(31, Math.max(1, Math.trunc(renewalDay))) : 1;
	const now = new Date(nowMs);
	const year = now.getUTCFullYear();
	const month = now.getUTCMonth();
	const anchorFor = (y: number, m: number) => Date.UTC(y, m, Math.min(day, daysInUtcMonth(y, m)));
	const currentAnchor = anchorFor(year, month);
	let startMs: number;
	let resetsAt: number;
	if (nowMs >= currentAnchor) {
		startMs = currentAnchor;
		resetsAt = anchorFor(year, month + 1);
	} else {
		startMs = anchorFor(year, month - 1);
		resetsAt = currentAnchor;
	}
	return {
		periodStart: new Date(startMs).toISOString().slice(0, 10),
		startMs,
		resetsAt,
		durationMs: resetsAt - startMs,
	};
}

export function formatUsd(value: number): string {
	if (!Number.isFinite(value) || value === 0) return "$0.00";
	const abs = Math.abs(value);
	const digits = abs < 0.01 ? 4 : 2;
	const formatted = abs.toFixed(digits);
	return value < 0 ? `-$${formatted}` : `$${formatted}`;
}

export function formatCompactTokens(count: number): string {
	if (!Number.isFinite(count) || count <= 0) return "0";
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
	return String(Math.round(count));
}

export function summarizePassAttempts(usagePayload: JsonRecord | undefined): RouterPlusPassRecentSummary {
	const rawAttempts = usagePayload?.recent_attempts;
	const attempts: RouterPlusPassAttemptEntry[] = [];
	let count = 0;
	let totalUsd = 0;
	let totalInputTokens = 0;
	let totalOutputTokens = 0;
	const totalRecentAttempts = Array.isArray(rawAttempts) ? rawAttempts.length : 0;
	if (!Array.isArray(rawAttempts)) {
		return { attempts, count, totalUsd, totalInputTokens, totalOutputTokens, totalRecentAttempts };
	}
	for (const raw of rawAttempts) {
		const attempt = record(raw);
		if (!attempt) continue;
		const inferenceCost = amount(attempt.inference_cost_usd);
		if (inferenceCost === undefined) continue;
		const snapshot = (text(attempt.price_snapshot_id) ?? "").toLowerCase();
		const isPassSnapshot = snapshot.startsWith("pass:");
		const isHousePass =
			text(attempt.billing_source)?.toLowerCase() === "house" &&
			text(attempt.model) === DEEPSEEK_PASS_MODEL_ID &&
			amount(attempt.cost_usd) === 0 &&
			inferenceCost > 0;
		if (!isPassSnapshot && !isHousePass) continue;

		const at = text(attempt.at);
		const atMs = at ? Date.parse(at) : Number.NaN;
		const requestId = text(attempt.request_id);
		const deployment = text(attempt.deployment);
		const model = text(attempt.model);
		const inputTokens = amount(attempt.input_tokens) ?? 0;
		const outputTokens = amount(attempt.output_tokens) ?? 0;
		const key = requestId
			? `${requestId}|${at ?? ""}|${deployment ?? ""}|${inferenceCost}`
			: `${at ?? ""}|${model ?? ""}|${inputTokens}|${outputTokens}|${inferenceCost}`;

		count += 1;
		totalUsd += inferenceCost;
		totalInputTokens += inputTokens;
		totalOutputTokens += outputTokens;
		if (Number.isFinite(atMs)) {
			attempts.push({ key, atMs, costUsd: inferenceCost, inputTokens, outputTokens });
		}
	}
	return {
		attempts,
		count,
		totalUsd: roundUsd(totalUsd),
		totalInputTokens,
		totalOutputTokens,
		totalRecentAttempts,
	};
}

export function resolvePassStatePath(options?: RouterPlusUsageOptions): string | null {
	if (options?.statePath === null) return null;
	const explicit = text(options?.statePath);
	if (explicit) return explicit;
	const env = options?.env ?? process.env;
	const envPath = text(env[PASS_STATE_PATH_ENV]);
	if (envPath) return envPath;
	const agentDir = text(env.PI_CODING_AGENT_DIR) ?? join(homedir(), ".omp", "agent");
	return join(agentDir, "routerplus-pass.json");
}

export function readPassState(statePath: string | null): RouterPlusPassState {
	if (!statePath) return { version: 1, attempts: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(statePath, "utf8"));
	} catch {
		return { version: 1, attempts: [] };
	}
	const raw = record(parsed);
	if (!raw || raw.version !== 1 || !Array.isArray(raw.attempts)) return { version: 1, attempts: [] };

	const state: RouterPlusPassState = { version: 1, attempts: [] };
	const plan = parsePassPlanId(raw.plan);
	if (plan !== undefined) state.plan = plan;
	const renewalDay = parseRenewalDay(raw.renewalDay);
	if (renewalDay !== undefined) state.renewalDay = renewalDay;
	const periodStart = text(raw.periodStart);
	if (periodStart !== undefined) state.periodStart = periodStart;
	const baselineUsd = amount(raw.baselineUsd);
	if (baselineUsd !== undefined) state.baselineUsd = baselineUsd;
	const baselineAtMs = amount(raw.baselineAtMs);
	if (baselineAtMs !== undefined) state.baselineAtMs = baselineAtMs;
	const archivedUsd = amount(raw.archivedUsd);
	if (archivedUsd !== undefined) state.archivedUsd = archivedUsd;
	const allowanceUsd = positive(raw.allowanceUsd);
	if (allowanceUsd !== undefined) state.allowanceUsd = allowanceUsd;

	const seen = new Set<string>();
	for (const rawEntry of raw.attempts) {
		const entry = record(rawEntry);
		if (!entry) continue;
		const key = text(entry.key);
		const atMs = amount(entry.atMs);
		const costUsd = amount(entry.costUsd);
		if (key === undefined || atMs === undefined || costUsd === undefined) continue;
		if (seen.has(key)) continue;
		seen.add(key);
		state.attempts.push({
			key,
			atMs,
			costUsd,
			inputTokens: amount(entry.inputTokens) ?? 0,
			outputTokens: amount(entry.outputTokens) ?? 0,
		});
	}
	return state;
}

export function writePassState(statePath: string | null, state: RouterPlusPassState): void {
	if (!statePath) return;
	const tempPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
	try {
		mkdirSync(dirname(statePath), { recursive: true });
		writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(tempPath, statePath);
	} catch {
		try {
			unlinkSync(tempPath);
		} catch {
			// Ignore cleanup failures; state persistence is best-effort.
		}
	}
}

export function mergePassState(
	state: RouterPlusPassState,
	incoming: readonly RouterPlusPassAttemptEntry[],
	renewalDay: number,
	nowMs: number,
): {
	state: RouterPlusPassState;
	period: RouterPlusPassBillingPeriod;
	trackedUsd: number;
	trackedAttempts: number;
	changed: boolean;
} {
	const period = passBillingPeriod(renewalDay, nowMs);
	let changed = false;
	let next: RouterPlusPassState;
	if (state.periodStart !== period.periodStart) {
		const hadStoredData =
			state.periodStart !== undefined ||
			state.attempts.length > 0 ||
			state.baselineUsd !== undefined ||
			state.baselineAtMs !== undefined ||
			state.archivedUsd !== undefined ||
			state.allowanceUsd !== undefined;
		next = {
			version: 1,
			...(state.plan !== undefined ? { plan: state.plan } : {}),
			...(state.renewalDay !== undefined ? { renewalDay: state.renewalDay } : {}),
			periodStart: period.periodStart,
			attempts: [],
		};
		changed = hadStoredData;
	} else {
		next = {
			...state,
			version: 1,
			periodStart: period.periodStart,
			attempts: [...state.attempts],
		};
	}

	const seen = new Set(next.attempts.map(entry => entry.key));
	let added = 0;
	for (const entry of incoming) {
		if (!Number.isFinite(entry.atMs)) continue;
		if (entry.atMs < period.startMs || entry.atMs >= period.resetsAt) continue;
		if (next.baselineAtMs !== undefined && entry.atMs <= next.baselineAtMs) continue;
		if (seen.has(entry.key)) continue;
		seen.add(entry.key);
		next.attempts.push({ ...entry });
		added += 1;
	}
	if (added > 0) changed = true;

	if (next.attempts.length > MAX_TRACKED_PASS_ATTEMPTS) {
		next.attempts.sort((a, b) => a.atMs - b.atMs);
		const overflow = next.attempts.length - MAX_TRACKED_PASS_ATTEMPTS;
		const pruned = next.attempts.splice(0, overflow);
		const prunedUsd = pruned.reduce((sum, entry) => sum + entry.costUsd, 0);
		next.archivedUsd = roundUsd((next.archivedUsd ?? 0) + prunedUsd);
		changed = true;
	}

	const attemptsUsd = next.attempts.reduce((sum, entry) => sum + entry.costUsd, 0);
	const trackedUsd = roundUsd((next.baselineUsd ?? 0) + (next.archivedUsd ?? 0) + attemptsUsd);
	return {
		state: next,
		period,
		trackedUsd,
		trackedAttempts: next.attempts.length,
		changed,
	};
}

const WINDOW_LABELS: Record<string, string> = {
	daily: "Daily",
	weekly: "Weekly",
	monthly: "Monthly",
	lifetime: "Lifetime",
};

const WINDOW_DURATIONS_MS: Partial<Record<string, number>> = {
	daily: 86_400_000,
	weekly: 7 * 86_400_000,
};

function windowIdOf(reset: unknown): string | undefined {
	const normalized = text(reset)?.toLowerCase();
	if (normalized && Object.hasOwn(WINDOW_LABELS, normalized)) return normalized;
	return reset === null ? "lifetime" : undefined;
}

type UsageFetchOutcome =
	| { ok: true; data: JsonRecord }
	| { ok: false; status?: number; message?: string; retryAfter?: string | null };

async function fetchUsageJson(
	fetchImpl: typeof fetch,
	url: string,
	headers: Record<string, string>,
	signal: AbortSignal,
): Promise<UsageFetchOutcome> {
	try {
		const response = await fetchImpl(url, { headers, signal });
		if (!response.ok) {
			const retryAfter = response.headers.get("retry-after");
			let message: string | undefined;
			if (response.status === 401 || response.status === 403) {
				const payload = record(await response.json().catch(() => undefined));
				message = responseErrorMessage(payload);
			}
			return { ok: false, status: response.status, message, retryAfter };
		}
		const data = record(await response.json());
		return data ? { ok: true, data } : { ok: false };
	} catch {
		return { ok: false };
	}
}

export async function fetchRouterPlusUsage(
	params: RouterPlusUsageFetchParams,
	ctx: RouterPlusUsageFetchContext,
	now: number = Date.now(),
	options?: RouterPlusUsageOptions,
): Promise<RouterPlusUsageReport | null> {
	if (params.provider !== PROVIDER_ID) return null;
	const apiKey = usableApiKey(params.credential.apiKey) ?? usableApiKey(params.credential.accessToken);
	if (!apiKey) return null;

	const fetchImpl = ctx.fetch;
	const origin = (params.baseUrl ?? BASE_URL).replace(/\/+$/, "").replace(/\/v1$/, "");
	const signal = params.signal ?? AbortSignal.timeout(10_000);
	const headers = { Authorization: `Bearer ${apiKey}`, Accept: "application/json" };

	const [keyResult, usageResult] = await Promise.allSettled([
		fetchUsageJson(fetchImpl, `${origin}/v1/key`, headers, signal),
		fetchUsageJson(fetchImpl, `${origin}/v1/usage`, headers, signal),
	]);
	const keyOutcome: UsageFetchOutcome = keyResult.status === "fulfilled" ? keyResult.value : { ok: false };
	const usageOutcome: UsageFetchOutcome = usageResult.status === "fulfilled" ? usageResult.value : { ok: false };

	const keyRetryAfter = !keyOutcome.ok && keyOutcome.status === 429 ? keyOutcome.retryAfter : undefined;
	const usageRetryAfter = !usageOutcome.ok && usageOutcome.status === 429 ? usageOutcome.retryAfter : undefined;
	if (keyRetryAfter !== undefined || usageRetryAfter !== undefined) {
		ctx.onRateLimit?.(keyRetryAfter ?? usageRetryAfter ?? null);
	}

	if (!keyOutcome.ok && !usageOutcome.ok) {
		const authOutcome =
			usageOutcome.status === 401 || usageOutcome.status === 403
				? usageOutcome
				: keyOutcome.status === 401 || keyOutcome.status === 403
					? keyOutcome
					: undefined;
		if (authOutcome?.status !== undefined) {
			throw new RouterPlusAuthError(
				authOutcome.message ?? `RouterPlus rejected this key (HTTP ${authOutcome.status})`,
				authOutcome.status,
			);
		}
		return null;
	}

	const keyPayload = keyOutcome.ok ? keyOutcome.data : undefined;
	const usagePayload = usageOutcome.ok ? usageOutcome.data : undefined;

	const limits: RouterPlusUsageLimit[] = [];
	const notes: string[] = [];

	const env = options?.env ?? process.env;
	const statePath = resolvePassStatePath(options);
	const storedState = readPassState(statePath);
	const planId = parsePassPlanId(env[PASS_PLAN_ENV]) ?? storedState.plan;
	const plan = planId ? ROUTERPLUS_PASS_PLANS[planId] : undefined;
	const renewalDay = parseRenewalDay(env[PASS_RENEWAL_DAY_ENV]) ?? storedState.renewalDay ?? 1;
	const passRecent = summarizePassAttempts(usagePayload);
	const merged =
		usagePayload !== undefined || plan !== undefined
			? mergePassState(storedState, passRecent.attempts, renewalDay, now)
			: undefined;
	if (
		merged?.changed &&
		(plan !== undefined || passRecent.count > 0 || storedState.periodStart !== undefined)
	) {
		writePassState(statePath, merged.state);
	}
	const hasPassUsage = plan !== undefined || passRecent.count > 0 || (merged?.trackedUsd ?? 0) > 0;

	const keyData = record(keyPayload?.data);
	const keyLabel = text(keyData?.label);
	let uncappedKeyUsage: number | undefined;
	let keySpendLimit: RouterPlusUsageLimit | undefined;
	if (keyData) {
		const limit = positive(keyData.limit);
		if (limit !== undefined) {
			const used = amount(keyData.usage_in_period) ?? amount(keyData.usage) ?? 0;
			const remaining = amount(keyData.limit_remaining) ?? Math.max(0, limit - used);
			const usedFraction = clamp01(used / limit);
			const remainingFraction = clamp01(1 - usedFraction);
			const limitReset = text(keyData.limit_reset)?.toLowerCase();
			const windowId = windowIdOf(keyData.limit_reset);
			const resetsAt = nextUtcResetMs(limitReset, now);
			const durationMs = windowId ? WINDOW_DURATIONS_MS[windowId] : undefined;
			keySpendLimit = {
				id: "routerplus:key-spend",
				label: keyLabel ? `Key Spend (${keyLabel})` : "Key Spend",
				scope: { provider: PROVIDER_ID, ...(windowId ? { windowId } : {}) },
				...(windowId
					? {
							window: {
								id: windowId,
								label: WINDOW_LABELS[windowId],
								...(resetsAt !== undefined ? { resetsAt } : {}),
								...(durationMs !== undefined ? { durationMs } : {}),
							},
						}
					: {}),
				amount: {
					unit: "usd",
					used,
					limit,
					remaining,
					usedFraction,
					remainingFraction,
				},
				status: remaining <= 0 ? "exhausted" : usedFraction >= 0.8 ? "warning" : "ok",
			};
		} else {
			uncappedKeyUsage = amount(keyData.usage_in_period) ?? amount(keyData.usage);
		}

		const rateLimit = record(keyData.rate_limit);
		const requests = positive(rateLimit?.requests);
		if (requests !== undefined) {
			const interval = text(rateLimit?.interval) ?? "1m";
			notes.push(`Key rate limit: ${requests} req/${interval}`);
		}

		const expiresAt = text(keyData.expires_at);
		if (expiresAt && Number.isFinite(Date.parse(expiresAt))) {
			notes.push(`Key expires: ${expiresAt.slice(0, 10)}`);
		}
	}

	if (plan && merged) {
		const limit = merged.state.allowanceUsd ?? plan.monthlyAllowanceUsd;
		const trackedUsd = merged.trackedUsd;
		const remainingUsd = Math.max(0, roundUsd(limit - trackedUsd));
		const usedFraction = clamp01(trackedUsd / limit);
		const remainingFraction = clamp01(1 - usedFraction);
		const baselineNote =
			merged.state.baselineUsd !== undefined
				? `; synced ${formatUsd(merged.state.baselineUsd)} baseline`
				: "";
		const carriedUsd = limit > plan.monthlyAllowanceUsd ? limit - plan.monthlyAllowanceUsd : undefined;
		const carriedNote = carriedUsd !== undefined ? `; includes ${formatUsd(carriedUsd)} carried over` : "";
		const resetDate = new Date(merged.period.resetsAt).toISOString().slice(0, 10);
		limits.push({
			id: "routerplus:pass-monthly",
			label: `${plan.label} (est.)`,
			scope: { provider: PROVIDER_ID, shared: true, windowId: "monthly" },
			window: {
				id: "monthly",
				label: "Monthly",
				resetsAt: merged.period.resetsAt,
				durationMs: merged.period.durationMs,
			},
			amount: {
				unit: "usd",
				used: trackedUsd,
				limit,
				remaining: remainingUsd,
				usedFraction,
				remainingFraction,
			},
			status: remainingUsd <= 0 ? "exhausted" : usedFraction >= 0.8 ? "warning" : "ok",
			notes: [
				`Local estimate: ${formatUsd(trackedUsd)} / ${formatUsd(limit)} (${formatUsd(remainingUsd)} left; ${merged.trackedAttempts} observed attempts${baselineNote}${carriedNote}). Cycle ${merged.period.periodStart} → ${resetDate} UTC. Authoritative allowance: ${CONSOLE_BILLING_URL}`,
			],
		});
	}

	if (passRecent.count > 0) {
		const recentNote = `${formatUsd(passRecent.totalUsd)} drawn across ${passRecent.count} Pass attempts (${formatCompactTokens(passRecent.totalInputTokens)} in / ${formatCompactTokens(passRecent.totalOutputTokens)} out). ${
			plan === undefined
				? "Run /routerplus-pass to enable monthly allowance tracking, or view full allowance in RouterPlus Console."
				: "API exposes up to 20 recent attempts; full allowance in RouterPlus Console."
		}`;
		limits.push({
			id: "routerplus:pass-recent",
			label: `RouterPlus Pass (Last ${passRecent.count})`,
			scope: { provider: PROVIDER_ID, shared: true },
			amount: { unit: "usd", used: passRecent.totalUsd },
			status: "ok",
			notes: [recentNote],
		});
	}

	if (keySpendLimit !== undefined) {
		limits.push(keySpendLimit);
	}

	let prepaidLimit: RouterPlusUsageLimit | undefined;
	if (usagePayload) {
		const credited = positive(usagePayload.credited_usd);
		const hasCreditActivity =
			credited !== undefined ||
			(amount(usagePayload.spent_usd) ?? 0) > 0 ||
			(signedAmount(usagePayload.balance_usd) ?? 0) !== 0;
		if (credited !== undefined) {
			const used = amount(usagePayload.spent_usd) ?? 0;
			const remaining = Math.max(0, amount(usagePayload.balance_usd) ?? credited - used);
			const usedFraction = clamp01(used / credited);
			const remainingFraction = clamp01(1 - usedFraction);
			prepaidLimit = {
				id: "routerplus:credits",
				label: "RouterPlus Credits",
				scope: { provider: PROVIDER_ID, shared: true },
				amount: {
					unit: "usd",
					used,
					limit: credited,
					remaining,
					usedFraction,
					remainingFraction,
				},
				// Prepaid credits can be $0 on a Pass-only org that is still usable.
				status: remaining <= 0 || usedFraction >= 0.8 ? "warning" : "ok",
			};
			notes.push(
				`Prepaid credits: $${remaining.toFixed(2)} remaining, $${used.toFixed(2)} spent of $${credited.toFixed(2)}. DeepSeek Pass allowance is tracked separately in RouterPlus Console.`,
			);
		} else {
			const balance = signedAmount(usagePayload.balance_usd);
			if (balance !== undefined) {
				const spent = amount(usagePayload.spent_usd);
				if (hasCreditActivity || !hasPassUsage) {
					const formattedBalance = formatUsd(balance);
					prepaidLimit = {
						id: "routerplus:balance",
						label: "RouterPlus Balance",
						scope: { provider: PROVIDER_ID, shared: true },
						amount: {
							unit: "usd",
							remaining: balance,
						},
						status: balance < 0 ? "warning" : "ok",
						notes: [
							spent !== undefined && spent > 0
								? `Prepaid balance: ${formattedBalance} ($${spent.toFixed(2)} spent; DeepSeek Pass allowance is tracked in RouterPlus Console)`
								: !hasPassUsage && balance === 0
									? `Prepaid balance: ${formattedBalance} (DeepSeek Pass allowance is tracked in RouterPlus Console; run /routerplus-pass to configure Pass tracking)`
									: `Prepaid balance: ${formattedBalance} (DeepSeek Pass allowance is tracked in RouterPlus Console)`,
						],
					};
				} else {
					notes.push("Prepaid balance: $0.00 (Pass-only; pay-as-you-go fallback requires prepaid credit)");
				}
			}
		}
	}

	if (
		uncappedKeyUsage !== undefined &&
		(uncappedKeyUsage > 0 || (limits.length === 0 && prepaidLimit === undefined))
	) {
		limits.push({
			id: "routerplus:key-spend",
			label: keyLabel ? `Key Spend (${keyLabel})` : "Key Spend",
			scope: { provider: PROVIDER_ID },
			amount: { unit: "usd", used: uncappedKeyUsage },
			status: "ok",
		});
	}

	if (prepaidLimit !== undefined) {
		limits.push(prepaidLimit);
	}

	if (limits.length === 0) return null;
	const metadata: Record<string, unknown> = {};
	if (keyLabel) metadata.accountId = keyLabel;
	const subscriptionPlan = plan?.label ?? (passRecent.count > 0 ? "RouterPlus Pass" : undefined);
	if (subscriptionPlan) metadata.subscriptionPlan = subscriptionPlan;
	return {
		provider: PROVIDER_ID,
		fetchedAt: now,
		limits,
		...(notes.length > 0 ? { notes } : {}),
		...(Object.keys(metadata).length > 0 ? { metadata } : {}),
		raw: { key: keyPayload, usage: usagePayload },
	};
}

const PASS_COMMAND_USAGE = [
	"Usage: /routerplus-pass [status|plan <pass|plus|max> [renewalDay]|renewal <1-31>|sync <usd>|allowance <usd|clear>|clear]",
	"  status                 Show effective Pass plan, cycle, and tracked usage",
	"  plan <tier> [day]      Set Pass tier (pass, plus, max) and optional UTC renewal day (1-31)",
	"  renewal <1-31>         Set UTC renewal day of month",
	"  sync <usd>             Set Console usage baseline for the current cycle (USD)",
	"  allowance <usd|clear>  Set or clear the current cycle allowance override (USD)",
	"  clear                  Remove Pass plan, baseline, allowance, and local ledger",
].join("\n");

export interface RouterPlusPassCommandResult {
	ok: boolean;
	message: string;
	state?: RouterPlusPassState;
}

function passCommandError(): RouterPlusPassCommandResult {
	return { ok: false, message: PASS_COMMAND_USAGE };
}

export function runPassConfigCommand(
	args: string,
	nowMs: number = Date.now(),
	options?: RouterPlusUsageOptions,
): RouterPlusPassCommandResult {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const subcommand = tokens[0]?.toLowerCase();
	if (!subcommand) return passCommandError();

	const env = options?.env ?? process.env;
	const statePath = resolvePassStatePath(options);
	const storedState = readPassState(statePath);
	const envPlanId = parsePassPlanId(env[PASS_PLAN_ENV]);
	const envRenewalDay = parseRenewalDay(env[PASS_RENEWAL_DAY_ENV]);
	const effectiveRenewalDay = envRenewalDay ?? storedState.renewalDay ?? 1;

	if (subcommand === "status" || subcommand === "show") {
		if (tokens.length > 1) return passCommandError();
		const planId = envPlanId ?? storedState.plan;
		const plan = planId ? ROUTERPLUS_PASS_PLANS[planId] : undefined;
		const merged = mergePassState(storedState, [], effectiveRenewalDay, nowMs);
		const allowanceUsd = merged.state.allowanceUsd ?? plan?.monthlyAllowanceUsd;
		const resetDate = new Date(merged.period.resetsAt).toISOString().slice(0, 10);
		const lines: string[] = [];
		lines.push(
			plan
				? `Plan: ${plan.label} (${formatUsd(plan.monthlyPriceUsd)}/mo, ${formatUsd(plan.monthlyAllowanceUsd)} allowance)`
				: "Plan: not configured",
		);
		if (envPlanId !== undefined || envRenewalDay !== undefined) {
			const overrides: string[] = [];
			if (envPlanId !== undefined) overrides.push(`${PASS_PLAN_ENV}=${envPlanId}`);
			if (envRenewalDay !== undefined) overrides.push(`${PASS_RENEWAL_DAY_ENV}=${envRenewalDay}`);
			lines.push(`Env overrides: ${overrides.join(", ")}`);
		}
		lines.push(`Renewal day: ${effectiveRenewalDay} (UTC)`);
		lines.push(`Cycle: ${merged.period.periodStart} → ${resetDate} UTC`);
		if (merged.state.allowanceUsd !== undefined) {
			const carriedUsd =
				plan && merged.state.allowanceUsd > plan.monthlyAllowanceUsd
					? merged.state.allowanceUsd - plan.monthlyAllowanceUsd
					: undefined;
			lines.push(
				`Allowance override: ${formatUsd(merged.state.allowanceUsd)} for this cycle${carriedUsd !== undefined ? ` (includes ${formatUsd(carriedUsd)} carried over)` : ""}`,
			);
		}
		if (plan && allowanceUsd !== undefined) {
			const remainingUsd = Math.max(0, roundUsd(allowanceUsd - merged.trackedUsd));
			lines.push(
				`Tracked: ${formatUsd(merged.trackedUsd)} / ${formatUsd(allowanceUsd)} (${formatUsd(remainingUsd)} left; ${merged.trackedAttempts} observed attempts)`,
			);
		} else {
			lines.push(`Tracked: ${formatUsd(merged.trackedUsd)} (${merged.trackedAttempts} observed attempts)`);
		}
		if (merged.state.baselineUsd !== undefined) {
			lines.push(
				`Console baseline: ${formatUsd(merged.state.baselineUsd)}${merged.state.baselineAtMs !== undefined ? ` (synced ${new Date(merged.state.baselineAtMs).toISOString()})` : ""}`,
			);
		}
		lines.push(`State file: ${statePath ?? "(disabled)"}`);
		lines.push(`Console: ${CONSOLE_BILLING_URL}`);
		return { ok: true, message: lines.join("\n"), state: storedState };
	}

	if (subcommand === "plan") {
		if (tokens.length < 2 || tokens.length > 3) return passCommandError();
		const planId = parsePassPlanId(tokens[1]);
		if (planId === undefined) return passCommandError();
		const renewalArg = tokens[2] !== undefined ? parseRenewalDay(tokens[2]) : undefined;
		if (tokens[2] !== undefined && renewalArg === undefined) return passCommandError();
		const plan = ROUTERPLUS_PASS_PLANS[planId];
		const renewalDay = renewalArg ?? effectiveRenewalDay;
		const period = passBillingPeriod(renewalDay, nowMs);
		const nextState: RouterPlusPassState = {
			...storedState,
			version: 1,
			plan: planId,
			periodStart: period.periodStart,
			attempts: [...storedState.attempts],
		};
		if (renewalArg !== undefined) nextState.renewalDay = renewalArg;
		if (storedState.periodStart !== period.periodStart) {
			delete nextState.baselineUsd;
			delete nextState.baselineAtMs;
			delete nextState.archivedUsd;
			delete nextState.allowanceUsd;
			nextState.attempts = [];
		} else if (storedState.plan !== planId) {
			delete nextState.allowanceUsd;
		}
		writePassState(statePath, nextState);
		const resetDate = new Date(period.resetsAt).toISOString().slice(0, 10);
		const envNote =
			envPlanId !== undefined && envPlanId !== planId
				? `\nNote: ${PASS_PLAN_ENV}=${envPlanId} currently overrides the saved plan.`
				: "";
		return {
			ok: true,
			message: `Pass plan set to ${plan.label} (${formatUsd(plan.monthlyPriceUsd)}/mo, ${formatUsd(plan.monthlyAllowanceUsd)} monthly allowance, renewal day ${renewalDay} UTC; cycle ${period.periodStart} → ${resetDate} UTC).${envNote}`,
			state: nextState,
		};
	}

	if (subcommand === "renewal") {
		if (tokens.length !== 2) return passCommandError();
		const renewalDay = parseRenewalDay(tokens[1]);
		if (renewalDay === undefined) return passCommandError();
		const period = passBillingPeriod(renewalDay, nowMs);
		const nextState: RouterPlusPassState = {
			...storedState,
			version: 1,
			renewalDay,
			periodStart: period.periodStart,
			attempts: [...storedState.attempts],
		};
		if (storedState.periodStart !== period.periodStart) {
			delete nextState.baselineUsd;
			delete nextState.baselineAtMs;
			delete nextState.archivedUsd;
			delete nextState.allowanceUsd;
			nextState.attempts = [];
		}
		writePassState(statePath, nextState);
		const resetDate = new Date(period.resetsAt).toISOString().slice(0, 10);
		return {
			ok: true,
			message: `Renewal day set to ${renewalDay} (UTC). Current cycle: ${period.periodStart} → ${resetDate} UTC.`,
			state: nextState,
		};
	}

	if (subcommand === "sync") {
		if (tokens.length !== 2) return passCommandError();
		const baselineUsd = amount(tokens[1]);
		if (baselineUsd === undefined) return passCommandError();
		const period = passBillingPeriod(effectiveRenewalDay, nowMs);
		const nextState: RouterPlusPassState = {
			...storedState,
			version: 1,
			periodStart: period.periodStart,
			baselineUsd: roundUsd(baselineUsd),
			baselineAtMs: nowMs,
			attempts: storedState.attempts.filter(entry => entry.atMs > nowMs),
		};
		delete nextState.archivedUsd;
		writePassState(statePath, nextState);
		return {
			ok: true,
			message: `Console baseline set to ${formatUsd(baselineUsd)} for cycle starting ${period.periodStart}. Future Pass attempts will be added on top.`,
			state: nextState,
		};
	}

	if (subcommand === "allowance") {
		if (tokens.length !== 2) return passCommandError();
		const period = passBillingPeriod(effectiveRenewalDay, nowMs);
		const arg = tokens[1].toLowerCase();
		if (arg === "clear" || arg === "reset") {
			const nextState: RouterPlusPassState = {
				...storedState,
				version: 1,
				periodStart: period.periodStart,
				attempts: [...storedState.attempts],
			};
			delete nextState.allowanceUsd;
			if (storedState.periodStart !== period.periodStart) {
				delete nextState.baselineUsd;
				delete nextState.baselineAtMs;
				delete nextState.archivedUsd;
				nextState.attempts = [];
			}
			writePassState(statePath, nextState);
			return {
				ok: true,
				message: `Allowance override cleared for cycle starting ${period.periodStart}.`,
				state: nextState,
			};
		}
		const allowanceUsd = positive(tokens[1]);
		if (allowanceUsd === undefined) return passCommandError();
		const nextState: RouterPlusPassState = {
			...storedState,
			version: 1,
			periodStart: period.periodStart,
			allowanceUsd: roundUsd(allowanceUsd),
			attempts: [...storedState.attempts],
		};
		if (storedState.periodStart !== period.periodStart) {
			delete nextState.baselineUsd;
			delete nextState.baselineAtMs;
			delete nextState.archivedUsd;
			nextState.attempts = [];
		}
		writePassState(statePath, nextState);
		const planId = envPlanId ?? storedState.plan;
		const plan = planId ? ROUTERPLUS_PASS_PLANS[planId] : undefined;
		const baseNote = plan ? ` (plan base ${formatUsd(plan.monthlyAllowanceUsd)})` : "";
		return {
			ok: true,
			message: `Current cycle allowance set to ${formatUsd(allowanceUsd)}${baseNote} for cycle starting ${period.periodStart}.`,
			state: nextState,
		};
	}

	if (subcommand === "clear" || subcommand === "reset") {
		if (tokens.length !== 1) return passCommandError();
		const nextState: RouterPlusPassState = { version: 1, attempts: [] };
		writePassState(statePath, nextState);
		return {
			ok: true,
			message: "RouterPlus Pass configuration, allowance override, and local ledger cleared.",
			state: nextState,
		};
	}

	return passCommandError();
}

export const routerplusUsageProvider: RouterPlusUsageProvider = {
	id: PROVIDER_ID,
	cacheVersion: 4,
	validatesCredentials: true,
	supports: params =>
		params.provider === PROVIDER_ID &&
		Boolean(usableApiKey(params.credential.apiKey) ?? usableApiKey(params.credential.accessToken)),
	fetchUsage: (params, ctx) => fetchRouterPlusUsage(params, ctx),
};
