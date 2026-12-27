import { describe, expect, it } from "bun:test";
import routerplus from "./index";
import {
	BASE_URL,
	buildDeepSeekPassModel,
	CONSOLE_KEYS_URL,
	DEEPSEEK_PASS_FALLBACK_MODEL,
	DEEPSEEK_PASS_MODEL_ID,
	fetchRouterPlusModels,
	fetchRouterPlusUsage,
	nextUtcResetMs,
	PROVIDER_ID,
	PROVIDER_NAME,
	PUBLIC_MODELS_URL,
	routerplusUsageProvider,
	validateApiKey,
} from "./routerplus";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

describe("buildDeepSeekPassModel", () => {
	it("merges descriptor modalities and catalog metadata in USD/1M without micro division", () => {
		const model = buildDeepSeekPassModel(
			{
				id: DEEPSEEK_PASS_MODEL_ID,
				architecture: { input_modalities: ["text", "image", "audio"] },
			},
			{
				id: DEEPSEEK_PASS_MODEL_ID,
				display_name: "DeepSeek V4.1 Flash Live",
				context_length: 1_040_000,
				max_output_tokens: 943_718,
				pricing_usd_per_million: {
					prompt: "0.14",
					completion: "0.22",
					cached_prompt: "0.006",
					cache_write: "0.01",
				},
			},
		);

		expect(model.id).toBe(DEEPSEEK_PASS_MODEL_ID);
		expect(model.name).toBe("DeepSeek V4.1 Flash Live");
		expect(model.contextWindow).toBe(1_040_000);
		expect(model.maxTokens).toBe(943_718);
		expect(model.input).toEqual(["text", "image"]);
		expect(model.cost).toEqual({
			input: 0.14,
			output: 0.22,
			cacheRead: 0.006,
			cacheWrite: 0.01,
		});
		expect(model.reasoning).toBe(true);
		expect(model.supportsTools).toBe(true);
		expect(model.omitMaxOutputTokens).toBe(true);
		expect(model.thinking).toEqual({
			mode: "effort",
			efforts: ["low", "high", "max"],
			defaultLevel: "high",
		});
	});

	it("handles text-only descriptor routes", () => {
		const model = buildDeepSeekPassModel(
			{ id: DEEPSEEK_PASS_MODEL_ID, architecture: { input_modalities: ["text"] } },
			undefined,
		);
		expect(model.input).toEqual(["text"]);
		expect(model.contextWindow).toBe(DEEPSEEK_PASS_FALLBACK_MODEL.contextWindow);
		expect(model.maxTokens).toBe(DEEPSEEK_PASS_FALLBACK_MODEL.maxTokens);
	});

	it("defaults input modalities to text+image when descriptor is absent or omits architecture", () => {
		expect(buildDeepSeekPassModel(undefined, undefined).input).toEqual(["text", "image"]);
		expect(buildDeepSeekPassModel({ id: DEEPSEEK_PASS_MODEL_ID }, undefined).input).toEqual([
			"text",
			"image",
		]);
	});
});

