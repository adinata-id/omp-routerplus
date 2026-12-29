import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	BASE_URL,
	CONSOLE_KEYS_URL,
	FALLBACK_API_KEY_ENV,
	FALLBACK_MODELS,
	fetchRouterPlusModels,
	PROVIDER_ID,
	PROVIDER_NAME,
	RouterPlusAuthError,
	routerplusUsageProvider,
	type RouterPlusModel,
	type RouterPlusUsageFetchContext,
	type RouterPlusUsageFetchParams,
	validateApiKey,
} from "./routerplus";

/**
 * Host `Effort` is a const enum, so equal wire strings are not structurally
 * assignable.
 */
function asHostModel(model: RouterPlusModel) {
	return {
		...model,
		thinking: {
			mode: "effort" as const,
			efforts: model.thinking.efforts.map(effort => effort as never),
			defaultLevel: model.thinking.defaultLevel as never,
		},
	};
}

type HostHttpErrorCtor = new (message: string, status: number) => Error;
let cachedProviderHttpError: Promise<HostHttpErrorCtor | undefined> | undefined;

async function importProviderHttpError(specifier: string): Promise<HostHttpErrorCtor | undefined> {
	try {
		const mod = await import(specifier);
		return typeof mod?.ProviderHttpError === "function" ? (mod.ProviderHttpError as HostHttpErrorCtor) : undefined;
	} catch {
		return undefined;
	}
}

function loadProviderHttpError(): Promise<HostHttpErrorCtor | undefined> {
	if (!cachedProviderHttpError) {
		// Static import would break `bun test` outside OMP; the host package is an optional peer.
		const pending = importProviderHttpError("@oh-my-pi/pi-ai/error").then(
			ctor => ctor ?? importProviderHttpError("@oh-my-pi/pi-ai"),
		);
		cachedProviderHttpError = pending.then(ctor => {
			if (!ctor) cachedProviderHttpError = undefined;
			return ctor;
		});
	}
	return cachedProviderHttpError;
}

export default function routerplus(pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER_ID, {
		baseUrl: BASE_URL,
		api: "openai-completions",
		// Fallback below the /login credential; resolves to the real value when set.
		apiKey: FALLBACK_API_KEY_ENV,
		compat: {
			supportsReasoningEffort: true,
			thinkingFormat: "openai",
			reasoningContentField: "reasoning_content",
			supportsStore: false,
		},
		oauth: {
			name: PROVIDER_NAME,
			async login(callbacks) {
				// Hosts open this URL in the browser (TUI/CLI) and render it in dialogs.
				callbacks.onAuth({
					url: CONSOLE_KEYS_URL,
					instructions:
						"Create or copy a RouterPlus API key (any key in your org uses DeepSeek Pass), then paste it below.",
				});
				const key = (
					await callbacks.onPrompt({
						message: "RouterPlus API key (Console → API keys)",
						placeholder: "tm_vk_...",
						secret: true,
					})
				).trim();
				if (!key) return "";
				await validateApiKey(key, callbacks.fetch ?? fetch);
				return key;
			},
		},
		usage: {
			...routerplusUsageProvider,
			async fetchUsage(params: RouterPlusUsageFetchParams, ctx: RouterPlusUsageFetchContext) {
				try {
					return await routerplusUsageProvider.fetchUsage(params, ctx);
				} catch (error) {
					if (error instanceof RouterPlusAuthError) {
						const ProviderHttpError = await loadProviderHttpError();
						if (ProviderHttpError) throw new ProviderHttpError(error.message, error.status);
					}
					throw error;
				}
			},
		} as never,
		models: FALLBACK_MODELS.map(asHostModel),
		async fetchDynamicModels(apiKey) {
			return (await fetchRouterPlusModels(apiKey)).map(asHostModel);
		},
	});
}
