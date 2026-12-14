# Pi Extensions

[![CI](https://github.com/99percentpeople/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/99percentpeople/pi-extensions/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/99percentpeople/pi-extensions)](LICENSE)

A focused collection of extensions for the [Pi coding agent](https://pi.dev/).
Add desktop automation, background tasks, remote SSH workspaces, PowerShell support, Codex subscription
tools, cursor effects, folded reasoning, or a compact todo workflow without
installing an all-in-one bundle.

Each active extension is published and versioned independently. Install only the
capabilities you need.

## Contents

- [Packages](#packages)
- [Quick start](#quick-start)
- [Compatibility](#compatibility)
- [Extension guide](#extension-guide)
- [Shared infrastructure](#shared-infrastructure)
- [Development](#development)
- [Publishing](#publishing)
- [Uninstall](#uninstall)

## Packages

### Extensions

| Extension | npm | What it adds |
| --- | --- | --- |
| [Background Tasks](extensions/background-tasks/README.md) | [![background-tasks](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-background-tasks?label=background-tasks)](https://www.npmjs.com/package/@99percentpeople/pi-background-tasks) | Pipe and PTY background tasks with attach, logs, waits, input, signals, and local or SSH-backed execution |
| [Rewrite](extensions/rewrite/README.md) | Local package | Bash previews, grouped search hits and incremental edit retries locally and over SSH |
| [Codex API](extensions/codex-api/README.md) | [![codex-api](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-codex-api?label=codex-api)](https://www.npmjs.com/package/@99percentpeople/pi-codex-api) | Native Astra audio, media reuse, image generation, search, live Codex quota, and Fast mode |
| [Computer Use](extensions/computer-use/README.md) | [![computer-use](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-computer-use?label=computer-use)](https://www.npmjs.com/package/@99percentpeople/pi-computer-use) | Control a local or remote desktop and verify changes with screenshots or Windows UI Automation |
| [Cursor Effect](extensions/cursor-effect/README.md) | [![cursor-effect](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-cursor-effect?label=cursor-effect)](https://www.npmjs.com/package/@99percentpeople/pi-cursor-effect) | Configurable status cursor effects, elapsed time, output tokens, and throughput metrics |
| [PowerShell Adapter](extensions/pwsh-adapter/README.md) | [![pwsh-adapter](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-pwsh-adapter?label=pwsh-adapter)](https://www.npmjs.com/package/@99percentpeople/pi-pwsh-adapter) | PowerShell 7 or Windows PowerShell 5.1 for Pi's shell and background tasks on Windows |
| [SSH Remote](extensions/ssh-remote/README.md) | [![ssh-remote](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-ssh-remote?label=ssh-remote)](https://www.npmjs.com/package/@99percentpeople/pi-ssh-remote) | Remote Unix or Windows workspaces through OpenSSH, `ssh2`, or a custom remote shell |
| [Thinking Fold](extensions/thinking-fold/README.md) | [![thinking-fold](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-thinking-fold?label=thinking-fold)](https://www.npmjs.com/package/@99percentpeople/pi-thinking-fold) | Timed, collapsible live-tail previews for long reasoning traces |
| [Todo](extensions/todo/README.md) | [![todo](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-todo?label=todo)](https://www.npmjs.com/package/@99percentpeople/pi-todo) | Atomic whole-plan updates, dependencies, reminders, and a read-only TUI widget |

### Shared libraries

| Library | npm | Purpose |
| --- | --- | --- |
| [`@99percentpeople/pi-shared-settings`](packages/shared-settings/README.md) | [![shared-settings](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-shared-settings?label=shared-settings)](https://www.npmjs.com/package/@99percentpeople/pi-shared-settings) | Shared `/99settings` menu and namespaced settings store |
| [`@99percentpeople/pi-workspace-files`](packages/workspace-files/README.md) | [![workspace-files](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-workspace-files?label=workspace-files)](https://www.npmjs.com/package/@99percentpeople/pi-workspace-files) | Binary workspace I/O protocol shared by Codex API and SSH Remote |

The shared libraries are runtime dependencies, not Pi extensions. They register
no tools or commands on their own.

## Quick start

### Install an extension

Choose one or more packages:

```bash
pi install npm:@99percentpeople/pi-background-tasks
pi install npm:@99percentpeople/pi-codex-api
pi install npm:@99percentpeople/pi-computer-use
pi install npm:@99percentpeople/pi-cursor-effect
pi install npm:@99percentpeople/pi-ssh-remote
pi install npm:@99percentpeople/pi-thinking-fold
pi install npm:@99percentpeople/pi-todo
```

On Windows, add the PowerShell adapter when Pi's `bash` tool and Background
Tasks should both use PowerShell syntax:

```powershell
pi install npm:@99percentpeople/pi-pwsh-adapter
```

### Common setups

#### Remote workspace with attachable PTY tasks

```bash
pi install npm:@99percentpeople/pi-background-tasks
pi install npm:@99percentpeople/pi-ssh-remote
pi --ssh devbox:/srv/project
```

SSH Remote uses your existing OpenSSH aliases and credentials. The same
Background Tasks workflow can then run `htop`, `lazygit`, `nvim`, or another TUI
on the remote host without leaving the current Pi conversation.

#### Codex subscription tools

```bash
pi install npm:@99percentpeople/pi-codex-api
```

Sign in to Pi's `openai-codex` provider. No OpenAI API key or MCP server is
required. To use the tools while another provider is active, enable **Other
providers** in `/99settings`.

#### Todo replacement

Remove another extension that owns the same `todo` tool before installing this
one:

```bash
pi remove npm:@juicesharp/rpiv-todo
pi install npm:@99percentpeople/pi-todo
```

### Configure installed extensions

Open the shared settings menu:

```text
/99settings
```

Only installed extensions that expose settings appear in the menu. Type to
search the current menu by plugin name, setting label, or description, just like
Pi's `/settings`. Submenus have their own search; returning restores the parent
query and selection. Use ↑/↓ to navigate, Enter to change, and Esc to go back.

## Compatibility

Background Control protocol v2 integrations require this minimum set:

| Package | Minimum version |
| --- | --- |
| `@99percentpeople/pi-background-tasks` | `2.0.0` |
| `@99percentpeople/pi-ssh-remote` | `0.5.0` |
| `@99percentpeople/pi-pwsh-adapter` | `1.1.0` |

Background Tasks works by itself. SSH Remote and the PowerShell Adapter matter
only when those integrations are installed. Background Tasks 2.x rejects
unnamed protocol-v1 providers so an active remote workspace cannot silently
fall back to a local process.

## Extension guide

### Background Tasks

Run intentionally asynchronous finite commands, long-lived services, and
interactive terminal programs without blocking the foreground Pi session.
Use background execution only when the user requests it, the process must remain
available for later interaction, or Pi can do useful independent work while it
runs. A command being slow is not enough by itself; when its result is required
before work can continue, use foreground `bash` with an appropriate timeout.

| Tool | Purpose |
| --- | --- |
| `bg_start` | Start a pipe or PTY task |
| `bg_wait` | Wait once for a finite task and return its latest pipe log line |
| `bg_status` | Inspect task state, launch metadata, and latest pipe log line |
| `bg_logs` | Read full retained pipe or PTY output |
| `bg_send` | Send text, terminal keys, EOF, or an execution-environment signal |
| `bg_kill` | Terminate a running or disconnected adapter-owned task |

Type `/bg` followed by a space to see subcommands. Press Enter on `/bg` or
`/bg attach` for the same task list. To stay in the editor, type `/bg a`,
press Tab to complete `attach`, then Tab again to complete the task ID.
Press Enter to attach directly.

- `/bg` or `/bg attach [id or name]` opens a PTY, follows pipe output or shows
  a retained snapshot. Press `Ctrl+]` to detach.
- `/bg kill [id or name]` force-stops a running or disconnected task.
  Omit the target to choose from a list.

Task names can be used anywhere an ID is accepted. Same-task calls emitted in
one model response execute in source order, while independent task chains run
in parallel. PTY support uses `node-pty`; systems without a compatible native
binary may require a C/C++ toolchain.

On Pi 1.5.0 and newer, all tasks can report completion while the current
run continues. A task can start an extra turn only if `bg_start` sets
`wakeAgent=true` and **Allow agent wake-up** is on in `/99settings`.
Permission defaults to on and each task defaults to off. Pi never adds
missed notifications to your next prompt.

[Read the Background Tasks documentation →](extensions/background-tasks/README.md)

### Rewrite

Rewrite groups search hits by file and previews long Bash output. Expand a
preview for its log reference or use `/rewrite` for Bash statistics. In
`/99settings` → **Rewrite**, choose the Bash mode, preview size and **Edit retry**.
When an edit fails to match, the model can resend only the corrected blocks.
Pi checks the whole batch before writing.

[Read the Rewrite documentation →](extensions/rewrite/README.md)

### SSH Remote

Keep Pi local while routing workspace operations to a remote Unix or Windows
host. SSH Remote handles:

- `read`, `write`, `edit`, and `bash`;
- optional `grep`, `find`, and `ls` tools;
- user `!` and `!!` commands;
- binary workspace files used by Codex API;
- Background Tasks PTY and signal control.

Auto transport selection uses managed OpenSSH multiplexing on Linux and macOS,
and a persistent `ssh2` connection with OpenSSH compatibility fallback on
Windows. Both transports support `ProxyJump`; explicit OpenSSH mode also keeps
native `ProxyCommand` behavior.

Use the same target and options at startup and in the editor. With a
[configured Paxri channel](extensions/ssh-remote/README.md#named-channels-and-resume),
these pairs are equivalent.

| Start Pi | Inside Pi |
| --- | --- |
| `pi --ssh devbox:/srv/project` | `/ssh connect devbox:/srv/project` |
| `pi --ssh paxri/devbox:~/project` | `/ssh connect paxri/devbox:~/project` |
| `pi --ssh devbox:~/project --rsh-channel paxri` | `/ssh connect devbox:~/project --rsh-channel paxri` |
| `pi --ssh devbox --rsh 'paxri exec --pipe'` | `/ssh connect devbox --rsh 'paxri exec --pipe'` |

The last pair uses a one-off launcher and needs no saved channel.
Add `--rsh-pty 'paxri exec'` to enable background PTYs.
Pi checks command arguments, binary I/O and exit codes before activating a
channel. On Esc or timeout, it uses a second invocation of the launcher to
stop the remote shell command.

Session state records the target, channel identity, remote platform, shell, and cwd. Resume and
branch navigation restore that state transactionally, while failures block
remote tools instead of falling back to Pi's local workspace.

Type `/ssh` followed by a space for subcommands. `/ssh <target>` still works
as a shortcut. For a host named like a subcommand, use `/ssh connect status`.

| Command | Purpose |
| --- | --- |
| `/ssh` or `/ssh status` | Check the current local or remote environment |
| `/ssh connect <target> [options]` | Connect or switch directly |
| `/ssh cd <path>` | Change the persistent remote cwd without reconnecting |
| `/ssh reconnect` | Reconnect the active target |
| `/ssh exit` | Return explicitly to the local workspace |
| `/ssh forget-password [all]` | Forget cached passwords for this session or all sessions |

Model-facing environment controls are disabled by default. When enabled,
`ssh_status` lists configured channels and `ssh_connect` accepts targets such
as `paxri/devbox`. Model-triggered password input has a 60-second deadline.
Manual connections can wait until the user responds.

[Read the SSH Remote documentation →](extensions/ssh-remote/README.md)

### PowerShell Adapter

This Windows-only extension:

- prefers PowerShell 7 (`pwsh.exe`);
- falls back to Windows PowerShell 5.1 (`powershell.exe`);
- routes Pi's Bash backend and Background Tasks through the same runtime;
- configures UTF-8 input and output;
- preserves interactive PTY behavior.

Without the adapter, Background Tasks follows Pi's configured Bash resolution,
including Git Bash on Windows.

[Read the PowerShell Adapter documentation →](extensions/pwsh-adapter/README.md)

### Codex API

Use a ChatGPT Codex subscription from Pi without an API key.

| Tool or command | Purpose |
| --- | --- |
| `read` | Listen to audio files in the current conversation with `openai-codex/gpt-6.3-astra` |
| `codex_image` | Generate or edit images with AI-selected backgrounds and PNG or short GIF output, without overwriting files |
| `codex_search` | Search the web, papers or images, filter sources, navigate pages, capture PDFs, and query finance, weather, sports or time |
| `/codex` or `/codex usage` | Refresh quota, plan information, and reset cards |
| `/codex redeem` | Confirm and redeem an available reset card |

Requires **Pi 1.11.0 or newer**. Select `openai-codex/gpt-6.3-astra` with `/model`,
then ask Pi to listen to a workspace file. The current model gets the audio
in its normal tool result, without a separate transcription or model call.
Where supported, Codex chat and `codex_image` edits reuse large media uploads.
See [media limits and upload behavior](extensions/codex-api/README.md#native-audio-and-file-references).

**Search, image generation/editing, native audio, quota, and reset cards require `/login openai-codex`.**
After login, type `/codex` followed by a space to see subcommands and use Tab to complete one.
The `openai` token is never sent to those endpoints. Codex quota updates from
stream events and response headers, with optional polling for stale data.
Enable **Other providers** to use the tools from a third-party or API-key model.
Any authorized model can call `codex_search` directly, including for papers,
without switching models or selecting a chat default.

The **Tools** submenu in `/99settings` toggles Search and Image.
Fast mode and Answer detail cover both subscription text transports, not normal
API-key traffic. When SSH Remote is active, generated files, images and audio
use the remote binary workspace provider instead of a local staging directory.

[Read the Codex API documentation →](extensions/codex-api/README.md) ·
[中文文档 →](extensions/codex-api/README.zh-CN.md)

### Computer Use

Ask Pi to **operate a desktop and show what changed** on Windows, Linux
(X11 or Wayland) or macOS. Work locally or follow the active [SSH Remote](#ssh-remote) workspace.

> Draw three lines on the blank canvas, check each stroke, and show me only the changed area.

- **Watch the action.** An animated pointer tracks the shared mouse. The control
  banner stays visible on the desktop but out of Pi's screenshots.
- **Queue and verify.** Pi can work while [actions and sequences](extensions/computer-use/REFERENCE.md#queue-and-results)
  run in order. It receives combined results and screenshots automatically (Pi 1.5.0+).
  Send up to 128 steps in one request and compare up to 16 screen regions.
  A compatible persistent helper compares pixels on the target and can return only the changed crop.
  Register a [watch](extensions/computer-use/REFERENCE.md#watch-a-transition) before input to observe a transition, or [use `waitUntil` inside a sequence](extensions/computer-use/REFERENCE.md#cross-window-sequences) to bind a window and a control for later input.
- **Operate windows and controls.** Arrange windows, find accessible controls
  using UIA, AX or AT-SPI, and insert long text. Pi can use desktop input or
  optional browser operations. Clipboard access and foreground CDP input are
  separate opt-ins.

Install `npm:@99percentpeople/pi-computer-use` or [build the bridge from source](extensions/computer-use/REFERENCE.md#building-from-source). Run
`/computer preview` to see the indicator without sending input. Desktop access
is enabled by default. Use `/computer view` for observation only and
`/computer stop` to revoke access. Windows requires the same unlocked session.
Pi fetches the verified Rust bridge from npm only on first explicit use for
[the target OS and CPU](extensions/computer-use/REFERENCE.md#desktop-requirements):
Windows, Linux or macOS 14+, on x64 or ARM64. SSH targets need no internet access.

On [Wayland](extensions/computer-use/REFERENCE.md#linux-wayland), approve one
monitor in the target desktop's sharing dialog. Capture uses PipeWire and
GStreamer; keyboard input also needs AT-SPI. The default **Accessibility controls**
permission includes AT-SPI windows and controls on other monitors. Use the
system sharing controls instead of the animated indicator, preview or Esc shortcut.

[Quick start and examples →](extensions/computer-use/README.md#quick-start)

### Cursor Effect

Style Pi's main working, retry, compaction, and branch-summary cursors without
changing tool loaders, widgets, messages, or model events. Built-in themes
include Default, Claude Code, and Codex; Custom mode exposes independent loader
and label controls. Every theme supports task elapsed time, output-token counts,
approximate live throughput, and a completion summary with average throughput.

[Read the Cursor Effect documentation →](extensions/cursor-effect/README.md)

### Thinking Fold

When Pi hides thinking, long traces show a timed live tail, then collapse to
`Thought for xx.xs`. Use Pi's thinking shortcut (default `Ctrl+T`) to switch
all blocks, or click one block in fullscreen mode. Pi remembers the global
choice. The extension never edits stored messages or reasoning signatures.

[Read the Thinking Fold documentation →](extensions/thinking-fold/README.md)

### Todo

The `todo` tool writes one authoritative `tasks[]` snapshot instead of issuing
per-task CRUD calls. It supports:

- stable model-facing keys and same-call dependencies;
- sparse updates for existing tasks;
- stale-revision and dependency-graph validation;
- omission-based deletion with no archive or cancelled state;
- branch-aware persistence and compaction checkpoints;
- a read-only widget with configurable reminders.

Completed tasks remain visible for the current response and are removed before
the next response unless unfinished work still depends on them.

Pi's tool shortcut (default `Ctrl+O`) toggles tool results and the Todo and
Background Tasks panels together. In fullscreen mode, click a tool row to
toggle that result, or a panel heading or task row to toggle just that panel.

[Read the Todo documentation →](extensions/todo/README.md)

## Shared infrastructure

### Shared settings

Configurable extensions share one atomically written file:

```text
~/.pi/agent/99extensions.json
```

| Namespace | Main settings |
| --- | --- |
| `background-tasks` | Collapsed task count, output previews and permission to wake the agent |
| `codex-api` | Tool switches, Answer detail, Fast mode, usage monitoring, provider access, search, and image quality |
| `computer-use` | Read-only mode, control indicator and automatic SSH desktop checks |
| `cursor-effect` | Themes, custom loader/label effects, and runtime metrics |
| `ssh-remote` | Transport, password behavior, and AI controls |
| `rewrite` | Bash mode and preview size |
| `thinking-fold` | Fold threshold and streaming/completed display behavior |
| `todo` | Widget size, dependency numbers, and reminder interval |

<details>
<summary>Example <code>99extensions.json</code></summary>

```json
{
  "background-tasks": {
    "collapsedTaskLimit": 0,
    "outputPreview": "finished",
    "allowAgentWake": true
  },
  "codex-api": {
    "searchEnabled": true,
    "imageEnabled": true,
    "fastMode": false,
    "responseVerbosity": "auto",
    "usageStatus": true,
    "allowOtherProviders": false,
    "searchMode": "auto"
  },
  "ssh-remote": {
    "transport": "auto"
  },
  "thinking-fold": {
    "foldThreshold": 5,
    "streamingBehavior": "auto",
    "completedBehavior": "auto"
  },
  "todo": {
    "collapsedTaskLimit": 3,
    "showDependencyNumbers": true,
    "reminderInterval": 3
  }
}
```

</details>

### Workspace files

`@99percentpeople/pi-workspace-files` defines the binary workspace I/O protocol
used by Codex API and SSH Remote. Consumers request the active file system and
fall back to a workspace-confined local Node.js backend when no remote provider
claims it.

The protocol covers native path resolution, buffered or streaming binary
reads/writes, directory creation, existence checks, and cancellation.

[Read the Workspace Files documentation →](packages/workspace-files/README.md)

## Development

The repository is a private Bun 1.3.14 workspace containing independently
published source packages. The three Pi development SDKs are pinned to **1.11.0**;
Pi/runtime packages remain external in published bundles. TypeBox tools wrap
Pi's published `StringEnum` with `Type.Unsafe<T>` where needed to retain static
parameter inference across the newer pi-schema and Pi's extension view.

### Install, build, and test

```bash
bun install --frozen-lockfile
bun run build:all
bun run check
bun run pack:check
```

`bun run check` runs the privacy scanner, strict TypeScript checking, and the
unit/integration test suite. The privacy scanner rejects developer-specific
paths, accounts, hosts, emails, private IPs, and credential-shaped material in
committed test and e2e fixtures.

### Build output

Builds never create package-local `dist/` directories. Each complete npm staging
package is generated under the repository root:

```text
dist/<package-name>/
├── index.min.js
├── index.min.js.map
├── package.json
├── README.md
└── LICENSE
```

Shared libraries additionally include declarations; package-specific skills or
JSON assets are copied beside the runtime entrypoint. Root `dist/` is ignored by
Git and rebuilt from release tags.

Pi core packages stay external as peers. For local TUI checks, load the source
entries below, not `dist/<package-name>/index.min.js` inside this checkout.
Compiled ESM can resolve the workspace's separate Pi dev dependencies instead
of the running host, losing live widget keybindings and thinking timers. Test
packaged output outside the workspace with only the declared runtime
dependencies installed, as in a Pi-managed npm installation.

### Load source directly

```bash
pi -e ./extensions/background-tasks/index.ts
pi -e ./extensions/codex-api/index.ts
bun run --cwd extensions/computer-use build:native
pi -e ./extensions/computer-use/index.ts
pi -e ./extensions/cursor-effect/index.ts
pi -e ./extensions/ssh-remote/index.ts --ssh devbox:/srv/project
pi -e ./extensions/rewrite/index.ts
pi -e ./extensions/thinking-fold/index.ts
pi -e ./extensions/todo/index.ts
```

On Windows:

```powershell
pi -e ./extensions/pwsh-adapter/index.ts
```

### Repository layout

| Path | Contents |
| --- | --- |
| `extensions/` | Nine independently packaged Pi extensions |
| `packages/` | Shared settings and workspace-file runtime libraries |
| `tests/` | Unit and optional live integration tests |
| `e2e/` | Local and remote Windows smoke tests |
| `scripts/` | Build, privacy, and package validation scripts |
| `promo/` | Demo assets used by package documentation |

Windows SSH integration requires a live test host. See
[`tests/README.md`](tests/README.md) for the integration suite and
[`e2e/README.md`](e2e/README.md) for local/remote smoke tests.

## Publishing

[`.github/workflows/publish.yml`](.github/workflows/publish.yml) publishes only
from package-specific tags through npm Trusted Publishing and GitHub Actions
OIDC. No `NPM_TOKEN` is required.

Configure a Trusted Publisher separately for each published package, including
`@99percentpeople/pi-computer-use-native` as well as `@99percentpeople/pi-computer-use`:

- **Provider:** GitHub Actions
- **Organization or user:** `99percentpeople`
- **Repository:** `pi-extensions`
- **Workflow filename:** `publish.yml`
- **Allowed action:** `npm publish`

Tags use the source directory name followed by the exact package version:

```text
background-tasks-v2.1.0
codex-api-v0.2.9
computer-use-v0.1.1
ssh-remote-v0.5.3
workspace-files-v0.1.1
```

A `computer-use-vX.Y.Z` tag publishes six platform versions under the **same**
`@99percentpeople/pi-computer-use-native` name. Each has a platform suffix and
matching dist-tag, e.g. `X.Y.Z-linux-arm64` tagged `linux-arm64`. The workflow
checks the exact tarballs on npm before publishing the TS extension at `X.Y.Z`.
Do not publish a partial development build. For a first release, ensure the
scope and Trusted Publishing configuration allow publishing both names.

To release a package:

1. Update its source `package.json` version and any internal dependency pins.
2. Update package documentation when behavior changed.
3. Run `bun run pack:check`.
4. Commit and push the release changes.
5. Create and push the matching tag.

```bash
git tag ssh-remote-v0.5.3
git push origin master ssh-remote-v0.5.3
```

Publish shared libraries before extensions that require their new versions. The
workflow rejects tags that do not exactly match the selected package's
`package.json`.

## Uninstall

```bash
pi remove npm:@99percentpeople/pi-background-tasks
pi remove npm:@99percentpeople/pi-codex-api
pi remove npm:@99percentpeople/pi-cursor-effect
pi remove npm:@99percentpeople/pi-pwsh-adapter
pi remove npm:@99percentpeople/pi-ssh-remote
pi remove npm:@99percentpeople/pi-thinking-fold
pi remove npm:@99percentpeople/pi-todo
```

## License

[MIT](LICENSE)

## About this fork

This fork diverges from upstream `99percentpeople/pi-extensions` only in `extensions/codex-api`, plus a workflow that publishes it for `git:` installs.

Code changes that must survive an upstream rebase are tagged `// FORK(<name>): <why>`; run `rg "FORK\("` to list them.

### Give each model its own tool set

Upstream declares `codex_search` and `codex_image` to every model and only refuses the call when the active model cannot use them.
It does not account for other web search tools the user may have, such as an Exa MCP server, so a ChatGPT model sees both those and `codex_search` and may pick the other one.

**Change:** the tool set now follows the current model.

- A native Codex model (ChatGPT subscription OAuth) gets the Codex tools in place of the tools listed in the new `hideToolsForCodexModels` setting. Calls to those tools, including indirect ones from codemode, are blocked.
- A model that may not call Codex tools does not see them.

The Codex tools carry a `prepareLoadout` hook that leaves these declarations out of each request.
The active tool set is never changed, so tools the user turned on or off stay as they are.
Pi reruns the hook whenever tools are set or registered, such as when an MCP server connects; on a model or settings change the extension sets the unchanged tool list to rerun it.

`hideToolsForCodexModels` is empty by default, so nothing changes until it is set in `~/.pi/agent/99extensions.json`:

```json
{
  "codex-api": {
    "hideToolsForCodexModels": ["mcp__exa__web_search_exa", "mcp__exa__web_fetch_exa"]
  }
}
```

The rule is `hiddenToolDeclarations` in `extensions/codex-api/features.ts`; the hook and its wiring are in `extensions/codex-api/index.ts`.

## How to use this fork

A workflow (`.github/workflows/publish-codex-api-dist.yml`) tests and builds `codex-api` on every push to `master` and commits the build output to the `dist` branch.
Install that branch in place of the npm package:

```bash
pi remove npm:@99percentpeople/pi-codex-api   # if installed
pi install git:github.com/Xuanyiyiren/pi-extensions@dist
```

To update, run `pi update --extensions`.
To follow upstream, rebase `master` onto `upstream/master` and push with `--force-with-lease`; the workflow rebuilds `dist`.

To work on the code, build locally and install the build output by path instead.
Pi loads a local package from its path without copying it.

```bash
bun install
bun run build:packages
bun run --cwd extensions/codex-api build
pi install "$PWD/dist/codex-api"
```

After each change, rerun the last build command and `/reload` Pi or start a new session.
