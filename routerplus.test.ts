import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import routerplus from "./index";
import {
	BASE_URL,
	buildDeepSeekPassModel,
	CONSOLE_BILLING_URL,
	CONSOLE_KEYS_URL,
	DEEPSEEK_PASS_FALLBACK_MODEL,
	DEEPSEEK_PASS_MODEL_ID,
	FALLBACK_MODELS,
	fetchRouterPlusModels,
	fetchRouterPlusUsage as fetchRouterPlusUsageRaw,
	formatCompactTokens,
	formatUsd,
	mergePassState,
	nextUtcResetMs,
	PASS_PLAN_ENV,
	PASS_RENEWAL_DAY_ENV,
	PASS_STATE_PATH_ENV,
	parsePassPlanId,
	parseRenewalDay,
	passBillingPeriod,
	PROVIDER_ID,
	PUBLIC_MODELS_URL,
	readPassState,
	resolvePassStatePath,
	ROUTERPLUS_PASS_PLANS,
	RouterPlusAuthError,
	routerplusUsageProvider,
	runPassConfigCommand,
	summarizePassAttempts,
	validateApiKey,
	writePassState,
	type RouterPlusModel,
	type RouterPlusPassAttemptEntry,
	type RouterPlusPassState,
	type RouterPlusUsageFetchContext,
	type RouterPlusUsageFetchParams,
	type RouterPlusUsageOptions,
	type RouterPlusUsageReport,
} from "./routerplus";

type RecordedCall = { url: string; headers: Record<string, string>; signal?: AbortSignal | null };

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function recordingFetch(responder: (url: string) => Response | Promise<Response>): {
	fetchImpl: typeof fetch;
	calls: RecordedCall[];
} {
	const calls: RecordedCall[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const headers = Object.fromEntries(new Headers(init?.headers).entries());
		calls.push({ url, headers, signal: init?.signal });
		return responder(url);
	}) as typeof fetch;
	return { fetchImpl, calls };
}

const PASS_DESCRIPTOR = {
	id: DEEPSEEK_PASS_MODEL_ID,
	architecture: { input_modalities: ["text", "image"] },
};

const PASS_CATALOG = {
	id: DEEPSEEK_PASS_MODEL_ID,
	display_name: "DeepSeek V4.1 Flash 1214",
	context_length: 1_040_000,
	max_output_tokens: 943_718,
	pricing_usd_per_million: { prompt: "0.14", completion: "0.22", cached_prompt: "0.006" },
};

const NOW = Date.UTC(2026, 11, 27, 12, 0, 0);

let providerStateDir: string;
let savedPassEnv: Record<string, string | undefined>;

beforeAll(() => {
	providerStateDir = mkdtempSync(join(tmpdir(), "routerplus-provider-"));
	savedPassEnv = {
		[PASS_PLAN_ENV]: process.env[PASS_PLAN_ENV],
		[PASS_RENEWAL_DAY_ENV]: process.env[PASS_RENEWAL_DAY_ENV],
		[PASS_STATE_PATH_ENV]: process.env[PASS_STATE_PATH_ENV],
	};
	delete process.env[PASS_PLAN_ENV];
	delete process.env[PASS_RENEWAL_DAY_ENV];
	process.env[PASS_STATE_PATH_ENV] = join(providerStateDir, "state.json");
});

afterAll(() => {
	for (const [key, value] of Object.entries(savedPassEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(providerStateDir, { recursive: true, force: true });
});

function usageParams(overrides: Partial<RouterPlusUsageFetchParams> = {}): RouterPlusUsageFetchParams {
	return {
		provider: PROVIDER_ID,
		credential: { type: "api_key", apiKey: "tm_vk_test" },
		...overrides,
	};
}

const ISOLATED_OPTIONS: RouterPlusUsageOptions = { statePath: null, env: {} };

function fetchRouterPlusUsage(
	params: RouterPlusUsageFetchParams,
	ctx: RouterPlusUsageFetchContext,
	now: number = NOW,
	options: RouterPlusUsageOptions = ISOLATED_OPTIONS,
): Promise<RouterPlusUsageReport | null> {
	return fetchRouterPlusUsageRaw(params, ctx, now, options);
}

function rawRecord(report: RouterPlusUsageReport | null): Record<string, unknown> | undefined {
	if (!report || typeof report.raw !== "object" || report.raw === null) return undefined;
	return report.raw as Record<string, unknown>;
}

describe("buildDeepSeekPassModel", () => {
	test("merges live descriptor and catalog fields in USD per million", () => {
		const model = buildDeepSeekPassModel(
			{ id: DEEPSEEK_PASS_MODEL_ID, architecture: { input_modalities: ["text", "image"] } },
			{
				display_name: "Flash Live",
				context_length: 2_000_000,
				max_output_tokens: 123_456,
				pricing_usd_per_million: {
					prompt: "0.2",
					completion: 0.8,
					cached_prompt: "0.05",
					cache_write: "0.01",
				},
			},
		);

		expect(model).toEqual({
			id: DEEPSEEK_PASS_MODEL_ID,
			name: "Flash Live",
			reasoning: true,
			input: ["text", "image"],
			supportsTools: true,
			omitMaxOutputTokens: true,
			cost: { input: 0.2, output: 0.8, cacheRead: 0.05, cacheWrite: 0.01 },
			contextWindow: 2_000_000,
			maxTokens: 123_456,
			thinking: { mode: "effort", efforts: ["low", "high", "max"], defaultLevel: "high" },
		});
	});

	test("handles text-only routes and defaults missing catalog fields", () => {
		const textOnly = buildDeepSeekPassModel({ architecture: { input_modalities: ["text"] } }, undefined);
		expect(textOnly.input).toEqual(["text"]);
		expect(textOnly.name).toBe("DeepSeek V4.1 Flash 1214");
		expect(textOnly.contextWindow).toBe(1_040_000);
		expect(textOnly.maxTokens).toBe(393_216);
		expect(textOnly.cost).toEqual({ input: 0.14, output: 0.22, cacheRead: 0.006, cacheWrite: 0 });
		expect(textOnly.omitMaxOutputTokens).toBe(true);
		expect(textOnly.supportsTools).toBe(true);
		expect(textOnly.reasoning).toBe(true);
		expect(textOnly.thinking).toEqual({
			mode: "effort",
			efforts: ["low", "high", "max"],
			defaultLevel: "high",
		});

		expect(buildDeepSeekPassModel(undefined, { context_length: 0, max_output_tokens: -5 })).toEqual(
			DEEPSEEK_PASS_FALLBACK_MODEL,
		);
		expect(buildDeepSeekPassModel(undefined, undefined)).toEqual(DEEPSEEK_PASS_FALLBACK_MODEL);
		expect(FALLBACK_MODELS).toEqual([DEEPSEEK_PASS_FALLBACK_MODEL]);
	});

	test("defaults input modalities to text and image and always keeps text", () => {
		expect(buildDeepSeekPassModel(undefined, undefined).input).toEqual(["text", "image"]);
		expect(buildDeepSeekPassModel({ architecture: {} }, undefined).input).toEqual(["text", "image"]);
		expect(buildDeepSeekPassModel({ architecture: { input_modalities: ["image"] } }, undefined).input).toEqual([
			"text",
			"image",
		]);
		expect(
			buildDeepSeekPassModel({ architecture: { input_modalities: ["audio", "image"] } }, undefined).input,
		).toEqual(["text", "image"]);
	});
});

describe("fetchRouterPlusModels", () => {
	test("authenticated discovery queries both catalogs and keeps only the Pass model", async () => {
		const { fetchImpl, calls } = recordingFetch(url => {
			if (url === PUBLIC_MODELS_URL) {
				return jsonResponse({
					models: [
						PASS_CATALOG,
						{ id: "claude-opus-5.5", display_name: "Claude Opus 5.5" },
						{ id: "rp-claude-sonnet", display_name: "Cursor alias" },
						{ id: "bfl/flux-2", display_name: "Image model" },
					],
				});
			}
			if (url === `${BASE_URL}/models?output_modalities=text`) {
				return jsonResponse({
					object: "list",
					data: [
						{ id: "claude-opus-5.5", architecture: { input_modalities: ["text"] } },
						{ id: "rp-claude-sonnet" },
						PASS_DESCRIPTOR,
						{ id: "deepseek/deepseek-v4.1-pro", architecture: { input_modalities: ["text"] } },
					],
				});
			}
			return jsonResponse({ error: { message: `unexpected ${url}` } }, 500);
		});

		const models = await fetchRouterPlusModels("tm_vk_test", fetchImpl);

		expect(models).toHaveLength(1);
		expect(models[0]).toEqual({
			id: DEEPSEEK_PASS_MODEL_ID,
			name: "DeepSeek V4.1 Flash 1214",
			reasoning: true,
			input: ["text", "image"],
			supportsTools: true,
			omitMaxOutputTokens: true,
			cost: { input: 0.14, output: 0.22, cacheRead: 0.006, cacheWrite: 0 },
			contextWindow: 1_040_000,
			maxTokens: 943_718,
			thinking: { mode: "effort", efforts: ["low", "high", "max"], defaultLevel: "high" },
		});
		expect(calls).toHaveLength(2);
		const descriptorCall = calls.find(call => call.url === `${BASE_URL}/models?output_modalities=text`);
		expect(descriptorCall?.headers.authorization).toBe("Bearer tm_vk_test");
		expect(descriptorCall?.headers.accept).toBe("application/json");
		const catalogCall = calls.find(call => call.url === PUBLIC_MODELS_URL);
		expect(catalogCall?.headers.authorization).toBeUndefined();
	});

	test("unauthenticated discovery queries only the public catalog", async () => {
		const { fetchImpl, calls } = recordingFetch(url => {
			expect(url).toBe(PUBLIC_MODELS_URL);
			return jsonResponse({ models: [PASS_CATALOG, { id: "claude-opus-5.5" }] });
		});

		const models = await fetchRouterPlusModels(undefined, fetchImpl);

		expect(models).toHaveLength(1);
		expect(models[0].id).toBe(DEEPSEEK_PASS_MODEL_ID);
		expect(models[0].input).toEqual(["text", "image"]);
		expect(models[0].maxTokens).toBe(943_718);
		expect(models[0].cost).toEqual({ input: 0.14, output: 0.22, cacheRead: 0.006, cacheWrite: 0 });
		expect(calls.map(call => call.url)).toEqual([PUBLIC_MODELS_URL]);

		const blankKey = recordingFetch(() => jsonResponse({ models: [PASS_CATALOG] }));
		await fetchRouterPlusModels("   ", blankKey.fetchImpl);
		expect(blankKey.calls.map(call => call.url)).toEqual([PUBLIC_MODELS_URL]);
	});

	test("partial catalog failures still return the Pass model", async () => {
		const catalogDown = recordingFetch(url => {
			if (url === PUBLIC_MODELS_URL) return jsonResponse({ error: { message: "down" } }, 503);
			return jsonResponse({ data: [PASS_DESCRIPTOR] });
		});
		const fromDescriptor = await fetchRouterPlusModels("tm_vk_test", catalogDown.fetchImpl);
		expect(fromDescriptor).toEqual([buildDeepSeekPassModel(PASS_DESCRIPTOR, undefined)]);

		const modelsDown = recordingFetch(url => {
			if (url === `${BASE_URL}/models?output_modalities=text`) return jsonResponse({}, 502);
			return jsonResponse({ models: [PASS_CATALOG] });
		});
		const fromCatalog = await fetchRouterPlusModels("tm_vk_test", modelsDown.fetchImpl);
		expect(fromCatalog).toEqual([buildDeepSeekPassModel(undefined, PASS_CATALOG)]);
		expect(fromCatalog[0].maxTokens).toBe(943_718);
	});

	test("throws when catalogs are unreachable", async () => {
		const httpDown = recordingFetch(() => jsonResponse({ error: { message: "down" } }, 500));
		await expect(fetchRouterPlusModels("tm_vk_test", httpDown.fetchImpl)).rejects.toThrow(
			"RouterPlus model catalogs are unreachable",
		);

		const networkDown = recordingFetch(() => {
			throw new TypeError("network down");
		});
		await expect(fetchRouterPlusModels(undefined, networkDown.fetchImpl)).rejects.toThrow(
			"RouterPlus model catalogs are unreachable",
		);
	});

	test("throws when fulfilled catalogs omit the Pass model", async () => {
		const missing = recordingFetch(url =>
			url === PUBLIC_MODELS_URL
				? jsonResponse({ models: [{ id: "claude-opus-5.5" }] })
				: jsonResponse({ data: [{ id: "rp-claude-sonnet" }] }),
		);
		await expect(fetchRouterPlusModels("tm_vk_test", missing.fetchImpl)).rejects.toThrow(
			`RouterPlus catalog did not include ${DEEPSEEK_PASS_MODEL_ID}`,
		);

		const partialMissing = recordingFetch(url =>
			url === PUBLIC_MODELS_URL
				? jsonResponse({ models: [{ id: "claude-opus-5.5" }] })
				: jsonResponse({}, 401),
		);
		await expect(fetchRouterPlusModels("tm_vk_test", partialMissing.fetchImpl)).rejects.toThrow(
			`RouterPlus catalog did not include ${DEEPSEEK_PASS_MODEL_ID}`,
		);
	});
});

describe("validateApiKey", () => {
	test("accepts a key when GET /v1/models returns 200", async () => {
		const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ data: [PASS_DESCRIPTOR] }));

		await expect(validateApiKey("tm_vk_ok", fetchImpl)).resolves.toBeUndefined();

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(`${BASE_URL}/models?output_modalities=text`);
		expect(calls[0].headers.authorization).toBe("Bearer tm_vk_ok");
		expect(calls[0].headers.accept).toBe("application/json");
	});

	test("surfaces RouterPlus error messages", async () => {
		const unauthorized = recordingFetch(() =>
			jsonResponse({ error: { code: "auth", message: "missing or invalid API key" } }, 401),
		);
		await expect(validateApiKey("tm_vk_bad", unauthorized.fetchImpl)).rejects.toThrow(
			"missing or invalid API key",
		);

		const wrongRegionMessage =
			"This key belongs to another region. Use https://api-in.routerplus.com/v1 instead.";
		const wrongRegion = recordingFetch(() =>
			jsonResponse({ error: { code: "wrong_region", message: wrongRegionMessage } }, 403),
		);
		await expect(validateApiKey("tm_vk_region", wrongRegion.fetchImpl)).rejects.toThrow(wrongRegionMessage);

		const topLevel = recordingFetch(() => jsonResponse({ message: "key_expired" }, 400));
		await expect(validateApiKey("tm_vk_old", topLevel.fetchImpl)).rejects.toThrow("key_expired");
	});

	test("falls back to HTTP status for non-JSON errors", async () => {
		const { fetchImpl } = recordingFetch(() => new Response("upstream unavailable", { status: 502 }));
		await expect(validateApiKey("tm_vk_bad", fetchImpl)).rejects.toThrow(
			"RouterPlus rejected this key (HTTP 502)",
		);
	});
});

