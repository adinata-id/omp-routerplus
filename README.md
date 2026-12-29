# omp-routerplus

RouterPlus DeepSeek Pass provider for omp, with an API-key entry in `/login` and usage reporting in `omp usage`.

- **`/login` → RouterPlus**: opens [Console → API keys](https://app.routerplus.com/console/keys) in the browser; paste a `tm_vk_...` key there back into the prompt. The plugin validates it against `GET /v1/models`, then stores it in omp's credential store.
- **Provider `routerplus`**: OpenAI Chat Completions at `https://api.routerplus.com/v1`, exposing only DeepSeek Pass (`routerplus/deepseek/deepseek-v4.1-flash-1214`). Context, output, pricing, and modalities come from `/v1/models` and the public `/api/models.json` catalog. `TM_API_KEY` is used as a fallback until `/login` stores a key; the login credential wins over it.
- **Usage**: `omp usage` reads `GET /v1/key` (key spend limit, reset window, rate limit) and `GET /v1/usage` (prepaid credits or balance, plus recent Pass attempts) to surface RouterPlus balance, spend, and RouterPlus Pass allowance usage.
- **Offline fallback**: the DeepSeek Pass model is registered at startup, so `/model` works before the first discovery or without network.

## Install

```bash
omp plugin install omp-routerplus
```

Local development:

```bash
omp plugin link .
```

Restart omp if the provider does not appear immediately.

## Login

In the TUI, run `/login` and pick **RouterPlus**; your browser opens `https://app.routerplus.com/console/keys`. From a shell:

```bash
omp login routerplus
```

Any key in your org uses DeepSeek Pass. Set `TM_API_KEY` to use an inference key without `/login`.

## Model

```text
routerplus/deepseek/deepseek-v4.1-flash-1214
```

Only DeepSeek Pass is registered, so pay-as-you-go models do not appear in `/model`.

## Usage

```bash
omp usage
```

Shows the key spend limit when the key has one, prepaid RouterPlus credits or balance, and the key rate limit.

### RouterPlus Pass usage

`GET /v1/usage` returns up to the 20 most recent settled attempts, including each Pass request's allowance draw (`recent_attempts[].inference_cost_usd`). `omp usage` reports that recent draw automatically as **RouterPlus Pass (Last N)** — no configuration needed. On Pass-only accounts (`balance_usd: 0`, no prepaid credit activity), the misleading `$0.00 left` **RouterPlus Balance** row is omitted and the prepaid `$0.00` status moves into provider notes.

For a monthly allowance progress bar and reset countdown, configure your Pass tier (`pass` $5/mo · $125, `plus` $10/mo · $260, `max` $50/mo · $1,500) and UTC renewal day:

```text
/routerplus-pass
```

The interactive menu shows the current plan, tracked usage, and remaining allowance at the top. Or via environment variables:

```bash
export ROUTERPLUS_PASS_PLAN=pass        # pass | plus | max
export ROUTERPLUS_PASS_RENEWAL_DAY=1    # 1-31, UTC
```

`/routerplus-pass` also supports direct subcommands:

```text
/routerplus-pass status
/routerplus-pass plan <pass|plus|max> [renewalDay]
/routerplus-pass renewal <1-31>
/routerplus-pass sync <usd>
/routerplus-pass allowance <usd|clear>
/routerplus-pass clear
```

The monthly estimate is backed by a deduplicated local ledger (`~/.omp/agent/routerplus-pass.json`, override with `ROUTERPLUS_PASS_STATE_PATH`). RouterPlus's gateway API exposes no endpoint for the Pass plan tier, total monthly allowance balance, or renewal date — those live behind browser sign-in at [Console → Billing](https://app.routerplus.com/console/billing). Because `GET /v1/usage` only returns the 20 most recent attempts, the local ledger can undercount if you make more than 20 Pass requests between refreshes; use `/routerplus-pass sync <usd>` with the Console's authoritative monthly total to set a baseline for the current cycle. Future Pass attempts are added on top without double-counting.

If your current cycle includes carried-over allowance (for example after upgrading from Pass to Pass Plus), set the Console's total allowance with `/routerplus-pass allowance <usd>` (e.g. `370.52`). The override applies to the current cycle only and resets at renewal; `allowance clear` returns to the plan's base allowance. The Pass plan has no 5-hour or weekly window — only the monthly allowance.

## Existing `models.yml` provider

If `~/.omp/agent/models.yml` declares a `routerplus` provider with `apiKey: TM_API_KEY`, that config key outranks the key stored by `/login` (omp resolves an unset env-var name as a literal). Remove that block so the login credential is used. The plugin already supplies the provider and model.

## Manifest

```json
{
	"omp": {
		"extensions": ["./index.ts"]
	}
}
```

`index.ts` registers the provider; `routerplus.ts` holds catalog discovery, key validation, and usage reporting.