describe("fetchRouterPlusModels", () => {
	it("queries both endpoints when authenticated and filters strictly to DeepSeek Pass", async () => {
		const calls: { url: string; auth: string | null }[] = [];
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const headers = new Headers(init?.headers);
			calls.push({ url, auth: headers.get("Authorization") });

			if (url === PUBLIC_MODELS_URL) {
				return jsonResponse({
					models: [
						{ id: "anthropic/claude-opus-4-6", display_name: "Claude Opus", context_length: 200_000 },
						{ id: "rp-sonnet", display_name: "Cursor Alias", context_length: 200_000 },
						{ id: "flux/image-gen", output_modalities: ["image"] },
						{
							id: DEEPSEEK_PASS_MODEL_ID,
							display_name: "DeepSeek V4.1 Flash 1214",
							context_length: 1_040_000,
							max_output_tokens: 943_718,
							pricing_usd_per_million: { prompt: "0.14", completion: "0.22", cached_prompt: "0.006" },
						},
					],
				});
			}
			if (url === `${BASE_URL}/models?output_modalities=text`) {
				return jsonResponse({
					data: [
						{ id: "anthropic/claude-opus-4-6", architecture: { input_modalities: ["text", "image"] } },
						{ id: DEEPSEEK_PASS_MODEL_ID, architecture: { input_modalities: ["text"] } },
					],
				});
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		const models = await fetchRouterPlusModels("tm_vk_test123", mockFetch);
		expect(models).toHaveLength(1);
		expect(models[0].id).toBe(DEEPSEEK_PASS_MODEL_ID);
		expect(models[0].input).toEqual(["text"]);
		expect(models[0].maxTokens).toBe(943_718);

		expect(calls.map(c => c.url).sort()).toEqual(
			[PUBLIC_MODELS_URL, `${BASE_URL}/models?output_modalities=text`].sort(),
		);
		const authCall = calls.find(c => c.url.startsWith(BASE_URL));
		expect(authCall?.auth).toBe("Bearer tm_vk_test123");
	});

	it("queries only /api/models.json when unauthenticated", async () => {
		const urls: string[] = [];
		const mockFetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			urls.push(url);
			return jsonResponse({
				models: [{ id: DEEPSEEK_PASS_MODEL_ID, display_name: "DeepSeek V4.1 Flash 1214" }],
			});
		}) as typeof fetch;

		const models = await fetchRouterPlusModels(undefined, mockFetch);
		expect(models).toHaveLength(1);
		expect(urls).toEqual([PUBLIC_MODELS_URL]);
	});

	it("succeeds on partial failure when /api/models.json fails but /v1/models has Pass model", async () => {
		const mockFetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url === PUBLIC_MODELS_URL) return new Response("boom", { status: 503 });
			return jsonResponse({
				data: [{ id: DEEPSEEK_PASS_MODEL_ID, architecture: { input_modalities: ["text", "image"] } }],
			});
		}) as typeof fetch;

		const models = await fetchRouterPlusModels("tm_vk_ok", mockFetch);
		expect(models).toHaveLength(1);
		expect(models[0].id).toBe(DEEPSEEK_PASS_MODEL_ID);
		expect(models[0].contextWindow).toBe(DEEPSEEK_PASS_FALLBACK_MODEL.contextWindow);
	});

	it("succeeds on partial failure when /v1/models fails but /api/models.json has Pass model", async () => {
		const mockFetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.startsWith(BASE_URL)) return new Response("rate limited", { status: 429 });
			return jsonResponse({
				models: [{ id: DEEPSEEK_PASS_MODEL_ID, context_length: 1_040_000 }],
			});
		}) as typeof fetch;

		const models = await fetchRouterPlusModels("tm_vk_ok", mockFetch);
		expect(models).toHaveLength(1);
		expect(models[0].input).toEqual(["text", "image"]);
	});

	it("rejects on total failure so omp retains cache/fallback", async () => {
		const mockFetch = (async () => new Response("down", { status: 502 })) as typeof fetch;
		await expect(fetchRouterPlusModels("tm_vk_ok", mockFetch)).rejects.toThrow(
			"RouterPlus model catalogs are unreachable",
		);
	});

	it("rejects when neither catalog contains the DeepSeek Pass model", async () => {
		const mockFetch = (async () => jsonResponse({ models: [{ id: "anthropic/claude-opus-4-6" }] })) as typeof fetch;
		await expect(fetchRouterPlusModels(undefined, mockFetch)).rejects.toThrow(DEEPSEEK_PASS_MODEL_ID);
	});
});

describe("validateApiKey", () => {
	it("resolves on HTTP 200", async () => {
		let seenAuth: string | null = null;
		let seenUrl = "";
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			seenUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			seenAuth = new Headers(init?.headers).get("Authorization");
			return jsonResponse({ data: [] }, 200);
		}) as typeof fetch;

		await expect(validateApiKey("tm_vk_valid", mockFetch)).resolves.toBeUndefined();
		expect(seenUrl).toBe(`${BASE_URL}/models?output_modalities=text`);
		expect(seenAuth).toBe("Bearer tm_vk_valid");
	});

	it("surfaces error.message on HTTP 401", async () => {
		const mockFetch = (async () =>
			jsonResponse({ error: { code: "auth", message: "missing or invalid API key" } }, 401)) as typeof fetch;
		await expect(validateApiKey("tm_vk_bad", mockFetch)).rejects.toThrow("missing or invalid API key");
	});

	it("surfaces regional URL error message on HTTP 403 wrong_region", async () => {
		const msg = "This organization is hosted in India. Use https://api-in.routerplus.com/v1";
		const mockFetch = (async () =>
			jsonResponse({ error: { code: "wrong_region", message: msg } }, 403)) as typeof fetch;
		await expect(validateApiKey("tm_vk_in", mockFetch)).rejects.toThrow(msg);
	});

	it("falls back to HTTP status on non-JSON error", async () => {
		const mockFetch = (async () => new Response("Bad Gateway", { status: 502 })) as typeof fetch;
		await expect(validateApiKey("tm_vk_any", mockFetch)).rejects.toThrow("RouterPlus rejected this key (HTTP 502)");
	});
});