describe("nextUtcResetMs", () => {
	test("computes strictly future daily, weekly, and monthly resets in UTC", () => {
		expect(nextUtcResetMs("daily", Date.UTC(2026, 11, 27, 12))).toBe(Date.UTC(2026, 11, 28));
		expect(nextUtcResetMs("daily", Date.UTC(2026, 11, 28, 0, 0, 0))).toBe(Date.UTC(2026, 11, 29));

		// 2026-12-27 is a Sunday; reset lands on Monday 00:00 UTC.
		expect(nextUtcResetMs("weekly", Date.UTC(2026, 11, 27, 12))).toBe(Date.UTC(2026, 11, 28));
		// Exactly on Monday 00:00 UTC, the next reset is the following Monday.
		expect(nextUtcResetMs("weekly", Date.UTC(2026, 11, 28, 0))).toBe(Date.UTC(2027, 0, 4));
		expect(nextUtcResetMs("weekly", Date.UTC(2026, 11, 30, 5))).toBe(Date.UTC(2027, 0, 4));

		expect(nextUtcResetMs("monthly", Date.UTC(2026, 11, 27, 12))).toBe(Date.UTC(2027, 0, 1));
		expect(nextUtcResetMs("monthly", Date.UTC(2027, 0, 1, 0, 0, 0))).toBe(Date.UTC(2027, 1, 1));
	});

	test("returns undefined for lifetime and unknown resets", () => {
		expect(nextUtcResetMs("lifetime", NOW)).toBeUndefined();
		expect(nextUtcResetMs("yearly", NOW)).toBeUndefined();
		expect(nextUtcResetMs(undefined, NOW)).toBeUndefined();
	});
});

