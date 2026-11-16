<div align="center">

# omp-mistral-subscription

**Use Mistral's own models in [OMP](https://github.com/can1357/oh-my-pi).**

Browser sign-in on `console.mistral.ai`, then code with Mistral Medium 3.5,
Devstral 2, or Codestral, billed on your plan's monthly quota, not on
pay-as-you-go API credits. A second provider, `mistral-api`, offers the same
Mistral-native catalog over a standard `MISTRAL_API_KEY`.

[![OMP extension](https://img.shields.io/badge/OMP-extension-8A2BE2)](https://github.com/can1357/oh-my-pi)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Models: 13](https://img.shields.io/badge/models-13-blue)](#models)

</div>

---

## Why this exists

OMP ships a built-in `mistral` provider, but it only takes a standard API key
created on the Mistral console. Keys obtained that way bill against API
credits or pay-as-you-go, **not** against the monthly usage included in a
Mistral Pro or Team subscription.

Mistral's own Vibe Code CLI solves this with a browser sign-in flow on
`console.mistral.ai` that provisions a key tied to your plan. This extension
implements the same flow for OMP, so a third-party agent can use your
subscription the same way the official CLI does.

> [!IMPORTANT]
> Usage through this provider is billed against the **Vibe Code quota of your
> Mistral plan**. Verified empirically: sustained traffic through this
> provider moves the "Vibe Code" usage counter of the plan, not the API
> credits counter. Verify on your own account in the Mistral admin panel if
> billing matters to you, and see [Billing](#billing) for details.

## Requirements

- [OMP](https://github.com/can1357/oh-my-pi) 18 or later
- A Mistral **Pro** or higher subscription with access to Mistral AI Studio

## Install

**From this repository (recommended):**

```sh
omp install https://github.com/Gauthier-Huguenin/omp-mistral-subscription
```

**Try it once without installing:**

```sh
omp -e https://github.com/Gauthier-Huguenin/omp-mistral-subscription \
    --model mistral-subscription/mistral-medium-2604
```

**Manual install:** copy `extensions/mistral-subscription/index.ts` into
`~/.omp/agent/extensions/mistral-subscription/index.ts`. OMP auto-discovers
it on startup.

## Use

Start OMP, then run `/login` and pick **Mistral subscription
(console.mistral.ai sign-in)**. Your browser opens a Mistral sign-in page;
approve it, and the credential is stored in OMP's auth store.

Then select a model:

```text
/model mistral-subscription/mistral-medium-2604
```

**Without a subscription**, export a standard API key instead and use the
`mistral-api` provider; usage then bills as normal pay-as-you-go API credit:

```sh
export MISTRAL_API_KEY=...
omp --model mistral-api/mistral-medium-2604 "Reply OK"
```

Both providers expose the identical Mistral-native catalog and prices, so
role routing and cost commands apply to either; only the selector prefix
(`mistral-subscription/` or `mistral-api/`) and the billing route differ.

Switch models with `/model`, inspect the provider with
`/mistral-subscription-status`, see live plan budgets with `/usage`, see
token costs with `/mistral-costs`, get the cheapest routing with
`/mistral-optimise`, see recorded usage and its estimated price with
`/mistral-credits`, and revoke access with `/logout` in the session plus a
key revocation on the Mistral console.

## Models

| Model id | Name | Context | Reasoning | Images | $/M in, out |
| --- | --- | --- | --- | --- | --- |
| `mistral-medium-2604` | Mistral Medium 3.5 | 262k | yes | yes | 1.50, 7.50 |
| `mistral-vibe-cli-latest` | Mistral Vibe CLI | 262k | yes | yes | 1.50, 7.50 |
| `mistral-vibe-cli-with-tools` | Mistral Vibe CLI with tools | 262k | yes | yes | 1.50, 7.50 |
| `mistral-vibe-cli-fast` | Mistral Vibe CLI Fast | 262k | yes | yes | 0.15, 0.60 |
| `mistral-small-latest` | Mistral Small 4 | 256k | yes | yes | 0.15, 0.60 |
| `mistral-large-latest` | Mistral Large 4 | 262k | no | yes | 0.70, 2.10 |
| `devstral-medium-latest` | Devstral 2 | 262k | no | no | 0.40, 2.00 |
| `codestral-latest` | Codestral | 256k | no | no | 0.30, 0.90 |
| `ministral-14b-2512` | Ministral 3 14B | 262k | no | yes | 0.20, 0.20 |
| `ministral-8b-2512` | Ministral 3 8B | 131k | no | yes | 0.15, 0.15 |
| `ministral-3b-2512` | Ministral 3 3B | 131k | no | yes | 0.10, 0.10 |
| `zai-glm-5-3` | Z.ai GLM 5.3 (served by Mistral) | 1M | yes | no | 1.40, 4.40 |
| `zai-glm-5-3-flash` | Z.ai GLM 5.3 Flash (served by Mistral) | 1M | yes | yes | 0.15, 0.50 |

Model ids and limits were read from the account's own
`GET https://api.mistral.ai/v1/models` response and cross-checked against
Mistral's models overview and pricing pages.

Notes:

- Costs are Mistral's public list prices, reported as a **notional** spend.
  The subscription plan covers these calls, so no invoice matches the figure.
- `mistral-vibe-cli-*` are the wire IDs Mistral Vibe's own CLI sends. They
  map to Medium/Small list prices and the plan's Vibe Code quota; use them
  when you want the same route as the official CLI.
- `zai-glm-5-3` and `zai-glm-5-3-flash` are Z.ai's models served through
  Mistral's own API (`owned_by: mistralai`, billed as `zai-glm-*`); no
  thinking surface is declared for them because Mistral documents no
  `reasoning_effort` control.
- `mistral-large-latest` now resolves to Mistral Large 4
  ($0.70/$2.10 per Mistral's pricing page); Large 3 is deprecated
  (2026-10-31) and retires 2027-04-30.

### Automatic model detection

Both providers fetch Mistral's live catalog (`GET /v1/models`, cached 24 h by
OMP) and merge it with the curated entries:

- curated ids keep their verified prices, limits, and capabilities;
- new or versioned ids get prices from prefix rules (for example
  `mistral-large-26xx` gets Large 4 pricing, `deepseek-v*` gets DeepSeek
  V4.1 Flash pricing — $0.30/$1.20, cached $0.007, 1M context);
- genuinely unknown ids appear with conservative defaults and a zero cost
  until curated;
- non-chat models (OCR, Voxtral, embeddings, moderation, time series) are
  filtered out automatically.

So when Mistral ships a new model, it shows up in `/model` on its own — run
`omp models refresh mistral-subscription` (or `mistral-api`) after Mistral
announces something new.

## Cost optimisation and prompt caching

Mistral bills cached input at a discount — typically **10% of the input
rate**, though GLM 5.3 Flash is $0.03/M and DeepSeek V4.1 Flash $0.007/M —
and cache writes are free. Cache hits are automatic on Mistral's side, but
they need a stable `prompt_cache_key` for cache affinity; OMP sends the
session id as that key for these models. The extension declares each model's
`cacheRead` rate so OMP accounts cached tokens at the discounted price, and
`/mistral-credits` reports the observed hit rate and the dollars saved versus
uncached input.

Pick any model you want — the cheapest way to run it is caching plus role
routing, not downgrading the model:

- keep one session per task so the `prompt_cache_key` and prefix stay stable;
- keep the system prompt and tool list identical across requests;
- avoid reordering or editing early conversation turns;
- thinking defaults to `low` (mapped to `reasoning_effort: none`), the
  cheapest setting — raise it per task only when needed;
- route subagents, titles, and commits to cheaper roles.

Run `/mistral-optimise` in a session to print a ready-to-paste
`~/.omp/agent/config.yml` snippet. Replace the `default`/`plan` entries with
your chosen model; the other roles are the cheapest capable picks:

```yaml
modelRoles:
  default: mistral-subscription/mistral-medium-2604 # replace with your model
  plan: mistral-subscription/mistral-medium-2604    # usually the same as default
  task: mistral-subscription/zai-glm-5-3-flash      # cheapest 1M-context reasoning model
  smol: mistral-subscription/ministral-3b-2512      # cheapest model in the catalog
  commit: mistral-subscription/ministral-3b-2512
  title: mistral-subscription/ministral-3b-2512
fallbackChains:
  default:
    - mistral-subscription/mistral-medium-2604
    - mistral-subscription/mistral-small-latest
  task:
    - mistral-subscription/zai-glm-5-3-flash
    - mistral-subscription/codestral-latest
```

Run `/mistral-costs` for the full per-model cost table, cached-input rates
included. Since the subscription covers actual spend, these are notional
figures — but the relative differences are what drive the routing above.

### Live plan budgets: /usage

`/usage` (and the terminal `omp usage`) shows the organization's Mistral
**API** and **Vibe Code** budgets for the current billing period, read from
Mistral's documented billing endpoints:

- `GET https://api.mistral.ai/v1/billing/budget`
- `GET https://api.mistral.ai/v1/billing/subscription`

Each budget renders as a percentage bar with its reset date and, when Mistral
reports a currency and initial budget, the spent amount. The subscription
endpoint adds the plan name (`FREE`, `INDIVIDUAL`, `EDU`, `TEAM`), enterprise
status, and pay-as-you-go flags. Both `mistral-subscription/` and
`mistral-api/` credentials use the same probe; the key needs the
`see_org_inference_usage` permission, which Vibe sign-in keys carry.
`mistral-api` probes the key inference would send, so an env-only
`MISTRAL_API_KEY` works without importing a credential.

```text
/usage                              # TUI dashboard for every provider
omp usage --provider mistral-subscription
omp usage --provider mistral-api --json
```

Budgets are organization-wide, so two OMP installs on the same account see
the same numbers. If Mistral rejects the probe (missing permission, endpoint
outage), `/usage` lists the account without a report and the local ledger
below still works.

### Usage and estimated price: /mistral-credits

`/usage` answers "how much plan budget is left"; `/mistral-credits` answers
"what did this OMP install send". The extension records every Mistral
response's token usage in a local ledger
(`~/.omp/agent/mistral-usage.json`) and prices it with the same verified rate
table:

```text
/mistral-credits        # per-model tokens (in/out/cached), cache hit rate, price, savings
/mistral-credits reset  # clear the ledger
```

For `mistral-api` the estimate approximates your pay-as-you-go spend. For the
subscription the figure is the notional list-price equivalent of what this
install consumed; `/usage` shows the plan's actual budget percentage. The
`saved` figure is what prompt caching avoided versus billing every prompt
token at the full input rate.

## Billing

Mistral's plan accounting distinguishes the API surface (per-token, credits
or pay-as-you-go) from the Vibe surface (agent products, monthly quota). Both
share one spending cap, but the buckets differ.

This extension authenticates with the key minted by the Vibe browser sign-in,
and **empirically** its traffic is counted against the Vibe Code quota of the
plan, not against API credits:

- Sustained generation traffic (12 requests, 46k completion tokens, zero
  errors) moved the plan's **Vibe Code** usage counter, as observed in the
  Mistral admin panel.
- The same account's API credits counter did not move.

If your plan was purchased through a partner (Orange, Free Mobile, Google,
Apple), pay-as-you-go cannot be enabled, so usage stops at quota exhaustion.
Check your plan in the Mistral admin panel before relying on this for heavy
workloads. `/usage` reads the same two buckets from Mistral's billing API, so
the Vibe Code bar is the authoritative view of this provider's consumption.

## How it works

1. `/login` calls `POST https://console.mistral.ai/api/vibe/sign-in` with a
   PKCE S256 code challenge. No credentials are sent, your browser session
   does the authorizing.
2. OMP opens the returned
   `console.mistral.ai/codestral/cli/authenticate?process_id=...` page.
3. The extension polls the returned `poll_url` until the browser session
   approves, then exchanges `exchange_token` and `code_verifier` at
   `POST .../vibe/sign-in/{process_id}/exchange`, which returns the API key.
4. The key is stored in OMP's auth store and sent as
   `Authorization: Bearer` on requests to
   `https://api.mistral.ai/v1/chat/completions`.
5. `/usage` sends the same key to
   `GET https://api.mistral.ai/v1/billing/budget` and
   `GET .../billing/subscription`, then normalizes both budgets into OMP's
   usage report format (percentage, reset date, plan, PAYG flags).

This flow mirrors the Mistral Vibe Code CLI's own browser sign-in, ported
from [5omeOtherGuy/pi-mistral-subscription](https://github.com/5omeOtherGuy/pi-mistral-subscription)
for the Pi coding agent. This package contains no credentials, tokens, or
API keys, and never sees your Mistral password.

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| `Unknown OAuth provider 'mistral-subscription'` | Extension not loaded. Reinstall, or check `omp models` lists `mistral-subscription/*` models. |
| Sign-in page opens but nothing happens | The sign-in process expired (10 min). Run `/login` again. |
| `HTTP 401` on requests | Key revoked or plan lapsed. `/logout`, then `/login` again. |
| `HTTP 429` | Rate limit. OMP retries automatically; for sustained heavy use, check your plan's limits. |
| `/usage` shows no Mistral report | The key lacks `see_org_inference_usage`, the billing endpoint is unavailable, or no credential is stored. Check `omp usage --provider mistral-subscription`; `/mistral-credits` still reports local token usage. |
| `model not found` for a model id | The plan gates model access. Fall back to `mistral-medium-2604`. |

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md)
for the ground rules, and [SECURITY.md](SECURITY.md) before reporting
anything security-related.

## License

[MIT](LICENSE)