describe("nextUtcResetMs", () => {
	const wednesday = Date.UTC(2026, 11, 23, 15, 30, 0); // Wed 2026-12-23T15:30:00Z
	const monday = Date.UTC(2026, 11, 21, 0, 1, 0); // Mon 2026-12-21T00:01:00Z
	const sunday = Date.UTC(2026, 11, 27, 23, 59, 0); // Sun 2026-12-27T23:59:00Z

	it("computes daily, weekly, and monthly UTC boundaries", () => {
		expect(nextUtcResetMs("daily", wednesday)).toBe(Date.UTC(2026, 11, 24, 0, 0, 0));
		expect(nextUtcResetMs("weekly", wednesday)).toBe(Date.UTC(2026, 11, 28, 0, 0, 0));
		expect(nextUtcResetMs("weekly", monday)).toBe(Date.UTC(2026, 11, 28, 0, 0, 0));
		expect(nextUtcResetMs("weekly", sunday)).toBe(Date.UTC(2026, 11, 28, 0, 0, 0));
		expect(nextUtcResetMs("monthly", wednesday)).toBe(Date.UTC(2027, 0, 1, 0, 0, 0));
	});

	it("returns undefined for unknown or missing reset cadences", () => {
		expect(nextUtcResetMs(undefined, wednesday)).toBeUndefined();
		expect(nextUtcResetMs("", wednesday)).toBeUndefined();
		expect(nextUtcResetMs("never", wednesday)).toBeUndefined();
	});
});

describe("fetchRouterPlusUsage", () => {
	const now = Date.UTC(2026, 11, 27, 12, 0, 0);

	it("reports /v1/key spend limits, cadence window, and rate_limit note", async () => {
		const mockFetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/v1/key")) {
				return jsonResponse({
					data: {
						label: "laptop",
						limit: 25,
						usage: 10,
						usage_in_period: 5,
						limit_remaining: 20,
						limit_reset: "monthly",
						rate_limit: { requests: 120, interval: "1m" },
					},
				});
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		const report = await fetchRouterPlusUsage(
			{ provider: PROVIDER_ID, credential: { type: "api_key", apiKey: "tm_vk_1" } },
			{ fetch: mockFetch },
			now,
		);

		expect(report).not.toBeNull();
		expect(report?.limits).toHaveLength(1);
		expect(report?.limits[0]).toMatchObject({
			id: "routerplus:key-spend",
			label: "Key Spend (laptop)",
			status: "ok",
			window: {
				id: "monthly",
				label: "Monthly",
				resetsAt: Date.UTC(2027, 0, 1, 0, 0, 0),
			},
			amount: {
				used: 5,
				limit: 25,
				remaining: 20,
				usedFraction: 0.2,
				remainingFraction: 0.8,
				unit: "usd",
			},
		});
		expect(report?.notes).toEqual(["Key rate limit: 120 req/1m"]);
	});

	it("marks exhausted key spend limit and handles lifetime window", async () => {
		const mockFetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/v1/key")) {
				return jsonResponse({
					data: {
						limit: 10,
						usage_in_period: 10,
						limit_remaining: 0,
						limit_reset: null,
					},
				});
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		const report = await fetchRouterPlusUsage(
			{ provider: PROVIDER_ID, credential: { type: "api_key", apiKey: "tm_vk_1" } },
			{ fetch: mockFetch },
			now,
		);

		expect(report?.limits[0]).toMatchObject({
			id: "routerplus:key-spend",
			label: "Key Spend",
			status: "exhausted",
			window: { id: "lifetime", label: "Lifetime" },
		});
	});

	it("reports /v1/usage prepaid credits at $0 remaining as warning, never exhausted", async () => {
		const mockFetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/v1/key")) return new Response("not found", { status: 404 });
			return jsonResponse({
				credited_usd: 10,
				spent_usd: 10,
				balance_usd: 0,
			});
		}) as typeof fetch;

		const report = await fetchRouterPlusUsage(
			{ provider: PROVIDER_ID, credential: { type: "api_key", apiKey: "tm_vk_1" } },
			{ fetch: mockFetch },
			now,
		);

		expect(report).not.toBeNull();
		expect(report?.limits).toHaveLength(1);
		expect(report?.limits[0]).toMatchObject({
			id: "routerplus:credits",
			label: "RouterPlus Credits",
			scope: { provider: PROVIDER_ID, shared: true },
			status: "warning",
			amount: {
				used: 10,
				limit: 10,
				remaining: 0,
				usedFraction: 1,
				remainingFraction: 0,
				unit: "usd",
			},
		});
		expect(report?.notes?.[0]).toContain("DeepSeek Pass");
	});

	it("reports $0 Pass-only balance with status ok and never exhausted", async () => {
		const mockFetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/v1/key")) return new Response("not found", { status: 404 });
			return jsonResponse({
				credited_usd: 0,
				spent_usd: 0,
				balance_usd: 0,
			});
		}) as typeof fetch;

		const report = await fetchRouterPlusUsage(
			{ provider: PROVIDER_ID, credential: { type: "api_key", apiKey: "tm_vk_pass" } },
			{ fetch: mockFetch },
			now,
		);

		expect(report?.limits).toHaveLength(1);
		expect(report?.limits[0]).toMatchObject({
			id: "routerplus:balance",
			label: "RouterPlus Balance",
			status: "ok",
			amount: { used: 0, remaining: 0, unit: "usd" },
		});
		expect(report?.limits[0].notes?.[0]).toContain("DeepSeek Pass");
	});

	it("respects regional baseUrl override and returns null when both endpoints fail or credential is missing", async () => {
		const seenUrls: string[] = [];
		const failingFetch = (async (input: string | URL | Request) => {
			seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
			return new Response("error", { status: 404 });
		}) as typeof fetch;

		const nullReport = await fetchRouterPlusUsage(
			{
				provider: PROVIDER_ID,
				baseUrl: "https://api-in.routerplus.com/v1/",
				credential: { type: "api_key", apiKey: "tm_vk_in" },
			},
			{ fetch: failingFetch },
			now,
		);
		expect(nullReport).toBeNull();
		expect(seenUrls.sort()).toEqual([
			"https://api-in.routerplus.com/v1/key",
			"https://api-in.routerplus.com/v1/usage",
		]);

		expect(
			await fetchRouterPlusUsage(
				{ provider: PROVIDER_ID, credential: { type: "api_key" } },
				{ fetch: failingFetch },
				now,
			),
		).toBeNull();

		expect(
			routerplusUsageProvider.supports?.({
				provider: PROVIDER_ID,
				credential: { type: "api_key", apiKey: "tm_vk_1" },
			}),
		).toBe(true);
		expect(
			routerplusUsageProvider.supports?.({
				provider: "other",
				credential: { type: "api_key", apiKey: "tm_vk_1" },
			}),
		).toBe(false);
	});
});