describe("fetchRouterPlusUsage", () => {
	test("reports key spend status and rate limit from GET /v1/key", async () => {
		const keyPayload = {
			data: {
				label: "customer-4711",
				usage: 3.12,
				limit: 25,
				limit_remaining: 21.88,
				limit_reset: "monthly",
				usage_in_period: 3.12,
				rate_limit: { requests: 300, interval: "1m" },
			},
		};
		const controller = new AbortController();
		const { fetchImpl, calls } = recordingFetch(url => {
			if (url.endsWith("/v1/key")) return jsonResponse(keyPayload);
			return jsonResponse({ error: { message: "not found" } }, 404);
		});

		const report = await fetchRouterPlusUsage(
			usageParams({ signal: controller.signal }),
			{ fetch: fetchImpl },
			NOW,
		);

		expect(calls.map(call => call.url).sort()).toEqual([
			"https://api.routerplus.com/v1/key",
			"https://api.routerplus.com/v1/usage",
		]);
		expect(calls.every(call => call.signal === controller.signal)).toBe(true);
		expect(calls.every(call => call.headers.authorization === "Bearer tm_vk_test")).toBe(true);
		expect(calls.every(call => call.headers.accept === "application/json")).toBe(true);

		expect(report?.provider).toBe(PROVIDER_ID);
		expect(report?.fetchedAt).toBe(NOW);
		expect(report?.limits).toHaveLength(1);
		const limit = report!.limits[0];
		expect(limit.id).toBe("routerplus:key-spend");
		expect(limit.label).toBe("Key Spend (customer-4711)");
		expect(limit.scope).toEqual({ provider: PROVIDER_ID, windowId: "monthly" });
		expect(limit.window).toEqual({ id: "monthly", label: "Monthly", resetsAt: Date.UTC(2027, 0, 1) });
		expect(limit.amount).toEqual({
			unit: "usd",
			used: 3.12,
			limit: 25,
			remaining: 21.88,
			usedFraction: 3.12 / 25,
			remainingFraction: 1 - 3.12 / 25,
		});
		expect(limit.status).toBe("ok");
		expect(report?.notes).toEqual(["Key rate limit: 300 req/1m"]);
		expect(report?.metadata).toEqual({ accountId: "customer-4711" });
		expect(rawRecord(report)?.key).toEqual(keyPayload);
		expect(rawRecord(report)?.usage).toBeUndefined();
	});

	test("maps daily, weekly, monthly, and lifetime spend limits with status thresholds", async () => {
		const cases = [
			{
				reset: "daily",
				used: 3,
				limit: 25,
				remaining: 22,
				status: "ok",
				window: { id: "daily", label: "Daily", resetsAt: Date.UTC(2026, 11, 28), durationMs: 86_400_000 },
			},
			{
				reset: "weekly",
				used: 8,
				limit: 10,
				remaining: 2,
				status: "warning",
				window: { id: "weekly", label: "Weekly", resetsAt: Date.UTC(2026, 11, 28), durationMs: 7 * 86_400_000 },
			},
			{
				reset: "monthly",
				used: 10,
				limit: 10,
				remaining: 0,
				status: "exhausted",
				window: { id: "monthly", label: "Monthly", resetsAt: Date.UTC(2027, 0, 1) },
			},
			{
				reset: "lifetime",
				used: 1,
				limit: 5,
				remaining: 4,
				status: "ok",
				window: { id: "lifetime", label: "Lifetime" },
			},
			{
				reset: null,
				used: 1,
				limit: 5,
				remaining: 4,
				status: "ok",
				window: { id: "lifetime", label: "Lifetime" },
			},
		] as const;

		for (const entry of cases) {
			const { fetchImpl } = recordingFetch(url => {
				if (url.endsWith("/v1/key")) {
					return jsonResponse({
						data: {
							usage_in_period: entry.used,
							limit: entry.limit,
							limit_remaining: entry.remaining,
							limit_reset: entry.reset,
						},
					});
				}
				return jsonResponse({}, 404);
			});

			const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);
			const limit = report?.limits[0];
			expect(limit?.scope).toEqual({ provider: PROVIDER_ID, windowId: entry.window.id });
			expect(limit?.window).toEqual(entry.window);
			expect(limit?.status).toBe(entry.status);
			expect(limit?.amount.used).toBe(entry.used);
			expect(limit?.amount.limit).toBe(entry.limit);
			expect(limit?.amount.remaining).toBe(entry.remaining);
			expect(limit?.amount.usedFraction).toBeCloseTo(entry.used / entry.limit, 10);
			expect(limit?.amount.remainingFraction).toBeCloseTo(1 - entry.used / entry.limit, 10);
		}
	});

	test("derives missing key spend fields and formats the default rate-limit interval", async () => {
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/key")) {
				return jsonResponse({
					data: {
						usage: 3,
						limit: 10,
						limit_reset: "daily",
						rate_limit: { requests: 60 },
					},
				});
			}
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);
		const limit = report?.limits[0];
		expect(limit?.label).toBe("Key Spend");
		expect(limit?.amount.used).toBe(3);
		expect(limit?.amount.remaining).toBe(7);
		expect(limit?.amount.usedFraction).toBeCloseTo(0.3, 10);
		expect(limit?.amount.remainingFraction).toBeCloseTo(0.7, 10);
		expect(limit?.status).toBe("ok");
		expect(report?.notes).toEqual(["Key rate limit: 60 req/1m"]);

		const overLimit = recordingFetch(url => {
			if (url.endsWith("/v1/key")) {
				return jsonResponse({ data: { usage_in_period: 15, limit: 10, limit_reset: "daily" } });
			}
			return jsonResponse({}, 404);
		});
		const clamped = await fetchRouterPlusUsage(usageParams(), { fetch: overLimit.fetchImpl }, NOW);
		const clampedLimit = clamped?.limits[0];
		expect(clampedLimit?.amount.remaining).toBe(0);
		expect(clampedLimit?.amount.usedFraction).toBe(1);
		expect(clampedLimit?.amount.remainingFraction).toBe(0);
		expect(clampedLimit?.status).toBe("exhausted");
		expect(clamped?.notes).toBeUndefined();
	});

	test("reports the key rate limit even when the key has no spend limit", async () => {
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/key")) {
				return jsonResponse({ data: { rate_limit: { requests: 300, interval: "1m" } } });
			}
			if (url.endsWith("/v1/usage")) return jsonResponse({ balance_usd: 0, credited_usd: 0, spent_usd: 0 });
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);

		expect(report?.limits.map(limit => limit.id)).toEqual(["routerplus:balance"]);
		expect(report?.notes).toEqual(["Key rate limit: 300 req/1m"]);
	});

	test("reports $0 prepaid credits as warning, never exhausted", async () => {
		const usagePayload = { balance_usd: 0, credited_usd: 10, spent_usd: 10, recent_attempts: [] };
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) return jsonResponse(usagePayload);
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);

		expect(report?.limits).toEqual([
			{
				id: "routerplus:credits",
				label: "RouterPlus Credits",
				scope: { provider: PROVIDER_ID, shared: true },
				amount: {
					unit: "usd",
					used: 10,
					limit: 10,
					remaining: 0,
					usedFraction: 1,
					remainingFraction: 0,
				},
				status: "warning",
			},
		]);
		expect(report?.notes).toHaveLength(1);
		expect(report?.notes?.[0]).toBe(
			"Prepaid credits: $0.00 remaining, $10.00 spent of $10.00. DeepSeek Pass allowance is tracked separately in RouterPlus Console.",
		);
		expect(rawRecord(report)?.usage).toEqual(usagePayload);
		expect(rawRecord(report)?.key).toBeUndefined();
	});

	test("reports healthy, high-usage, and null-balance prepaid credits", async () => {
		const cases = [
			{ balance_usd: 4.5, credited_usd: 10, spent_usd: 5.5, remaining: 4.5, usedFraction: 0.55, status: "ok" },
			{ balance_usd: 2, credited_usd: 10, spent_usd: 8, remaining: 2, usedFraction: 0.8, status: "warning" },
			{ balance_usd: null, credited_usd: 10, spent_usd: 4, remaining: 6, usedFraction: 0.4, status: "ok" },
		] as const;

		for (const entry of cases) {
			const { fetchImpl } = recordingFetch(url => {
				if (url.endsWith("/v1/usage")) return jsonResponse(entry);
				return jsonResponse({}, 404);
			});
			const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);
			const limit = report?.limits[0];
			expect(limit?.id).toBe("routerplus:credits");
			expect(limit?.amount.used).toBe(entry.spent_usd);
			expect(limit?.amount.limit).toBe(entry.credited_usd);
			expect(limit?.amount.remaining).toBe(entry.remaining);
			expect(limit?.amount.usedFraction).toBeCloseTo(entry.usedFraction, 10);
			expect(limit?.amount.remainingFraction).toBeCloseTo(1 - entry.usedFraction, 10);
			expect(limit?.status).toBe(entry.status);
		}
	});

	test("reports $0 Pass-only balance as ok", async () => {
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) return jsonResponse({ balance_usd: 0, credited_usd: 0, spent_usd: 0 });
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);

		expect(report?.limits).toEqual([
			{
				id: "routerplus:balance",
				label: "RouterPlus Balance",
				scope: { provider: PROVIDER_ID, shared: true },
				amount: { unit: "usd", remaining: 0 },
				status: "ok",
				notes: [
					"Prepaid balance: $0.00 (DeepSeek Pass allowance is tracked in RouterPlus Console; run /routerplus-pass to configure Pass tracking)",
				],
			},
		]);
		expect(report?.notes).toBeUndefined();
	});

	test("degrades when one or both endpoints fail", async () => {
		const keyOnly = recordingFetch(url => {
			if (url.endsWith("/v1/key")) return jsonResponse({ data: { limit: 5, usage_in_period: 1 } });
			return jsonResponse({}, 500);
		});
		const keyReport = await fetchRouterPlusUsage(usageParams(), { fetch: keyOnly.fetchImpl }, NOW);
		expect(keyReport?.limits.map(limit => limit.id)).toEqual(["routerplus:key-spend"]);
		expect(keyReport?.notes).toBeUndefined();

		const bothHttpFail = recordingFetch(() => jsonResponse({ error: { message: "down" } }, 500));
		expect(await fetchRouterPlusUsage(usageParams(), { fetch: bothHttpFail.fetchImpl }, NOW)).toBeNull();

		const bothNetworkFail = recordingFetch(() => {
			throw new TypeError("network down");
		});
		expect(await fetchRouterPlusUsage(usageParams(), { fetch: bothNetworkFail.fetchImpl }, NOW)).toBeNull();
	});

	test("requires a credential and matching provider before fetching", async () => {
		const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ balance_usd: 1, credited_usd: 2, spent_usd: 1 }));

		expect(
			await fetchRouterPlusUsage(usageParams({ provider: "openrouter" }), { fetch: fetchImpl }, NOW),
		).toBeNull();
		expect(
			await fetchRouterPlusUsage(usageParams({ credential: {} }), { fetch: fetchImpl }, NOW),
		).toBeNull();
		expect(
			await fetchRouterPlusUsage(usageParams({ credential: { apiKey: "   " } }), { fetch: fetchImpl }, NOW),
		).toBeNull();
		expect(calls).toHaveLength(0);
	});

	test("honors regional baseUrl and accessToken credentials", async () => {
		const controller = new AbortController();
		const { fetchImpl, calls } = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) return jsonResponse({ balance_usd: 2, credited_usd: 5, spent_usd: 3 });
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(
			usageParams({
				baseUrl: "https://api-in.routerplus.com/v1/",
				credential: { accessToken: "tm_vk_region" },
				signal: controller.signal,
			}),
			{ fetch: fetchImpl },
			NOW,
		);

		expect(calls.map(call => call.url).sort()).toEqual([
			"https://api-in.routerplus.com/v1/key",
			"https://api-in.routerplus.com/v1/usage",
		]);
		expect(calls.every(call => call.signal === controller.signal)).toBe(true);
		expect(calls.every(call => call.headers.authorization === "Bearer tm_vk_region")).toBe(true);
		expect(report?.limits[0]?.id).toBe("routerplus:credits");
	});

	test("routerplusUsageProvider advertises metadata, supports checks, and delegates fetchUsage", async () => {
		expect(routerplusUsageProvider.id).toBe("routerplus");
		expect(routerplusUsageProvider.cacheVersion).toBe(4);
		expect(routerplusUsageProvider.validatesCredentials).toBe(true);
		expect(routerplusUsageProvider.supports?.(usageParams())).toBe(true);
		expect(
			routerplusUsageProvider.supports?.(usageParams({ credential: { accessToken: "tm_vk_oauth" } })),
		).toBe(true);
		expect(routerplusUsageProvider.supports?.(usageParams({ provider: "openrouter" }))).toBe(false);
		expect(routerplusUsageProvider.supports?.(usageParams({ credential: {} }))).toBe(false);

		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) return jsonResponse({ balance_usd: 1, credited_usd: 2, spent_usd: 1 });
			return jsonResponse({}, 404);
		});
		const report = await routerplusUsageProvider.fetchUsage(usageParams(), { fetch: fetchImpl });
		expect(report?.provider).toBe(PROVIDER_ID);
		expect(
			await routerplusUsageProvider.fetchUsage(usageParams({ provider: "other" }), { fetch: fetchImpl }),
		).toBeNull();
	});

	test("reports overdrawn negative balance as remaining-only warning", async () => {
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) return jsonResponse({ balance_usd: -0.25, credited_usd: 0, spent_usd: 0 });
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);
		const limit = report?.limits[0];
		expect(limit?.id).toBe("routerplus:balance");
		expect(limit?.amount).toEqual({ unit: "usd", remaining: -0.25 });
		expect(limit?.status).toBe("warning");
		expect(limit?.notes).toEqual([
			"Prepaid balance: -$0.25 (DeepSeek Pass allowance is tracked in RouterPlus Console)",
		]);
	});

	test("keeps balance remaining-only and records spent amount in notes", async () => {
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) return jsonResponse({ balance_usd: 1.5, credited_usd: 0, spent_usd: 2.25 });
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);
		const limit = report?.limits[0];
		expect(limit?.id).toBe("routerplus:balance");
		expect(limit?.amount).toEqual({ unit: "usd", remaining: 1.5 });
		expect(limit?.status).toBe("ok");
		expect(limit?.notes).toEqual([
			"Prepaid balance: $1.50 ($2.25 spent; DeepSeek Pass allowance is tracked in RouterPlus Console)",
		]);
	});

	test("reports uncapped key spend for workspace-scoped keys", async () => {
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/key")) {
				return jsonResponse({ data: { limit: null, usage: 4.25, label: "ws-key" } });
			}
			if (url.endsWith("/v1/usage")) {
				return jsonResponse({ balance_usd: null, credited_usd: null, spent_usd: null });
			}
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);
		expect(report?.limits).toEqual([
			{
				id: "routerplus:key-spend",
				label: "Key Spend (ws-key)",
				scope: { provider: PROVIDER_ID },
				amount: { unit: "usd", used: 4.25 },
				status: "ok",
			},
		]);
		expect(report?.metadata).toEqual({ accountId: "ws-key" });
	});

	test("emits uncapped key spend alongside balance only when spend is positive", async () => {
		const positive = recordingFetch(url => {
			if (url.endsWith("/v1/key")) return jsonResponse({ data: { limit: null, usage: 4.25, label: "ws-key" } });
			if (url.endsWith("/v1/usage")) return jsonResponse({ balance_usd: 0, credited_usd: 0, spent_usd: 0 });
			return jsonResponse({}, 404);
		});
		const positiveReport = await fetchRouterPlusUsage(usageParams(), { fetch: positive.fetchImpl }, NOW);
		expect(positiveReport?.limits.map(limit => limit.id)).toEqual(["routerplus:key-spend", "routerplus:balance"]);
		expect(positiveReport?.limits[0]?.amount).toEqual({ unit: "usd", used: 4.25 });
		expect(positiveReport?.limits[1]?.amount).toEqual({ unit: "usd", remaining: 0 });

		const zero = recordingFetch(url => {
			if (url.endsWith("/v1/key")) return jsonResponse({ data: { limit: null, usage: 0, label: "ws-key" } });
			if (url.endsWith("/v1/usage")) return jsonResponse({ balance_usd: 0, credited_usd: 0, spent_usd: 0 });
			return jsonResponse({}, 404);
		});
		const zeroReport = await fetchRouterPlusUsage(usageParams(), { fetch: zero.fetchImpl }, NOW);
		expect(zeroReport?.limits.map(limit => limit.id)).toEqual(["routerplus:balance"]);
	});

	test("adds key expiry notes only for valid timestamps", async () => {
		const valid = recordingFetch(url => {
			if (url.endsWith("/v1/key")) {
				return jsonResponse({ data: { limit: 5, usage_in_period: 1, expires_at: "2027-03-15T12:34:56Z" } });
			}
			return jsonResponse({}, 404);
		});
		const validReport = await fetchRouterPlusUsage(usageParams(), { fetch: valid.fetchImpl }, NOW);
		expect(validReport?.notes).toEqual(["Key expires: 2027-03-15"]);

		const invalid = recordingFetch(url => {
			if (url.endsWith("/v1/key")) {
				return jsonResponse({ data: { limit: 5, usage_in_period: 1, expires_at: "not-a-date" } });
			}
			return jsonResponse({}, 404);
		});
		const invalidReport = await fetchRouterPlusUsage(usageParams(), { fetch: invalid.fetchImpl }, NOW);
		expect(invalidReport?.notes).toBeUndefined();
	});

	test("rejects the unresolved TM_API_KEY fallback literal", async () => {
		const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ balance_usd: 1, credited_usd: 2, spent_usd: 1 }));
		const literalParams = usageParams({ credential: { apiKey: "TM_API_KEY" } });

		expect(routerplusUsageProvider.supports?.(literalParams)).toBe(false);
		expect(
			routerplusUsageProvider.supports?.(usageParams({ credential: { accessToken: "TM_API_KEY" } })),
		).toBe(false);
		expect(await fetchRouterPlusUsage(literalParams, { fetch: fetchImpl }, NOW)).toBeNull();
		expect(calls).toHaveLength(0);

		const modelsFetch = recordingFetch(url => {
			expect(url).toBe(PUBLIC_MODELS_URL);
			return jsonResponse({ models: [PASS_CATALOG] });
		});
		const models = await fetchRouterPlusModels("TM_API_KEY", modelsFetch.fetchImpl);
		expect(models).toHaveLength(1);
		expect(modelsFetch.calls.map(call => call.url)).toEqual([PUBLIC_MODELS_URL]);
	});

	test("throws RouterPlusAuthError when both endpoints reject the key", async () => {
		const unauthorized = recordingFetch(() =>
			jsonResponse({ error: { message: "missing or invalid API key" } }, 401),
		);
		const error401 = await fetchRouterPlusUsage(usageParams(), { fetch: unauthorized.fetchImpl }, NOW).catch(
			error => error,
		);
		expect(error401).toBeInstanceOf(RouterPlusAuthError);
		expect(error401.status).toBe(401);
		expect(error401.message).toBe("missing or invalid API key");

		const forbidden = recordingFetch(() =>
			jsonResponse({ error: { message: "This key belongs to another region." } }, 403),
		);
		const error403 = await fetchRouterPlusUsage(usageParams(), { fetch: forbidden.fetchImpl }, NOW).catch(
			error => error,
		);
		expect(error403).toBeInstanceOf(RouterPlusAuthError);
		expect(error403.status).toBe(403);
		expect(error403.message).toBe("This key belongs to another region.");

		const usageUnauthorized = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) return jsonResponse({ error: { message: "key revoked" } }, 401);
			return jsonResponse({ error: { message: "not found" } }, 404);
		});
		const errorUsage = await fetchRouterPlusUsage(
			usageParams(),
			{ fetch: usageUnauthorized.fetchImpl },
			NOW,
		).catch(error => error);
		expect(errorUsage).toBeInstanceOf(RouterPlusAuthError);
		expect(errorUsage.status).toBe(401);
		expect(errorUsage.message).toBe("key revoked");

		const nonJson = recordingFetch(() => new Response("unauthorized", { status: 401 }));
		const errorNonJson = await fetchRouterPlusUsage(usageParams(), { fetch: nonJson.fetchImpl }, NOW).catch(
			error => error,
		);
		expect(errorNonJson).toBeInstanceOf(RouterPlusAuthError);
		expect(errorNonJson.status).toBe(401);
		expect(errorNonJson.message).toBe("RouterPlus rejected this key (HTTP 401)");
	});

	test("degrades gracefully when only one endpoint rejects the key", async () => {
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/key")) return jsonResponse({ error: { message: "forbidden" } }, 401);
			if (url.endsWith("/v1/usage")) return jsonResponse({ balance_usd: 1, credited_usd: 2, spent_usd: 1 });
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);
		expect(report?.limits.map(limit => limit.id)).toEqual(["routerplus:credits"]);
	});

	test("invokes onRateLimit with the retry-after header on 429", async () => {
		const rateLimits: (string | null)[] = [];
		const bothLimited = recordingFetch(url => {
			if (url.endsWith("/v1/key")) {
				return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
					status: 429,
					headers: { "content-type": "application/json", "retry-after": "30" },
				});
			}
			return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
				status: 429,
				headers: { "content-type": "application/json", "retry-after": "45" },
			});
		});
		const bothReport = await fetchRouterPlusUsage(
			usageParams(),
			{ fetch: bothLimited.fetchImpl, onRateLimit: retryAfter => rateLimits.push(retryAfter) },
			NOW,
		);
		expect(bothReport).toBeNull();
		expect(rateLimits).toEqual(["30"]);

		rateLimits.length = 0;
		const keyNoHeader = recordingFetch(url => {
			if (url.endsWith("/v1/key")) return new Response("slow down", { status: 429 });
			return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
				status: 429,
				headers: { "content-type": "application/json", "retry-after": "45" },
			});
		});
		await fetchRouterPlusUsage(
			usageParams(),
			{ fetch: keyNoHeader.fetchImpl, onRateLimit: retryAfter => rateLimits.push(retryAfter) },
			NOW,
		);
		expect(rateLimits).toEqual(["45"]);

		rateLimits.length = 0;
		const usageLimited = recordingFetch(url => {
			if (url.endsWith("/v1/key")) return jsonResponse({ error: { message: "down" } }, 500);
			return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
				status: 429,
				headers: { "content-type": "application/json", "retry-after": "45" },
			});
		});
		const usageReport = await fetchRouterPlusUsage(
			usageParams(),
			{ fetch: usageLimited.fetchImpl, onRateLimit: retryAfter => rateLimits.push(retryAfter) },
			NOW,
		);
		expect(usageReport).toBeNull();
		expect(rateLimits).toEqual(["45"]);

		rateLimits.length = 0;
		const noHeader = recordingFetch(() => new Response("slow down", { status: 429 }));
		await fetchRouterPlusUsage(
			usageParams(),
			{ fetch: noHeader.fetchImpl, onRateLimit: retryAfter => rateLimits.push(retryAfter) },
			NOW,
		);
		expect(rateLimits).toEqual([null]);
	});
});

