import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	BASE_URL,
	CONSOLE_KEYS_URL,
	FALLBACK_API_KEY_ENV,
	FALLBACK_MODELS,
	fetchRouterPlusModels,
	PASS_RENEWAL_DAY_ENV,
	parseRenewalDay,
	PROVIDER_ID,
	PROVIDER_NAME,
	readPassState,
	resolvePassStatePath,
	RouterPlusAuthError,
	routerplusUsageProvider,
	runPassConfigCommand,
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

interface PassCommandUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
	notify(message: string, level?: "info" | "warning" | "error"): void;
}

interface PassCommandContext {
	ui: PassCommandUI;
}

const PASS_PLAN_CHOICES = [
	{ label: "RouterPlus Pass ($5/mo · $125 allowance)", planId: "pass" as const },
	{ label: "RouterPlus Pass Plus ($10/mo · $260 allowance)", planId: "plus" as const },
	{ label: "RouterPlus Pass Max ($50/mo · $1,500 allowance)", planId: "max" as const },
];
const PASS_SYNC_CHOICE = "Sync Console usage baseline ($ used)";
const PASS_ALLOWANCE_CHOICE = "Set current cycle allowance override ($ total)";
const PASS_STATUS_CHOICE = "Show current Pass tracking status";
const PASS_CLEAR_CHOICE = "Clear Pass plan configuration";
const PASS_REFRESH_HINT =
	"Press r in /usage (or run omp usage invalidate --provider routerplus) to refresh immediately.";

function isPassMutation(args: string): boolean {
	const subcommand = args.trim().split(/\s+/)[0]?.toLowerCase();
	return (
		subcommand === "plan" ||
		subcommand === "renewal" ||
		subcommand === "sync" ||
		subcommand === "allowance" ||
		subcommand === "clear" ||
		subcommand === "reset"
	);
}

function passMenuTitle(): string {
	const status = runPassConfigCommand("status");
	if (!status.ok) return "RouterPlus Pass Usage Tracking";
	const lines = status.message.split("\n");
	const planLine = lines.find(line => line.startsWith("Plan: "));
	const trackedLine = lines.find(line => line.startsWith("Tracked: "));
	const summary = [planLine, trackedLine].filter((line): line is string => line !== undefined).join(" · ");
	return summary.length > 0 ? `RouterPlus Pass Usage Tracking — ${summary}` : "RouterPlus Pass Usage Tracking";
}

async function runInteractivePassConfig(ctx: PassCommandContext): Promise<void> {
	const selection = await ctx.ui.select(passMenuTitle(), [
		...PASS_PLAN_CHOICES.map(choice => choice.label),
		PASS_SYNC_CHOICE,
		PASS_ALLOWANCE_CHOICE,
		PASS_STATUS_CHOICE,
		PASS_CLEAR_CHOICE,
	]);
	if (selection === undefined) return;

	const planChoice = PASS_PLAN_CHOICES.find(choice => choice.label === selection);
	if (planChoice) {
		const env = process.env;
		const stored = readPassState(resolvePassStatePath());
		const currentRenewalDay = parseRenewalDay(env[PASS_RENEWAL_DAY_ENV]) ?? stored.renewalDay ?? 1;
		const renewalInput = await ctx.ui.input(
			"Monthly renewal day of month (1-31, UTC)",
			String(currentRenewalDay),
		);
		if (renewalInput === undefined) return;
		const renewalTrimmed = renewalInput.trim();
		if (renewalTrimmed.length > 0 && parseRenewalDay(renewalTrimmed) === undefined) {
			ctx.ui.notify("Invalid renewal day: enter an integer from 1 to 31.", "error");
			return;
		}
		const planResult = runPassConfigCommand(
			renewalTrimmed.length > 0 ? `plan ${planChoice.planId} ${renewalTrimmed}` : `plan ${planChoice.planId}`,
		);
		if (!planResult.ok) {
			ctx.ui.notify(planResult.message, "error");
			return;
		}
		const baselineInput = await ctx.ui.input(
			"Optional Console usage so far in USD (leave blank to skip)",
			"0.00",
		);
		if (baselineInput === undefined) {
			ctx.ui.notify(`${planResult.message}\n${PASS_REFRESH_HINT}`, "info");
			return;
		}
		const baselineTrimmed = baselineInput.trim();
		if (baselineTrimmed.length > 0) {
			const syncResult = runPassConfigCommand(`sync ${baselineTrimmed}`);
			if (!syncResult.ok) {
				ctx.ui.notify(`${syncResult.message}\n${PASS_REFRESH_HINT}`, "error");
				return;
			}
			ctx.ui.notify(`${planResult.message}\n${syncResult.message}\n${PASS_REFRESH_HINT}`, "info");
			return;
		}
		ctx.ui.notify(`${planResult.message}\n${PASS_REFRESH_HINT}`, "info");
		return;
	}

	if (selection === PASS_SYNC_CHOICE) {
		const baselineInput = await ctx.ui.input(
			"Current RouterPlus Pass usage from Console Billing (USD)",
			"0.00",
		);
		if (baselineInput === undefined) return;
		const trimmed = baselineInput.trim();
		if (trimmed.length === 0) {
			ctx.ui.notify("Sync cancelled: no USD value entered.", "info");
			return;
		}
		const result = runPassConfigCommand(`sync ${trimmed}`);
		if (!result.ok) {
			ctx.ui.notify(result.message, "error");
			return;
		}
		ctx.ui.notify(`${result.message}\n${PASS_REFRESH_HINT}`, "info");
		return;
	}

	if (selection === PASS_ALLOWANCE_CHOICE) {
		const allowanceInput = await ctx.ui.input(
			"Current cycle allowance from Console Billing (USD, includes carried over; leave blank to clear)",
			"0.00",
		);
		if (allowanceInput === undefined) return;
		const trimmed = allowanceInput.trim();
		const result = runPassConfigCommand(trimmed.length === 0 ? "allowance clear" : `allowance ${trimmed}`);
		if (!result.ok) {
			ctx.ui.notify(result.message, "error");
			return;
		}
		ctx.ui.notify(`${result.message}\n${PASS_REFRESH_HINT}`, "info");
		return;
	}

	if (selection === PASS_STATUS_CHOICE) {
		const result = runPassConfigCommand("status");
		ctx.ui.notify(result.message, result.ok ? "info" : "error");
		return;
	}

	if (selection === PASS_CLEAR_CHOICE) {
		const result = runPassConfigCommand("clear");
		if (!result.ok) {
			ctx.ui.notify(result.message, "error");
			return;
		}
		ctx.ui.notify(`${result.message}\n${PASS_REFRESH_HINT}`, "info");
	}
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

	pi.registerCommand("routerplus-pass", {
		description: "Configure RouterPlus Pass tier, renewal day, and Console usage baseline",
		async handler(args, ctx) {
			const trimmed = args.trim();
			if (trimmed.length > 0) {
				const result = runPassConfigCommand(trimmed);
				ctx.ui.notify(result.message, result.ok ? "info" : "error");
				if (result.ok && isPassMutation(trimmed)) {
					ctx.ui.notify(PASS_REFRESH_HINT, "info");
				}
				return;
			}
			await runInteractivePassConfig(ctx);
		},
	});
}
