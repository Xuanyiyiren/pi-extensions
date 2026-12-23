# Computer Use

[![npm](https://img.shields.io/npm/v/%4099percentpeople%2Fpi-computer-use?label=npm)](https://www.npmjs.com/package/@99percentpeople/pi-computer-use)

Let Pi operate your desktop and show you what changed.

> Draw three lines on the blank canvas, check each stroke, and show me only the changed area.

- Pi can keep working while the desktop runs [queued actions](https://github.com/99percentpeople/pi-extensions/blob/master/extensions/computer-use/REFERENCE.md#queue-and-results). Inputs, sequences and waits return task IDs immediately. When only a screenshot or check is needed, Pi collects it before the next model request without a separate `tasks` call. Independent work can continue. Desktop reads wait for earlier actions; stop interrupts them.
- Watch the animated pointer while Pi clicks, drags and types. Pi can choose curved travel or precise straight segments, including continuous polylines.
- [Compare pixels](https://github.com/99percentpeople/pi-extensions/blob/master/extensions/computer-use/REFERENCE.md#verify-changes-and-wait-for-conditions) in a window or region. Use `diffOnly:true` with `verifyChange` or a `changed` wait or watch to see just the changed area. A compatible persistent worker keeps the baseline on the target and sends only that crop, or no image if identical. `verifyRegions` checks up to 16 areas in one capture.
- Register a [one-shot `watch`](https://github.com/99percentpeople/pi-extensions/blob/master/extensions/computer-use/REFERENCE.md#watch-a-transition) before an action to observe a transition, even during a sequence. Use `waitUntil` instead to gate subsequent actions on a condition. Check `matched`; a timeout never replays input.
- Use `$element.centerX`, `$element.bottom + 10` and other [control coordinates](https://github.com/99percentpeople/pi-extensions/blob/master/extensions/computer-use/REFERENCE.md#native-control-coordinates) for pointer input, captures and verification with a native control reference and its window (Windows, macOS and X11).
- [Bind windows and controls in one sequence](https://github.com/99percentpeople/pi-extensions/blob/master/extensions/computer-use/REFERENCE.md#cross-window-sequences). A `waitUntil` step can name a window `$dialog`, then `controlAppeared` or `controlState` can name a unique control `$cancel`. Use `window:"$dialog"`, `element:"$cancel"` and `$element.*` on a later pointer step. The helper checks the reference again. Closing the window expires both bindings.
- Focus the editor before typing. One `type` targets one field and never transfers remaining characters to another receiver. If focus changes, inspect what arrived before continuing.
- Manage windows and operate inspected UIA, AX or AT-SPI controls without bringing the window to the front. On Windows, `Button` and `ControlType.Button` match the same role. Control waits search as far as `find`. A search marked `scanIncomplete` cannot establish that an item is missing.
- Type long text or use direct editor insertion with optional target-side verification.
- When supported, specify `window` to follow keyboard focus inside it. `inputFocusId` identifies the original receiver. A fresh `focusId` can pin the current field. Check `focusRole`, `textInput`, `nativeInsert` and Windows `imeMode` when available; use `focus` if uncertain. A new dialog needs its own target; never reuse the previous field's ID.
- Pi can choose desktop input, native controls or optional browser operations. With a local CDP debugging port, `action:"browser"` can [find any HTML tag or ARIA role](https://github.com/99percentpeople/pi-extensions/blob/master/extensions/computer-use/REFERENCE.md#read-only-browser-inspection), including on internal pages. `find` returns container previews and link addresses. Use `read` on a container for its text and links, or search inside it. Returned URLs include credentials, query parameters and fragments, which can reach the model and session history. Results are paged (default 50, up to 200, 32 KiB per page); pass `nextOffset` as `offset` to continue. No whole-page DOM dump.
- Browser input and clipboard access are separate opt-ins. For browser input use a `dom:` reference, the foreground `window`, `tab` and a listed `click`, `focus` or `type` operation.

## Quick start

```sh
pi install npm:@99percentpeople/pi-computer-use
```

Requires Pi 1.5.0 or newer for completion notifications. Run `/reload` in Pi, then `/computer status` to check the target.

**Upgrading from 0.2:** Inputs and waits now return a task ID. Use the automatic completion receipt to check the outcome. Replace an attached `waitFor` with a separate `watch` before the triggering action, or use `waitUntil` to block later input until a condition holds. Prefix coordinate variables with `$` (for example, `$window.centerX` instead of `window.centerX`).

Type `/computer` followed by a space to see subcommands. Use ↑/↓ and Tab to complete one. For a new session, type `/computer start +` to see temporary permissions.

| Command | What it does |
| --- | --- |
| `/computer` or `/computer status` | Check desktop availability without starting a session |
| `/computer preview` | Preview the indicator without sending input |
| `/computer view` | Observe only |
| `/computer start` | Start or resume control |
| `/computer features` | Show active feature settings, or defaults if idle |
| `/computer start +paste +browserInput` | Open a new session with temporary paste and foreground browser operations enabled |
| `/computer start +clipboardRead +clipboardWrite +paste` | Enable clipboard operations, including reading text into the session |
| `/computer stop` | Stop and block further access until you resume |

A queued task has not necessarily run. Check its receipt and the app state before acting on a result. A failed action, failed registration or unmet `waitUntil` cancels later queued actions. Once armed, a watch reports independently; `unwatch` cancels just that watch. Pi closes control automatically at the end of the run. To interrupt, use `/computer stop`, or press **Esc** on the controlled desktop while Pi's indicator is visible. On Wayland, use the system sharing controls instead of Esc. In Pi, click a result in fullscreen mode to expand its details and screenshots, or use the tool shortcut (default **Ctrl+O**) to toggle all results.

Set defaults in `/99settings` → **Computer Use** → **Permissions**. Scope is fixed at session start; stop before changing it. `clipboardRead`, `clipboardWrite`, `paste` and `browserInput` are off by default. Clipboard `read` exposes text to the model and session history. `status` reports formats only. `copy` replaces the target clipboard with the selection, `paste` uses its existing contents, and `clear` removes all formats. These operations do not return the contents. For supplied text, use `type` with `method: "paste"`, standalone or in a sequence. This needs only `+paste` with keyboard enabled. Feature switches apply to this tool, not other tools or applications.

Supports Linux (X11 and Wayland), Windows (same unlocked session) and macOS 14+, on x64 and ARM64. X11 needs AT-SPI for literal text and controls. For remote desktops, install [SSH Remote](https://www.npmjs.com/package/@99percentpeople/pi-ssh-remote) 0.8.0 or newer.

**[Wayland](https://github.com/99percentpeople/pi-extensions/blob/master/extensions/computer-use/REFERENCE.md#linux-wayland):** `/computer status` does not prompt. To start, approve one monitor in the target's system dialog. Use `/computer view` for observation only. The target needs XDG Desktop Portal, PipeWire and GStreamer, plus AT-SPI for keyboard input. Use shared-monitor pixels and `focusId`. The system sharing indicator replaces Pi's banner and preview. No XWayland fallback. SSH requires a duplex worker.

Wayland windows and controls use the existing **Accessibility controls** (`controls`) permission, on by default. AT-SPI can expose **accessible apps across the session, including other monitors**. Disable this permission in `/99settings` to exclude window titles and control trees. `wl:` IDs identify AT-SPI windows for inspection, actions and waits, not screen positions. Control actions also need a pointer grant. No window management or window screenshots on Wayland.

Install only the main package. On first explicit use (including `/computer status`), Pi fetches the matching version of `@99percentpeople/pi-computer-use-native` from npm, verifies it and caches the bridge. Automatic SSH checks never download or install anything. The target needs no internet access, Node.js or Rust installation.

Connecting to a server without a desktop is silent. Run `/computer status` or ask Pi to check the desktop to see why it is unavailable. If a desktop is detected, the automatic check can still flag missing capabilities.

[Platform setup, SSH and examples →](https://github.com/99percentpeople/pi-extensions/blob/master/extensions/computer-use/REFERENCE.md)