type OAuthCallbacks = {
	onAuth(event: { url?: string; instructions?: string }): void;
	onPrompt(prompt: { message?: string; placeholder?: string; secret?: boolean }): Promise<string>;
	fetch?: typeof fetch;
};

interface RegisteredProviderConfig {
	baseUrl: string;
	api: string;
	apiKey: string;
	compat: Record<string, unknown>;
	oauth: { name: string; login(callbacks: OAuthCallbacks): Promise<string> };
	usage: {
		id: string;
		cacheVersion?: number;
		validatesCredentials?: boolean;
		fetchUsage(
			params: RouterPlusUsageFetchParams,
			ctx: RouterPlusUsageFetchContext,
		): Promise<RouterPlusUsageReport | null>;
	};
	models: RouterPlusModel[];
	fetchDynamicModels(apiKey?: string): Promise<RouterPlusModel[]>;
}

interface RegisteredCommandConfig {
	description?: string;
	handler(args: string, ctx: unknown): Promise<void> | void;
}

function loadExtension(): {
	id?: string;
	config?: RegisteredProviderConfig;
	commands: Map<string, RegisteredCommandConfig>;
} {
	let id: string | undefined;
	let config: RegisteredProviderConfig | undefined;
	const commands = new Map<string, RegisteredCommandConfig>();
	routerplus({
		registerProvider(providerId: string, providerConfig: RegisteredProviderConfig) {
			id = providerId;
			config = providerConfig;
		},
		registerCommand(name: string, command: RegisteredCommandConfig) {
			commands.set(name, command);
		},
	} as never);
	return { id, config, commands };
}

describe("routerplus extension entrypoint", () => {
	test("registers provider, compat, login entry, usage, and fallback model", () => {
		const { id, config, commands } = loadExtension();

		expect(id).toBe("routerplus");
		expect(config?.baseUrl).toBe(BASE_URL);
		expect(config?.api).toBe("openai-completions");
		expect(config?.apiKey).toBe("TM_API_KEY");
		expect(config?.compat).toEqual({
			supportsReasoningEffort: true,
			thinkingFormat: "openai",
			reasoningContentField: "reasoning_content",
			supportsStore: false,
		});
		expect(config?.oauth.name).toBe("RouterPlus");
		expect(config?.usage.id).toBe("routerplus");
		expect(config?.usage.cacheVersion).toBe(4);
		expect(config?.usage.validatesCredentials).toBe(true);
		expect(config?.models).toEqual([DEEPSEEK_PASS_FALLBACK_MODEL]);
		expect(commands.has("routerplus-pass")).toBe(true);
		expect(commands.get("routerplus-pass")?.description).toBe(
			"Configure RouterPlus Pass tier, renewal day, and Console usage baseline",
		);
	});

	test("login opens the console and returns an empty string for an empty key", async () => {
		const { config } = loadExtension();
		const authEvents: unknown[] = [];
		const prompts: unknown[] = [];
		let fetchCalled = false;

		const key = await config!.oauth.login({
			onAuth(event) {
				authEvents.push(event);
			},
			async onPrompt(prompt) {
				prompts.push(prompt);
				return "   ";
			},
			fetch: (async () => {
				fetchCalled = true;
				throw new Error("empty key should not be validated");
			}) as typeof fetch,
		});

		expect(key).toBe("");
		expect(authEvents).toEqual([
			{
				url: CONSOLE_KEYS_URL,
				instructions:
					"Create or copy a RouterPlus API key (any key in your org uses DeepSeek Pass), then paste it below.",
			},
		]);
		expect(prompts).toEqual([
			{
				message: "RouterPlus API key (Console → API keys)",
				placeholder: "tm_vk_...",
				secret: true,
			},
		]);
		expect(fetchCalled).toBe(false);
	});

	test("login trims and validates the pasted key", async () => {
		const { config } = loadExtension();
		const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ data: [PASS_DESCRIPTOR] }));

		const key = await config!.oauth.login({
			onAuth() {},
			async onPrompt() {
				return "  tm_vk_valid  ";
			},
			fetch: fetchImpl,
		});

		expect(key).toBe("tm_vk_valid");
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(`${BASE_URL}/models?output_modalities=text`);
		expect(calls[0].headers.authorization).toBe("Bearer tm_vk_valid");
	});

	test("login surfaces validation failures", async () => {
		const { config } = loadExtension();
		const { fetchImpl } = recordingFetch(() =>
			jsonResponse(
				{ error: { code: "wrong_region", message: "Use https://api-in.routerplus.com/v1 instead." } },
				403,
			),
		);

		await expect(
			config!.oauth.login({
				onAuth() {},
				async onPrompt() {
					return "tm_vk_wrong_region";
				},
				fetch: fetchImpl,
			}),
		).rejects.toThrow("Use https://api-in.routerplus.com/v1 instead.");
	});

	test("fetchDynamicModels returns the host-shaped live Pass model", async () => {
		const { config } = loadExtension();
		const { fetchImpl } = recordingFetch(url =>
			url === PUBLIC_MODELS_URL
				? jsonResponse({ models: [PASS_CATALOG] })
				: jsonResponse({ data: [PASS_DESCRIPTOR] }),
		);
		const originalFetch = globalThis.fetch;
		globalThis.fetch = fetchImpl;
		try {
			const models = await config!.fetchDynamicModels(undefined);
			expect(models).toHaveLength(1);
			expect(models[0].id).toBe(DEEPSEEK_PASS_MODEL_ID);
			expect(models[0].maxTokens).toBe(943_718);
			expect(models[0].omitMaxOutputTokens).toBe(true);
			expect(models[0].thinking).toEqual({
				mode: "effort",
				efforts: ["low", "high", "max"],
				defaultLevel: "high",
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("usage.fetchUsage delegates to the usage provider", async () => {
		const { config } = loadExtension();
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) return jsonResponse({ balance_usd: 1, credited_usd: 2, spent_usd: 1 });
			return jsonResponse({}, 404);
		});

		const report = await config!.usage.fetchUsage(usageParams(), { fetch: fetchImpl });
		expect(report?.limits[0]?.id).toBe("routerplus:credits");
	});

	test("usage.fetchUsage rethrows RouterPlusAuthError when host ProviderHttpError is unavailable", async () => {
		mock.module("@oh-my-pi/pi-ai/error", () => ({}));
		mock.module("@oh-my-pi/pi-ai", () => ({}));
		const { config } = loadExtension();
		const { fetchImpl } = recordingFetch(() =>
			jsonResponse({ error: { message: "missing or invalid API key" } }, 401),
		);

		const error = await config!.usage
			.fetchUsage(usageParams(), { fetch: fetchImpl })
			.catch(caught => caught);
		expect(error).toBeInstanceOf(RouterPlusAuthError);
		expect(error.status).toBe(401);
		expect(error.message).toBe("missing or invalid API key");
	});

	test("usage.fetchUsage bridges RouterPlusAuthError to host ProviderHttpError", async () => {
		class FakeProviderHttpError extends Error {
			readonly status: number;
			constructor(message: string, status: number) {
				super(message);
				this.name = "ProviderHttpError";
				this.status = status;
			}
		}
		mock.module("@oh-my-pi/pi-ai/error", () => ({ ProviderHttpError: FakeProviderHttpError }));
		mock.module("@oh-my-pi/pi-ai", () => ({}));
		const { config } = loadExtension();
		const { fetchImpl } = recordingFetch(() =>
			jsonResponse({ error: { message: "This key belongs to another region." } }, 403),
		);

		const error = await config!.usage
			.fetchUsage(usageParams(), { fetch: fetchImpl })
			.catch(caught => caught);
		expect(error).toBeInstanceOf(FakeProviderHttpError);
		expect(error.status).toBe(403);
		expect(error.message).toBe("This key belongs to another region.");
	});
});

function tempStatePath(): { dir: string; path: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "routerplus-pass-"));
	return {
		dir,
		path: join(dir, "state.json"),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

function passAttempt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		request_id: "req_default",
		at: "2026-12-20T00:00:00Z",
		deployment: "dep_default",
		model: DEEPSEEK_PASS_MODEL_ID,
		price_snapshot_id: "pass:deepseek-v4.1",
		billing_source: "house",
		cost_usd: 0,
		inference_cost_usd: 10,
		input_tokens: 1000,
		output_tokens: 500,
		...overrides,
	};
}

