# @99percentpeople/pi-codex-api

Turn your ChatGPT subscription into Pi superpowers — multilingual text and
vision delegation, image generation, web search, Fast mode, and usage
monitoring — **no OpenAI API key required**.

[简体中文](README.zh-CN.md)

> **0.7.0 requires Pi 1.11.0 or newer.** Model selection now uses Pi's registry
> instead of a separate Codex catalog. For file-based image edits, pass
> `referenced_paths`; the old `referenced_image_paths` alias has been removed.

## Highlights

- **Ask Codex from any model** — `codex_ask` sends a standalone multilingual
  text or vision request through `openai` ChatGPT OAuth or `openai-codex` OAuth. Use it for an
  explicit Codex second opinion, translation, rewrite, review, or screenshot
  analysis while DeepSeek, Google, Claude, or another provider remains active.
- **Tool manager** — one `/99settings` submenu independently switches Search,
  Image, and Ask Codex On or Off. Disabled model tools disappear from the
  active prompt immediately.
- **Answer detail** — `/99settings` can leave subscription verbosity at the provider
  default or override normal ChatGPT OAuth replies and `codex_ask` with Low, Medium,
  or High detail.
- **Image generation & editing** — `codex_image` creates or edits images via
  your Codex subscription (default `gpt-image-2.5-flare`), and works from **any model**:
  even with a third-party provider active (DeepSeek, Google, …), it reuses Pi's
  logged-in `openai-codex` OAuth account (enable **Other providers** in
  `/99settings`).
- **First-party search** — `codex_search` runs web, literature and image queries, page
  navigation, PDF screenshots, finance, weather, sports, and time lookups, and
  renders clean result cards instead of raw citations.
- **Fast mode** — requests the priority service tier on both subscription text
  transports, subject to model/account support; API-key traffic is not modified.
- **Usage at a glance** — the status bar shows remaining Codex quota and
  reset time; `/codex usage` shows your plan, masked account, limits, credits,
  and earned rate-limit reset cards.
- **Reset cards** — when you run out of messages, `/codex redeem` redeems an
  earned reset card safely: pick a card, confirm, done.

## Demo

Subscription usage, limit-reached state, and reset-card redemption:

