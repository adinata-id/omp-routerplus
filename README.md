# omp-routerplus

RouterPlus DeepSeek Pass provider, `/login` entry, and usage reporting for `omp`.

- **`/login` → RouterPlus**: opens [Console → API keys](https://app.routerplus.com/console/keys) in the browser; paste a `tm_vk_...` key back into the prompt. The plugin validates it against `GET /v1/models?output_modalities=text`, then stores it in `omp`'s credential store.
- **Provider `routerplus`**: OpenAI Chat Completions at `https://api.routerplus.com/v1`, scoped strictly to DeepSeek Pass (`routerplus/deepseek/deepseek-v4.1-flash-1214`) so `/model` stays focused and prevents accidental pay-as-you-go spend. Live metadata is refreshed from `/api/models.json` and `/v1/models?output_modalities=text`, with an offline fallback built in.
- **`TM_API_KEY` fallback**: used automatically if no `/login` credential is stored; the `/login` credential takes precedence.
- **Usage reporting (`omp usage`)**: surfaces key spend limits (`GET /v1/key`) and prepaid balance/credits (`GET /v1/usage`) when available.

## Install

```bash
omp plugin install omp-routerplus
```

Restart `omp`. The plugin manager installs it into `~/.omp/plugins` and loads the extension from the package manifest.

Local development:

```bash
omp plugin link .
```

## Login

In the TUI, run `/login` and pick **RouterPlus**; your browser opens `https://app.routerplus.com/console/keys`. From a shell:

```bash
omp login routerplus
```

The browser launch is best-effort: the URL is also shown in the login dialog and printed by the CLI if it cannot open.

## Model & Usage

Select the DeepSeek Pass model in `/model` or pass it directly:

```bash
omp -p --model routerplus/deepseek/deepseek-v4.1-flash-1214 "Reply with only OK"
```

Check key spend limits and prepaid balance:

```bash
omp usage
```

## Existing `models.yml` provider

If `~/.omp/agent/models.yml` declares a `routerplus` provider with `apiKey: TM_API_KEY`, that config key outranks the key stored by `/login` (`omp` resolves an unset env-var name as a literal). Remove that block so the `/login` credential is used. The plugin already supplies the provider and DeepSeek Pass model.

## Manifest

```json
{
	"omp": {
		"extensions": ["./index.ts"]
	}
}
```

`index.ts` registers the provider; `routerplus.ts` holds catalog discovery, key validation, usage reporting, and the offline fallback.