describe("Pass helpers", () => {
	test("parses plan aliases and renewal days", () => {
		expect(parsePassPlanId("pass")).toBe("pass");
		expect(parsePassPlanId(" RouterPlus-Pass ")).toBe("pass");
		expect(parsePassPlanId("standard")).toBe("pass");
		expect(parsePassPlanId("plus")).toBe("plus");
		expect(parsePassPlanId("pass-plus")).toBe("plus");
		expect(parsePassPlanId("routerplus-pass-plus")).toBe("plus");
		expect(parsePassPlanId("max")).toBe("max");
		expect(parsePassPlanId("pass-max")).toBe("max");
		expect(parsePassPlanId("routerplus-pass-max")).toBe("max");
		expect(parsePassPlanId("pro")).toBeUndefined();
		expect(parsePassPlanId("")).toBeUndefined();
		expect(parsePassPlanId(undefined)).toBeUndefined();
		expect(parsePassPlanId(42)).toBeUndefined();

		expect(parseRenewalDay(1)).toBe(1);
		expect(parseRenewalDay(31)).toBe(31);
		expect(parseRenewalDay("15")).toBe(15);
		expect(parseRenewalDay(" 7 ")).toBe(7);
		expect(parseRenewalDay(0)).toBeUndefined();
		expect(parseRenewalDay(32)).toBeUndefined();
		expect(parseRenewalDay(1.5)).toBeUndefined();
		expect(parseRenewalDay("1.5")).toBeUndefined();
		expect(parseRenewalDay("")).toBeUndefined();
		expect(parseRenewalDay("abc")).toBeUndefined();
		expect(parseRenewalDay(null)).toBeUndefined();
		expect(parseRenewalDay(undefined)).toBeUndefined();
	});

	test("computes UTC billing periods with month-end clamping", () => {
		const standard = passBillingPeriod(15, Date.UTC(2026, 11, 27, 12));
		expect(standard).toEqual({
			periodStart: "2026-12-15",
			startMs: Date.UTC(2026, 11, 15),
			resetsAt: Date.UTC(2027, 0, 15),
			durationMs: 31 * 86_400_000,
		});

		const beforeRenewal = passBillingPeriod(15, Date.UTC(2026, 11, 10, 12));
		expect(beforeRenewal.periodStart).toBe("2026-11-15");
		expect(beforeRenewal.startMs).toBe(Date.UTC(2026, 10, 15));
		expect(beforeRenewal.resetsAt).toBe(Date.UTC(2026, 11, 15));

		const onRenewal = passBillingPeriod(15, Date.UTC(2026, 11, 15));
		expect(onRenewal.periodStart).toBe("2026-12-15");
		expect(onRenewal.resetsAt).toBe(Date.UTC(2027, 0, 15));

		const febBefore = passBillingPeriod(31, Date.UTC(2027, 1, 15));
		expect(febBefore.periodStart).toBe("2027-01-31");
		expect(febBefore.resetsAt).toBe(Date.UTC(2027, 1, 28));
		expect(febBefore.durationMs).toBe(28 * 86_400_000);
		const febOn = passBillingPeriod(31, Date.UTC(2027, 1, 28));
		expect(febOn.periodStart).toBe("2027-02-28");
		expect(febOn.resetsAt).toBe(Date.UTC(2027, 2, 31));

		const leapBefore = passBillingPeriod(31, Date.UTC(2028, 1, 28));
		expect(leapBefore.periodStart).toBe("2028-01-31");
		expect(leapBefore.resetsAt).toBe(Date.UTC(2028, 1, 29));
		const leapOn = passBillingPeriod(31, Date.UTC(2028, 1, 29, 12));
		expect(leapOn.periodStart).toBe("2028-02-29");
		expect(leapOn.resetsAt).toBe(Date.UTC(2028, 2, 31));

		const aprilBefore = passBillingPeriod(31, Date.UTC(2026, 3, 15));
		expect(aprilBefore.periodStart).toBe("2026-03-31");
		expect(aprilBefore.resetsAt).toBe(Date.UTC(2026, 3, 30));
		const aprilOn = passBillingPeriod(31, Date.UTC(2026, 3, 30));
		expect(aprilOn.periodStart).toBe("2026-04-30");
		expect(aprilOn.resetsAt).toBe(Date.UTC(2026, 4, 31));

		const dayOne = passBillingPeriod(1, Date.UTC(2026, 11, 27, 12));
		expect(dayOne.periodStart).toBe("2026-12-01");
		expect(dayOne.resetsAt).toBe(Date.UTC(2027, 0, 1));
	});

	test("formats USD and compact token counts", () => {
		expect(formatUsd(0)).toBe("$0.00");
		expect(formatUsd(-0)).toBe("$0.00");
		expect(formatUsd(0.0042)).toBe("$0.0042");
		expect(formatUsd(0.0099)).toBe("$0.0099");
		expect(formatUsd(0.01)).toBe("$0.01");
		expect(formatUsd(12.345)).toBe("$12.35");
		expect(formatUsd(-0.25)).toBe("-$0.25");
		expect(formatUsd(-0.004)).toBe("-$0.0040");
		expect(formatUsd(125)).toBe("$125.00");

		expect(formatCompactTokens(0)).toBe("0");
		expect(formatCompactTokens(512)).toBe("512");
		expect(formatCompactTokens(999)).toBe("999");
		expect(formatCompactTokens(1000)).toBe("1.0K");
		expect(formatCompactTokens(85_400)).toBe("85.4K");
		expect(formatCompactTokens(1_200_000)).toBe("1.2M");
	});

	test("summarizes Pass attempts from recent_attempts", () => {
		const payload = {
			recent_attempts: [
				{
					request_id: "req_1",
					at: "2026-12-27T10:00:00Z",
					deployment: "dep_1",
					model: DEEPSEEK_PASS_MODEL_ID,
					price_snapshot_id: "pass:deepseek-v4.1",
					billing_source: "house",
					cost_usd: 0,
					inference_cost_usd: 0.42,
					input_tokens: 12_000,
					output_tokens: 3_400,
				},
				{
					at: "2026-12-27T10:05:00Z",
					model: DEEPSEEK_PASS_MODEL_ID,
					billing_source: "house",
					cost_usd: 0,
					inference_cost_usd: 0.08,
					input_tokens: 1_000,
					output_tokens: 500,
				},
				{
					request_id: "req_paid",
					at: "2026-12-27T10:10:00Z",
					model: DEEPSEEK_PASS_MODEL_ID,
					price_snapshot_id: "standard:deepseek-v4.1",
					billing_source: "customer",
					cost_usd: 0.5,
					inference_cost_usd: 0.5,
					input_tokens: 2_000,
					output_tokens: 1_000,
				},
				{
					request_id: "req_unsettled",
					at: "2026-12-27T10:15:00Z",
					price_snapshot_id: "pass:deepseek-v4.1",
					inference_cost_usd: null,
				},
				{
					request_id: "req_other_house",
					at: "2026-12-27T10:20:00Z",
					model: "other/model",
					billing_source: "house",
					cost_usd: 0,
					inference_cost_usd: 0.2,
				},
				{
					request_id: "req_no_at",
					price_snapshot_id: "pass:deepseek-v4.1",
					inference_cost_usd: 0.05,
					input_tokens: 100,
					output_tokens: 50,
				},
			],
		};

		const summary = summarizePassAttempts(payload);
		expect(summary.count).toBe(3);
		expect(summary.totalUsd).toBe(0.55);
		expect(summary.totalInputTokens).toBe(13_100);
		expect(summary.totalOutputTokens).toBe(3_950);
		expect(summary.totalRecentAttempts).toBe(6);
		expect(summary.attempts).toEqual([
			{
				key: "req_1|2026-12-27T10:00:00Z|dep_1|0.42",
				atMs: Date.parse("2026-12-27T10:00:00Z"),
				costUsd: 0.42,
				inputTokens: 12_000,
				outputTokens: 3_400,
			},
			{
				key: `2026-12-27T10:05:00Z|${DEEPSEEK_PASS_MODEL_ID}|1000|500|0.08`,
				atMs: Date.parse("2026-12-27T10:05:00Z"),
				costUsd: 0.08,
				inputTokens: 1_000,
				outputTokens: 500,
			},
		]);

		expect(summarizePassAttempts(undefined)).toEqual({
			attempts: [],
			count: 0,
			totalUsd: 0,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			totalRecentAttempts: 0,
		});
		expect(summarizePassAttempts({ recent_attempts: "nope" }).count).toBe(0);
	});
});

describe("Pass state persistence and merging", () => {
	test("resolves state paths from options, env, and agent dir", () => {
		expect(resolvePassStatePath({ statePath: null })).toBeNull();
		expect(resolvePassStatePath({ statePath: "  /tmp/custom.json  " })).toBe("/tmp/custom.json");
		expect(resolvePassStatePath({ env: { [PASS_STATE_PATH_ENV]: "  /tmp/env.json  " } })).toBe(
			"/tmp/env.json",
		);
		expect(resolvePassStatePath({ env: { PI_CODING_AGENT_DIR: "/tmp/agent" } })).toBe(
			join("/tmp/agent", "routerplus-pass.json"),
		);
		expect(resolvePassStatePath({ env: {} })).toBe(
			join(homedir(), ".omp", "agent", "routerplus-pass.json"),
		);
	});

	test("reads, writes, sanitizes, and degrades on corrupt state files", () => {
		const temp = tempStatePath();
		try {
			expect(readPassState(null)).toEqual({ version: 1, attempts: [] });
			expect(readPassState(temp.path)).toEqual({ version: 1, attempts: [] });

			const state: RouterPlusPassState = {
				version: 1,
				plan: "plus",
				renewalDay: 15,
				periodStart: "2026-12-15",
				baselineUsd: 12.5,
				baselineAtMs: NOW,
				archivedUsd: 1.25,
				allowanceUsd: 370.52,
				attempts: [
					{
						key: "a",
						atMs: NOW,
						costUsd: 0.5,
						inputTokens: 100,
						outputTokens: 50,
					},
				],
			};
			writePassState(temp.path, state);
			expect(readPassState(temp.path)).toEqual(state);

			writeFileSync(temp.path, "{not json", "utf8");
			expect(readPassState(temp.path)).toEqual({ version: 1, attempts: [] });

			writeFileSync(temp.path, JSON.stringify({ version: 2, attempts: [] }), "utf8");
			expect(readPassState(temp.path)).toEqual({ version: 1, attempts: [] });

			writeFileSync(
				temp.path,
				JSON.stringify({
					version: 1,
					plan: "bogus",
					renewalDay: 99,
					periodStart: "2026-12-15",
					baselineUsd: -5,
					baselineAtMs: "not-a-number",
					archivedUsd: 2,
					allowanceUsd: -5,
					attempts: [
						{ key: "valid", atMs: NOW, costUsd: 0.25, inputTokens: 10, outputTokens: 5 },
						{ key: "valid", atMs: NOW + 1, costUsd: 0.5, inputTokens: 20, outputTokens: 10 },
						{ key: "", atMs: NOW, costUsd: 0.1 },
						{ key: "bad-cost", atMs: NOW, costUsd: -1 },
						{ key: "bad-at", atMs: "nope", costUsd: 0.1 },
						"not-an-object",
					],
				}),
				"utf8",
			);
			expect(readPassState(temp.path)).toEqual({
				version: 1,
				periodStart: "2026-12-15",
				archivedUsd: 2,
				attempts: [{ key: "valid", atMs: NOW, costUsd: 0.25, inputTokens: 10, outputTokens: 5 }],
			});

			writePassState(null, state);
			const blocker = join(temp.dir, "blocker");
			writeFileSync(blocker, "file", "utf8");
			expect(() => writePassState(join(blocker, "state.json"), state)).not.toThrow();
		} finally {
			temp.cleanup();
		}
	});

	test("merges in-period attempts, deduplicates, respects baseline, and prunes to 5000", () => {
		const period = passBillingPeriod(1, NOW);
		const fresh = mergePassState(
			{ version: 1, attempts: [] },
			[
				{
					key: "in-1",
					atMs: Date.UTC(2026, 11, 20),
					costUsd: 1.5,
					inputTokens: 100,
					outputTokens: 50,
				},
				{
					key: "before-period",
					atMs: Date.UTC(2026, 10, 20),
					costUsd: 9,
					inputTokens: 100,
					outputTokens: 50,
				},
				{
					key: "after-period",
					atMs: Date.UTC(2027, 0, 1),
					costUsd: 9,
					inputTokens: 100,
					outputTokens: 50,
				},
			],
			1,
			NOW,
		);
		expect(fresh.changed).toBe(true);
		expect(fresh.trackedUsd).toBe(1.5);
		expect(fresh.trackedAttempts).toBe(1);
		expect(fresh.state.periodStart).toBe(period.periodStart);
		expect(fresh.state.attempts.map(entry => entry.key)).toEqual(["in-1"]);

		const duplicate = mergePassState(
			fresh.state,
			[
				{
					key: "in-1",
					atMs: Date.UTC(2026, 11, 20),
					costUsd: 1.5,
					inputTokens: 100,
					outputTokens: 50,
				},
			],
			1,
			NOW,
		);
		expect(duplicate.changed).toBe(false);
		expect(duplicate.trackedUsd).toBe(1.5);
		expect(duplicate.trackedAttempts).toBe(1);

		const withAllowance = mergePassState(
			{ version: 1, periodStart: period.periodStart, allowanceUsd: 300, attempts: [] },
			[],
			1,
			NOW,
		);
		expect(withAllowance.state.allowanceUsd).toBe(300);
		expect(withAllowance.trackedUsd).toBe(0);

		const withBaseline = mergePassState(
			{
				version: 1,
				periodStart: period.periodStart,
				baselineUsd: 10,
				baselineAtMs: Date.UTC(2026, 11, 10),
				attempts: [],
			},
			[
				{
					key: "at-baseline",
					atMs: Date.UTC(2026, 11, 10),
					costUsd: 5,
					inputTokens: 1,
					outputTokens: 1,
				},
				{
					key: "after-baseline",
					atMs: Date.UTC(2026, 11, 11),
					costUsd: 2,
					inputTokens: 1,
					outputTokens: 1,
				},
			],
			1,
			NOW,
		);
		expect(withBaseline.trackedUsd).toBe(12);
		expect(withBaseline.state.attempts.map(entry => entry.key)).toEqual(["after-baseline"]);

		const rollover = mergePassState(
			{
				version: 1,
				plan: "plus",
				renewalDay: 15,
				periodStart: "2026-11-15",
				baselineUsd: 20,
				baselineAtMs: Date.UTC(2026, 10, 20),
				archivedUsd: 3,
				allowanceUsd: 300,
				attempts: [
					{
						key: "old",
						atMs: Date.UTC(2026, 10, 20),
						costUsd: 4,
						inputTokens: 1,
						outputTokens: 1,
					},
				],
			},
			[],
			15,
			Date.UTC(2026, 11, 20),
		);
		expect(rollover.changed).toBe(true);
		expect(rollover.state).toEqual({
			version: 1,
			plan: "plus",
			renewalDay: 15,
			periodStart: "2026-12-15",
			attempts: [],
		});
		expect(rollover.trackedUsd).toBe(0);

		const many: RouterPlusPassAttemptEntry[] = Array.from({ length: 5001 }, (_, index) => ({
			key: `k-${index}`,
			atMs: Date.UTC(2026, 11, 1) + index * 1000,
			costUsd: 0.01,
			inputTokens: 1,
			outputTokens: 1,
		}));
		const pruned = mergePassState({ version: 1, attempts: [] }, many, 1, NOW);
		expect(pruned.state.attempts).toHaveLength(5000);
		expect(pruned.state.attempts[0]?.key).toBe("k-1");
		expect(pruned.state.archivedUsd).toBe(0.01);
		expect(pruned.trackedUsd).toBe(50.01);
	});
});

