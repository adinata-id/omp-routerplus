# omp-routerplus

RouterPlus DeepSeek Pass provider for omp, with an API-key entry in `/login` and usage reporting in `omp usage`.

- **`/login` → RouterPlus**: opens [Console → API keys](https://app.routerplus.com/console/keys) in the browser; paste a `tm_vk_...` key there back into the prompt. The plugin validates it against `GET /v1/models`, then stores it in omp's credential store.
- **Provider `routerplus`**: OpenAI Chat Completions at `https://api.routerplus.com/v1`, exposing only DeepSeek Pass (`routerplus/deepseek/deepseek-v4.1-flash-1214`). Context, output, pricing, and modalities come from `/v1/models` and the public `/api/models.json` catalog. `TM_API_KEY` is used as a fallback until `/login` stores a key; the login credential wins over it.
- **Usage**: `omp usage` reads `GET /v1/key` (key spend limit, reset window, rate limit) and `GET /v1/usage` (prepaid credits or balance) to surface RouterPlus balance and spend.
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

Shows the key spend limit when the key has one, prepaid RouterPlus credits or balance, and the key rate limit. DeepSeek Pass allowance is tracked separately in RouterPlus Console.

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
