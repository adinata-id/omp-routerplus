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

export const PROVIDER_ID = "routerplus";
export const PROVIDER_NAME = "RouterPlus";
export const BASE_URL = "https://api.routerplus.com/v1";
export const PUBLIC_MODELS_URL = "https://app.routerplus.com/api/models.json";
export const CONSOLE_KEYS_URL = "https://app.routerplus.com/console/keys";
export const DEEPSEEK_PASS_MODEL_ID = "deepseek/deepseek-v4.1-flash-1214";
export const FALLBACK_API_KEY_ENV = "TM_API_KEY";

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

	const keyData = record(keyPayload?.data);
	const keyLabel = text(keyData?.label);
	let uncappedKeyUsage: number | undefined;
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
			limits.push({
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
			});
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

	if (usagePayload) {
		const credited = positive(usagePayload.credited_usd);
		if (credited !== undefined) {
			const used = amount(usagePayload.spent_usd) ?? 0;
			const remaining = Math.max(0, amount(usagePayload.balance_usd) ?? credited - used);
			const usedFraction = clamp01(used / credited);
			const remainingFraction = clamp01(1 - usedFraction);
			limits.push({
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
			});
			notes.push(
				`Prepaid credits: $${remaining.toFixed(2)} remaining, $${used.toFixed(2)} spent of $${credited.toFixed(2)}. DeepSeek Pass allowance is tracked separately in RouterPlus Console.`,
			);
		} else {
			const balance = signedAmount(usagePayload.balance_usd);
			if (balance !== undefined) {
				const spent = amount(usagePayload.spent_usd);
				const formattedBalance =
					balance < 0 ? `-$${Math.abs(balance).toFixed(2)}` : `$${balance.toFixed(2)}`;
				limits.push({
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
							: `Prepaid balance: ${formattedBalance} (DeepSeek Pass allowance is tracked in RouterPlus Console)`,
					],
				});
			}
		}
	}

	if (uncappedKeyUsage !== undefined && (uncappedKeyUsage > 0 || limits.length === 0)) {
		limits.unshift({
			id: "routerplus:key-spend",
			label: keyLabel ? `Key Spend (${keyLabel})` : "Key Spend",
			scope: { provider: PROVIDER_ID },
			amount: { unit: "usd", used: uncappedKeyUsage },
			status: "ok",
		});
	}

	if (limits.length === 0) return null;
	return {
		provider: PROVIDER_ID,
		fetchedAt: now,
		limits,
		...(notes.length > 0 ? { notes } : {}),
		...(keyLabel ? { metadata: { accountId: keyLabel } } : {}),
		raw: { key: keyPayload, usage: usagePayload },
	};
}

export const routerplusUsageProvider: RouterPlusUsageProvider = {
	id: PROVIDER_ID,
	cacheVersion: 2,
	validatesCredentials: true,
	supports: params =>
		params.provider === PROVIDER_ID &&
		Boolean(usableApiKey(params.credential.apiKey) ?? usableApiKey(params.credential.accessToken)),
	fetchUsage: (params, ctx) => fetchRouterPlusUsage(params, ctx),
};