describe("fetchRouterPlusUsage Pass reporting", () => {
	test("zero-config Pass-only account emits recent Pass draw, omits $0 balance, and notes prepaid fallback", async () => {
		const usagePayload = {
			balance_usd: 0,
			credited_usd: 0,
			spent_usd: 0,
			recent_attempts: [
				passAttempt({
					request_id: "req_1",
					inference_cost_usd: 0.42,
					input_tokens: 12_000,
					output_tokens: 3_400,
				}),
				passAttempt({
					request_id: "req_2",
					at: "2026-12-21T00:00:00Z",
					inference_cost_usd: 0.08,
					input_tokens: 1_000,
					output_tokens: 500,
				}),
			],
		};
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/key")) {
				return jsonResponse({ data: { rate_limit: { requests: 300, interval: "1m" } } });
			}
			if (url.endsWith("/v1/usage")) return jsonResponse(usagePayload);
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);

		expect(report?.limits).toEqual([
			{
				id: "routerplus:pass-recent",
				label: "RouterPlus Pass (Last 2)",
				scope: { provider: PROVIDER_ID, shared: true },
				amount: { unit: "usd", used: 0.5 },
				status: "ok",
				notes: [
					"$0.50 drawn across 2 Pass attempts (13.0K in / 3.9K out). Run /routerplus-pass to enable monthly allowance tracking, or view full allowance in RouterPlus Console.",
				],
			},
		]);
		expect(report?.notes).toEqual([
			"Key rate limit: 300 req/1m",
			"Prepaid balance: $0.00 (Pass-only; pay-as-you-go fallback requires prepaid credit)",
		]);
		expect(report?.metadata).toEqual({ subscriptionPlan: "RouterPlus Pass" });
		expect(rawRecord(report)?.usage).toEqual(usagePayload);
	});

	test("hybrid accounts keep Pass and prepaid limits together", async () => {
		const passRecent = [passAttempt({ request_id: "req_hybrid", inference_cost_usd: 3 })];
		const creditsFetch = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) {
				return jsonResponse({
					balance_usd: 4.5,
					credited_usd: 10,
					spent_usd: 5.5,
					recent_attempts: passRecent,
				});
			}
			return jsonResponse({}, 404);
		});
		const creditsReport = await fetchRouterPlusUsage(usageParams(), { fetch: creditsFetch.fetchImpl }, NOW);
		expect(creditsReport?.limits.map(limit => limit.id)).toEqual([
			"routerplus:pass-recent",
			"routerplus:credits",
		]);
		expect(creditsReport?.metadata).toEqual({ subscriptionPlan: "RouterPlus Pass" });

		const balanceFetch = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) {
				return jsonResponse({
					balance_usd: 2.5,
					credited_usd: 0,
					spent_usd: 0,
					recent_attempts: passRecent,
				});
			}
			return jsonResponse({}, 404);
		});
		const balanceReport = await fetchRouterPlusUsage(usageParams(), { fetch: balanceFetch.fetchImpl }, NOW);
		expect(balanceReport?.limits.map(limit => limit.id)).toEqual([
			"routerplus:pass-recent",
			"routerplus:balance",
		]);
		expect(balanceReport?.limits[1]?.amount).toEqual({ unit: "usd", remaining: 2.5 });
		expect(balanceReport?.limits[1]?.notes).toEqual([
			"Prepaid balance: $2.50 (DeepSeek Pass allowance is tracked in RouterPlus Console)",
		]);

		const negativeFetch = recordingFetch(url => {
			if (url.endsWith("/v1/usage")) {
				return jsonResponse({
					balance_usd: -0.25,
					credited_usd: 0,
					spent_usd: 0,
					recent_attempts: passRecent,
				});
			}
			return jsonResponse({}, 404);
		});
		const negativeReport = await fetchRouterPlusUsage(usageParams(), { fetch: negativeFetch.fetchImpl }, NOW);
		expect(negativeReport?.limits.map(limit => limit.id)).toEqual([
			"routerplus:pass-recent",
			"routerplus:balance",
		]);
		expect(negativeReport?.limits[1]?.status).toBe("warning");
	});

	test("workspace-scoped keys with null usage still surface recent Pass draws", async () => {
		const { fetchImpl } = recordingFetch(url => {
			if (url.endsWith("/v1/key")) {
				return jsonResponse({ data: { limit: null, usage: 4.25, label: "ws-key" } });
			}
			if (url.endsWith("/v1/usage")) {
				return jsonResponse({
					balance_usd: null,
					credited_usd: null,
					spent_usd: null,
					recent_attempts: [passAttempt({ request_id: "req_ws", inference_cost_usd: 1.25 })],
				});
			}
			return jsonResponse({}, 404);
		});

		const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW);
		expect(report?.limits.map(limit => limit.id)).toEqual(["routerplus:pass-recent", "routerplus:key-spend"]);
		expect(report?.limits[0]?.amount).toEqual({ unit: "usd", used: 1.25 });
		expect(report?.metadata).toEqual({ accountId: "ws-key", subscriptionPlan: "RouterPlus Pass" });
	});

	test("orders Pass limits ahead of key spend and prepaid credits", async () => {
		const usagePayload = {
			balance_usd: 5,
			credited_usd: 10,
			spent_usd: 5,
			recent_attempts: [
				passAttempt({
					request_id: "req_order",
					at: "2026-12-20T00:00:00Z",
					inference_cost_usd: 2,
				}),
			],
		};
		const options: RouterPlusUsageOptions = {
			statePath: null,
			env: { [PASS_PLAN_ENV]: "pass" },
		};
		const cases = [
			{ name: "capped", keyData: { limit: 25, usage_in_period: 3, label: "order-key" } },
			{ name: "uncapped", keyData: { limit: null, usage: 3, label: "order-key" } },
		];
		for (const entry of cases) {
			const { fetchImpl } = recordingFetch(url => {
				if (url.endsWith("/v1/key")) return jsonResponse({ data: entry.keyData });
				if (url.endsWith("/v1/usage")) return jsonResponse(usagePayload);
				return jsonResponse({}, 404);
			});
			const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW, options);
			expect(report?.limits.map(limit => limit.id)).toEqual([
				"routerplus:pass-monthly",
				"routerplus:pass-recent",
				"routerplus:key-spend",
				"routerplus:credits",
			]);
		}
	});

	test("configured plans emit monthly estimate alongside recent draw with status thresholds", async () => {
		const cases = [
			{ plan: "pass" as const, used: 50, limit: 125, status: "ok" },
			{ plan: "plus" as const, used: 208, limit: 260, status: "warning" },
			{ plan: "max" as const, used: 1500, limit: 1500, status: "exhausted" },
		];
		for (const entry of cases) {
			const { fetchImpl } = recordingFetch(url => {
				if (url.endsWith("/v1/usage")) {
					return jsonResponse({
						balance_usd: 0,
						credited_usd: 0,
						spent_usd: 0,
						recent_attempts: [
							passAttempt({
								request_id: `req_${entry.plan}`,
								at: "2026-12-20T00:00:00Z",
								inference_cost_usd: entry.used,
							}),
						],
					});
				}
				return jsonResponse({}, 404);
			});
			const report = await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: fetchImpl },
				NOW,
				{ statePath: null, env: { [PASS_PLAN_ENV]: entry.plan } },
			);
			const monthly = report?.limits.find(limit => limit.id === "routerplus:pass-monthly");
			const recent = report?.limits.find(limit => limit.id === "routerplus:pass-recent");
			expect(monthly?.label).toBe(`${ROUTERPLUS_PASS_PLANS[entry.plan].label} (est.)`);
			expect(monthly?.scope).toEqual({ provider: PROVIDER_ID, shared: true, windowId: "monthly" });
			expect(monthly?.window).toEqual({
				id: "monthly",
				label: "Monthly",
				resetsAt: Date.UTC(2027, 0, 1),
				durationMs: 31 * 86_400_000,
			});
			expect(monthly?.amount.used).toBe(entry.used);
			expect(monthly?.amount.limit).toBe(entry.limit);
			expect(monthly?.amount.remaining).toBe(Math.max(0, entry.limit - entry.used));
			expect(monthly?.amount.usedFraction).toBeCloseTo(Math.min(1, entry.used / entry.limit), 10);
			expect(monthly?.amount.remainingFraction).toBeCloseTo(
				Math.max(0, 1 - entry.used / entry.limit),
				10,
			);
			expect(monthly?.status).toBe(entry.status);
			expect(monthly?.notes?.[0]).toContain(
				`Local estimate: ${formatUsd(entry.used)} / ${formatUsd(entry.limit)}`,
			);
			expect(monthly?.notes?.[0]).toContain("Cycle 2026-12-01 → 2027-01-01 UTC");
			expect(monthly?.notes?.[0]).toContain(CONSOLE_BILLING_URL);
			expect(recent?.notes?.[0]).toContain(
				"API exposes up to 20 recent attempts; full allowance in RouterPlus Console.",
			);
			expect(report?.notes).toEqual([
				"Prepaid balance: $0.00 (Pass-only; pay-as-you-go fallback requires prepaid credit)",
			]);
			expect(report?.metadata).toEqual({ subscriptionPlan: ROUTERPLUS_PASS_PLANS[entry.plan].label });
		}
	});

	test("uses the cycle allowance override and reports carried-over allowance", async () => {
		const temp = tempStatePath();
		try {
			const now = Date.UTC(2026, 11, 29, 12, 0, 0);
			const state: RouterPlusPassState = {
				version: 1,
				plan: "plus",
				renewalDay: 29,
				periodStart: "2026-12-29",
				baselineUsd: 1.52,
				baselineAtMs: now,
				allowanceUsd: 370.52,
				attempts: [],
			};
			writePassState(temp.path, state);
			const { fetchImpl } = recordingFetch(url => {
				if (url.endsWith("/v1/usage")) {
					return jsonResponse({
						balance_usd: 0,
						credited_usd: 0,
						spent_usd: 0,
						recent_attempts: [
							passAttempt({
								request_id: "req_override",
								at: "2026-12-29T03:00:00Z",
								inference_cost_usd: 0.25,
							}),
						],
					});
				}
				return jsonResponse({}, 404);
			});
			const report = await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: fetchImpl },
				now,
				{ statePath: temp.path, env: {} },
			);
			expect(report?.limits.map(limit => limit.id)).toEqual([
				"routerplus:pass-monthly",
				"routerplus:pass-recent",
			]);
			const monthly = report?.limits[0];
			expect(monthly?.label).toBe("RouterPlus Pass Plus (est.)");
			expect(monthly?.amount).toEqual({
				unit: "usd",
				used: 1.52,
				limit: 370.52,
				remaining: 369,
				usedFraction: 1.52 / 370.52,
				remainingFraction: 1 - 1.52 / 370.52,
			});
			expect(monthly?.notes?.[0]).toContain("$1.52 / $370.52");
			expect(monthly?.notes?.[0]).toContain("$369.00 left");
			expect(monthly?.notes?.[0]).toContain("synced $1.52 baseline");
			expect(monthly?.notes?.[0]).toContain("includes $110.52 carried over");
			expect(report?.metadata).toEqual({ subscriptionPlan: "RouterPlus Pass Plus" });
		} finally {
			temp.cleanup();
		}
	});

	test("deduplicates recent attempts across calls and persists only for Pass users", async () => {
		const temp = tempStatePath();
		try {
			const options: RouterPlusUsageOptions = {
				statePath: temp.path,
				env: { [PASS_PLAN_ENV]: "pass" },
			};
			const attemptA = passAttempt({
				request_id: "req_a",
				at: "2026-12-20T00:00:00Z",
				inference_cost_usd: 10,
			});
			const attemptB = passAttempt({
				request_id: "req_b",
				at: "2026-12-21T00:00:00Z",
				inference_cost_usd: 5,
			});
			const makeFetch = (attempts: Record<string, unknown>[]) =>
				recordingFetch(url => {
					if (url.endsWith("/v1/usage")) {
						return jsonResponse({
							balance_usd: 0,
							credited_usd: 0,
							spent_usd: 0,
							recent_attempts: attempts,
						});
					}
					return jsonResponse({}, 404);
				}).fetchImpl;

			const first = await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: makeFetch([attemptA]) },
				NOW,
				options,
			);
			expect(first?.limits.find(limit => limit.id === "routerplus:pass-monthly")?.amount.used).toBe(10);
			expect(readPassState(temp.path).attempts).toHaveLength(1);

			const second = await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: makeFetch([attemptA]) },
				NOW,
				options,
			);
			expect(second?.limits.find(limit => limit.id === "routerplus:pass-monthly")?.amount.used).toBe(10);
			expect(readPassState(temp.path).attempts).toHaveLength(1);

			const third = await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: makeFetch([attemptA, attemptB]) },
				NOW,
				options,
			);
			const monthly = third?.limits.find(limit => limit.id === "routerplus:pass-monthly");
			expect(monthly?.amount.used).toBe(15);
			expect(monthly?.notes?.[0]).toContain("2 observed attempts");
			expect(readPassState(temp.path).attempts).toHaveLength(2);

			const nonPassPath = join(temp.dir, "non-pass.json");
			const nonPassFetch = recordingFetch(url => {
				if (url.endsWith("/v1/usage")) {
					return jsonResponse({ balance_usd: 5, credited_usd: 10, spent_usd: 5, recent_attempts: [] });
				}
				return jsonResponse({}, 404);
			});
			await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: nonPassFetch.fetchImpl },
				NOW,
				{ statePath: nonPassPath, env: {} },
			);
			expect(existsSync(nonPassPath)).toBe(false);
		} finally {
			temp.cleanup();
		}
	});

	test("excludes pre-period attempts from the monthly ledger and resets on rollover", async () => {
		const temp = tempStatePath();
		try {
			const options: RouterPlusUsageOptions = {
				statePath: temp.path,
				env: { [PASS_PLAN_ENV]: "pass", [PASS_RENEWAL_DAY_ENV]: "15" },
			};
			const makeFetch = (attempts: Record<string, unknown>[]) =>
				recordingFetch(url => {
					if (url.endsWith("/v1/usage")) {
						return jsonResponse({
							balance_usd: 0,
							credited_usd: 0,
							spent_usd: 0,
							recent_attempts: attempts,
						});
					}
					return jsonResponse({}, 404);
				}).fetchImpl;

			const beforePeriod = passAttempt({
				request_id: "req_before",
				at: "2026-12-10T00:00:00Z",
				inference_cost_usd: 20,
			});
			const inPeriod = passAttempt({
				request_id: "req_in",
				at: "2026-12-20T00:00:00Z",
				inference_cost_usd: 5,
			});
			const decReport = await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: makeFetch([beforePeriod, inPeriod]) },
				Date.UTC(2026, 11, 27, 12),
				options,
			);
			const decMonthly = decReport?.limits.find(limit => limit.id === "routerplus:pass-monthly");
			expect(decMonthly?.amount.used).toBe(5);
			expect(decMonthly?.notes?.[0]).toContain("1 observed attempts");
			expect(decMonthly?.window?.resetsAt).toBe(Date.UTC(2027, 0, 15));
			expect(decReport?.limits.find(limit => limit.id === "routerplus:pass-recent")?.amount.used).toBe(25);

			const janAttempt = passAttempt({
				request_id: "req_jan",
				at: "2027-01-18T00:00:00Z",
				inference_cost_usd: 7,
			});
			const janReport = await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: makeFetch([janAttempt]) },
				Date.UTC(2027, 0, 20, 12),
				options,
			);
			const janMonthly = janReport?.limits.find(limit => limit.id === "routerplus:pass-monthly");
			expect(janMonthly?.amount.used).toBe(7);
			expect(janMonthly?.window?.resetsAt).toBe(Date.UTC(2027, 1, 15));
			const janState = readPassState(temp.path);
			expect(janState.periodStart).toBe("2027-01-15");
			expect(janState.attempts.map(entry => entry.key)).toEqual([
				"req_jan|2027-01-18T00:00:00Z|dep_default|7",
			]);
		} finally {
			temp.cleanup();
		}
	});

	test("sync baseline adds only post-baseline attempts without double-counting", async () => {
		const temp = tempStatePath();
		try {
			const env = { [PASS_PLAN_ENV]: "pass", [PASS_RENEWAL_DAY_ENV]: "1" };
			const options: RouterPlusUsageOptions = { statePath: temp.path, env };
			writePassState(temp.path, {
				version: 1,
				plan: "pass",
				renewalDay: 1,
				periodStart: "2026-12-01",
				archivedUsd: 5,
				attempts: [
					{
						key: "old-sync",
						atMs: NOW - 1000,
						costUsd: 1,
						inputTokens: 1,
						outputTokens: 1,
					},
				],
			});
			const syncResult = runPassConfigCommand("sync 40", NOW, options);
			expect(syncResult.ok).toBe(true);
			expect(syncResult.state?.baselineUsd).toBe(40);
			expect(syncResult.state?.baselineAtMs).toBe(NOW);
			expect(syncResult.state?.periodStart).toBe("2026-12-01");
			expect(syncResult.state?.archivedUsd).toBeUndefined();
			expect(syncResult.state?.attempts).toEqual([]);

			const { fetchImpl } = recordingFetch(url => {
				if (url.endsWith("/v1/usage")) {
					return jsonResponse({
						balance_usd: 0,
						credited_usd: 0,
						spent_usd: 0,
						recent_attempts: [
							passAttempt({
								request_id: "req_pre_sync",
								at: "2026-12-20T00:00:00Z",
								inference_cost_usd: 10,
							}),
							passAttempt({
								request_id: "req_post_sync_1",
								at: "2026-12-27T12:00:01Z",
								inference_cost_usd: 2,
							}),
							passAttempt({
								request_id: "req_post_sync_2",
								at: "2026-12-27T12:00:02Z",
								inference_cost_usd: 3,
							}),
						],
					});
				}
				return jsonResponse({}, 404);
			});
			const report = await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: fetchImpl },
				NOW + 1000,
				options,
			);
			const monthly = report?.limits.find(limit => limit.id === "routerplus:pass-monthly");
			expect(monthly?.amount.used).toBe(45);
			expect(monthly?.amount.remaining).toBe(80);
			expect(monthly?.notes?.[0]).toContain("2 observed attempts; synced $40.00 baseline");
			expect(readPassState(temp.path).attempts.map(entry => entry.key)).toEqual([
				"req_post_sync_1|2026-12-27T12:00:01Z|dep_default|2",
				"req_post_sync_2|2026-12-27T12:00:02Z|dep_default|3",
			]);
		} finally {
			temp.cleanup();
		}
	});

	test("uses a saved state-file plan without env overrides", async () => {
		const temp = tempStatePath();
		try {
			const options: RouterPlusUsageOptions = { statePath: temp.path, env: {} };
			const planResult = runPassConfigCommand("plan plus 15", NOW, options);
			expect(planResult.ok).toBe(true);

			const { fetchImpl } = recordingFetch(url => {
				if (url.endsWith("/v1/usage")) {
					return jsonResponse({
						balance_usd: 0,
						credited_usd: 0,
						spent_usd: 0,
						recent_attempts: [
							passAttempt({
								request_id: "req_saved_plan",
								at: "2026-12-20T00:00:00Z",
								inference_cost_usd: 10,
							}),
						],
					});
				}
				return jsonResponse({}, 404);
			});
			const report = await fetchRouterPlusUsage(usageParams(), { fetch: fetchImpl }, NOW, options);
			const monthly = report?.limits.find(limit => limit.id === "routerplus:pass-monthly");
			expect(monthly?.label).toBe("RouterPlus Pass Plus (est.)");
			expect(monthly?.amount).toEqual({
				unit: "usd",
				used: 10,
				limit: 260,
				remaining: 250,
				usedFraction: 10 / 260,
				remainingFraction: 1 - 10 / 260,
			});
			expect(monthly?.window?.resetsAt).toBe(Date.UTC(2027, 0, 15));
			expect(report?.metadata).toEqual({ subscriptionPlan: "RouterPlus Pass Plus" });
		} finally {
			temp.cleanup();
		}
	});

	test("degrades on corrupt or unwritable state files without throwing", async () => {
		const temp = tempStatePath();
		try {
			writeFileSync(temp.path, "{corrupt", "utf8");
			const { fetchImpl } = recordingFetch(url => {
				if (url.endsWith("/v1/usage")) {
					return jsonResponse({
						balance_usd: 0,
						credited_usd: 0,
						spent_usd: 0,
						recent_attempts: [passAttempt({ request_id: "req_corrupt", inference_cost_usd: 4 })],
					});
				}
				return jsonResponse({}, 404);
			});
			const report = await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: fetchImpl },
				NOW,
				{ statePath: temp.path, env: { [PASS_PLAN_ENV]: "pass" } },
			);
			expect(report?.limits.find(limit => limit.id === "routerplus:pass-monthly")?.amount.used).toBe(4);
			expect(readPassState(temp.path).attempts).toHaveLength(1);

			const blocker = join(temp.dir, "blocker");
			writeFileSync(blocker, "file", "utf8");
			const unwritableReport = await fetchRouterPlusUsage(
				usageParams(),
				{ fetch: fetchImpl },
				NOW,
				{ statePath: join(blocker, "state.json"), env: { [PASS_PLAN_ENV]: "pass" } },
			);
			expect(
				unwritableReport?.limits.find(limit => limit.id === "routerplus:pass-monthly")?.amount.used,
			).toBe(4);
		} finally {
			temp.cleanup();
		}
	});
});

