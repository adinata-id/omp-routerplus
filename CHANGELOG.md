# Changelog

## 0.2.0

- Report recent RouterPlus Pass allowance draws from `GET /v1/usage` (`recent_attempts`) as `RouterPlus Pass (Last N)`.
- Add `/routerplus-pass` command and `ROUTERPLUS_PASS_PLAN` / `ROUTERPLUS_PASS_RENEWAL_DAY` env vars for an estimated monthly Pass allowance progress bar, UTC renewal countdown, and Console baseline sync backed by a deduplicated local ledger.
- Omit the misleading `$0.00 left` `RouterPlus Balance` row on Pass-only accounts and move prepaid `$0.00` status into provider notes.
- Bump usage provider `cacheVersion` to 3 to invalidate stale cached reports.

## 0.1.0

- Initial release: RouterPlus DeepSeek Pass provider, `/login` API-key entry, live catalog discovery, offline fallback, and `omp usage` reporting.