describe("index.ts omp extension entrypoint", () => {
	it("registers routerplus provider and handles oauth.login flows", async () => {
		let registeredId = "";
		let registeredConfig: Record<string, any> | undefined;

		const stubPi = {
			registerProvider(id: string, config: Record<string, any>) {
				registeredId = id;
				registeredConfig = config;
			},
		};

		routerplus(stubPi as never);

		expect(registeredId).toBe(PROVIDER_ID);
		expect(registeredConfig?.baseUrl).toBe(BASE_URL);
		expect(registeredConfig?.api).toBe("openai-completions");
		expect(registeredConfig?.apiKey).toBe("TM_API_KEY");
		expect(registeredConfig?.compat).toEqual({
			supportsReasoningEffort: true,
			thinkingFormat: "openai",
			reasoningContentField: "reasoning_content",
			supportsStore: false,
		});
		expect(registeredConfig?.oauth?.name).toBe(PROVIDER_NAME);
		expect(registeredConfig?.usage).toBe(routerplusUsageProvider);
		expect(registeredConfig?.models).toHaveLength(1);
		expect(registeredConfig?.models[0].id).toBe(DEEPSEEK_PASS_MODEL_ID);
		expect(registeredConfig?.models[0].omitMaxOutputTokens).toBe(true);

		// Empty key cancels without calling fetch
		let fetchCalled = false;
		const emptyResult = await registeredConfig!.oauth.login({
			onAuth() {},
			async onPrompt() {
				return "   ";
			},
			fetch: (async () => {
				fetchCalled = true;
				return jsonResponse({});
			}) as typeof fetch,
		});
		expect(emptyResult).toBe("");
		expect(fetchCalled).toBe(false);

		// Valid key opens Console URL, prompts, validates, and returns trimmed key
		let authPayload: { url: string; instructions: string } | undefined;
		let promptPayload: { message: string; placeholder?: string; secret?: boolean } | undefined;
		const validResult = await registeredConfig!.oauth.login({
			onAuth(info: { url: string; instructions: string }) {
				authPayload = info;
			},
			async onPrompt(opts: { message: string; placeholder?: string; secret?: boolean }) {
				promptPayload = opts;
				return "  tm_vk_good_key  ";
			},
			fetch: (async () => jsonResponse({ data: [] }, 200)) as typeof fetch,
		});
		expect(authPayload?.url).toBe(CONSOLE_KEYS_URL);
		expect(promptPayload?.secret).toBe(true);
		expect(promptPayload?.placeholder).toBe("tm_vk_...");
		expect(validResult).toBe("tm_vk_good_key");

		// Invalid key throws RouterPlus error message
		await expect(
			registeredConfig!.oauth.login({
				onAuth() {},
				async onPrompt() {
					return "tm_vk_invalid";
				},
				fetch: (async () =>
					jsonResponse({ error: { message: "invalid API key" } }, 401)) as typeof fetch,
			}),
		).rejects.toThrow("invalid API key");
	});
});