describe("runPassConfigCommand", () => {
	test("applies plan, renewal, sync, status, and clear subcommands", () => {
		const temp = tempStatePath();
		try {
			const options: RouterPlusUsageOptions = { statePath: temp.path, env: {} };

			const planResult = runPassConfigCommand("plan pass 15", NOW, options);
			expect(planResult.ok).toBe(true);
			expect(planResult.state).toMatchObject({
				version: 1,
				plan: "pass",
				renewalDay: 15,
				periodStart: "2026-12-15",
				attempts: [],
			});
			expect(planResult.message).toContain("RouterPlus Pass");
			expect(planResult.message).toContain("$125.00");
			expect(planResult.message).toContain("renewal day 15 UTC");

			const plusResult = runPassConfigCommand("plan plus", NOW, options);
			expect(plusResult.ok).toBe(true);
			expect(plusResult.state?.plan).toBe("plus");
			expect(plusResult.state?.renewalDay).toBe(15);
			expect(plusResult.message).toContain("RouterPlus Pass Plus");
			expect(plusResult.message).toContain("$260.00");

			const maxResult = runPassConfigCommand("plan max 31", NOW, options);
			expect(maxResult.ok).toBe(true);
			expect(maxResult.state?.plan).toBe("max");
			expect(maxResult.state?.renewalDay).toBe(31);
			expect(maxResult.message).toContain("$1500.00");

			const renewalResult = runPassConfigCommand("renewal 10", NOW, options);
			expect(renewalResult.ok).toBe(true);
			expect(renewalResult.state?.renewalDay).toBe(10);
			expect(renewalResult.state?.periodStart).toBe("2026-12-10");
			expect(renewalResult.message).toContain("Renewal day set to 10 (UTC)");

			const syncResult = runPassConfigCommand("sync 12.5", NOW, options);
			expect(syncResult.ok).toBe(true);
			expect(syncResult.state?.baselineUsd).toBe(12.5);
			expect(syncResult.state?.baselineAtMs).toBe(NOW);
			expect(syncResult.message).toContain("Console baseline set to $12.50");

			const statusResult = runPassConfigCommand("status", NOW, options);
			expect(statusResult.ok).toBe(true);
			expect(statusResult.message).toContain(
				"Plan: RouterPlus Pass Max ($50.00/mo, $1500.00 allowance)",
			);
			expect(statusResult.message).toContain("Renewal day: 10 (UTC)");
			expect(statusResult.message).toContain("Cycle: 2026-12-10 → 2027-01-10 UTC");
			expect(statusResult.message).toContain("Tracked: $12.50 / $1500.00");
			expect(statusResult.message).toContain("Console baseline: $12.50");
			expect(statusResult.message).toContain(`State file: ${temp.path}`);
			expect(statusResult.message).toContain(CONSOLE_BILLING_URL);

			const showResult = runPassConfigCommand("show", NOW, options);
			expect(showResult.ok).toBe(true);
			expect(showResult.message).toBe(statusResult.message);

			const allowanceResult = runPassConfigCommand("allowance 370.52", NOW, options);
			expect(allowanceResult.ok).toBe(true);
			expect(allowanceResult.state?.allowanceUsd).toBe(370.52);
			expect(allowanceResult.message).toContain("Current cycle allowance set to $370.52");
			expect(allowanceResult.message).toContain("plan base $1500.00");

			const statusWithAllowance = runPassConfigCommand("status", NOW, options);
			expect(statusWithAllowance.ok).toBe(true);
			expect(statusWithAllowance.message).toContain(
				"Allowance override: $370.52 for this cycle",
			);
			expect(statusWithAllowance.message).toContain("Tracked: $12.50 / $370.52 ($358.02 left");

			const clearAllowance = runPassConfigCommand("allowance clear", NOW, options);
			expect(clearAllowance.ok).toBe(true);
			expect(clearAllowance.state?.allowanceUsd).toBeUndefined();
			expect(clearAllowance.message).toContain("Allowance override cleared");

			const statusAfterClear = runPassConfigCommand("status", NOW, options);
			expect(statusAfterClear.ok).toBe(true);
			expect(statusAfterClear.message).toContain("Tracked: $12.50 / $1500.00");

			const clearResult = runPassConfigCommand("clear", NOW, options);
			expect(clearResult.ok).toBe(true);
			expect(clearResult.state).toEqual({ version: 1, attempts: [] });
			expect(readPassState(temp.path)).toEqual({ version: 1, attempts: [] });
			expect(clearResult.message).toContain("cleared");

			const resetResult = runPassConfigCommand("reset", NOW, options);
			expect(resetResult.ok).toBe(true);
		} finally {
			temp.cleanup();
		}
	});

	test("preserves same-period attempts and clears them when renewal changes the period", () => {
		const temp = tempStatePath();
		try {
			const options: RouterPlusUsageOptions = { statePath: temp.path, env: {} };
			runPassConfigCommand("plan pass 15", NOW, options);
			const stateWithAttempt = readPassState(temp.path);
			stateWithAttempt.attempts.push({
				key: "kept",
				atMs: Date.UTC(2026, 11, 20),
				costUsd: 3,
				inputTokens: 10,
				outputTokens: 5,
			});
			writePassState(temp.path, stateWithAttempt);

			const samePeriod = runPassConfigCommand("plan plus", NOW, options);
			expect(samePeriod.ok).toBe(true);
			expect(samePeriod.state?.attempts.map(entry => entry.key)).toEqual(["kept"]);

			const changedPeriod = runPassConfigCommand("renewal 20", NOW, options);
			expect(changedPeriod.ok).toBe(true);
			expect(changedPeriod.state?.periodStart).toBe("2026-12-20");
			expect(changedPeriod.state?.attempts).toEqual([]);
		} finally {
			temp.cleanup();
		}
	});

	test("reports env overrides and rejects invalid subcommands without mutating state", () => {
		const temp = tempStatePath();
		try {
			const env = { [PASS_PLAN_ENV]: "plus", [PASS_RENEWAL_DAY_ENV]: "20" };
			const options: RouterPlusUsageOptions = { statePath: temp.path, env };
			const status = runPassConfigCommand("status", NOW, options);
			expect(status.ok).toBe(true);
			expect(status.message).toContain(
				"Plan: RouterPlus Pass Plus ($10.00/mo, $260.00 allowance)",
			);
			expect(status.message).toContain(
				"Env overrides: ROUTERPLUS_PASS_PLAN=plus, ROUTERPLUS_PASS_RENEWAL_DAY=20",
			);
			expect(status.message).toContain("Renewal day: 20 (UTC)");

			const planWithOverride = runPassConfigCommand("plan pass", NOW, options);
			expect(planWithOverride.ok).toBe(true);
			expect(planWithOverride.message).toContain(
				"Note: ROUTERPLUS_PASS_PLAN=plus currently overrides the saved plan.",
			);

			const before = readFileSync(temp.path, "utf8");
			for (const invalid of [
				"",
				"bogus",
				"plan",
				"plan pro",
				"plan pass 0",
				"plan pass 32",
				"renewal 0",
				"renewal abc",
				"sync -1",
				"sync abc",
				"allowance",
				"allowance 0",
				"allowance abc",
				"allowance 10 extra",
				"clear extra",
				"status extra",
			]) {
				const result = runPassConfigCommand(invalid, NOW, options);
				expect(result.ok).toBe(false);
				expect(result.message).toContain("Usage: /routerplus-pass");
			}
			expect(readFileSync(temp.path, "utf8")).toBe(before);
		} finally {
			temp.cleanup();
		}
	});
});