![codex usage demo](https://raw.githubusercontent.com/99percentpeople/pi-extensions/master/promo/demo/codex-api.gif)

Web search with clean result cards (search → open a result → summarize):

![codex search demo](https://raw.githubusercontent.com/99percentpeople/pi-extensions/master/promo/demo/codex-search.gif)

Image generation with `gpt-image-2` (saved PNG + description):

![codex image demo](https://raw.githubusercontent.com/99percentpeople/pi-extensions/master/promo/demo/codex-image.gif)

## Authentication and compatibility

Both subscription providers are available in Pi 1.11.0. Their access tokens
are scoped to different services; signing into one does not sign you into the other.

| Feature | Required login | Request destination |
| --- | --- | --- |
| `codex_ask` text/vision | `/login openai` → **Sign in with ChatGPT** | OpenAI Responses API (`api.openai.com/v1`) through Pi |
| `codex_ask` text/vision | `/login openai-codex` → **OpenAI Codex** | ChatGPT Codex backend through Pi |
| Search, image generation/editing, usage, reset cards | `/login openai-codex` | ChatGPT backend (`chatgpt.com/backend-api`) |

An OpenAI API key is not a subscription login. The extension keeps provider
credentials separate and does not fall back to API-key billing. Availability
still depends on your account and workspace.

An active subscription model can use the tools without **Other providers**.
To invoke them while a third-party or API-key model is active, enable **Other
providers** in `/99settings`; this does not remove each tool's OAuth requirement.
With only `openai` OAuth, `codex_ask` works, `/codex` and the quota status stay
hidden, and search/image calls explain the missing `openai-codex` login.

## Ask Codex

`codex_ask` is disabled by default. Enable **Codex API → Tools → Ask Codex** in
`/99settings` before using it. It is deliberately opt-in. The active model should call it only when
someone explicitly asks to consult Codex or requests a Codex second opinion;
it must not recursively delegate routine work just because Codex is available.

Each call is standalone. Pi does **not** copy the surrounding conversation or
workspace into the request automatically, so the tool prompt must contain the
necessary context, target language, and output format. Optional controls include:

- an exact OAuth model ID from Pi's model list; use `openai/<id>` or
  `openai-codex/<id>` to disambiguate providers. A bare ID prefers the active
  subscription provider, then `openai`;
- reasoning effort and per-call answer detail. Pi's supported thinking levels
  are checked before sending, including `off`, `xhigh` and `max`. Omitting
  `reasoning` leaves effort selection to Pi's provider adapter;
- up to five image files or recent conversation images for vision;
- a requested output-token cap (16–32,768, default 8,192), **best effort only**: Pi omits
  unsupported fields for ChatGPT sign-in, so the backend may ignore this cap.

If you omit `model`, the tool uses the active subscription model, then Pi's
saved `defaultProvider` / `defaultModel` for `openai` or `openai-codex`.
Without either, it accepts a single eligible model or a unique provider
recommendation. Otherwise, specify `model` or select one with `/model`.
An unavailable explicit or saved subscription model produces an error; the
tool never substitutes the first catalog entry or fetches a separate model list.

Text calls reuse Pi's model-provider implementation and record their nested LLM
usage on the tool result. One-off delegated requests use a fresh routing session
and disable prompt-cache retention. With SSH Remote active, `image_paths`
are read directly from the remote host. Fast mode and answer
detail apply to both text transports; reasoning availability follows the selected
model. Recorded token usage is not a quota snapshot or evidence of API-key billing.

### Structured answers

For an explicitly requested JSON result, pass `output_schema` to `codex_ask`:

```json
{
  "prompt": "Extract the language of: Bonjour",
  "output_schema": {
    "type": "object",
    "properties": { "language": { "type": "string" } },
    "required": ["language"],
    "additionalProperties": false
  }
}
```

Both OAuth transports request `text.format` with `type: "json_schema"` and
`strict: true` for this call only. Require every property and disallow extra
properties in every object. Pi checks the root field list and rejects truncated,
non-JSON or wrong-field answers. Nested constraints are enforced by the service,
not by executing the supplied schema locally. The result is plain JSON text.

## Search options

Any tool-capable model can call `codex_search` directly. Sign in with
`/login openai-codex` and enable **Other providers** for third-party or API-key
callers. No model selection, saved chat default or `codex_ask` is needed.

The extension sends commands to `POST /backend-api/codex/alpha/search` without
forwarding conversation history or starting another chat. The endpoint requires a
`model` field and checks it for paper search support. The extension sends
`gpt-6.2-sol` in that field for all callers, including PDF pre-opens. It neither
changes Pi's active model nor exposes a model parameter or setting for search.

`codex_search` accepts these optional arguments alongside its existing commands:

- `literature_search_query` takes up to four `{ "q": "…" }` queries with the
  same `domains` and `recency` options as `search_query`. It can search arXiv
  full text, not just titles and abstracts. Open and cite the original papers.
  There is no caller allowlist. If the service rejects paper search, the
  extension reports the error without retrying or switching to web search.
- `filters` accepts `allowed_domains` and `blocked_domains` for the entire
  request, including PDF pre-opens. Use bare domains. These are backend search
  filters, **not** a network access policy. Per-query `domains` still works.
- `user_location` supplies an approximate search location, e.g.
  `{ "country": "FR", "city": "Toulouse", "timezone": "Europe/Paris" }`.
  `region` is optional too. The extension doesn't infer a location or save a
  location preference. As with other tool arguments, it can appear in history.
- With `image_query`, `image_settings` accepts `max_results` and `caption`.
  These are requests to the search service, not local image generation.

## Search output

Use Pi's tool shortcut (`app.tools.expand`, default `Ctrl+O`) to toggle all
results, or click a `codex_search` or `codex_ask` result in fullscreen mode
to toggle just that call. Hints reflect the configured binding.

Each collapsed `codex_search` call uses **one header row and up to five result
rows**, including warnings and a single expand hint. Batch headers group commands
by type and count. Long rows are clipped to the available terminal width instead
of wrapping. Parallel calls have separate limits.

The preview shows at most **three items per call**, shared across search sources,
opened pages and structured lookups. Mixed calls reserve one slot per nonempty
group. Multi-item previews use one row per item and report the number omitted.
Expand to see the full query list, links, excerpts and warnings. These display
limits do not change the results sent to the model or saved in history.

- Web, paper and image searches merge raw results with partial metadata into compact
  source cards. Partial failures and unrecognized response blocks are retained.
  Citation links also resolve across short or missing separator lines.
- Pure search model output removes word-limit annotations and redundant blank
  lines while retaining full excerpts, dates and every source reference ID,
  including multiple IDs for the same URL.
- Mixed calls retain source cards, document bodies from `open`/`click`/`find`/
  `screenshot`, and structured lookup cards. Source reference IDs and document
  line numbers remain available for subsequent navigation; unfamiliar result
  text is preserved.
- Weather forecasts, finance quotes, sports standings/schedules, and time
  lookups render structured cards. Weather alert details are reduced to their
  actionable summaries instead of injecting the provider's full object dump.
- Mixed model output compacts sources and lookups independently while retaining
  raw document blocks with their navigation metadata. Document bodies are stored
  once and rebuilt into cards when replaying history. All model search output
  is bounded to 2,000 lines or 50 KB and tells the model to open fewer
  references if truncation occurs.

For page workflows, search first and open returned reference IDs. Direct URLs
are best effort because Codex's browsing backend can reject otherwise valid
URLs. Keep page-navigation batches to three pages or fewer; `response_length`
and `open.lineno` do not reliably shorten page bodies.

The tool's optional `search_mode` accepts `cached`, `indexed`, or `live`.
`auto` is a user setting only: omit the argument to follow settings (Auto defaults
to `indexed`). Fixed settings take priority over the argument. If a lookup cannot
use that mode, the request switches to `indexed` and reports the change in its
result; for example, cached weather or live sports queries use `indexed`.

Current Codex backend limitations are surfaced as actionable result hints:

- Weather can become temporarily unavailable even with valid locations; retry
  once, then fall back to web search rather than looping over modes or locations.
- Crypto quotes require bare tickers such as `BTC` or `ETH`, not `BTC-USD`.
- NHL standings are not served by the structured sports lookup.
- `finance.market` is only a provider hint and does not reliably resolve
  international exchange listings such as `0700.HK`.

When a batched lookup silently omits one item, the extension compares returned
reference indexes with the request and reports the missing item's applicable
hint instead of presenting the batch as fully successful.

## Inline citations in assistant replies

The extension uses Pi's `registerMarkdownTransformer` to format
Codex citation markers such as `citeturn1view0` into domain-labelled Markdown
links. URLs come only from `codex_search` results on the active session branch.
Multiple references are supported; missing or conflicting reference IDs display
as `[turn1view0]` without inventing a URL. Terminal hyperlink support determines
whether links are clickable.

Formatting is display-only: assistant text and thinking are transformed, while
user messages, code examples, stored messages, and model context stay unchanged.
Incomplete trailing citations are hidden during streaming. Source mappings are
rebuilt on session load and tree navigation.
This affects Pi's Markdown UI, not external Telegram/Feishu renderers or raw JSON
exports. Other marker families (image cards, navigation widgets, etc.) are not
handled by this citation formatter.

## Quick start

```bash
pi install npm:@99percentpeople/pi-codex-api
```

1. Use **Pi 1.11.0 or newer**.
2. For text/vision, run `/login openai`, choose **Sign in with ChatGPT**, then
   select an `openai` model with `/model`. Enable **Codex API → Tools → Ask Codex**
   in `/99settings`, then ask for an explicit Codex second opinion.
3. For search, images, quota, or reset cards, also sign in with
   `/login openai-codex` (**OpenAI Codex**).
4. If a third-party model remains active, enable **Other providers** in
   `/99settings`. Only `codex_ask` may need a saved subscription default or an
   explicit `openai/<model-id>` or `openai-codex/<model-id>`.

With the Codex login available, ask *"generate an image of a neon ramen shop"*
or *"search the web for today's Rust releases"* and the model can call those tools.

By default, `codex_image` (`referenced_paths`, `output_path`) and `codex_ask`
(`image_paths`) use files inside the local workspace. With SSH Remote active,
these paths refer to the remote host, without local staging. SSH Remote 0.8.2+
accepts paths outside the remote working directory, such as `../assets/ref.jpg`,
`/tmp/result.png`, or `D:\Exports\result.png`, subject to remote permissions.
`codex_image` still refuses to overwrite existing files.

## Commands

`/codex` manages **Codex** usage and reset cards, not the public Responses API's
quota. Type `/codex` followed by a space to see both subcommands. Start typing
`us` or `re` to filter the list, then press Tab to complete. Suggestions are local.

Pi registers `/codex` only after confirming an `openai-codex` OAuth login, not
an `openai` login alone. The extension detects login and model changes during
the session. After logout, the command rechecks authentication when run. Use
`/reload` or open a new session to remove it from the list, as Pi has no
command-unregister API.

### `/codex usage` (or `/codex`)

Shows a fresh snapshot of your subscription in one block:

```text
Codex usage

account · Plus (user@example.com)

codex
  weekly [█████████████░░░░░░░] 65% left resets in 5d 3h
  no additional credits

rate limit redeem
  Full reset (available, expires 2026-08-13 02:14 UTC+8)
```

- Plan type and masked email from Codex's official usage endpoint
- Each limit window shows remaining capacity as a bar; when exhausted it reads
  `limit reached` instead of `0% left`
- Earned reset cards, sorted by expiry, with local-time expiry timestamps
- The status bar shows only the shortest active window, even when that window
  alone is exhausted. If Codex reports a limit and the longest window is out
  of quota, the bar shows its reset time instead (e.g. `Codex weekly limit reached 3d`).
  Once that quota returns, the bar switches back to the shortest window.
- When a refresh fails the status never stays on the transient
  `Codex syncing…`: expired/invalid OAuth tokens show `Codex auth expired`
  (red), other failures keep the last known usage or show `Codex usage unavailable`
  until the next successful refresh

With monitoring enabled, Pi reads a WHAM snapshot on session start and model
changes. Normal `openai-codex` replies and delegated Codex calls update quota
from `codex.rate_limits` events over SSE or WebSocket, supplemented by HTTP
headers. They do not issue a usage request for every reply. Polling refreshes
stale data; `/codex usage` forces a fresh read. The countdown updates locally
each minute. Usage requests time out after 15 seconds.

### `/codex redeem`

Redeems an earned rate-limit reset card when you're out of messages:

```text
──────────────────────────────────────────────
Select a reset credit to redeem (30s)

→ Full reset (expires 2026-08-03) [1]
  Full reset (expires 2026-08-12) [2]

↑↓ navigate  ↵ select  esc cancel
──────────────────────────────────────────────
      ↓ pick a card
──────────────────────────────────────────────
Redeem Full reset (expires 2026-08-12) [2]? (30s)

→ No
  Yes

↑↓ navigate  ↵ select  esc cancel
──────────────────────────────────────────────
```

- Available cards are numbered in expiry order. Even identical titles and
  expiry dates identify distinct cards. A single card skips to confirmation.
- **No is the default**. Without dialogs, repeat the command within 10 seconds
  to confirm the earliest-expiring card.
- Only `reset` confirms a new reset. The notification reports the number of
  windows reset. `nothing_to_reset`, `no_credit` and `already_redeemed` are
  separate outcomes, even on HTTP 200.
- After a network failure or unknown response, check `/codex usage` before
  retrying. A retry for the same account and card within five minutes reuses
  the request ID.

## Settings

Configure under **Codex API** in `/99settings`:

- **Tools** opens one tool manager where **Search**, **Image**, and **Ask Codex**
  can each be switched **On** or **Off**. Disabled tools are removed from the active model
  prompt immediately; stale or concurrently queued calls are rejected before
  they reach Codex.
- **Fast mode** requests the priority service tier for normal ChatGPT OAuth
  replies and `codex_ask`, on both supported text transports.
- **Usage monitor** controls background Codex status updates. Turning it off
  leaves `/codex usage` and `/codex redeem` available when signed into
  `openai-codex`. Replies from `openai` do not update Codex quota.
- **Answer detail** selects provider default, Low, Medium, or High verbosity for
  normal subscription replies and `codex_ask` unless a call overrides it.
- **Other providers** permits calls from non-subscription active models
  (DeepSeek, Google, API-key OpenAI, …). Each feature still requires its own
  subscription OAuth login; the default **ChatGPT only** does not permit API-key traffic.
- **Search mode** and **Search context** configure search when its feature is on.
- **Image model** selects `gpt-image-2.5-flare` (default, fast generation),
  `gpt-image-2.5-sunburst` (precise editing), or `gpt-image-2` (compatibility).
  Existing settings without `imageModel` default to Flare. Changes apply on the next call.
- **Image quality** sets the GPT Image default when its feature is on.
- **Usage poll** sets the fallback interval (default 5 minutes). Changes take
  effect immediately. **Off** cancels pending polls, not live or manual updates.

Settings live in `~/.pi/agent/99extensions.json` under the `codex-api`
namespace. Search and Image default to enabled; Ask Codex defaults to disabled.
Existing explicit tool settings are preserved; configurations without an
`askEnabled` setting also default to disabled.

### Image background and animation

Describe how you'll use the image. The AI chooses the background and format
per call, respecting any explicit preferences. No separate switches are needed.
For example, a sticker for use over photos can be a transparent PNG, while a
looping loading indicator can be a GIF. Still images default to PNG.

- `transparent_background`: `true` requests transparency, `false` requests an
  opaque background. If omitted, the image model decides. The saved path
  includes size and background information when the service reports them.
- `gif`: `{}` requests the defaults (9 frames, 200 ms each). The AI can also
  specify `frame_count` (2–16) and `frame_duration_ms` (20–2,000). For GIF edits,
  use still references such as a regular sprite sheet, not the GIF itself.

The bundled `gpt-image-prompts` skill covers GPT Image 2 and 2.5. It explains
how to describe transparent edges, motion paths, seamless loops, and what to
preserve in an edit. Framing cues guide composition, not exact pixel dimensions.
To get a prompt without generating an image, try:

```text
/skill:gpt-image-prompts Write a prompt for a looping loading icon that works over photos.
```

GIF output is [experimental upstream](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/features/src/lib.rs).
Availability depends on the selected image model, backend and account. The tool
checks the file signature before saving and never retries or switches models automatically.

### Images 2.5 availability

OpenAI [announced Images 2.5 on September 8, 2026](https://openai.com/index/introducing-chatgpt-images-2-5/).
The model IDs are `gpt-image-2.5-flare` and `gpt-image-2.5-sunburst`, not
`gpt-image-2.5`. This extension sends the selected ID to the existing Codex
subscription generation/edit endpoints, not the public paid Images API.
Both new IDs have mock request coverage. A single `gpt-image-2.5-sunburst`
generation passed an `openai-codex` OAuth live smoke test on **2026-11-09**; Flare and
image editing remain unverified live. Account availability depends on the Codex
rollout. If the backend rejects a new model, select `gpt-image-2` in **Image model**.
There is no silent fallback or automatic retry that could generate a second image.

The existing conservative size limits, five-reference limit, and
`auto`/`low`/`medium`/`high` quality choices are retained for the subscription
backend; additional public API options are not assumed to be supported.

## How it works

- Reuses Pi's subscription OAuth logins — no API key, MCP server, or separate
  search provider; `openai` and `openai-codex` credentials stay isolated
- Tokens are resolved per call inside Pi, never stored in settings or tool results
- `codex_ask` uses Pi's authenticated model completion API so provider overrides,
  token refresh, and transport remain inside the model registry. OAuth is checked
  again before completion; `openai` HTTP delegation also refuses actual `sk-` API
  keys even if the registry's OAuth snapshot became stale
- Codex backend requests honor resolved base URLs only on the exact HTTPS
  `chatgpt.com` origin and reject URL credentials and redirects. The backend
  client defaults to `originator: pi` and `version` from the running Pi SDK.
  Provider headers can override these defaults or remove them with `null`;
  mandatory authentication headers are rebuilt from the selected Codex credentials

## Validation and development

The 0.7.0 regression suite uses Pi 1.11.0's real model registry and both
Responses adapters with mock HTTP. It covers text/vision, model selection,
reasoning levels, stale OAuth, credential isolation, headers, SSE quota events,
polling and reset outcomes. These tests use offline fixtures, not a live subscription.
Strict JSON output, location, image search settings, image backgrounds and
experimental GIF generation/editing were checked against the Codex 0.179.0
request types only.

**Separate live search check, 2026-12-22:** With Pi's version header, indexed
paper search worked with `gpt-6.2-sol`, `gpt-6.2-astra` and `gpt-6.3-astra`.
Sending `gpt-5.6-luna` or `deepseek-flash` as the request's `model` worked for
web search but returned HTTP 403 for papers. With `deepseek-flash` as the active
model in an isolated Pi context and the unmodified Codex catalog, `codex_search`
returned 12 paper references in one request with no chat completion. This tested
the search endpoint, not DeepSeek inference.

**Earlier live smoke test, 2026-11-09:** existing `openai-codex` OAuth successfully handled
standalone text, vision input, web search and opening a returned reference,
a structured time lookup, WHAM usage and reset-card reads, and one PNG generation
with `gpt-image-2.5-sunburst`. The PNG signature and dimensions were checked, and
the vision call correctly described the generated image. Ordinary OpenAI API-key
authentication was also confirmed to be refused before subscription delegation.

The `openai` ChatGPT OAuth path remains mock-covered only; it was not
live-tested without that login. Flare generation, image editing, other search
families, priority tier, and reset-card redemption were not live-tested in this
smoke run. No login/settings were changed and no reset card was consumed.
These results are account-scoped, not a guarantee of availability for every account.

```bash
bun install
bun run lint
node --import tsx --test tests/codex-api.test.ts tests/codex-api-oauth.test.ts
bun run check:privacy
bun run check
bun run pack:codex-api
pi -e ./extensions/codex-api/index.ts
```

Development SDK versions are pinned to Pi 1.11.0. Pi-provided runtime packages
remain external in `dist/codex-api/index.min.js`; the npm staging package also
contains its linked source map, both READMEs, license, and prompting skill.