describe("routerplus-pass command handler", () => {
	function commandContext(options: { select?: string; inputs?: (string | undefined)[] }) {
		const notifications: { message: string; level?: string }[] = [];
		const selectCalls: { title: string; options: string[] }[] = [];
		const inputCalls: { title: string; placeholder?: string }[] = [];
		let inputIndex = 0;
		const ctx = {
			ui: {
				async select(title: string, choices: string[]) {
					selectCalls.push({ title, options: choices });
					return options.select;
				},
				async input(title: string, placeholder?: string) {
					inputCalls.push({ title, placeholder });
					const value = options.inputs?.[inputIndex];
					inputIndex += 1;
					return value;
				},
				notify(message: string, level?: string) {
					notifications.push({ message, level });
				},
			},
		};
		return { ctx, notifications, selectCalls, inputCalls };
	}

	async function withPassEnv<T>(
		env: Record<string, string | undefined>,
		fn: () => Promise<T>,
	): Promise<T> {
		const keys = [PASS_PLAN_ENV, PASS_RENEWAL_DAY_ENV, PASS_STATE_PATH_ENV];
		const saved: Record<string, string | undefined> = {};
		for (const key of keys) {
			saved[key] = process.env[key];
			const value = env[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			return await fn();
		} finally {
			for (const key of keys) {
				const value = saved[key];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}

	test("handles direct args and surfaces errors", async () => {
		const temp = tempStatePath();
		try {
			const { commands } = loadExtension();
			const command = commands.get("routerplus-pass");
			expect(command).toBeDefined();

			await withPassEnv({ [PASS_STATE_PATH_ENV]: temp.path }, async () => {
				const planCtx = commandContext({});
				await command!.handler("plan pass 15", planCtx.ctx);
				expect(planCtx.notifications[0]?.level).toBe("info");
				expect(planCtx.notifications[0]?.message).toContain("Pass plan set to RouterPlus Pass");
				expect(planCtx.notifications[1]).toEqual({
					message:
						"Press r in /usage (or run omp usage invalidate --provider routerplus) to refresh immediately.",
					level: "info",
				});
				expect(readPassState(temp.path)).toMatchObject({ plan: "pass", renewalDay: 15 });

				const statusCtx = commandContext({});
				await command!.handler("status", statusCtx.ctx);
				expect(statusCtx.notifications).toHaveLength(1);
				expect(statusCtx.notifications[0]?.message).toContain("Plan: RouterPlus Pass");
				expect(statusCtx.notifications[0]?.level).toBe("info");

				const errorCtx = commandContext({});
				await command!.handler("bogus", errorCtx.ctx);
				expect(errorCtx.notifications).toHaveLength(1);
				expect(errorCtx.notifications[0]?.level).toBe("error");
				expect(errorCtx.notifications[0]?.message).toContain("Usage: /routerplus-pass");
			});
		} finally {
			temp.cleanup();
		}
	});

	test("runs interactive plan selection with renewal day and baseline sync", async () => {
		const temp = tempStatePath();
		try {
			const { commands } = loadExtension();
			const command = commands.get("routerplus-pass")!;
			await withPassEnv({ [PASS_STATE_PATH_ENV]: temp.path }, async () => {
				const flow = commandContext({
					select: "RouterPlus Pass Plus ($10/mo · $260 allowance)",
					inputs: ["15", "40"],
				});
				await command.handler("", flow.ctx);
				expect(flow.selectCalls[0]?.title).toContain("RouterPlus Pass Usage Tracking");
				expect(flow.selectCalls[0]?.title).toContain("Plan: not configured");
				expect(flow.selectCalls[0]?.title).toContain("Tracked: $0.00");
				expect(flow.selectCalls[0]?.options).toEqual([
					"RouterPlus Pass ($5/mo · $125 allowance)",
					"RouterPlus Pass Plus ($10/mo · $260 allowance)",
					"RouterPlus Pass Max ($50/mo · $1,500 allowance)",
					"Sync Console usage baseline ($ used)",
					"Set current cycle allowance override ($ total)",
					"Show current Pass tracking status",
					"Clear Pass plan configuration",
				]);
				expect(flow.inputCalls).toEqual([
					{ title: "Monthly renewal day of month (1-31, UTC)", placeholder: "1" },
					{ title: "Optional Console usage so far in USD (leave blank to skip)", placeholder: "0.00" },
				]);
				const state = readPassState(temp.path);
				expect(state.plan).toBe("plus");
				expect(state.renewalDay).toBe(15);
				expect(state.baselineUsd).toBe(40);
				expect(typeof state.baselineAtMs).toBe("number");
				expect(flow.notifications).toHaveLength(1);
				expect(flow.notifications[0]?.level).toBe("info");
				expect(flow.notifications[0]?.message).toContain("Pass plan set to RouterPlus Pass Plus");
				expect(flow.notifications[0]?.message).toContain("Console baseline set to $40.00");
				expect(flow.notifications[0]?.message).toContain("Press r in /usage");
			});
		} finally {
			temp.cleanup();
		}
	});

	test("handles blank renewal/baseline, invalid renewal, and cancel paths", async () => {
		const temp = tempStatePath();
		try {
			const { commands } = loadExtension();
			const command = commands.get("routerplus-pass")!;
			await withPassEnv({ [PASS_STATE_PATH_ENV]: temp.path }, async () => {
				const blank = commandContext({
					select: "RouterPlus Pass ($5/mo · $125 allowance)",
					inputs: ["", ""],
				});
				await command.handler("", blank.ctx);
				const state = readPassState(temp.path);
				expect(state.plan).toBe("pass");
				expect(state.renewalDay).toBeUndefined();
				expect(state.baselineUsd).toBeUndefined();
				expect(blank.notifications[0]?.message).toContain("Pass plan set to RouterPlus Pass");

				const invalid = commandContext({
					select: "RouterPlus Pass Max ($50/mo · $1,500 allowance)",
					inputs: ["99"],
				});
				await command.handler("", invalid.ctx);
				expect(invalid.notifications).toEqual([
					{ message: "Invalid renewal day: enter an integer from 1 to 31.", level: "error" },
				]);
				expect(readPassState(temp.path).plan).toBe("pass");

				const cancelSelect = commandContext({ select: undefined });
				await command.handler("", cancelSelect.ctx);
				expect(cancelSelect.notifications).toEqual([]);

				const cancelInput = commandContext({
					select: "RouterPlus Pass ($5/mo · $125 allowance)",
					inputs: [undefined],
				});
				await command.handler("", cancelInput.ctx);
				expect(cancelInput.notifications).toEqual([]);
			});
		} finally {
			temp.cleanup();
		}
	});

	test("handles interactive allowance override set and clear", async () => {
		const temp = tempStatePath();
		try {
			const { commands } = loadExtension();
			const command = commands.get("routerplus-pass")!;
			await withPassEnv({ [PASS_STATE_PATH_ENV]: temp.path }, async () => {
				const set = commandContext({
					select: "Set current cycle allowance override ($ total)",
					inputs: ["370.52"],
				});
				await command.handler("", set.ctx);
				expect(readPassState(temp.path).allowanceUsd).toBe(370.52);
				expect(set.notifications[0]?.message).toContain("Current cycle allowance set to $370.52");
				expect(set.notifications[0]?.message).toContain("Press r in /usage");

				const clear = commandContext({
					select: "Set current cycle allowance override ($ total)",
					inputs: [""],
				});
				await command.handler("", clear.ctx);
				expect(readPassState(temp.path).allowanceUsd).toBeUndefined();
				expect(clear.notifications[0]?.message).toContain("Allowance override cleared");
				expect(clear.notifications[0]?.message).toContain("Press r in /usage");

				const invalid = commandContext({
					select: "Set current cycle allowance override ($ total)",
					inputs: ["abc"],
				});
				await command.handler("", invalid.ctx);
				expect(invalid.notifications[0]?.level).toBe("error");
				expect(invalid.notifications[0]?.message).toContain("Usage: /routerplus-pass");
			});
		} finally {
			temp.cleanup();
		}
	});

	test("handles sync, status, and clear interactive selections", async () => {
		const temp = tempStatePath();
		try {
			const { commands } = loadExtension();
			const command = commands.get("routerplus-pass")!;
			await withPassEnv({ [PASS_STATE_PATH_ENV]: temp.path }, async () => {
				const sync = commandContext({
					select: "Sync Console usage baseline ($ used)",
					inputs: ["25.5"],
				});
				await command.handler("", sync.ctx);
				expect(readPassState(temp.path).baselineUsd).toBe(25.5);
				expect(sync.notifications[0]?.message).toContain("Console baseline set to $25.50");
				expect(sync.notifications[0]?.message).toContain("Press r in /usage");

				const status = commandContext({ select: "Show current Pass tracking status" });
				await command.handler("", status.ctx);
				expect(status.notifications).toHaveLength(1);
				expect(status.notifications[0]?.message).toContain("Console baseline: $25.50");

				const clear = commandContext({ select: "Clear Pass plan configuration" });
				await command.handler("", clear.ctx);
				expect(readPassState(temp.path)).toEqual({ version: 1, attempts: [] });
				expect(clear.notifications[0]?.message).toContain("cleared");
				expect(clear.notifications[0]?.message).toContain("Press r in /usage");
			});
		} finally {
			temp.cleanup();
		}
	});
});
