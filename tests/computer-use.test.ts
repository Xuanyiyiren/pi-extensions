import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { after, before, test } from "node:test";
import { PNG } from "pngjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { initTheme, ToolExecutionComponent, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, getKeybindings, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import xterm from "@xterm/headless";
import computer from "../extensions/computer-use/index.ts";
import { Takeover } from "../extensions/computer-use/overlay.ts";
import { unixCache } from "../extensions/computer-use/binary.ts";
import { planSequence, schedule } from "../extensions/computer-use/sequence.ts";
import type { ResolveArtifact } from "../extensions/computer-use/artifacts.ts";
import { windowsArchitecture, windowsCache } from "../extensions/computer-use/windows-cache.ts";
import { perform, type Args } from "../extensions/computer-use/computer.ts";
import { approach, coordinate, geometry, travel } from "../extensions/computer-use/coordinates.ts";
import { capabilities, desktopResult, type Desktop, type DesktopWindow, type Focus } from "../extensions/computer-use/desktop.ts";
import { chord, literal } from "../extensions/computer-use/keyboard.ts";
import { authorize, featureDefaults, withGrants } from "../extensions/computer-use/features.ts";
import { createTarget, resolveTarget, type Target } from "../extensions/computer-use/transport.ts";
import { DesktopError, DesktopWorker } from "../extensions/computer-use/worker.ts";
import { RemoteProcessRunner } from "../extensions/ssh-remote/src/transport/client.ts";
import { registerWorkspaceExec, SSH_EXEC_REQUEST } from "../extensions/ssh-remote/src/workspace/exec.ts";

test("live isolated Chromium: native CDP reads a headless profile locally and over both SSH transports without Node", {
  skip: process.env.PI_TEST_COMPUTER_CDP !== "1" || process.platform !== "linux", timeout: 45_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "computer-cdp-"));
  const profile = join(root, "profile");
  // Keep this isolated fixture independent of file:// privileges and networking.
  const longText = "长文😀".repeat(800);
  const fixture = `<!doctype html><meta charset="utf-8"><title>Loading</title>
    <base href="https://example.invalid/catalog/">
    <input aria-label="omitted-name" value="omitted-value" type="password">
    <input id="entry" autofocus value="omitted-value">
    <textarea>omitted-initial</textarea><p contenteditable>omitted-editable</p>
    <button aria-label="Example action">Read only 中文 😀</button>
    ${"<div><span></span></div>".repeat(300)}<button id="late"><span>Nested action</span></button>
    <div id="shadow"></div><script>document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<b>Shadow text</b>'</script>
    <article><h2>First</h2><custom-card role="custom-panel"><a href="../post?id=7&amp;code=CN#view?tab=intro"><span>More</span></a></custom-card>
      <div contenteditable role="searchbox" aria-label="Search here">omitted-editable</div>
      <span aria-hidden="true">omitted-hidden</span><p contenteditable="false">Visible</p></article>
    <div role="article"><a role="menuitem" href="other?access_token=fixture#page=2">More</a></div>
    <section id="long">${longText}</section>
    <section id="list">${Array.from({ length: 225 }, (_, i) => `<a href="item/${i}?description=${"x".repeat(80)}">Item ${i}</a>`).join("")}</section>
    <script>document.title='Pi CDP fixture'</script>`;
  const source = `data:text/html;charset=utf-8,${encodeURIComponent(fixture)}`;
  const chrome = spawn(process.env.PI_TEST_CHROMIUM || "chromium", ["--headless=new", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-dev-shm-usage", "--disable-gpu", "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0", "--user-data-dir=" + profile, source], { stdio: "ignore" });
  const runner = new RemoteProcessRunner();
  const original = process.env.PI_COMPUTER_CDP_PORT;
  t.after(async () => {
    if (original === undefined) delete process.env.PI_COMPUTER_CDP_PORT;
    else process.env.PI_COMPUTER_CDP_PORT = original;
    runner.dispose();
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const done = once(chrome, "exit");
      chrome.kill();
      await done;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  let port = 0;
  for (let i = 0; !port && i < 100; i++) {
    const text = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    port = Number(text.split("\n")[0]);
    assert.equal(chrome.exitCode, null, "Chromium failed to start");
    if (!port) await delay(100);
  }
  assert.ok(port > 0);
  process.env.PI_COMPUTER_CDP_PORT = String(port);
  const binary = fileURLToPath(new URL(`../extensions/computer-use/native/bin/linux-${process.arch}/pi-computer`, import.meta.url));
  const onceNative = (req: object) => JSON.parse(execFileSync(binary, ["once"], {
    input: Buffer.from(JSON.stringify({ ...req, port })).toString("base64") + "\n",
    env: { PATH: "", DISPLAY: "", HTTP_PROXY: "http://example.invalid" }, timeout: 10_000,
  }).toString());
  let tab: string | undefined;
  for (let i = 0; !tab && i < 50; i++) {
    tab = onceNative({ action: "tabs" }).tabs.find((p: any) => p.title === "Pi CDP fixture")?.id;
    if (!tab) await delay(100);
  }
  assert.ok(tab);
  const control = { role: "text" };
  const reference = onceNative({ action: "browserFind", tab, control });
  const late = onceNative({ action: "browserFind", tab, control: { name: "Nested action" } });
  assert.equal(late.elements[0].automationId, "late");
  assert.equal(late.scanIncomplete, false);
  assert.equal(reference.nodes, undefined);
  assert.doesNotMatch(JSON.stringify(reference), /omitted-|data:text|attachShadow/);
  assert.match(JSON.stringify(reference), /Read only 中文 😀/);
  assert.match(JSON.stringify(reference), /Shadow text/);
  assert.equal(reference.elements.length, 50, JSON.stringify(reference));
  assert.equal(reference.resultsLimited, true);
  assert.equal(reference.scanIncomplete, false);
  let uploads = 0;
  for (const mode of ["local", "serve", "once"]) {
    const launches: string[] = [];
    const target = createTarget(mode === "local" ? undefined : { kind: "remote", platform: "unix", target: "devbox", shell: "sh", duplex: mode === "serve",
      run(command, options) {
        assert.doesNotMatch(command, /node|python|swift|debugger|fixture\.html/);
        if (command.includes("mktemp")) uploads++;
        const launch = command.match(/exec "\$bin" (serve|once)/)?.[1];
        if (launch) launches.push(launch);
        return runner.run({ file: "/bin/sh", args: ["-c", command], env: { ...process.env, HOME: root, DISPLAY: "", WAYLAND_DISPLAY: "", XDG_SESSION_TYPE: "" } }, options);
      },
    }, true);
    const read = (args: Args) => perform(target, args, t.signal);
    try {
      const { tabs } = (await read({ action: "browser", operation: "tabs" })).data as { tabs: { id: string; title: string }[] };
      assert.deepEqual(tabs.find(p => p.id === tab), { id: tab, title: "Pi CDP fixture" });
      await assert.rejects(read({ action: "browser", operation: "find", control, tab: "../invalid" }), /Unknown tab ID/);
      await assert.rejects(read({ action: "browser", operation: "find", control, tab: "missing" }), /Unknown tab ID/);
      if (mode !== "local") await assert.rejects(read({ action: "status" }), /No DISPLAY/);
      const result = await read({ action: "browser", operation: "find", tab, control });
      assert.deepEqual(result.data, { ...reference, nextOffset: 50 });
      const find = async (role: string, options: Partial<Args> = {}) =>
        (await read({ action: "browser", operation: "find", tab, control: { role }, ...options })).data as any;
      const contents = async (element: string, limit?: number, offset?: number) =>
        (await read({ action: "browser", operation: "read", tab, element, limit, offset })).data as any;
      const articles = (await find("article")).elements;
      assert.deepEqual(articles.map((row: any) => row.text), ["First More Visible", "More"]);
      assert.deepEqual(articles[0].operations, ["read"]);
      const element = articles[0].element;
      const article = await contents(element);
      assert.equal(article.text, articles[0].text);
      assert.equal(article.links.length, 1);
      assert.equal(article.links[0].href, "https://example.invalid/post?id=7&code=CN#view?tab=intro");
      assert.doesNotMatch(JSON.stringify(article), /omitted-/);
      if (mode === "serve") assert.deepEqual(launches, ["serve"]);
      if (mode === "once") assert.deepEqual(launches, Array(7).fill("once"));
      if (mode !== "local") continue;
      assert.deepEqual((await find("link", { element })).elements, article.links);
      assert.deepEqual((await find("custom-card", { element })).elements, (await find("CUSTOM-panel", { element })).elements);
      assert.equal((await find("custom-panel")).elements[0].text, "More");
      const field = (await find("textbox", { element })).elements[0];
      assert.deepEqual(field, { name: "Search here", "aria-label": "Search here", role: "searchbox", tag: "div" });
      const second = await contents(articles[1].element);
      assert.equal(second.links[0].href, "https://example.invalid/catalog/other?access_token=fixture#page=2");
      assert.equal(second.links[0].hrefRedacted, undefined);
      await assert.rejects(contents(article.links[0].element), /Container unavailable/);
      await assert.rejects(find("link", { element: "dom:" + "0".repeat(24) }), /Container unavailable/);

      const [long, list] = (await find("section")).elements;
      assert.equal(long.textTruncated, true);
      assert.equal(Array.from(long.text).length, 512);
      const first = await contents(long.element, 1);
      const rest = await contents(long.element, 2, first.nextOffset);
      assert.equal(rest.continued, true);
      assert.equal(first.text + rest.text, longText);
      assert.equal(rest.nextOffset, undefined);
      const page = await find("text", { element: list.element, limit: 200 });
      assert.equal(page.elements.length, 200);
      assert.equal(page.nextOffset, 200);
      const last = await find("text", { element: list.element, offset: page.nextOffset });
      assert.equal(last.elements.length, 25);
      assert.equal(last.nextOffset, undefined);
      assert.equal(last.elements.at(-1).name, "Item 224");
      let offset = 0;
      do {
        const links = await find("link", { element: list.element, limit: 200, offset });
        assert.ok(links.elements.length > 0 && links.elements.length < 200);
        assert.ok(Buffer.byteLength(JSON.stringify(links.elements)) <= 32 * 1024);
        for (const link of links.elements) {
          assert.equal(link.name, `Item ${offset}`);
          assert.equal(new URL(link.href).pathname, `/catalog/item/${offset++}`);
        }
        if (!links.resultsLimited) break;
        assert.equal(links.nextOffset, offset);
      } while (offset <= 225);
      assert.equal(offset, 225);
    } finally { await target.close?.(); }
  }
  assert.equal(uploads, 1);
});

// Direct perform() tests use the same registration barrier as DesktopQueue.
async function arm(target: Target, args: Omit<Args, "action">, signal: AbortSignal, lease?: string) {
  const ready = Promise.withResolvers<void>();
  const result = perform(target, { ...args, action: "watch" }, signal, undefined, {
    lease, watch: { signal, ready: ready.resolve },
  }).then(r => r.data as any);
  await Promise.race([ready.promise, result.then(() => assert.fail("watch ended before registration"))]);
  return { result };
}

test("live isolated X11: GTK window, AT-SPI, native edits and session clipboard", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 35_000,
}, async t => {
  const title = "Pi accessibility fixture";
  const app = spawn(process.env.PI_TEST_GTK_PYTHON || "python3", ["-c", `
import gi
import sys
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk
w = Gtk.Window(title=sys.argv[1]); w.set_default_size(360, 240)
w.connect('destroy', Gtk.main_quit)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL); w.add(box)
entry = Gtk.Entry(); entry.get_accessible().set_name('Editor'); box.add(entry)
other = Gtk.Entry(); other.get_accessible().set_name('Second'); box.add(other)
marker = Gtk.Label(label='Pending'); box.add(marker)
other.connect('changed', lambda e: marker.set_text('Matched' if e.get_text()=='ok' else 'Other'))
secret = Gtk.Entry(); secret.set_visibility(False); secret.get_accessible().set_name('omitted-label'); box.add(secret)
toggle = Gtk.CheckButton(label='Preview'); box.add(toggle)
button = Gtk.Button(label='Switch'); button.connect('clicked', lambda _: secret.grab_focus()); box.add(button)
w.show_all(); entry.grab_focus(); Gtk.main()
`, title], { stdio: ["ignore", "ignore", "inherit"] });
  const target = createTarget(undefined, true);
  t.after(async () => { app.kill(); await target.close?.(); });
  const run = async (args: Args) => (await perform(target, args, t.signal)).data as any;
  const observe = async (sample: () => Promise<any>) => {
    for (let i = 0; i < 45; ++i) {
      const result = await sample();
      if (result) return result;
      await delay(70);
    }
    assert.fail("GTK observation timed out");
  };
  const windowState = async () => await run({ action: "windows" }) as Desktop;
  const visible = async () => (await windowState()).windows?.find(w => w.title === title);
  const window = (await observe(visible)).id as string;
  // Openbox can initially focus the client before GTK focuses its X child.
  // Require two stable observations; never repeat an edit.
  let lastFocus: string | undefined;
  const focus = await observe(async () => {
    const state = await run({ action: "focus" }).catch(() => undefined);
    const stable = state?.focusId === lastFocus;
    lastFocus = state?.focusId;
    return stable && state?.window.id === window && state.nativeInsert && state;
  });
  assert.match(focus.focusId, /:atspi:/);
  const inspect = await run({ action: "inspect", window });
  assert.equal(inspect.truncated, false);
  assert.doesNotMatch(JSON.stringify(inspect), /omitted-label/);
  const find = async (name: string) => (await run({ action: "find", window, control: { name } })).elements[0];
  const b = (await find("Second")).bounds;
  const focusWatch = await arm(target, { event: "focusChanged" }, t.signal);
  const clicked = await run({ action: "click", window, x: b.x + 15, y: b.y + Math.floor(b.height / 2), mode: "instant" });
  const moved = await focusWatch.result;
  assert.ok(clicked.sent && clicked.textInput && clicked.nativeInsert);
  assert.ok(moved.matched && moved.signals > 0 && moved.focusId === clicked.focusId);
  assert.equal(moved.source, "atspi");
  assert.equal(clicked.verification, "notRequested");
  assert.equal(clicked.focusWindow, window);
  assert.match(clicked.focusId, /:atspi:/);
  assert.notEqual(clicked.focusId, focus.focusId);
  await assert.rejects(run({ action: "key", key: "Tab", window, focusId: focus.focusId }), /Focus changed/);
  const back = await run({ action: "key", key: "Shift+Tab", window, focusId: clicked.focusId });
  assert.equal(back.inputFocusId, clicked.focusId);
  assert.equal(back.focusId, focus.focusId);
  const switched = await run({ action: "sequence", window, steps: [
    { action: "key", key: "Tab" }, { action: "type", text: "ok" }, { action: "key", key: "Shift+Tab" },
  ] });
  assert.equal(switched.focusId, focus.focusId);
  assert.equal(switched.focusWindow, window);
  await observe(() => find("Matched"));
  const long = "中文😀abc".repeat(350);
  const inserted = await run({ action: "type", window, text: long, focusId: focus.focusId, verifyText: true });
  assert.equal(inserted.verified, true);
  assert.equal(inserted.typeMethod, "insertText");
  assert.ok(!JSON.stringify(inserted).includes("中文"));
  const automatic = await run({ action: "type", window, text: long, focusId: focus.focusId });
  assert.equal(automatic.typeMethod, "insertText");
  assert.equal(automatic.parts, undefined);
  const paste = { action: "type", window, method: "paste", text: "paste test" } as const;
  assert.equal((await run(paste)).typeMethod, "paste");
  const status = () => run({ action: "clipboard", operation: "status" });
  const shortcut = (operation: "copy" | "paste") => run({ action: "clipboard", operation, window });
  const selectAll = { action: "key", key: "Ctrl+A", focusId: focus.focusId } as const;
  const step = { action: "type", method: "paste", text: "selection 😀", focusId: focus.focusId } as const;
  assert.deepEqual(await status(), { empty: true, hasText: false, hasImage: false, hasFiles: false });
  await assert.rejects(shortcut("paste"), /empty/);
  assert.equal((await run({ action: "sequence", window, steps: [selectAll, step, { action: "wait", ms: 100 }, selectAll] })).completed, 4);
  const copied = await shortcut("copy");
  assert.equal(copied.clipboardChanged, true);
  assert.doesNotMatch(JSON.stringify(copied), /selection/);
  assert.deepEqual(await status(), { empty: false, hasText: true, hasImage: false, hasFiles: false });
  assert.equal((await run({ action: "clipboard", operation: "read" })).text, step.text);
  await run({ action: "key", key: "End", window });
  const pasted = await shortcut("paste");
  assert.equal(pasted.sent, true);
  assert.doesNotMatch(JSON.stringify(pasted), /selection/);
  await delay(100);
  await run(selectAll);
  assert.equal((await shortcut("copy")).clipboardChanged, true);
  assert.equal((await run({ action: "clipboard", operation: "read" })).text, step.text.repeat(2));
  assert.deepEqual(await run({ action: "clipboard", operation: "clear" }), { cleared: true });
  assert.equal((await status()).empty, true);
  assert.ok((await run({ action: "clipboard", operation: "write", text: "session clipboard 😀" })).sessionOnly);
  await assert.rejects(run({ action: "sequence", window, steps: [step, selectAll] }), /Step 1: .*empty clipboard/);
  await assert.rejects(run(paste), /empty clipboard/);
  assert.equal((await run({ action: "clipboard", operation: "read" })).text, "session clipboard 😀");
  const box = await find("Preview");
  assert.deepEqual(box.operations, ["toggle"]);
  const crop = { x: "$element.left", y: "$element.top", width: "$element.width", height: "$element.height" };
  assert.deepEqual((await run({ action: "screenshot", window, element: box.element, ...crop })).area, box.bounds);
  const toggle = { action: "control", operation: "toggle", element: box.element, window } as const;
  const state = { name: "Preview", toggle: "On" } as const;
  const check = await arm(target, { event: "controlState", control: state, window }, t.signal);
  await run(toggle);
  const toggled = await check.result;
  assert.ok(toggled.matched && toggled.signals > 0 && toggled.source === "atspi");
  assert.equal(toggled.control.toggle, "On");
  assert.ok((await run({ action: "waitUntil", condition: "controlState", window, control: state })).matched);
  await observe(async () => (await find("Preview")).toggle === "On");
  await assert.rejects(run(toggle), /Stale|changed/);
  const point = { action: "click", x: "$element.centerX", y: "$element.centerY", mode: "instant" } as const;
  await assert.rejects(run({ ...point, window, element: box.element }), /Stale|changed/);
  // The first press alters the control identity. A second preplanned press
  // must be stopped on the target even though the window has not moved.
  await assert.rejects(run({ action: "sequence", window, element: (await find("Preview")).element,
    steps: [point, { action: "wait", ms: 150 }, point] }), /Step 3: .*Stale|Step 3: .*changed/);
  assert.equal((await find("Preview")).toggle, "Off");
  const bound = await run({ action: "sequence", window, steps: [
    { action: "waitUntil", condition: "controlState", window, control: { name: "Preview", toggle: "Off" }, as: "$preview" },
    { ...point, element: "$preview", x: "$element.left + 10" },
    { action: "waitUntil", condition: "controlState", window, control: state },
  ] });
  assert.match(bound.bindings.$preview, /^atspi:[0-9a-f]{24}$/);
  assert.equal(bound.verification, "matched");
  assert.equal((await find("Preview")).toggle, "On");
  await run({ action: "control", operation: "invoke", element: (await find("Switch")).element, window });
  await observe(async () => (await run({ action: "focus" })).focusId !== focus.focusId);
  await assert.rejects(run({ action: "type", text: "rejected", method: "native" }), /non-password|protected/);
  await assert.rejects(run({ action: "type", text: "rejected", method: "keyboard" }), /non-password|protected/);
  await assert.rejects(shortcut("copy"), /non-password|protected/);
  await assert.rejects(shortcut("paste"), /non-password|protected/);
  assert.equal((await run({ action: "clipboard", operation: "read" })).text, "session clipboard 😀");
  const manage = async (operation: Args["operation"], args = {}) => run({ action: "window", window, operation, ...args });
  await manage("resize", { width: 640, height: 512 });
  await observe(async () => (await visible())?.width === 640);
  await manage("move", { x: 90, y: 125 });
  await observe(async () => (await visible())?.x === 90);
  await manage("maximize");
  await observe(async () => ((await visible())?.width ?? 0) > 640);
  await manage("restore");
  await observe(async () => (await visible())?.width === 640);
  await manage("minimize");
  await observe(async () => (await windowState()).minimized?.some(w => w.id === window));
  await manage("restore");
  await observe(visible);
  await manage("activate");
  assert.ok((await run({ action: "waitUntil", condition: "foreground", window })).matched);
  const closing = await arm(target, { event: "windowClosed", window }, t.signal);
  await manage("close");
  const closed = await closing.result;
  assert.ok(closed.matched && closed.source === "x11" && closed.signals > 0);
  await observe(async () => app.exitCode === 0);
  await target.close?.();
  await assert.rejects(perform(createTarget(), { action: "clipboard", operation: "read" }, t.signal), /empty/);
});

test("live isolated X11: queued pointer tasks and a sequence reach GTK exactly once in order before inspection", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 25_000,
}, async t => {
  const title = "Pi queue " + randomBytes(8).toString("hex");
  const app = spawn(process.env.PI_TEST_GTK_PYTHON || "python3", ["-c", `
import gi, sys
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk
w = Gtk.Window(title=sys.argv[1]); w.set_default_size(330, 180)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL); w.add(box)
log = Gtk.Label(label='Events: '); box.add(log)
for name in ['First', 'Second', 'Third']:
    button = Gtk.Button(label=name); box.pack_start(button, True, True, 0)
    button.connect('clicked', lambda b: log.set_text(log.get_text()+b.get_label()[0]))
w.show_all(); Gtk.main()
`, title], { stdio: ["ignore", "ignore", "inherit"] });
  const target = createTarget(undefined, true);
  const requests: string[] = [];
  const invoke = target.invoke.bind(target);
  target.invoke = (req, ...rest) => { requests.push(req.action); return invoke(req, ...rest); };
  const h = harness(() => target);
  t.after(async () => { await h.shutdown(); app.kill(); await target.close?.(); });
  const read = async (args: Args) => JSON.parse((await h.execute(args)).content[0].text);
  let window: string | undefined;
  for (let i = 0; i < 40 && !window; i++) {
    await delay(80);
    window = (await read({ action: "windows" })).windows.find((w: any) => w.title === title)?.id;
  }
  assert.ok(window);
  const points: Args[] = [];
  for (const name of ["First", "Second", "Third"]) {
    const [button] = (await read({ action: "find", window, control: { name } })).elements;
    const b = button.bounds;
    points.push({ action: "click", window, mode: "instant", x: b.x + Math.floor(b.width / 2), y: b.y + Math.floor(b.height / 2) });
  }
  requests.length = 0;
  const tickets = await Promise.all([...points, { action: "sequence", window, steps: [
    { action: "wait", ms: 80 }, points[0], { action: "wait", ms: 120 },
  ] } as Args].map((args, i) => h.execute(args, `queue-${i}`)));
  assert.ok(tickets.every(r => r.details.status === "queued"));
  const observed = await read({ action: "find", window, control: { name: "Events: FSTF" } });
  assert.equal(observed.elements.length, 1, "GTK must receive each click exactly once, in source order");
  assert.deepEqual(requests, ["windows", "sequence", "windows", "sequence", "windows", "inspect"]);
  const results = await Promise.all(tickets.map(t => read({ action: "tasks", taskId: t.details.taskId })));
  assert.deepEqual(results.map(r => r.batch?.step), [1, 2, 3, undefined]);
  assert.ok(results.every(r => r.status === "completed" && r.sent));
  assert.equal(results.at(-1).completed, 3);
  // Both samples must pass the real AT-SPI guards. A separate worker, waiting
  // for sequence completion, or only reconciling at timeout cannot pass.
  const [subscription, action] = await Promise.all([
    read({ action: "watch", event: "controlAppeared", window, control: { name: "Events: FSTFS" }, timeoutMs: 4000 }),
    read({ action: "sequence", window, steps: [points[1], { action: "wait", ms: 1200 }, points[2]] }),
  ]);
  const event = await read({ action: "tasks", taskId: subscription.taskId });
  assert.ok(event.matched && event.signals > 0 && event.source === "atspi", JSON.stringify(event));
  const pending = (await read({ action: "tasks" })).tasks.find((j: any) => j.taskId === action.taskId);
  assert.equal(pending.status, "running");
  const receipt = await read({ action: "tasks", taskId: action.taskId });
  assert.equal(receipt.completed, 3);
  assert.equal((await read({ action: "find", window, control: { name: "Events: FSTFST" } })).elements.length, 1);
  await h.end();
});

test("live isolated X11: route input across overlapping GTK windows without guessing or replaying", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 25_000,
}, async t => {
  const title = "Pi routing " + randomBytes(8).toString("hex");
  const app = spawn(process.env.PI_TEST_GTK_PYTHON || "python3", ["-c", `
import gi, sys
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk
def fixture(suffix, expected):
    w = Gtk.Window(title=sys.argv[1]+suffix); w.set_default_size(320, 190); w.move(185, 185)
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL); w.add(box)
    entry = Gtk.Entry(); box.add(entry)
    box.add(Gtk.CheckButton(label='Check'))
    label = Gtk.Label(label='Empty'); box.add(label)
    entry.connect('changed', lambda e: label.set_text('Matched' if e.get_text()==expected else 'Other'))
    w.show_all(); entry.grab_focus()
    return w
windows = [fixture(' main', 'ac'), fixture(' panel', 'b')]
Gtk.main()
`, title], { stdio: ["ignore", "ignore", "inherit"] });
  const target = createTarget(undefined, true);
  t.after(async () => { app.kill(); await target.close?.(); });
  const run = async (args: Args, windowManagement = true) =>
    (await perform(target, args, t.signal, undefined, { windowManagement })).data as any;
  const observe = async (sample: () => Promise<any>) => {
    for (let i = 0; i < 40; i++) {
      const result = await sample();
      if (result) return result;
      await delay(60);
    }
    assert.fail("Window routing observation timed out");
  };
  const visible = async (suffix: string) => ((await run({ action: "windows" })) as Desktop).windows?.find(w => w.title === title + suffix);
  const main = await observe(() => visible(" main"));
  const panel = await observe(() => visible(" panel"));
  await run({ action: "window", operation: "move", window: panel.id, x: main.x, y: main.y });
  await observe(async () => (await visible(" panel"))?.x === main.x && (await visible(" panel"))?.y === main.y);
  await run({ action: "window", operation: "activate", window: panel.id });
  const focus = () => run({ action: "focus" });
  await observe(async () => (await focus().catch(() => undefined))?.window.id === panel.id && (await focus()).nativeInsert);
  const find = async (window: string, name: string) => (await run({ action: "find", window, control: { name } })).elements[0];
  const box = await find(main.id, "Check");
  assert.equal(box.toggle, "Off");
  await run({ action: "control", window: main.id, operation: "toggle", element: box.element });
  await observe(async () => (await find(main.id, "Check")).toggle === "On");
  assert.equal((await focus()).window.id, panel.id);
  await assert.rejects(run({ action: "click", window: main.id, x: "$window.centerX", y: "$window.centerY", mode: "instant" }), /covered/);
  const first = { action: "type", window: main.id, text: "a", verifyText: true } as const;
  await assert.rejects(run(first, false), /activation is disabled/);
  assert.equal((await focus()).window.id, panel.id);
  assert.equal((await run(first)).verified, true);
  const pinned = (await focus()).focusId;
  await assert.rejects(run({ action: "type", window: panel.id, focusId: pinned, text: "wrong" }), /Focus changed/);
  const result = await run({ action: "sequence", window: main.id, steps: [
    { action: "type", window: panel.id, text: "b" }, { action: "wait", ms: 60 },
    { action: "key", key: "End", focusId: pinned }, { action: "type", text: "c", focusId: pinned },
  ] });
  assert.equal(result.completed, 4);
  assert.equal(result.focusId, pinned);
  assert.equal(result.focusWindow, main.id);
  assert.equal((await focus()).window.id, main.id);
  for (const w of [main, panel]) await observe(() => find(w.id, "Matched"));
});

for (const overlap of [false, true]) test("live isolated X11: one sequence binds an unseen GTK dialog and returns to the renamed original window" +
  (overlap ? " and rebinds the same dialog ID while an earlier namesake remains open" : ""), {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 20_000,
}, async t => {
  const title = "Sequence fixture " + randomBytes(8).toString("hex");
  const app = spawn(process.env.PI_TEST_GTK_PYTHON || "python3", ["-c", `
import gi, sys
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, Gdk
base = sys.argv[1]
main = Gtk.Window(title=base+' ready'); main.set_default_size(460, 220)
prior = dialog = None
if sys.argv[2] == 'overlap':
    prior = Gtk.Window(title=base+' chooser'); prior.set_default_size(180, 70)
    prior.set_accept_focus(False); prior.set_focus_on_map(False); prior.show_all()
keys = []
def key(w, e):
    global dialog
    name = Gdk.keyval_name(e.keyval)
    keys.append(('M' if w == main else 'D') + name)
    if name == 'F6':
        main.set_title(base+' renamed')
        if prior:
            main.move(80, 60); main.resize(760, 360)
    if name == 'F7':
        if dialog is None:
            dialog = Gtk.Window(title=base+' chooser', transient_for=main, modal=True)
            dialog.set_default_size(320, 180); dialog.connect('key-press-event', key)
        dialog.show_all(); dialog.present()
    if name == 'F8' and w != main:
        if prior: w.hide()
        else: w.destroy()
        main.present()
    if name == 'F10': main.resize(920, 500)
    if name in ('F9', 'F10', 'F11'): main.set_title(base+' '+','.join(keys))
    return True
main.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)
main.connect('button-press-event', lambda *_: main.set_title(base+' unexpected click'))
main.connect('key-press-event', key); main.show_all(); main.present(); Gtk.main()
`, title, overlap ? "overlap" : "plain"], { stdio: ["ignore", "ignore", "inherit"] });
  const target = createTarget(undefined, true);
  t.after(async () => { app.kill(); await target.close?.(); });
  const run = async (args: Args) => (await perform(target, args, t.signal, undefined, { windowManagement: true })).data as any;
  const ready = await run({ action: "waitUntil", condition: "window", title: title + " ready" });
  assert.ok(ready.matched);
  const window = ready.window.id;
  const prior = overlap ? (await run({ action: "waitUntil", condition: "window", title: title + " chooser" })).window.id : undefined;
  const recenter = { action: "move", x: "$window.centerX", y: "$window.centerY", mode: "instant" } as const;
  const visit = (name: string): NonNullable<Args["steps"]> => [
    { action: "key", key: "F7" },
    { action: "waitUntil", condition: "window", title: title + " chooser", as: name, timeoutMs: 1600 },
    { action: "waitUntil", condition: "foreground", window: name, timeoutMs: 1600 },
    { ...recenter, window: name },
    { action: "key", window: name, key: "F8" },
    { action: "waitUntil", condition: "windowGone", window: name, timeoutMs: 1600 },
    { action: "waitUntil", condition: "foreground", window, timeoutMs: 1600 },
  ];
  const expected = title + (overlap ? " MF6,MF7,DF8,MF7,DF8,MF9" : " MF6,MF7,DF8,MF9");
  const result = await run({ action: "sequence", window, steps: [
    { action: "key", key: "F6" }, { action: "wait", ms: 120 }, ...visit("$dialog"),
    ...(overlap ? [...visit("$again"), recenter] : []),
    { action: "key", key: "F9" },
    { action: "waitUntil", condition: "window", window, title: expected, timeoutMs: 2500 },
  ] });
  assert.equal(result.completed, overlap ? 19 : 11);
  assert.equal(result.focusWindow, window);
  assert.equal(result.focusStatus, "observed");
  assert.match(result.bindings.$dialog, /^0x[0-9a-f]+$/);
  assert.notEqual(result.bindings.$dialog, window);
  if (overlap) {
    assert.notEqual(result.bindings.$dialog, prior);
    assert.equal(result.bindings.$again, result.bindings.$dialog);
  }
  const cycle = [result.bindings.$dialog, result.bindings.$dialog, result.bindings.$dialog, window];
  assert.deepEqual(result.waits.map((w: any) => w.window), [...cycle, ...(overlap ? cycle : []), window]);
  const visible = (await run({ action: "windows" })).windows;
  assert.equal(visible.find((w: any) => w.id === window)?.title, expected);
  assert.ok(!visible.some((w: any) => w.id === result.bindings.$dialog));
  if (overlap) {
    assert.ok(visible.some((w: any) => w.id === prior));
    const main = visible.find((w: any) => w.id === window);
    assert.equal(main.width, 760);
    assert.equal(main.height, 360);
    assert.deepEqual(result.cursor, { x: main.x + 380, y: main.y + 180 });
    // Resize during a single already planned segment. The old center is
    // still inside the client: a hit test alone would let a stale click pass.
    await assert.rejects(run({ action: "sequence", window, steps: [
      { action: "key", key: "F10" }, { action: "wait", ms: 120 },
      { action: "click", x: "$window.centerX", y: "$window.centerY", mode: "instant" },
      { action: "key", key: "F11" },
    ] }), (e: any) => {
      assert.equal(e.progress.completed, 2);
      assert.equal(e.progress.failedStep, 3);
      return /moved or resized/.test(e.message);
    });
    const changed = (await run({ action: "windows" })).windows.find((w: any) => w.id === window);
    assert.equal(changed.width, 920);
    assert.equal(changed.title, expected + ",MF10");
  }
});

test("live isolated X11: Chromium input is bound to the foreground page and refuses covered, stale and protected nodes", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 30_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "computer-cdp-input-"));
  const original = process.env.PI_COMPUTER_CDP_PORT;
  const title = "Pi guarded browser input";
  const page = join(dir, "main.html"), second = join(dir, "second.html");
  await writeFile(page, `<!doctype html><title>${title}</title>
    <input type=password id=secret aria-label=secret value=secret>
    <textarea id=entry aria-label=Editor oninput="document.querySelector('output').innerText='Edited '+this.value.length"></textarea>
    <button id=activate onclick="this.outerHTML='<p>Clicked once</p>'">Go</button><output></output>
    <div style="position:relative"><button id=covered>Behind</button><div style="position:absolute;inset:0"></div></div>
    <div role="button" onclick="this.outerHTML='<p>Custom action completed</p>'"><span>Custom action</span></div>
    <div role="button" aria-disabled="true" id="disabled">Inactive</div>
    <div role="searchbox" contenteditable="true" aria-label="secret">secret</div>
    <div id="outer"></div><div style="position:relative"><div id="masked"></div><div style="position:absolute;inset:0"></div></div>
    <script>
      const outer = document.querySelector('#outer').attachShadow({mode:'open'});
      outer.innerHTML = '<div></div>';
      const inner = outer.firstChild.attachShadow({mode:'open'});
      inner.innerHTML = '<input id="inner-field"><input type="password" id="inner-secret"><button id="inner-action">Nested action</button>';
      inner.querySelector('button').onclick = () => document.querySelector('output').textContent = 'Nested length ' + inner.querySelector('input').value.length;
      document.querySelector('#masked').attachShadow({mode:'open'}).innerHTML = '<button id="masked-action">Under overlay</button>';
    </script>`);
  await writeFile(second, `<!doctype html><title>${title}</title><button id=second>Second</button>`);
  const flags = ["--user-data-dir=" + dir, "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-dev-shm-usage", "--disable-gpu", "--remote-debugging-port=0", "--window-size=800,700", "--class=PiFixture"];
  const browser = spawn("chromium", [...flags, pathToFileURL(page).href], { stdio: "ignore" });
  const target = createTarget(undefined, true);
  const hud = new Takeover();
  t.after(async () => {
    if (original === undefined) delete process.env.PI_COMPUTER_CDP_PORT;
    else process.env.PI_COMPUTER_CDP_PORT = original;
    await hud.close();
    await target.close?.();
    if (browser.exitCode === null && browser.signalCode === null) {
      const closed = once(browser, "exit"); browser.kill(); await closed;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const run = async (args: Args) => (await perform(target, args, t.signal, d => hud.show(target, d, t.signal), hud)).data as any;
  const until = async (sample: () => Promise<any>) => {
    for (let i = 0; i < 80; i++) {
      const value = await sample();
      if (value) return value;
      await delay(100);
    }
    assert.fail("Browser fixture did not become ready");
  };
  process.env.PI_COMPUTER_CDP_PORT = await until(async () => (await readFile(join(dir, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0]);
  const window = await until(async () => (await run({ action: "windows" })).windows.find((w: any) => w.title.includes(title))?.id);
  const tab = await until(async () => (await run({ action: "browser", operation: "tabs" })).tabs.find((p: any) => p.title === title)?.id);
  const find = async (id: string) => (await run({ action: "browser", operation: "find", tab, control: { automationId: id } })).elements[0]?.element;
  const editor = await until(() => find("entry"));
  assert.match(editor, /^dom:[a-f0-9]{24}$/);
  const dom = async () => JSON.stringify(await run({ action: "browser", operation: "find", tab, control: { role: "text" } }));
  assert.doesNotMatch(await dom(), /secret/);
  const action = { action: "browser", window, tab, element: editor } as const;
  await assert.rejects(run({ ...action, operation: "type", text: "no" }), /Focus the inspected field/);
  await assert.rejects(run({ ...action, operation: "click", element: await find("covered") }), /not confirmed/);
  await run({ ...action, operation: "focus" });
  const text = "中文😀\n' + alert(1) + '";
  const typed = await run({ ...action, operation: "type", text, verifyText: true });
  assert.equal(typed.verified, true);
  assert.ok(!JSON.stringify(typed).includes("alert"));
  const observed = await dom();
  assert.match(observed, new RegExp(`Edited ${text.length}`));
  assert.doesNotMatch(observed, /alert|secret/);
  const click = { ...action, operation: "click", element: await find("activate") } as const;
  assert.equal((await run({ action: "browser", operation: "find", tab, control: { name: "Go" } })).elements[0].element, click.element);
  await run(click);
  assert.match(await dom(), /Clicked once/);
  await assert.rejects(run(click), /changed or protected/);
  const custom = await run({ action: "browser", operation: "find", tab, control: { role: "button", name: "Custom action" } });
  assert.deepEqual(custom.elements[0].operations, ["click"]);
  assert.equal(await find("disabled"), undefined);
  await run({ ...click, element: custom.elements[0].element });
  assert.match(await dom(), /Custom action completed/);
  await assert.rejects(run({ ...click, element: custom.elements[0].element }), /changed or protected/);
  assert.equal(await find("inner-secret"), undefined);
  await assert.rejects(run({ ...click, element: await find("masked-action") }), /not confirmed/);
  const inner = { ...action, element: await find("inner-field") };
  await assert.rejects(run({ ...inner, operation: "type", text: "no" }), /Focus the inspected field/);
  await run({ ...inner, operation: "focus" });
  assert.equal((await run({ ...inner, operation: "type", text: "test", verifyText: true })).verified, true);
  await run({ ...click, element: await find("inner-action") });
  assert.match(await dom(), /Nested length 4/);
  execFileSync("chromium", [...flags, pathToFileURL(second).href], { stdio: "ignore", timeout: 4000 });
  await until(async () => (await run({ action: "browser", operation: "tabs" })).tabs.filter((p: any) => p.title === title).length === 2);
  await assert.rejects(run({ ...action, operation: "focus" }), /not confirmed|foreground/);
  // An internal new tab is a page too. No navigation to a file should be needed.
  const before = new Set((await run({ action: "browser", operation: "tabs" })).tabs.map((p: any) => p.id));
  await run({ action: "key", key: "Ctrl+T", window });
  await until(async () => (await run({ action: "browser", operation: "tabs" })).tabs.some((p: any) => !before.has(p.id)));
});

test("live isolated X11: capture, drag, focus, keyboard and Chromium DOM", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 45_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "computer-use-"));
  const original = process.env.PI_COMPUTER_CDP_PORT;
  const page = join(dir, "example.html");
  await writeFile(page, `<!doctype html><title>Pi desktop test</title>
    <button style="position:fixed;inset:0" onmousemove="moves.add(event.screenX)"
      onclick="this.textContent='Clicked '+moves.size">Click me</button>
    <textarea id="entry"></textarea>
    <output></output><span></span><p id="stats"></p>
    <script>
      const moves = new Set()
      document.getElementById('entry').oninput = e => document.querySelector('output').textContent = e.target.value.split(String.fromCharCode(10)).join('|')
      let down, downs=0, ups=0, doubles=0
      const stats = () => document.querySelector('#stats').textContent = 'Down '+downs+' Up '+ups+' Double '+doubles
      document.onmousedown = e => { down = performance.now(); downs++; stats(); if (e.shiftKey && e.ctrlKey) document.querySelector('output').textContent = 'Modified' }
      document.onmouseup = () => { ups++; stats() }
      document.ondblclick = () => { doubles++; stats() }
      document.onwheel = () => { document.querySelector('span').textContent = 'Scrolled' }
      document.onmousemove = e => {
        if (e.buttons === 1 && performance.now() - down >= 120) document.querySelector('span').textContent = 'Held'
      }
    </script>
    <input type="password" value="omitted-from-dom"><textarea>omitted-from-dom</textarea>`);
  const browser = spawn("chromium", ["--force-renderer-accessibility", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--remote-debugging-port=0", "--user-data-dir=" + dir, "--disable-dev-shm-usage", "--disable-gpu",
    "--window-size=800,700", pathToFileURL(page).href], { stdio: "ignore" });
  t.after(async () => {
    if (original === undefined) delete process.env.PI_COMPUTER_CDP_PORT;
    else process.env.PI_COMPUTER_CDP_PORT = original;
    if (browser.exitCode === null && browser.signalCode === null) {
      const closed = once(browser, "exit");
      browser.kill();
      await closed;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const target = createTarget(undefined, true);
  t.after(() => target.close?.());
  const indicator = new Takeover();
  t.after(() => indicator.close());
  const invoke = (args: Args) => perform(target, args, t.signal, d => indicator.show(target, d, t.signal), indicator);
  for (let i = 0; i < 60; i++) {
    const port = await readFile(join(dir, "DevToolsActivePort"), "utf8").catch(() => "");
    if (port) {
      process.env.PI_COMPUTER_CDP_PORT = port.split("\n")[0];
      break;
    }
    assert.equal(browser.exitCode, null, "Chromium failed to start");
    await delay(150);
  }
  assert.notEqual(process.env.PI_COMPUTER_CDP_PORT, original);
  let win;
  for (let i = 0; !win && i < 20; i++) {
    const state = (await invoke({ action: "windows" })).data as Desktop;
    win = state.windows?.find(w => w.title.includes("Pi desktop test"));
    if (!win) await delay(150);
  }
  assert.ok(win);
  const { tabs } = (await invoke({ action: "browser", operation: "tabs" })).data as { tabs: { title: string; id: string }[] };
  const tab = tabs.find(p => p.title.includes("Pi desktop test"))!.id;
  const dom = async (control: Args["control"] = { role: "text" }) => JSON.stringify((await invoke({ action: "browser", operation: "find", tab, control })).data);
  // The native worker can read the DOM before Chromium consumes the last
  // XTEST event. Wait for the observed state, never repeat the input.
  const expectDom = async (pattern: RegExp, control?: Args["control"]) => {
    const deadline = performance.now() + 2000;
    let data = await dom(control);
    while (!pattern.test(data) && performance.now() < deadline) {
      await delay(30);
      data = await dom(control);
    }
    assert.match(data, pattern);
    return data;
  };
  const before = await expectDom(/Click me/);
  assert.doesNotMatch(before, /omitted-from-dom/);
  const full = await invoke({ action: "screenshot" });
  assert.ok(full.png);
  const window = win.id;
  const shot = await invoke({ action: "screenshot", window });
  assert.equal(shot.png?.readUInt32BE(16), win.width);
  const crop = await invoke({ action: "screenshot", scope: "region", window,
    x: "$window.x + 10", y: "$window.y + 20", width: 60, height: 40 });
  assert.equal(crop.png?.readUInt32BE(16), 60);
  const center = { window, x: "$window.centerX", y: "$window.centerY" };
  const moved = await invoke({ action: "move", ...center, x: "$window.centerX - 200" });
  assert.deepEqual((moved.data as any).cursor, { x: win.x + Math.floor(win.width / 2) - 200, y: win.y + Math.floor(win.height / 2) });
  // The AI cursor is now above the button. The real click must reach Chromium.
  assert.match(execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8" }), /Pi Computer Use HUD/);
  const checked = await invoke({ action: "click", ...center, verifyChange: true, diffOnly: true,
    captureAfter: { window, x: "$window.x + 10", y: "$window.y + 160", width: 620, height: 380 }, settleMs: 250 });
  assert.ok((checked.data as any).changed);
  assert.equal((checked.data as any).focusWindow, window);
  assert.ok((checked.data as any).focusId);
  assert.ok(checked.png);
  assert.equal(checked.png.readUInt32BE(16), (checked.data as any).changeBounds.width);
  const stable = await invoke({ action: "waitUntil", condition: "stable", intervalMs: 70, stableMs: 120,
    captureAfter: { window, x: "$window.x + 10", y: "$window.y + 160", width: 620, height: 380 } });
  assert.equal((stable.data as any).matched, true);
  await expectDom(/Clicked (?:[3-9]|\d{2,})/);
  const focus = (await invoke({ action: "focus" })).data as Focus;
  assert.equal(focus.window.id, window);
  const tabbed = (await invoke({ action: "key", key: "Tab", window, focusId: focus.focusId })).data as any;
  assert.equal(tabbed.inputFocusId, focus.focusId);
  assert.equal(tabbed.focusWindow, window);
  const appeared = await invoke({ action: "waitUntil", condition: "window", title: "pi desktop test" });
  assert.equal((appeared.data as any).window.id, window);
  const nodes = JSON.parse(await expectDom(/"focused":true/, { automationId: "entry" })).elements;
  assert.equal(nodes.find((node: { focused?: boolean }) => node.focused)?.id, "entry");
  const input = (await invoke({ action: "focus" })).data as Focus;
  assert.equal(tabbed.focusId, input.focusId);
  await assert.rejects(invoke({ action: "type", text: "wrong", focusId: "stale" }), /Focus changed/);
  const keymap = execFileSync("xmodmap", ["-pke"]);
  const typed = await invoke({ action: "type", text: "Hello 中文 + $() 😀", focusId: input.focusId });
  assert.deepEqual(execFileSync("xmodmap", ["-pke"]), keymap);
  assert.doesNotMatch(JSON.stringify(typed.data), /Hello/);
  await expectDom(/Hello 中文 \+ \$\(\) 😀/);
  await invoke({ action: "key", key: "Ctrl+A", window });
  await invoke({ action: "type", text: "Replacement", window });
  assert.doesNotMatch(await expectDom(/Replacement/), /Hello/);
  const mixed = await invoke({ action: "sequence", window, steps: [
    { action: "key", key: "Ctrl+A", focusId: input.focusId },
    { action: "type", text: "Sequence 中文" },
  ] });
  assert.equal((mixed.data as any).completed, 2);
  assert.equal((mixed.data as any).focusId, input.focusId);
  await expectDom(/Sequence 中文/);
  await invoke({ action: "key", key: "Ctrl+A", window });
  await invoke({ action: "type", text: "Line1\r\n中文2", typeDelayMs: 18, window, focusId: input.focusId });
  await expectDom(/Line1\|中文2/);
  await assert.rejects(invoke({ action: "sequence", window, steps: [
    { action: "wait", ms: 20 },
    { action: "type", text: "wrong", focusId: "stale" },
    { action: "type", text: "unexpected" },
  ] }), /Step 2: Focus changed/);
  assert.doesNotMatch(await dom(), /wrong|unexpected/);
  const lease = indicator.lease;
  await invoke({ action: "key", key: "Escape", window });
  assert.equal(indicator.lease, lease);
  await invoke({ action: "scroll", ...center, delta: 1 });
  // A wheel gesture can consume the first press of the next interaction.
  // Observe the wheel event and let Chromium end the gesture before testing
  // double-click delivery. Never resend a click to satisfy an assertion.
  await expectDom(/Scrolled/);
  await delay(300);
  await invoke({ action: "doubleclick", ...center });
  await expectDom(/Down 3 Up 3 Double 1/);
  await invoke({ action: "sequence", window, steps: [
    { action: "move", mode: "instant", x: "$window.centerX + 100", y: "$window.centerY" },
    { action: "doubleclick" },
  ] });
  await expectDom(/Down 5 Up 5 Double 2/);
  const dragged = await invoke({ action: "sequence", window, captureAfter: true, steps: [
    { action: "mousedown", x: center.x, y: center.y, mode: "instant", modifiers: ["shift", "ctrl"] },
    { action: "wait", ms: 150 },
    { action: "move", x: "$cursor.x - 120", y: "$cursor.y", durationMs: 220, moveSteps: 14, easing: "linear" },
    { action: "move", x: 80, y: 150, mode: "instant" },
    { action: "mouseup" },
  ] });
  assert.equal(dragged.png?.readUInt32BE(16), win.width);
  assert.deepEqual((dragged.data as any).cursor, { x: 80, y: 150 });
  const final = await expectDom(/Down 6 Up 6 Double 2/);
  assert.match(final, /Held/);
  assert.match(final, /Modified/);
  assert.doesNotMatch(execFileSync("xinput", ["query-state", "Virtual core XTEST keyboard"], { encoding: "utf8" }), /key\[\d+\]=down/);
  await delay(100);
  assert.match(execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8" }), /40x40\+60\+130/);
  await indicator.close();
  await delay(100);
  assert.doesNotMatch(execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8" }), /Pi Computer Use HUD/);

  // Force a real focus switch between the initial query and native dispatch.
  let popup;
  try {
    await assert.rejects(perform(target, { action: "type", text: "wrong", window }, t.signal, async () => {
      popup = spawn("xmessage", ["-title", "Focus switch", "Test"], { stdio: "ignore" });
      execFileSync("xdotool", ["search", "--sync", "--onlyvisible", "--name", "^Focus switch$", "windowfocus", "--sync"],
        { timeout: 3000 });
    }), /Focus changed/);
  } finally {
    popup?.kill();
  }
});

const desktop: Desktop = {
  monitors: [
    { id: "left", primary: false, x: -1280, y: -300, width: 1280, height: 800 },
    { id: "main", primary: true, x: 0, y: 0, width: 1920, height: 1080 },
  ],
  windows: [{ id: "123", title: "Editor", x: -400, y: 100, width: 800, height: 300 }],
  cursor: { x: 50, y: 110 }, capture: true, listWindows: true, mouse: true, keyboard: true, focusAvailable: true, uia: true, notes: [],
};

test("desktop probes distinguish a shared Wayland stream from a windowed desktop", () => {
  const target: Target = { label: "fixture", remote: false, async invoke() { assert.fail("decode only"); } };
  const parse = (raw: object, action: "status" | "focus" = "status") =>
    desktopResult(target, action, Buffer.from(JSON.stringify(raw)));
  const pending = { platform: "wayland", portal: "pending", monitors: [], mouse: false, keyboard: false,
    focusAvailable: false, capture: false, listWindows: false, uia: false };
  const active = { ...pending, portal: "active", capture: true, monitors: [desktop.monitors[1]] };
  assert.equal(parse(pending).portal, "pending");
  assert.equal(parse(active).portal, "active");
  const window = { provider: "atspi", title: "Fixture", id: `wl:${"d".repeat(24)}` };
  const stream = { ...active, listWindows: true, controls: "atspi" };
  const list = (windows: object[], activeWindow?: string) => desktopResult(target, "windows",
    Buffer.from(JSON.stringify({ ...stream, windows, activeWindow })));
  const snapshot = list([window], window.id);
  assert.deepEqual(snapshot.windows, [window]);
  assert.throws(() => geometry(snapshot, { window: window.id }), /no screen geometry/);
  assert.throws(() => list([{ ...window, ...desktop.monitors[1] }]), /No valid desktop/);
  assert.throws(() => list([window, window]), /No valid desktop/);
  assert.throws(() => list([window], "123"), /No valid desktop/);
  assert.throws(() => list([{ ...window, id: "0x123" }]), /No valid desktop/);
  assert.throws(() => parse({ ...pending, listWindows: true }), /No valid desktop/);
  assert.throws(() => parse({ ...active, controls: "atspi" }), /No valid desktop/);
  assert.throws(() => parse({ ...active, listWindows: true }), /No valid desktop/);
  assert.throws(() => parse(pending, "focus"), /No valid desktop/);
  for (const raw of [
    { ...pending, mouse: true }, { ...pending, monitors: active.monitors }, { ...active, capture: false },
    { ...active, cursor: desktop.cursor }, { ...active, monitors: desktop.monitors },
    { ...active, monitors: [desktop.monitors[0]] }, { ...active, platform: "x11" },
  ]) assert.throws(() => parse(raw), /No valid desktop/);
  assert.deepEqual(parse({ ...desktop, platform: "x11" }).monitors, desktop.monitors);
});

test("effective capabilities distinguish desktop support, grants, read-only access and unprobed CDP", () => {
  const target: Target = { label: "fixture", remote: true, persistent: false, async invoke() { assert.fail("passive"); } };
  const d: Desktop = { ...desktop, platform: "x11", controls: "atspi", uia: false, nativeText: true };
  const access = { session: "active", features: featureDefaults({ clipboardWrite: true, paste: true }), readOnly: false };
  const enabled = capabilities(d, target, access);
  assert.ok(enabled.controlInput && enabled.keyboard && enabled.verifyText && enabled.paste);
  assert.ok(!enabled.clipboardWrite && !enabled.clipboardRead);
  assert.equal(enabled.browserRead, "unprobed");
  assert.deepEqual(enabled.watch, [], "non-duplex targets cannot subscribe");
  assert.ok(enabled.waitUntil.includes("controlState"));
  const restricted = capabilities(d, target, { ...access, features: featureDefaults({ capture: false, controls: false, keyboard: false }) });
  assert.ok(!restricted.verifyText && !restricted.watch.includes("stable") && !restricted.waitUntil.includes("controlState"));
  assert.ok(restricted.windows && restricted.waitUntil.includes("window"), "native X11 windows are independent of controls");
  const view = capabilities(d, target, { ...access, readOnly: true });
  assert.ok(view.capture && view.controls && !view.controlInput && !view.pointer && !view.windowManagement && !view.paste);
  assert.deepEqual(view.watch, []);
  assert.ok(capabilities(d, { ...target, persistent: true }, { ...access, readOnly: true }).watch.includes("windowClosed"));
  assert.deepEqual(capabilities(d, target, { ...access, session: "stopped" }).waitUntil, []);
  const mac = capabilities({ ...d, platform: "darwin", controls: "ax" }, target, access);
  assert.ok(mac.nativeText && !mac.verifyText && mac.clipboardWrite);
});

test("screen coordinates preserve monitor origins, window crops and absolute input", () => {
  assert.deepEqual(geometry(desktop, {}).capture(), { x: 0, y: 0, width: 1920, height: 1080 });
  assert.deepEqual(geometry(desktop, { scope: "all" }).capture(), { x: -1280, y: -300, width: 3200, height: 1380 });
  assert.deepEqual(geometry(desktop, { monitor: "left" }).capture(), { x: -1280, y: -300, width: 1280, height: 800 });
  assert.deepEqual(geometry(desktop, { window: "123" }).capture(), { x: -400, y: 100, width: 800, height: 300 });
  assert.deepEqual(geometry(desktop, { window: "123", x: 30, y: 70 }).point(), { x: 30, y: 70 });
  const g = geometry(desktop, {
    window: "123", monitor: "left", x: "$window.x + 3 * (5 + 1)", y: "$monitor.bottom - 350",
    width: "$window.width / 2", height: 90,
  });
  assert.deepEqual(g.capture(), { x: -382, y: 150, width: 400, height: 90 });
  assert.deepEqual(geometry(desktop, { x: "$screen.right - 1", y: "$cursor.y+2" }).point(), { x: 1919, y: 112 });
  assert.deepEqual(geometry({ ...desktop, windows: [{ ...desktop.windows![0], x: -1400 }] },
    { window: "123" }).capture(), { x: -1280, y: 100, width: 680, height: 300 });
});

test("geometry rejects stale windows, gaps, invalid sizes and unsafe expressions", () => {
  assert.throws(() => geometry(desktop, { window: "stale" }), /Window not visible/);
  assert.throws(() => geometry(desktop, { monitor: "stale" }), /Unknown monitor/);
  assert.throws(() => geometry(desktop, { scope: "window" }).capture(), /window ID/);
  assert.throws(() => geometry(desktop, { x: -5, y: 700 }).point(), /outside/);
  assert.throws(() => geometry(desktop, { x: 1920, y: 0 }).point(), /outside/);
  assert.throws(() => geometry(desktop, { x: 1, y: 3, width: 0, height: 4 }).capture(), /Invalid region/);
  assert.throws(() => geometry(desktop, { x: 1919, y: 0, width: 50, height: 50 }).capture(), /outside/);
  assert.throws(() => geometry(desktop, { scope: "monitor", x: 3 }).capture(), /region scope/);
  for (const x of ["screen.x", "window.x", "monitor.x", "cursor.x", "element.x", "$$window.x", "$window.constructor"]) {
    assert.throws(() => geometry(desktop, { window: "123", x, y: 120 }, { x: 0, y: 120, width: 40, height: 20 }).point(), /Invalid x/);
  }
  for (const v of ["1/0", "1 2", "(", "$window.x", "constructor.name", "Math.random()", "1;2", "1e7",
    "a".repeat(130), 2.2, NaN, "1+"]) {
    assert.throws(() => coordinate(v, new Map(), "x"), /Invalid x/);
  }
});

// Simulate a verified warm remote without requiring a cross-build or
// allowing a download, binary execution or upload from a unit test.
const fakeHash = "a".repeat(64);
const artifacts: ResolveArtifact = async () => ({ sha256: fakeHash, load: async () => assert.fail("unexpected cache miss") });
const resolveMock: typeof resolveTarget = (pi, cwd, reuse, options) => resolveTarget(pi, cwd, reuse, { ...options, artifacts });
const ok = { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
function probe(command: string, opts: any, os = "Linux") {
  const reply = command === "uname -s" ? os : command === "uname -m" || command === windowsArchitecture("pwsh") ? "x86_64"
    : command === windowsCache("pwsh", fakeHash, "probe") || command === unixCache(os === "Darwin" ? "darwin" : "linux", fakeHash, "probe") ? "hit" : undefined;
  if (!reply) return false;
  opts.onStdout(Buffer.from(reply));
  return true;
}

// Real per-user feature grants must never change the tests' default scope.
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
let testAgentDir: string;
before(async () => {
  testAgentDir = await mkdtemp(join(tmpdir(), "pi-computer-settings-"));
  process.env.PI_CODING_AGENT_DIR = testAgentDir;
});
after(async () => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (testAgentDir) await rm(testAgentDir, { recursive: true, force: true });
});

function harness(resolve = resolveMock) {
  const bus = new EventEmitter();
  const hooks = new EventEmitter();
  const notices: string[] = [];
  let tool: any, command: any, settingsCommand: any;
  const ctx = {
    cwd: "/local/workspace", hasUI: true,
    ui: {
      notify: (text: string) => { notices.push(text); hooks.emit("notified"); },
      confirm: async () => assert.fail("Computer Use must not request approval"),
    },
  };
  const pi = {
    events: bus, on: hooks.on.bind(hooks),
    registerCommand(name: string, def: unknown) {
      if (name === "computer") command = def;
      if (name === "99settings") settingsCommand = def;
    },
    registerTool(t: unknown) { tool = t; },
    registerMessageRenderer(name: string, renderer: (...args: any[]) => any) { hooks.on(name, renderer); },
  } as unknown as ExtensionAPI;
  computer(pi, resolve);
  const execute = (args: Args, id = "id", cancel?: AbortSignal) => tool.execute(id, args, cancel, undefined, ctx);
  // Execution tests inspect the actual receipt, never the queued ticket.
  async function collect(args: Args, id = "id", cancel?: AbortSignal) {
    const result = await execute(args, id, cancel);
    if (result.details.status !== "queued") return result;
    assert.ok(result.details.taskId && !result.details.sent);
    return execute({ action: "tasks", taskId: result.details.taskId }, `${id}-receipt`, cancel);
  }
  return {
    bus, hooks, notices, pi, ctx, tool, settingsCommand, collect,
    start() { hooks.emit("session_start", {}, ctx); },
    end: () => Promise.all(hooks.listeners("agent_end").map(listener => listener())),
    execute,
    // Most tests expect rejection on failure. Also assert Pi's returned-error
    // contract; use collect directly when checking structured progress.
    async run(args: Args, id = "id", cancel?: AbortSignal) {
      const result = await collect(args, id, cancel);
      if (!result.isError) return result;
      const data = JSON.parse(result.content[0].text);
      assert.deepEqual(data.progress, result.details.progress);
      throw new Error(data.error);
    },
    command: (mode: string) => command.handler(mode, ctx),
    computerCommand: { name: "computer", ...command },
    shutdown: async () => { await Promise.all(hooks.listeners("session_shutdown").map(listener => listener())); },
  };
}

test("short eased approaches skip tiny displacements and virtual desktop gaps", () => {
  assert.equal(approach(desktop, { x: 51, y: 110 }), undefined);
  const motion = approach(desktop, { x: 1100, y: 110 })!;
  assert.deepEqual(motion.from, desktop.cursor);
  assert.ok(motion.frames.length > 6 && motion.frames.length <= 57);
  const xs = motion.frames.map(p => p.x);
  assert.ok(xs.every((x, i) => x > (xs[i - 1] ?? 50) && x < 1100));
  assert.ok(xs[1] - xs[0] < xs[6] - xs[5]);
  assert.ok(xs.at(-1)! - xs.at(-2)! < xs[6] - xs[5]);
  const cross = approach({ ...desktop, cursor: { x: 1100, y: 110 } }, { x: -90, y: -250 })!;
  assert.ok(cross.frames.some(p => p.x < 0 && p.y < 0));
  assert.ok(cross.frames.every(p => p.x < 0 || p.y >= 0));
});

test("the AI tip turns into the direction of travel and settles before a quick click", () => {
  const from = { x: 600, y: 500 };
  for (const [x, y, heading] of [[900, 500, 135], [600, 800, -135], [300, 500, -45], [600, 200, 45]]) {
    const slow = approach(desktop, { x, y }, from)!;
    const fast = approach(desktop, { x, y }, from, "quick")!;
    assert.ok(fast.frames.length < slow.frames.length && fast.frames.length <= 19);
    for (const { frames } of [fast, slow]) {
      assert.equal(frames[Math.floor(frames.length / 2)].angle, heading);
      assert.ok(frames.every(p => Math.abs(p.angle) <= Math.abs(heading)));
      assert.ok(Math.abs(frames[0].angle) < 35);
      assert.equal(frames.at(-1)!.angle, frames[0].angle);
    }
  }
  assert.equal(approach(desktop, from, from, "quick"), undefined);
});

test("keyboard input separates literal text from single whitelisted chords", () => {
  assert.equal(literal("中文 + {Enter} $() 😀"), "中文 + {Enter} $() 😀");
  assert.equal(literal("a\r\nb\n"), "a\nb\n");
  for (const text of ["", "text\r", "\t", "\x00", "\ud801", "x".repeat(1025)]) {
    assert.throws(() => literal(text), /1–1024/);
  }
  assert.deepEqual(chord("Control + Shift + a"), {
    windows: [17, 16, 65], preferScanCodes: true, mac: { code: 0, modifiers: ["ctrl", "shift"] }, x11: "ctrl+shift+a",
  });
  for (const key of ["Shift+Escape", "Ctrl+V", "Shift+Tab", "Win+Shift+D", "a"]) assert.equal(chord(key).preferScanCodes, undefined);
  assert.equal(chord("Cmd+Left").mac.code, 123);
  assert.equal(chord("Option+F12").x11, "alt+F12");
  assert.deepEqual(chord("Delete").windows, [46]);
  assert.deepEqual(chord("Return"), chord("Enter"));
  for (const key of ["", "Ctrl", "ctrl+control+a", "Ctrl+A+B", "cmd++", "Tab Enter", "F13", "--window", "a;exit"]) {
    assert.throws(() => chord(key), /shortcut/);
  }
});

function mockRemote(requests: any[], errors: Record<string, string> = {}) {
  let position = desktop.cursor!;
  const indicators = new Map<string, () => void>();
  const client = {
    async run(command: string, options: any) {
      if (probe(command, options)) return ok;
      const request = JSON.parse(Buffer.from(options.input.toString(), "base64").toString());
      const visual = ["renew", "dismiss", "overlay"].includes(request.action);
      assert.equal(command, unixCache("linux", fakeHash, visual ? "overlay" : "once"));
      if (request.action === "renew") {
        assert.ok(indicators.has(request.lease));
      } else if (request.action === "dismiss") {
        indicators.get(request.lease)!();
        indicators.delete(request.lease);
      } else {
        requests.push(request);
        const { action } = request;
        if (errors[action]) {
          options.onStderr(Buffer.from(errors[action]));
          return { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        }
        if (action === "overlay") {
          assert.equal(request.remote, true);
          assert.equal(request.monitors[0].x, -1280);
          assert.equal(request.artwork, undefined);
          assert.deepEqual(request.start, request.preview ? { x: 960, y: 86 } : position);
          const dismissed = Promise.withResolvers<void>();
          indicators.set(request.lease, dismissed.resolve);
          options.onStdout(Buffer.from("PI-HU"));
          options.onStdout(Buffer.from("D-READY\n"));
          request.escape = () => {
            options.onStdout(Buffer.from("PI-HUD-E"));
            options.onStdout(Buffer.from("SC\n"));
            dismissed.resolve();
          };
          await Promise.race([dismissed.promise, once(options.signal, "abort")]);
          requests.push({ action: options.signal.aborted ? "killed" : "closed" });
        } else if (action === "focus" || action === "prepareKeyboard") {
          const focused = { window: desktop.windows![0], focusId: "fake-1", element: { role: "Edit" } };
          options.onStdout(Buffer.from(JSON.stringify({ ...desktop, focused })));
        } else if (action === "clipboard") {
          const result = request.operation === "read" ? { text: "fixture clipboard" } : request.operation === "paste"
            ? { sent: true, typeMethod: "paste" } : request.operation === "write" ? { written: true, text: request.text }
            : { sent: true, clipboardChanged: true, empty: false, hasText: true, hasImage: false, hasFiles: false, cleared: true, text: "not for output" };
          options.onStdout(Buffer.from(JSON.stringify(result)));
        } else if (action === "browserFind") {
          assert.ok(request.control);
          options.onStdout(Buffer.from(JSON.stringify({ elements: [], truncated: false })));
        } else if (action === "window" || action === "browser") {
          options.onStdout(Buffer.from(JSON.stringify({ sent: true })));
        } else if (action === "type" || action === "key") {
          assert.equal(request.focusId, "fake-1");
          options.onStdout(Buffer.from(JSON.stringify({ sent: true })));
        } else if (action === "screenshot") {
          const png = Buffer.alloc(24);
          Buffer.from("89504e470d0a1a0a", "hex").copy(png);
          png.writeUInt32BE(request.width, 16);
          png.writeUInt32BE(request.height, 20);
          options.onStdout(png);
        } else {
          for (const step of request.steps ?? [request]) {
            if (step.x !== undefined) position = { x: step.x, y: step.y };
          }
          options.onStdout(Buffer.from(JSON.stringify(
            action === "status" || action === "windows" ? { ...desktop, cursor: position } : { cursor: position, completed: request.steps?.length },
          )));
        }
      }
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
    async runChecked() { throw new Error("unexpected runChecked"); },
  };
  return {
    kind: "active" as const, client, session: { target: "devbox" },
    moveMouse(x: number, y: number) { position = { x, y }; },
    workspace: { platform: "unix" as const, shell: "sh" as const, cwd: "/srv/project", home: "/home/deploy" },
  };
}

test("tool start and stop share one indicator across observations and input, then return to idle", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const actions = () => requests.map(r => r.action);
  const status = await h.run({ action: "status" });
  assert.equal(status.details.session, "idle");
  assert.deepEqual(actions(), ["status"]);
  const [start, again] = await Promise.all([h.run({ action: "start" }), h.run({ action: "start" })]);
  assert.equal(start.details.session, "active");
  assert.equal(start.details.indicator, true);
  assert.deepEqual(again.details, start.details);
  assert.deepEqual(actions(), ["status", "status", "overlay"]);
  const lease = requests.at(-1).lease;
  await h.run({ action: "windows" });
  await h.run({ action: "inspect", window: "123" });
  await h.run({ action: "browser", operation: "tabs" });
  await h.run({ action: "browser", operation: "find", tab: "page", control: { role: "link" } });
  await h.run({ action: "screenshot", window: "123" });
  await h.run({ action: "click", x: 123, y: 45 });
  await h.run({ action: "key", key: "Enter" });
  const leased = requests.filter(r => r.lease);
  assert.deepEqual(leased.map(r => r.action), ["overlay", "windows", "inspect", "screenshot", "click", "key"]);
  assert.ok(leased.every(r => r.lease === lease));
  const stopped = await h.run({ action: "stop" });
  assert.equal(stopped.details.session, "idle");
  assert.equal(stopped.details.indicator, false);
  assert.equal(actions().at(-1), "closed");
  await h.run({ action: "stop" });
  await h.end();
  assert.equal(actions().filter(a => a === "closed").length, 1);
  await h.run({ action: "browser", operation: "tabs" });
  assert.deepEqual(actions().slice(-3), ["status", "overlay", "tabs"]);
  assert.notEqual(requests.at(-2).lease, lease);
  const queued = h.run({ action: "key", key: "Enter" });
  await Promise.all([h.end(), assert.rejects(queued, /changed/)]);
  assert.equal(actions().at(-1), "closed");
});

function wire(line: Buffer) {
  const [id, op, encoded] = line.toString().trim().split(" ");
  return { id, op, req: encoded && JSON.parse(Buffer.from(encoded, "base64").toString()) };
}
function frame(id: string | number, body = Buffer.alloc(0), kind = "result") {
  if (body[0] === 33) { body = body.subarray(1); kind = "error"; }
  return Buffer.concat([Buffer.from(`PI2 ${id} ${kind} ${body.length}\n`), body]);
}

// Model a persistent PI2 process, not a desktop-wide grant. Every new worker
// starts without a monitor; a separate passive probe must never see a grant.
const wlEditor = { id: `wl:${"a".repeat(24)}`, title: "Editor", provider: "atspi" };
const wlDialog = { ...wlEditor, id: `wl:${"b".repeat(24)}`, title: "Settings" };
const wlToggle = `atspi:${"c".repeat(24)}`;
function portalHarness() {
  const h = harness();
  const requests: any[] = [];
  const pending = { platform: "wayland", portal: "pending", monitors: [], mouse: false, keyboard: false,
    focusAvailable: false, capture: false, listWindows: false, uia: false };
  const fixture = { deny: false, revoke: false, loseClick: false, pause: false, starts: 0, closes: 0,
    pointerDenied: false, noBus: false, ambiguous: false, truncated: false, longTitle: false, popup: false, on: false,
    chooser: Promise.withResolvers<void>() };
  const client = {
    transport: "rsh" as const,
    async runChecked() { throw new Error("Unexpected checked command"); },
    async run(command: string, opts: any) {
      if (probe(command, opts)) return ok;
      if (!opts.onStdin) {
        const req = JSON.parse(Buffer.from(opts.input.toString(), "base64").toString());
        assert.equal(req.action, "status");
        opts.onStdout(Buffer.from(JSON.stringify(pending)));
        return ok;
      }
      assert.equal(command, unixCache("linux", fakeHash, "serve"));
      const done = Promise.withResolvers<void>();
      const listeners = new Set<string>();
      const notify = () => { for (const id of listeners) opts.onStdout(frame(id, Buffer.alloc(0), "signal")); };
      let grant: { listWindows: boolean; mouse: boolean; controls?: string; [key: string]: unknown } | undefined;
      let focusId = "wayland:initial";
      opts.onStdin((line?: Buffer) => {
        if (!line) return done.resolve();
        const { id, op, req } = wire(line);
        if (op === "arm") return;
        if (op === "cancel") { listeners.delete(id); return opts.onStdout(frame(id)); }
        if (op === "listen") { listeners.add(id); return opts.onStdout(frame(id, Buffer.from("atspi"), "ready")); }
        const reply = (value: unknown) => opts.onStdout(frame(id, Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))));
        requests.push(req);
        assert.equal(req.lease, undefined);
        if (grant && fixture.revoke) return reply(Buffer.from("!Wayland portal stopped: sharing ended"));
        if (req.action === "tabs") return reply({ tabs: [] });
        if (req.action === "status") return reply(grant ?? pending);
        if (req.action === "waylandStart") {
          assert.equal(grant, undefined);
          fixture.starts++;
          fixture.chooser.resolve();
          if (fixture.pause) return;
          if (fixture.deny) return reply(Buffer.from("!Wayland portal authorization failed: cancelled"));
          assert.equal(typeof req.controls, "boolean");
          assert.ok(!("accessibility" in req));
          const listWindows = req.controls && !fixture.noBus;
          grant = { ...pending, portal: "active", monitors: [desktop.monitors[1]], capture: true, mouse: req.pointer && !fixture.pointerDenied,
            keyboard: req.keyboard, focusAvailable: req.keyboard, nativeText: req.keyboard, listWindows,
            ...(listWindows && { controls: "atspi" }) };
          return reply(grant);
        }
        assert.ok(grant, "No input or pixels before sharing");
        const active = () => fixture.popup ? wlDialog : wlEditor;
        if (req.action === "windows") {
          assert.ok(grant.listWindows);
          const editor = fixture.longTitle ? { ...wlEditor, title: "窗".repeat(240), titleTruncated: true } : wlEditor;
          return reply({ ...grant, windows: fixture.popup ? [editor, wlDialog] : [editor], windowsTruncated: fixture.truncated,
            activeWindow: fixture.ambiguous ? undefined : active().id });
        }
        if (req.action === "inspect" || req.action === "uia") {
          assert.equal(grant.controls, "atspi");
          assert.equal(req.guard, undefined);
          if (req.accessibleWindow !== wlEditor.id) return reply(Buffer.from("!Stale Wayland window"));
          if (req.action === "inspect") {
            return reply({ elements: [{ role: "CheckBox", name: "Preview", toggle: fixture.on ? "On" : "Off",
              ...(grant.mouse && { element: wlToggle, operations: ["toggle"] }) }], truncated: false });
          }
          assert.ok(grant.mouse && req.operation === "toggle" && req.element === wlToggle);
          fixture.on = !fixture.on;
          notify();
          return reply({ sent: true });
        }
        if (req.action === "focus") return reply({ ...grant, focused: { focusId, textInput: true, nativeInsert: true,
          ...(grant.listWindows && { window: active() }), element: { role: "Text" } } });
        if (req.action === "screenshot") return reply(PNG.sync.write(new PNG({ width: req.width, height: req.height })));
        if (req.action === "click" && fixture.loseClick) return done.resolve();
        assert.ok(["click", "sequence", "insert", "type", "key"].includes(req.action));
        if (req.action === "click") {
          focusId = "wayland:field";
          if (grant.listWindows) fixture.popup = !fixture.popup;
          notify();
        }
        return reply({ sent: true, completed: req.steps?.length, verified: req.verifyText, typeMethod: req.action === "insert" ? "insertText" : "keyboard",
          focusAfter: { focusId, role: "Text", textInput: true, nativeInsert: true, name: "not for output",
            ...(grant.listWindows && { window: active().id }) } });
      });
      opts.onStdout(frame(0));
      await done.promise;
      fixture.closes++;
      return ok;
    },
  };
  const remote = { ...mockRemote([]), client };
  registerWorkspaceExec(h.pi, () => remote);
  const data = async (args: Args) => JSON.parse((await h.run(args)).content[0].text);
  const transition = async (event: Omit<Args, "action">, input: Args) => {
    const ticket = await h.execute({ action: "watch", ...event });
    const action = await data(input);
    return { action, observation: await data({ action: "tasks", taskId: ticket.details.taskId }) };
  };
  return { ...h, fixture, requests, data, transition };
}

test("Wayland: passive status, CDP reads and unsupported targets never prompt; one grant covers pixels, focus and gestures", async t => {
  const h = portalHarness();
  t.after(h.shutdown);
  h.start();
  const status = await h.data({ action: "status" });
  assert.equal(status.portal, "pending");
  assert.deepEqual(status.capabilities.watch, []);
  assert.deepEqual(status.monitors, []);
  assert.equal(status.screen, undefined);
  await assert.rejects(h.command("preview"), /system sharing indicator/);
  await assert.rejects(h.run({ action: "screenshot", window: "123" }), /Wayland window IDs/);
  await assert.rejects(h.run({ action: "click", window: wlEditor.id, element: wlToggle,
    x: "$element.centerX", y: "$element.centerY" }), /no screen coordinates/);
  await assert.rejects(h.run({ action: "wait", ms: 0, captureAfter: { x: "$element.x", y: 1, width: 2, height: 3 } }), /no screen coordinates/);
  await h.run({ action: "browser", operation: "tabs" });
  assert.equal(h.fixture.starts, 0);
  assert.equal(h.notices.length, 0);
  const opened = await h.data({ action: "start" });
  assert.equal(opened.sharing, "wayland-portal");
  assert.equal(opened.indicator, false);
  assert.ok(opened.mouse && opened.keyboard);
  assert.ok(opened.features.controls && opened.capabilities.controls && opened.capabilities.windows);
  assert.deepEqual(opened.capabilities.watch, ["changed", "stable", "focusChanged", "windowOpened", "windowClosed",
    "foregroundChanged", "controlAppeared", "controlGone", "controlState"]);
  assert.ok(!opened.capabilities.windowManagement && opened.capabilities.verifyText);
  await h.run({ action: "start" });
  await h.command("status");
  assert.match(h.notices.at(-1)!, /1920×1080/);
  const { action: click, observation } = await h.transition({ event: "focusChanged" },
    { action: "click", x: "$screen.centerX", y: 21, settleMs: 0, captureAfter: { x: 20, y: 10, width: 30, height: 40 } });
  assert.equal(click.focusId, "wayland:field");
  assert.ok(observation.matched && observation.signals === 1 && click.textInput && click.nativeInsert);
  assert.equal(click.focusRole, "Text");
  assert.equal(click.focusWindow, wlDialog.id);
  assert.doesNotMatch(JSON.stringify(click), /not for output/);
  assert.deepEqual(click.requestedPoint, { x: 960, y: 21 });
  assert.equal(click.area.width, 30);
  assert.ok(!("cursor" in click) && !("systemCursor" in click));
  await assert.rejects(h.run({ action: "click", x: "$cursor.x", y: 1 }), /Invalid x/);
  const focus = await h.data({ action: "focus" });
  assert.deepEqual(focus.window, wlDialog);
  await assert.rejects(h.run({ action: "key", key: "Enter", focusId: "stale" }), /Focus changed/);
  await h.run({ action: "key", key: "Enter", focusId: focus.focusId });
  assert.equal(h.requests.at(-1).focusId, "wayland:field");
  const text = await h.data({ action: "type", text: "你好", verifyText: true });
  assert.equal(text.verified, true);
  assert.equal(text.verification, "matched");
  assert.equal(text.focusChanged, false);
  assert.equal(text.inputFocusId, text.focusId);
  assert.equal(h.requests.at(-1).action, "insert");
  await h.run({ action: "type", text: "hello" });
  assert.equal(h.requests.at(-1).action, "insert");
  await h.run({ action: "type", text: "test", method: "keyboard" });
  assert.equal(h.requests.at(-1).action, "type");
  const drag = await h.data({ action: "sequence", steps: [{ action: "drag", x: 8, y: 10, toX: 50, toY: 30 }] });
  assert.equal(drag.completed, 1);
  assert.deepEqual(h.requests.at(-1).steps.map((s: any) => s.action), ["mousedown", "move", "mouseup"]);
  assert.equal(h.fixture.starts, 1);
  await h.end();
  assert.equal(h.fixture.closes, 4); // Three unsupported requests and the shared worker.
});

test("Wayland: unsupported waits never prompt or dispatch, a pixel timeout preserves sharing", async t => {
  const h = portalHarness();
  t.after(h.shutdown);
  const click = { action: "click", x: 11, y: 21 } as const;
  await assert.rejects(h.run({ action: "watch", event: "windowOpened", window: "0x42" }), /Wayland window IDs/);
  await assert.rejects(h.run({ action: "waitUntil", condition: "foreground", window: "123" }), /Wayland window IDs/);
  assert.equal(h.fixture.starts, 0);
  await h.run({ action: "start" });
  await assert.rejects(h.run({ action: "watch", event: "controlGone", window: "123", control: { name: "Apply" } }), /Wayland window IDs/);
  assert.ok(!h.requests.some(r => r.action === "click"));
  const { action, observation } = await h.transition({ event: "changed", intervalMs: 50, timeoutMs: 80,
    captureAfter: { x: 0, y: 0, width: 8, height: 8 } }, click);
  assert.ok(action.sent && observation.timedOut && observation.status === "unmatched");
  assert.equal(h.requests.filter(r => r.action === "click").length, 1);
  assert.equal((await h.data({ action: "status" })).portal, "active");
  assert.equal(h.fixture.starts, 1);
});

test("Wayland: controls cover AT-SPI windows by default, independently of geometry and window management", async t => {
  const h = portalHarness();
  t.after(h.shutdown);
  h.start();
  const window = wlEditor.id;
  const query = { action: "find", window, control: { name: "Preview" } } as const;
  await h.command("start +browserInput");
  const status = await h.data({ action: "status" });
  const caps = status.capabilities;
  assert.ok(caps.windows && caps.controls && caps.controlInput && caps.waitUntil.includes("foreground"));
  assert.ok(!caps.windowManagement && !caps.browserInput && !caps.paste);
  assert.match(h.notices.join(" "), /other monitors/);
  const list = await h.data({ action: "windows" });
  assert.equal(list.activeWindow, window);
  assert.deepEqual(list.windows, [wlEditor]);
  for (const args of [
    { action: "click", x: 1, y: 1, window }, { action: "window", operation: "activate", window },
    { action: "screenshot", window }, { action: "click", x: 2, y: 1, captureAfter: { window } },
    { action: "sequence", steps: [{ action: "key", window, key: "Tab" }] },
    { action: "waitUntil", condition: "windowGone", window: "123" },
    { ...query, window: "0x30" },
  ] as Args[]) await assert.rejects(h.run(args), /Wayland/);
  assert.ok(!h.requests.some(r => ["click", "sequence", "window", "inspect", "screenshot"].includes(r.action)));
  const focus = await h.data({ action: "focus" });
  assert.deepEqual(focus.window, wlEditor);
  await assert.rejects(h.run({ action: "key", key: "Tab", window: wlDialog.id }), /Focus changed/);
  const input = await h.data({ action: "key", key: "Tab", window, focusId: focus.focusId });
  assert.equal(input.focusWindow, window);
  assert.equal(input.inputFocusId, focus.focusId);
  assert.equal(h.requests.filter(r => r.action === "key").length, 1);
  assert.ok(!h.requests.some(r => r.action === "prepareKeyboard"));
  const probeCount = h.requests.filter(r => r.action === "windows").length;
  const item = (await h.data(query)).elements[0];
  assert.equal(item.bounds, undefined);
  assert.equal(item.element, wlToggle);
  const state = { window, event: "controlState", control: { name: "Preview", toggle: "On" } } as const;
  const { action, observation } = await h.transition(state, { action: "control", window, element: item.element,
    operation: "toggle", captureAfter: true, settleMs: 0 });
  assert.ok(action.sent && observation.matched && action.verification === "notRequested");
  assert.equal(action.area.width, 1920);
  assert.equal(observation.control.toggle, "On");
  await assert.rejects(h.run({ action: "watch", ...state }), /already met/);
  await assert.rejects(h.run({ ...query, window: wlDialog.id }), /Stale/);
  assert.equal(h.requests.filter(r => r.action === "uia").length, 1);
  assert.equal(h.requests.filter(r => r.action === "windows").length, probeCount, "targeted reads do not fetch all titles");
  assert.ok(!h.requests.some(r => r.guard));
  await h.end();
  assert.equal(h.fixture.starts, 1);
});

test("Wayland: accessible window transitions and unique foreground do not require a keyboard receiver", async t => {
  const h = portalHarness();
  t.after(h.shutdown);
  await h.command("start");
  const click = { action: "click", x: 20, y: 10 } as const;
  const appeared = await h.transition({ event: "windowOpened", title: "settings" }, click);
  assert.equal(appeared.observation.window.id, wlDialog.id);
  const closed = await h.transition({ event: "windowClosed", window: wlDialog.id }, click);
  assert.ok(closed.observation.matched);
  const active = await h.transition({ event: "foregroundChanged", window: wlDialog.id }, click);
  assert.ok(active.observation.matched && active.action.focusWindow === wlDialog.id);
  assert.ok((await h.data({ action: "waitUntil", condition: "foreground", title: "Settings" })).matched);
  h.fixture.ambiguous = true;
  const unresolved = await h.data({ action: "waitUntil", condition: "foreground", window: wlEditor.id, timeoutMs: 60 });
  assert.ok(!unresolved.matched && unresolved.timedOut);
  await assert.rejects(h.run({ action: "watch", event: "foregroundChanged" }), /unique active/);
  h.fixture.longTitle = true;
  await assert.rejects(h.run({ action: "waitUntil", condition: "windowGone", title: "Missing" }), /title truncated/);
  assert.ok((await h.data({ action: "waitUntil", condition: "window", window: wlEditor.id })).matched);
  h.fixture.truncated = true;
  await assert.rejects(h.run({ action: "waitUntil", condition: "windowGone", title: "Missing" }), /list truncated/);
  assert.equal(h.requests.filter(r => r.action === "click").length, 3);
  assert.ok(!h.requests.some(r => r.action === "focus"));
});

test("Wayland: disabling controls hides windows and blocks waits before sharing, but preserves keyboard checks", async t => {
  const file = join(testAgentDir, "99extensions.json");
  t.after(() => rm(file, { force: true }));
  // Obsolete settings cannot re-enable access or add a separate permission.
  await writeFile(file, JSON.stringify({ "computer-use": { features: { controls: false, waylandAccessibility: true } } }));
  const h = portalHarness();
  t.after(h.shutdown);
  h.start();
  const window = wlEditor.id;
  const click = { action: "click", x: 8, y: 10 } as const;
  const blocked: Args[] = [
    { action: "windows" }, { action: "focus", window }, { action: "key", key: "Enter", window },
    { action: "inspect", window }, { action: "find", window, control: { name: "Preview" } },
    { action: "control", window, element: wlToggle, operation: "toggle" },
    { action: "waitUntil", condition: "foreground", title: "Editor" },
    { action: "waitUntil", condition: "windowGone", window },
    { action: "watch", event: "windowOpened", title: "Editor" },
    { action: "watch", event: "controlGone", window, control: { name: "Preview" } },
  ];
  for (const args of blocked) await assert.rejects(h.run(args), /controls is disabled/);
  assert.equal(h.fixture.starts, 0);
  const opened = await h.data({ action: "start" });
  assert.ok(!("waylandAccessibility" in opened.features));
  assert.equal(h.requests.find(r => r.action === "waylandStart").controls, false);
  assert.ok(!opened.capabilities.controls && !opened.capabilities.windows && opened.capabilities.keyboard);
  assert.deepEqual(opened.capabilities.watch, ["changed", "stable", "focusChanged"]);
  assert.doesNotMatch(h.notices.join(" "), /other monitors/);
  for (const args of blocked) await assert.rejects(h.run(args), /controls is disabled/);
  assert.ok(!h.requests.some(r => ["inspect", "uia", "windows", "click", "key", "focus"].includes(r.action)));
  const focus = await h.data({ action: "focus" });
  assert.equal(focus.window, undefined);
  const { action: change, observation } = await h.transition({ event: "focusChanged" }, click);
  assert.ok(observation.matched && !change.focusWindow);
  await assert.rejects(h.run({ action: "key", key: "Tab", focusId: focus.focusId }), /Focus changed/);
  assert.ok((await h.data({ action: "type", text: "ok", focusId: change.focusId, verifyText: true })).verified);
  await h.end();
  await h.command("start +controls");
  assert.equal((await h.data({ action: "windows" })).activeWindow, window);
  assert.ok((await h.data({ action: "inspect", window })).elements.length);
  await h.end();
  await assert.rejects(h.run({ action: "windows" }), /controls is disabled/);
  assert.equal(h.fixture.starts, 2);
});

test("Wayland: view-only AT-SPI, denied pointer and unavailable service do not grant actions", async t => {
  const window = wlEditor.id;
  const op = { action: "control", window, element: wlToggle, operation: "toggle" } as const;
  for (const mode of ["view", "pointerDenied", "noBus"] as const) {
    const h = portalHarness();
    t.after(h.shutdown);
    h.fixture.pointerDenied = mode === "pointerDenied";
    h.fixture.noBus = mode === "noBus";
    await h.command(mode === "view" ? "view" : "start");
    const { capabilities: caps } = await h.data({ action: "status" });
    assert.ok(!caps.controlInput && caps.capture);
    assert.equal(caps.windows, mode !== "noBus");
    assert.equal(caps.controls, mode === "view" || mode === "pointerDenied");
    if (caps.controls) {
      assert.ok((await h.data({ action: "waitUntil", condition: "foreground", window })).matched);
      const [item] = (await h.data({ action: "inspect", window })).elements;
      assert.equal(item.element, undefined);
      assert.equal(item.operations, undefined);
      assert.ok((await h.data({ action: "waitUntil", condition: "controlState", window, control: { name: "Preview", toggle: "Off" } })).matched);
    } else {
      await assert.rejects(h.run({ action: "inspect", window }), /controls.*(unavailable|disabled)/);
    }
    await assert.rejects(h.run(op), /view-only|pointer grant|controls.*(unavailable|disabled)/);
    assert.ok(!h.requests.some(r => r.action === "uia"));
    await h.end();
  }
});

test("Wayland: view requests no devices and switching back requires a fresh grant", async t => {
  const h = portalHarness();
  t.after(h.shutdown);
  await h.command("view");
  const d = await h.data({ action: "status" });
  assert.ok(d.readOnly && d.capture && !d.mouse && !d.keyboard);
  assert.deepEqual(d.capabilities.waitUntil, ["changed", "stable", "window", "windowGone", "foreground",
    "controlAppeared", "controlGone", "controlState"]);
  assert.deepEqual(d.capabilities.watch, ["changed", "stable", "windowOpened", "windowClosed", "foregroundChanged", "controlAppeared", "controlGone", "controlState"]);
  await h.run({ action: "screenshot", x: 0, y: 0, width: 10, height: 10 });
  await assert.rejects(h.run({ action: "click", x: 1, y: 1 }), /view-only/);
  await h.command("start");
  assert.deepEqual(h.requests.filter(r => r.action === "waylandStart").map(r => [r.pointer, r.keyboard]), [[false, false], [true, true]]);
  assert.equal(h.fixture.closes, 1);
  await h.run({ action: "stop" });
  assert.equal(h.fixture.closes, 2);
});

test("Wayland: disabling the Pi indicator cannot bypass device permissions or the capture requirement", async t => {
  const dir = await mkdtemp(join(tmpdir(), "computer-wayland-settings-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.PI_CODING_AGENT_DIR = dir;
  const settings = (features: object) => writeFile(join(dir, "99extensions.json"),
    JSON.stringify({ "computer-use": { visuals: false, features } }));
  await settings({ keyboard: false });
  const h = portalHarness();
  t.after(h.shutdown);
  await h.run({ action: "browser", operation: "tabs" });
  assert.equal(h.fixture.starts, 0);
  const pointerOnly = await h.data({ action: "click", x: 5, y: 8 });
  assert.equal(pointerOnly.focusStatus, "unavailable");
  assert.equal(pointerOnly.focusId, undefined);
  await assert.rejects(h.run({ action: "watch", event: "focusChanged" }), /keyboard grant/);
  assert.equal(h.requests.filter(r => r.action === "click").length, 1);
  const grant = h.requests.find(r => r.action === "waylandStart");
  assert.ok(grant.pointer && !grant.keyboard);
  await assert.rejects(h.run({ action: "click", x: 5, y: 8, modifiers: ["ctrl"] }), /keyboard is disabled/);
  await h.end();
  await settings({ capture: false });
  const blocked = portalHarness();
  t.after(blocked.shutdown);
  await assert.rejects(blocked.run({ action: "start" }), /requires the capture feature/);
  assert.equal(blocked.fixture.starts, 0);
});

test("Wayland: denial, revocation and lost input stop access without opening a new chooser or replaying", async t => {
  for (const failure of ["deny", "revoke", "loseClick"] as const) {
    const h = portalHarness();
    t.after(h.shutdown);
    if (failure !== "deny") await h.run({ action: "start" });
    h.fixture[failure] = true;
    const click = () => h.run({ action: "click", x: 10, y: 10 });
    await Promise.all([assert.rejects(click(), failure === "deny" ? /authorization failed: cancelled/ : /portal stopped/),
      assert.rejects(click(), /stopped/)]);
    const d = await h.data({ action: "status" });
    assert.equal(d.session, "stopped");
    await assert.rejects(h.run({ action: "start" }), /stopped/);
    assert.equal(h.fixture.starts, 1);
    assert.equal(h.fixture.closes, 1);
    assert.equal(h.requests.filter(r => r.action === "click").length, failure === "loseClick" ? 1 : 0);
  }
});

test("Wayland: user stop closes a pending chooser and a one-shot target never launches one", async t => {
  const h = portalHarness();
  t.after(h.shutdown);
  h.fixture.pause = true;
  const pending = assert.rejects(h.run({ action: "start" }), /User command/);
  await h.fixture.chooser.promise;
  await h.command("stop");
  await pending;
  assert.equal(h.fixture.closes, 1);
  const target = createTarget({ kind: "remote", target: "devbox", shell: "sh", platform: "unix", duplex: false,
    async run(command, opts) { assert.ok(probe(command, opts), "Unexpected one-shot dispatch"); return ok; } }, true, { artifacts });
  await assert.rejects(target.invoke({ action: "waylandStart", pointer: true, keyboard: true }, t.signal), /duplex SSH/);
});

test("disabled features cover nested steps, crops, control waits and browser dependencies", () => {
  const config = { capture: false, pointer: false, keyboard: false, windowManagement: false, controls: false,
    browserRead: false, clipboardWrite: "true" };
  const defaults = featureDefaults(config);
  const scope = withGrants(defaults, ["+browserInput", "+paste"]);
  assert.ok(Object.isFrozen(scope) && !defaults.browserInput);
  config.capture = true;
  const denied: [Args, string][] = [
    [{ action: "wait", ms: 10, captureAfter: true }, "capture"],
    [{ action: "sequence", steps: [{ action: "drag", x: 0, y: 0, toX: 4, toY: 4 }] }, "pointer"],
    [{ action: "sequence", steps: [{ action: "key", key: "Tab" }] }, "keyboard"],
    [{ action: "click", x: 12, y: 9, modifiers: ["shift"] }, "keyboard"],
    [{ action: "type", method: "paste", text: "test" }, "keyboard"],
    [{ action: "window", window: "123", operation: "activate" }, "windowManagement"],
    [{ action: "clipboard", operation: "write", text: "test" }, "clipboardWrite"],
    [{ action: "find", window: "123", control: { role: "AXButton" } }, "controls"],
    [{ action: "waitUntil", condition: "controlState" }, "controls"],
    [{ action: "browser", operation: "find", tab: "page", control: { role: "button" } }, "browserRead"],
    [{ action: "browser", operation: "type" }, "browserRead"],
  ];
  for (const [args, feature] of denied) assert.throws(() => authorize(args, scope), new RegExp(feature));
  for (const operation of ["copy", "paste"] as const) {
    assert.throws(() => authorize({ action: "clipboard", operation }, withGrants(scope, ["+clipboardWrite", "+clipboardRead"])), /keyboard/);
  }
  assert.throws(() => authorize({ action: "clipboard", operation: "paste" }, featureDefaults({ clipboardRead: true })), /paste/);
  const withoutControls = featureDefaults({ controls: false });
  const element = "ax:" + "e".repeat(24);
  const crop = { window: "123", element, x: "$element.x", y: "$element.y", width: "$element.width", height: "$element.height" };
  for (const args of [
    { action: "screenshot", ...crop }, { action: "wait", ms: 10, captureAfter: crop },
    { action: "sequence", steps: [{ action: "drag", element, window: "123", x: 10, y: 10, toX: "$element.left", toY: 10 }] },
    { action: "click", x: 1, y: 2, captureAfter: true, verifyChange: true, verifyRegions: [{ x: "$element.x", y: 0, width: 5, height: 5 }] },
  ] satisfies Args[]) assert.throws(() => authorize(args, withoutControls), /controls/);
  const browser = withGrants(scope, ["+browserRead"]);
  assert.throws(() => authorize({ action: "browser", operation: "click" }, browser), /pointer/);
  assert.throws(() => authorize({ action: "browser", operation: "type" }, browser), /keyboard/);
});

test("optional browser operations separate view-only reads and validate DOM references before dispatch", async t => {
  const h = harness();
  t.after(h.shutdown);
  const guidance = h.tool.promptGuidelines.join(" ");
  assert.match(guidance, /Choose desktop input, native controls or optional browser operations/);
  assert.doesNotMatch(guidance, /every page operation|internal tabs .*filtered/i);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const checked = (args: object) => validateToolArguments(h.tool, { name: "computer", id: "fixture", arguments: args });
  for (const action of ["tabs", "dom"]) assert.throws(() => checked({ action }));
  const element = "dom:" + "b".repeat(24);
  const click = { action: "browser", operation: "click", window: "123", tab: "page", element } as const;
  const run = (args: Args) => h.run(checked(args));
  for (const action of ["control", "uia"] as const) {
    await assert.rejects(run({ ...click, action }), /dom:.*action:"browser".*operation:"click".*window.*tab.*element/);
    await assert.rejects(run({ action, operation: "invoke", element }), /dom:.*action:"browser"/);
  }
  await assert.rejects(run({ action: "find", tab: "page", control: { name: "Go" } }), /action:"browser", operation:"find"/);
  await assert.rejects(run({ action: "browser", operation: "click", element }), /missing: window, tab.*operation:"tabs"/);
  assert.throws(() => checked({ action: "browser", operation: "dom", tab: "page" }));
  await assert.rejects(run({ action: "browser", operation: "find", control: { name: "Go" } }), /requires tab.*operation:"tabs"/);
  await assert.rejects(run({ ...click, operation: "type" }), /missing: text/);
  await assert.rejects(run({ ...click, element: "uia:" + "b".repeat(24) }), /action:"control"/);
  await assert.rejects(run(click), /browserInput/);
  assert.deepEqual(requests, []);
  await h.command("view");
  for (const operation of ["tabs", "find"] as const) {
    const query = { action: "browser", operation, ...(operation !== "tabs" && { tab: "page" }),
      ...(operation === "find" && { control: { name: "Go" } }) } as const;
    authorize(query, featureDefaults({ controls: false, browserInput: false, pointer: false, keyboard: false }));
    const result = await run(query);
    assert.equal(result.details.operation, operation);
    assert.equal(result.details.readOnly, true);
    assert.equal(requests.at(-1).action, operation === "tabs" ? "tabs" : "browserFind");
    if (operation === "find") assert.deepEqual(requests.at(-1).control, { name: "Go", contentRoles: ["button", "link"], limit: 50, offset: 0, previewChars: 512 });
    assert.equal(requests.at(-1).tab, query.tab);
  }
  await assert.rejects(run({ ...click, operation: "find" }), /Unexpected browser field/);
  await assert.rejects(run({ action: "browser", operation: "find", tab: "page", control: { enabled: true } }), /state filters are native only/);
  await assert.rejects(run({ action: "browser", operation: "find", tab: "page" }), /control filter/);
  await assert.rejects(run(click), /view-only/);
  await run({ action: "browser", operation: "find", tab: "page", control: { role: "textbox" } });
  assert.equal(requests.at(-1).control.roleAlias, "searchbox");
  assert.deepEqual(requests.filter(r => !["overlay", "status"].includes(r.action)).map(r => r.action), ["tabs", "browserFind", "browserFind"]);
});

test("browser find pages and scoped reads are read-only, bounded and never broaden an invalid query", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const check = (args: object) => validateToolArguments(h.tool, { name: "computer", id: "fixture", arguments: args });
  const find = { action: "browser", operation: "find", tab: "page", control: { role: "article" } } as const;
  const element = "dom:" + "c".repeat(24);
  const read = { action: "browser", operation: "read", tab: "page", element } as const;
  const view = featureDefaults({ controls: false, browserInput: false, pointer: false, keyboard: false });
  authorize(read, view);
  assert.throws(() => authorize(read, featureDefaults({ browserRead: false })), /browserRead/);
  await h.command("view");
  for (const args of [{ ...find, limit: 201 }, { ...find, offset: -1 }, { ...read, limit: 0 },
    { ...find, control: { role: "link", limit: 201 } }, { ...find, control: { selector: "*" } }]) {
    assert.throws(() => check(args));
  }
  await h.run(check({ ...find, control: { role: "article", limit: 75, offset: 35 } }));
  assert.equal(requests.at(-1).control.limit, 75);
  assert.equal(requests.at(-1).control.offset, 35);
  await h.run(check({ ...find, control: { role: "Vendor-Panel" }, offset: 35000 }));
  assert.equal(requests.at(-1).control.role, "vendor-panel");
  assert.equal(requests.at(-1).control.offset, 35000);
  await h.run(check({ ...find, element, control: { role: "link" }, limit: 125 }));
  assert.equal(requests.at(-1).control.within, element);
  assert.equal(requests.at(-1).control.limit, 125);
  const result = await h.run(check({ ...read, limit: 200, offset: 12 }));
  assert.equal(result.details.readOnly, true);
  assert.deepEqual(requests.at(-1).control, { within: element, limit: 200, offset: 12, role: "text", roleAlias: "link", chunkText: true, contentRoles: ["button", "link"] });
  const n = requests.length;
  await assert.rejects(h.run({ ...read, element: undefined }), /dom: container/);
  await assert.rejects(h.run({ ...read, element: "uia:" + "b".repeat(24) }), /dom: container/);
  await assert.rejects(h.run({ ...read, text: "no" }), /Unexpected browser field/);
  await assert.rejects(h.run({ ...find, control: { role: "link", limit: 1.5 } }), /Browser limit/);
  await assert.rejects(h.run({ ...find, control: { limit: 40 } }), /control filter/);
  await assert.rejects(h.run({ ...find, limit: 20, control: { role: "link", limit: 75 } }), /once/);
  await assert.rejects(h.run({ action: "find", window: "123", control: { role: "Button", limit: 50 } }), /browser find or read/);
  assert.equal(requests.length, n);
});

test("browser results keep pages above 20, continue after a short byte-limited page and join text fragments", async t => {
  let elements: any[] = Array.from({ length: 75 }, (_, i) => ({ role: "article", text: `Sample ${i}` }));
  const target: Target = { label: "fixture", remote: false, async invoke(req: any) {
    assert.equal(req.action, "browserFind");
    return Buffer.from(JSON.stringify({ elements, resultsLimited: true, scanIncomplete: false }));
  } };
  const find = { action: "browser", operation: "find", tab: "page", control: { role: "article" }, limit: 100, offset: 35 } as const;
  const page = (await perform(target, find, t.signal)).data as any;
  assert.equal(page.elements.length, 75);
  assert.equal(page.nextOffset, 110);
  assert.equal(page.truncated, true);
  await assert.rejects(perform(target, { ...find, limit: 74 }, t.signal), /Invalid browser/);
  const link = { role: "link", name: "More", href: "https://example.invalid/article" };
  elements = [{ role: "text", name: "Hello" }, { role: "text", name: "!", continued: true }, { role: "text", name: "More" }, link];
  const read = { action: "browser", operation: "read", tab: "page", element: "dom:" + "c".repeat(24) } as const;
  assert.deepEqual((await perform(target, read, t.signal)).data, { text: "Hello! More", links: [link], nextOffset: 4,
    resultsLimited: true, scanIncomplete: false, truncated: true });
  elements = [{ role: "article", text: "x".repeat(32768) }];
  await assert.rejects(perform(target, find, t.signal), /Invalid browser/);
  elements = [];
  await assert.rejects(perform(target, find, t.signal), /Invalid browser/);
});

test("find and control use exact provider-bound references and never fall back to pointer input", async t => {
  for (const provider of ["uia", "ax", "atspi"]) {
    const window = desktop.windows![0].id;
    const element = provider + ":" + "a".repeat(24);
    const calls: string[] = [];
    const target = { label: "fixture", remote: false, async invoke(req: any) {
      calls.push(req.action);
      if (req.action === "windows") return Buffer.from(JSON.stringify({ ...desktop, controls: provider, uia: provider === "uia", uiaActions: provider === "uia" }));
      assert.deepEqual(req.guard, desktop.windows![0]);
      if (req.action === "inspect") assert.equal(req.control.name, "Tasks");
      if (req.action === "inspect") return Buffer.from(JSON.stringify({ elements: [
        { name: "Tasks", role: "Tree", enabled: true, element, operations: ["expand"] }, { name: "tasks", role: "Tree", enabled: true },
      ] }));
      assert.equal(req.action, "uia");
      assert.equal(req.operation, "expand");
      assert.equal(req.element, element);
      throw new Error("Stale control");
    } };
    const matches = await perform(target, { action: "find", window, control: { name: "Tasks", enabled: true } }, t.signal);
    assert.deepEqual((matches.data as any).elements.map((e: any) => e.element), [element]);
    const args = { action: "control", operation: "expand", window, element } as const;
    await assert.rejects(perform(target, args, t.signal), /Stale control/);
    await assert.rejects(perform(target, { ...args, element: (provider === "ax" ? "uia:" : "ax:") + "b".repeat(24) }, t.signal), /provider/);
    assert.deepEqual(calls, ["windows", "inspect", "windows", "uia", "windows"]);
  }
});

test("element coordinates share one fresh native lookup per call across pointer, capture and verification", async t => {
  const h = harness();
  t.after(h.shutdown);
  for (const provider of ["uia", "ax", "atspi"]) {
    const window = "123", element = `${provider}:${"a".repeat(24)}`;
    const bounds = { x: -320, y: 110, width: 81, height: 25 };
    const crop = { x: "$element.left", y: "$element.top", width: "$element.width", height: "$element.height" };
    const requests: any[] = [];
    const target: Target = { label: "fixture", remote: true, async invoke(req: any) {
      requests.push(req);
      const json = (data: object) => Buffer.from(JSON.stringify(data));
      if (req.action === "windows") return json({ ...desktop, controls: provider, uia: provider === "uia" });
      assert.equal(req.guard.id, window);
      if (req.action === "elementBounds") {
        assert.equal(req.element, element);
        return json(bounds);
      }
      if (req.action === "screenshot") {
        const png = new PNG({ width: req.width, height: req.height });
        png.data.fill(requests.some(r => r.action === "click") ? 255 : 0);
        return PNG.sync.write(png);
      }
      assert.equal(req.action, "click");
      assert.deepEqual(req.anchor, { element, bounds });
      assert.deepEqual([req.x, req.y], [-219, 122]);
      return json({ cursor: { x: req.x, y: req.y } });
    } };
    const run = async (args: Args) => (await perform(target, validateToolArguments(h.tool,
      { name: "computer", id: "anchor", arguments: args }), t.signal)).data as any;
    const click = await run({ action: "click", window, element, x: "$element.right + 20", y: "$element.centerY",
      captureAfter: crop, verifyRegions: [{ ...crop, width: "$element.width / 2" }], verifyChange: true, settleMs: 0 });
    assert.deepEqual(click.area, bounds);
    assert.equal(click.regions[0].changedPixels, 41 * 25);
    assert.equal(click.verification, "matched");
    assert.equal(requests.filter(r => r.action === "elementBounds").length, 1);
    bounds.x += 30;
    const observed = await run({ action: "wait", ms: 0, captureAfter: { window, element, ...crop } });
    assert.deepEqual(observed.area, bounds);
    assert.equal(requests.filter(r => r.action === "elementBounds").length, 2);
  }
});

test("element steps bind both drag endpoints and fail stale, foreign or missing coordinates before dispatch", async t => {
  const window = "123", element = "uia:" + "b".repeat(24), other = "uia:" + "c".repeat(24);
  const bounds = { x: -300, y: 110, width: 100, height: 20 };
  const requests: any[] = [];
  const target: Target = { label: "fixture", remote: false, async invoke(req: any) {
    requests.push(req);
    const json = (data: object) => Buffer.from(JSON.stringify(data));
    if (req.action === "windows" || req.action === "status") return json({ ...desktop, windows: [desktop.windows![0], { ...desktop.windows![0], id: "456" }] });
    if (req.action === "elementBounds") {
      if (req.element === other && req.guard.id === "456") return json({ ...bounds, x: 10 });
      if (req.element !== element || req.guard.id !== window) throw new Error("Stale control");
      return json(bounds);
    }
    return json({ completed: req.steps?.length, cursor: desktop.cursor });
  } };
  const run = (args: Args) => perform(target, args, t.signal);
  const click = { action: "click", x: "$element.centerX", y: "$element.bottom - 1" } as const;
  await assert.rejects(run({ ...click, window }), /window and a native element/);
  await assert.rejects(run({ ...click, element }), /window and a native element/);
  await assert.rejects(run({ ...click, window, element: element.replace("uia", "ax") }), /provider/);
  await assert.rejects(run({ ...click, window, element: element.replace("uia", "dom") }), /browser element/);
  await assert.rejects(run({ ...click, window, element, x: 5, y: 110 }), /element\.\*/);
  await assert.rejects(run({ action: "sequence", window, element, steps: [click, { ...click, element: other }] }), /Step 2: Stale/);
  await assert.rejects(run({ action: "sequence", window, element, steps: [click, { ...click, window: "456" }] }), /Step 2: .*different window/);
  bounds.x = 500;
  await assert.rejects(run({ ...click, window, element }), /outside window/);
  assert.ok(requests.every(r => ["status", "windows", "elementBounds"].includes(r.action)));
  bounds.x = -300;
  await run({ action: "sequence", window, element, steps: [
    { action: "drag", x: -350, y: 150, toX: "$element.right - 1", toY: "$element.y" },
    { action: "move", x: "$element.left", y: "$cursor.y + 1" }, { ...click, window: "456", element: other },
  ] });
  const { steps, stepGuards } = requests.at(-1);
  assert.deepEqual(steps.map((s: any) => [s.x, s.y, s.anchor?.element]), [
    [-350, 150, element], [-201, 110, undefined], [undefined, undefined, undefined], [-300, 111, undefined], [60, 129, other],
  ]);
  assert.equal(stepGuards.at(-1).id, "456");
});

test("Windows find normalizes short UIA roles and keeps virtualized misses distinct from absence", async t => {
  const requests: any[] = [];
  const item = { name: "Report", role: "ControlType.ListItem", enabled: true };
  const target: Target = { label: "fixture", remote: false, windowsEvents: true, async invoke(req: any) {
    requests.push(req);
    if (req.action === "windows") return Buffer.from(JSON.stringify({ ...desktop, controls: "uia", uia: true }));
    assert.equal(req.action, "inspect");
    const visible = req.control.name === item.name;
    return Buffer.from(JSON.stringify({ elements: visible ? [item] : [], virtualizationPossible: req.control.checkCollections === true,
      scanIncomplete: false, truncated: false, resultsLimited: false }));
  } };
  const find = async (control: NonNullable<Args["control"]>) =>
    (await perform(target, { action: "find", window: "123", control }, t.signal)).data as any;
  const query = { name: "Report", role: "ListItem" };
  const found = await find(query);
  assert.deepEqual(requests.at(-1).control, { name: "Report", role: "ControlType.ListItem", checkCollections: true });
  assert.equal(query.role, "ListItem");
  assert.deepEqual(found.elements, [item]);
  assert.equal(found.scanIncomplete, false);
  assert.deepEqual(await find({ ...query, role: item.role }), found);
  const absent = await find({ name: "Offscreen" });
  assert.deepEqual(absent, { elements: [], virtualizationPossible: true, scanIncomplete: true, resultsLimited: false, truncated: true });
  assert.equal((await find({ role: "Button" })).scanIncomplete, false);
  assert.equal(requests.at(-1).control.checkCollections, undefined);
  await assert.rejects(find({ role: "listitem" }), /UIA role/);
  assert.ok(requests.every(r => ["windows", "inspect"].includes(r.action)));
});

test("/99settings groups Computer Use permissions and updates defaults without changing an active session", async t => {
  const temp = await mkdtemp(join(tmpdir(), "computer-permissions-"));
  const file = join(temp, "99extensions.json");
  await writeFile(file, JSON.stringify({ "computer-use": { visuals: false } }));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = temp;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(temp, { recursive: true, force: true });
  });
  initTheme("dark", false);
  const h = harness();
  t.after(h.shutdown);
  const remote = mockRemote([]);
  registerWorkspaceExec(h.pi, () => remote);
  await h.command("start +paste");
  await h.settingsCommand.handler("", { mode: "tui", ui: {
    custom: async (factory: Parameters<ExtensionCommandContext["ui"]["custom"]>[0]) => {
      const menu = await factory({ requestRender() {} } as never,
        { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never, getKeybindings(), () => {});
      const view = () => stripVTControlCharacters(menu.render(80).join("\n"));
      assert.match(view(), /Permissions\s+6\/10 On/);
      assert.doesNotMatch(view(), /Screenshots|Read clipboard|Paste/);
      menu.handleInput!("permissions");
      menu.handleInput!("\r");
      assert.match(view(), /Computer Use Permissions/);
      assert.match(view(), /Paste\s+Off/);
      menu.handleInput!("read clipboard");
      menu.handleInput!("\r");
      assert.match(view(), /Read clipboard\s+On/);
      menu.handleInput!("\x1b");
      assert.match(view(), /Permissions\s+7\/10 On/);
      menu.handleInput!("\x1b");
    },
  } });
  const saved = JSON.parse(await readFile(file, "utf8"))["computer-use"];
  assert.equal(saved.visuals, false);
  assert.deepEqual(saved.features, featureDefaults({ clipboardRead: true }));
  const read = { action: "clipboard", operation: "read" } as const;
  await assert.rejects(h.run(read), /clipboardRead is disabled/);
  await h.run({ action: "stop" });
  assert.match((await h.run(read)).content[0].text, /fixture clipboard/);
});

test("/computer suggests subcommands and completes one session grant without replacing earlier ones", async t => {
  const h = harness(() => assert.fail("completion must not probe the desktop"));
  t.after(h.shutdown);
  const provider = new CombinedAutocompleteProvider([h.computerCommand], h.ctx.cwd);
  const suggest = (line: string) => provider.getSuggestions([line], 0, line.length, { signal: t.signal });
  const all = await suggest("/computer ");
  assert.deepEqual(all?.items.map(item => item.value).sort(), ["control", "features", "preview", "start", "status", "stop", "view"]);
  assert.ok(all?.items.every(item => item.label === item.value && item.description));
  assert.deepEqual((await suggest("/computer st"))?.items.map(item => item.value).sort(), ["start", "status", "stop"]);
  assert.equal(await suggest("/computer stop"), null, "Enter must submit stop immediately");
  assert.equal(await suggest("/computer view +"), null);
  assert.equal(await suggest("/computer start +unknown +"), null);
  const line = "/computer start +paste +clipboardR";
  const grants = await suggest(line);
  assert.ok(grants);
  assert.deepEqual(grants.items.map(item => item.label), ["+clipboardRead"]);
  const applied = provider.applyCompletion([line], 0, line.length, grants.items[0], grants.prefix);
  assert.deepEqual(applied.lines, ["/computer start +paste +clipboardRead"]);
  const more = await suggest(applied.lines[0] + " +");
  assert.ok(more?.items.some(item => item.label === "+clipboardWrite"));
  assert.ok(!more?.items.some(item => ["+paste", "+clipboardRead"].includes(item.label)));
});

test("session capabilities are user-only, immutable and revoked on stop, target changes and agent end", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  h.start();
  const run = (args: Args) => h.run(validateToolArguments(h.tool, { name: "computer", id: "session", arguments: args }));
  const read = { action: "clipboard", operation: "read" } as const;
  const write = { action: "clipboard", operation: "write", text: "not echoed" } as const;
  const paste = { action: "type", method: "paste", text: "plain text" } as const;
  const browser = { action: "browser", operation: "click", tab: "abc", window: "123", element: "dom:" + "b".repeat(24) } as const;
  for (const args of [read, write, paste, browser]) await assert.rejects(run(args), /disabled/);
  await assert.rejects(h.run({ action: "start", features: { clipboardRead: true } } as Args), /no other arguments/);
  await assert.rejects(h.command("start +madeUp"), /feature/);
  await h.command("start +clipboardRead +paste");
  assert.match((await run(read)).content[0].text, /fixture clipboard/);
  assert.equal(JSON.parse((await run(paste)).content[0].text).typeMethod, "paste");
  assert.equal(requests.at(-1).operation, "paste");
  assert.equal(requests.at(-1).focusId, "fake-1");
  await assert.rejects(h.command("start +clipboardWrite"), /fixed/);
  await assert.rejects(run(write), /disabled/);
  await h.run({ action: "stop" });
  await assert.rejects(run(read), /disabled/);
  await h.command("start +clipboardWrite +browserInput");
  assert.doesNotMatch((await run(write)).content[0].text, /not echoed/);
  await run(browser);
  const request = requests.at(-1);
  assert.equal(request.action, "browser");
  assert.ok(request.lease && request.guard.id === "123");
  assert.ok(!("features" in request));
  await h.end();
  await assert.rejects(run(browser), /disabled/);
  await h.command("start +clipboardRead");
  h.bus.emit("ssh-remote:environment", { action: "exit" });
  await assert.rejects(run(read), /disabled/);
  await h.command("view");
  for (const args of [read, write, paste, browser, { action: "window", window: "123", operation: "close" }, { action: "control" }] as Args[]) {
    await assert.rejects(run(args), /view-only/);
  }
});

test("clipboard actions pin focus, require scoped grants and never return copied or pasted data", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  h.start();
  const run = async (args: Args) => {
    const result = await h.run(validateToolArguments(h.tool, { name: "computer", id: "fixture", arguments: args }));
    assert.doesNotMatch(JSON.stringify(result), /not for output|private text/);
    return JSON.parse(result.content[0].text);
  };
  const clip = (operation: "status" | "clear" | "copy" | "paste", extra = {}) => run({ action: "clipboard", operation, ...extra });
  const paste = { action: "type", method: "paste", text: "private text", focusId: "fake-1" } as const;
  const batch: Args = { action: "sequence", window: "123", steps: [{ action: "wait", ms: 20 }, paste] };
  await assert.rejects(run(batch), /paste is disabled/);
  for (const op of ["status", "paste"] as const) await assert.rejects(clip(op), /clipboardRead/);
  for (const op of ["clear", "copy"] as const) await assert.rejects(clip(op), /clipboardWrite/);
  assert.ok(!requests.some(r => r.action === "sequence" || r.action === "clipboard"));
  await h.command("start +paste");
  assert.equal((await run(batch)).completed, 2);
  const wire = requests.at(-1);
  assert.deepEqual(wire.steps[1], { action: "paste", text: paste.text, focusId: paste.focusId });
  assert.equal(wire.guard.id, "123");
  assert.equal(wire.autoActivate, true);
  await assert.rejects(clip("paste", { window: "123" }), /clipboardRead/);
  await assert.rejects(run({ ...batch, steps: [{ ...paste, typeDelayMs: 1 }] }), /typeDelayMs/);
  await assert.rejects(run({ ...batch, steps: Array(9).fill(paste) }), /too long/);
  assert.equal(requests.filter(r => r.action === "sequence").length, 1);
  await h.command("stop");
  await h.command("start +clipboardRead +clipboardWrite +paste");
  for (const op of ["copy", "paste"] as const) {
    await assert.rejects(clip(op), /window or focusId/);
    await assert.rejects(clip(op, { focusId: "old" }), /Focus changed/);
    await assert.rejects(clip(op, { window: "123", text: "not allowed" }), /Unexpected/);
  }
  assert.equal((await clip("status")).hasText, true);
  assert.equal((await clip("copy", { window: "123" })).clipboardChanged, true);
  assert.equal(requests.at(-1).focusId, "fake-1");
  assert.equal((await clip("paste", { focusId: "fake-1" })).sent, true);
  assert.equal((await clip("clear")).cleared, true);
  assert.deepEqual(requests.filter(r => r.action === "clipboard").map(r => r.operation), ["status", "copy", "pasteCurrent", "clear"]);
});

test("Windows activate accepts a confirmed no-op and never clicks, keys or repeats after refusal", async t => {
  const window = desktop.windows![0];
  const calls: string[] = [];
  let response: object = {};
  const target: Target = { label: "fixture", remote: true, windowsEvents: true, async invoke(req) {
    calls.push(req.action);
    if (req.action === "windows") return Buffer.from(JSON.stringify(desktop));
    assert.equal(req.operation, "activate");
    assert.deepEqual(req.guard, window);
    if (response instanceof Error) throw response;
    return Buffer.from(JSON.stringify(response));
  } };
  const activate = () => perform(target, { action: "window", window: window.id, operation: "activate" }, t.signal);
  for (const sent of [false, true]) {
    response = { sent, foreground: true };
    assert.deepEqual((await activate()).data, { sent, foreground: true, window: window.id, operation: "activate", verification: "matched" });
  }
  response = { sent: true };
  await assert.rejects(activate(), /Foreground not confirmed/);
  response = new Error("Windows did not grant foreground activation. Check focus and windows.");
  await assert.rejects(activate(), /did not grant foreground activation/);
  assert.deepEqual(calls, Array(4).fill(["windows", "window"]).flat());
});

test("window operations plan a guarded request and long input stops at the first uncertain part", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const window = desktop.windows![0];
  const args = { action: "window", window: window.id } as const;
  await h.run({ ...args, operation: "resize", width: "$window.width / 2", height: "$window.height" });
  const resize = requests.at(-1);
  assert.deepEqual(resize.guard, window);
  assert.equal(resize.width, window.width / 2);
  assert.equal(resize.height, window.height);
  await h.run({ ...args, operation: "move", x: "$window.x", y: 120 });
  assert.equal(requests.at(-1).x, window.x);
  await assert.rejects(h.run({ ...args, operation: "resize", width: -1, height: 10 }), /size/);
  await assert.rejects(h.run({ ...args, operation: "close", x: 10 }), /Unexpected/);
  await assert.rejects(h.run({ ...args, operation: "invoke" }), /operation/);
  assert.equal(requests.filter(r => r.action === "window").length, 2);
  const parts: string[] = [];
  const target = { label: "fixture", remote: false, async invoke(req: any) {
    if (req.action === "focus") return Buffer.from(JSON.stringify({ ...desktop, focused: { focusId: "fixed", window } }));
    assert.ok(req.keyboardOnly && req.focusId === "fixed");
    parts.push(req.text);
    if (parts.length > 1) throw new Error("connection lost");
    return Buffer.from('{"sent":true}');
  } };
  const text = "a".repeat(1023) + "😀" + "z".repeat(3000);
  await assert.rejects(perform(target, { action: "type", method: "keyboard", text }, t.signal), /Part 2 failed after partial input/);
  assert.deepEqual(parts, [text.slice(0, 1023), text.slice(1023, 2047)]);
});

test("an explicit start probes without visuals and a preview cannot lend its lease to a session", async t => {
  const temp = await mkdtemp(join(tmpdir(), "computer-settings-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await writeFile(join(temp, "99extensions.json"), JSON.stringify({ "computer-use": { visuals: false } }));
  const old = process.env.PI_CODING_AGENT_DIR;
  const h = (() => {
    process.env.PI_CODING_AGENT_DIR = temp;
    try { return harness(); } finally {
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
    }
  })();
  t.after(h.shutdown);
  const requests: any[] = [];
  const errors: Record<string, string> = { status: "No DISPLAY" };
  const remote = mockRemote(requests, errors);
  registerWorkspaceExec(h.pi, () => remote);
  await assert.rejects(h.run({ action: "start" }), /No DISPLAY/);
  delete errors.status;
  assert.equal((await h.run({ action: "status" })).details.session, "idle");
  await h.command("preview");
  const session = await h.run({ action: "start" });
  assert.equal(session.details.indicator, false);
  assert.deepEqual(requests.map(r => r.action), ["status", "status", "status", "overlay", "closed", "status"]);
  await h.run({ action: "screenshot" });
  assert.equal(requests.at(-1).lease, undefined);
  errors.status = "No DISPLAY";
  await assert.rejects(h.command("start"), /No DISPLAY/);
  await assert.rejects(h.run({ action: "screenshot" }), /stopped/);
});

test("indicator startup failure blocks access, while a headless CDP session cannot bypass desktop startup", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const errors: Record<string, string> = { overlay: "cannot display banner" };
  const remote = mockRemote(requests, errors);
  registerWorkspaceExec(h.pi, () => remote);
  await assert.rejects(h.run({ action: "screenshot" }), /cannot display banner/);
  await assert.rejects(h.run({ action: "browser", operation: "tabs" }), /cannot display banner/);
  assert.deepEqual(requests.map(r => r.action), ["status", "overlay", "status", "overlay"]);
  assert.equal((await h.run({ action: "status" })).details.session, "idle");
  errors.status = "No DISPLAY. Run in an authenticated X11 desktop session.";
  const tabs = await h.run({ action: "browser", operation: "tabs" });
  assert.equal(tabs.details.indicator, false);
  await h.run({ action: "browser", operation: "find", tab: "page", control: { name: "Go" } });
  await assert.rejects(h.run({ action: "focus" }), /No DISPLAY/);
  delete errors.status;
  delete errors.overlay;
  await h.run({ action: "focus" });
  assert.deepEqual(requests.slice(-3).map(r => r.action), ["status", "overlay", "focus"]);
});

test("one remote input request follows the whole path, then double-clicks and types", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const result = await h.run({ action: "sequence", window: "123", mode: "instant", steps: [
    { action: "mousedown", x: "$window.x + 50", y: "$window.y + 30" },
    { action: "move", x: "$cursor.x + 80", y: "$cursor.y + 90", mode: "smooth" },
    { action: "move", x: "$cursor.x + 300", y: "$cursor.y" },
    { action: "mouseup" }, { action: "doubleclick" },
    { action: "key", key: "Ctrl+A", focusId: "entry" }, { action: "type", text: "Test text" },
  ] });
  assert.deepEqual(requests.map(r => r.action), ["status", "overlay", "windows", "sequence"]);
  const { steps, guard, lease } = requests.at(-1);
  assert.equal(lease, requests[1].lease);
  assert.equal(guard.id, "123");
  assert.equal(steps[0].motion, undefined);
  assert.equal(steps[0].x, -350);
  assert.deepEqual(steps[1].motion, schedule(travel({ x: -350, y: 130 }, { x: -270, y: 220 })));
  assert.equal(steps[2].motion, undefined);
  assert.deepEqual(steps.slice(3, 5).map((s: any) => s.action), ["mouseup", "click"]);
  assert.equal(steps[4].count, 2);
  assert.equal(steps[4].x, undefined);
  assert.equal(steps[5].chord.x11, "ctrl+a");
  assert.equal(steps[5].focusId, "entry");
  assert.equal(steps[6].text, "Test text");
  const data = JSON.parse(result.content[0].text);
  assert.equal(data.completed, 7);
  assert.deepEqual(data.cursor, { x: 30, y: 220 });
  assert.ok(!JSON.stringify(result).includes("Test text"));
});

test("sequence accepts window, screen and monitor expressions through the tool schema, drag endpoints and captureAfter", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const run = (args: Args) => h.run(validateToolArguments(h.tool, { name: "computer", id: "expressions", arguments: args }));
  const result = await run({ action: "sequence", monitor: "main", settleMs: 0, steps: [
    { action: "move", x: "$screen.centerX", y: "$monitor.height / 4" },
    { action: "drag", window: "123", monitor: "left", x: "$window.left + 20", y: "$window.top + 30",
      toX: "$monitor.right - 25", toY: "$cursor.y + $window.height * .5" },
    { action: "click", x: "($window.x + $window.right) / 2", y: "$monitor.centerY - 300" },
    { action: "scroll", x: "$cursor.x + 10", y: "$window.centerY", delta: -1 },
  ], captureAfter: { x: "$window.x + 12", y: "$window.y + 10", width: "$window.width / 2", height: "$monitor.height / 6" } });
  const batch = requests.find(r => r.action === "sequence");
  assert.deepEqual(batch.guard, desktop.windows![0]);
  assert.deepEqual(batch.steps.map((s: any) => [s.action, s.x, s.y]), [
    ["move", 320, 270], ["mousedown", -380, 130], ["move", -25, 280], ["mouseup", undefined, undefined],
    ["click", 0, 240], ["scroll", 10, 250],
  ]);
  assert.ok(batch.steps.every((s: any) => !("window" in s) && !("monitor" in s) && !("toX" in s)));
  assert.deepEqual(JSON.parse(result.content[0].text).area, { x: -388, y: 110, width: 400, height: 180 });
  assert.deepEqual(requests.at(-1).guard, batch.guard);
  await run({ action: "sequence", window: "123", monitor: "left", settleMs: 0,
    steps: [{ action: "move", x: "$window.centerX - 1", y: "$screen.top + 450" }],
    captureAfter: { x: "$monitor.x + 10", y: 100, width: 10, height: 10 } });
  assert.equal(requests.at(-1).x, -1270);
  assert.equal(requests.at(-1).guard, undefined, "a monitor-only crop must not acquire a window guard");
});

const chooserStep = { action: "waitUntil", condition: "window", title: "Chooser", as: "$dialog", timeoutMs: 500 } as const;
const openStep = { action: "key", key: "Ctrl+O" } as const;
const dismissStep = { action: "key", window: "$dialog", key: "Escape" } as const;
const goneStep = { action: "waitUntil", window: "$dialog", condition: "windowGone", timeoutMs: 500 } as const;
const chooser = { id: "456", title: "File Chooser", pid: 27, owner: "123", x: 400, y: 200, width: 301, height: 120 };
const editor = { ...desktop.windows![0], title: "Editor", pid: 27 };
function gateFixture() {
  const requests: any[] = [];
  const controls = { windows: [editor] as any[], minimized: [] as DesktopWindow[], active: editor.id, truncated: false, ime: "alphanumeric", interrupt: false,
    onInput: (_: any) => {}, onGate: () => {} };
  const target: Target = { label: "fixture", remote: true, windowsEvents: true, persistent: true, async invoke(req: any, signal) {
    signal.throwIfAborted();
    requests.push(req);
    const json = (obj: unknown) => Buffer.from(JSON.stringify(obj));
    const view = { ...desktop, windows: controls.windows, minimized: controls.minimized, windowsSessionId: 3, platform: "win32", nativeEvents: true,
      activeWindow: controls.active, windowsTruncated: controls.truncated, cursor: { x: requests.length * 10, y: 110 } };
    if (req.action === "windows" || req.action === "status") return json(view);
    if (req.action === "focus") return json({ ...view, focused: { window: editor, focusId: "main", imeMode: controls.ime,
      element: { name: "not for receipt", role: "ControlType.Edit", password: false }, textInput: true } });
    if (req.action === "inspect") {
      assert.equal(req.guard.id, chooser.id);
      return json({ elements: [{ ...req.control, bounds: req.guard }], truncated: false });
    }
    assert.equal(req.action, "sequence");
    controls.onInput(req);
    return json({ completed: req.steps.length, cursor: view.cursor, foregroundWindow: "123",
      focusAfter: controls.interrupt ? null : { window: req.guard?.id, focusId: "new", imeMode: controls.ime, name: "not for receipt" } });
  }, async listen(req, signal, pulse) {
    requests.push({ ...req, listen: true });
    const sub = await pulses(req.action === "inspect" ? "uia" : "winEvent").listen(req, signal, pulse);
    return { ...sub, cancel() { sub.cancel(); controls.onGate(); } };
  } };
  return { target, controls, requests, inputs: () => requests.filter(req => req.action === "sequence") };
}

test("sequence gates use shared observations, local $bindings and fresh coordinates without model focus calls", async t => {
  const { target, controls, requests, inputs } = gateFixture();
  controls.onInput = req => {
    assert.equal(req.lease, "test");
    if (inputs().length === 1) controls.windows.push(chooser);
    if (inputs().length === 2) controls.windows = [{ ...editor, title: "Saved as new file" }];
  };
  const h = harness();
  const args = validateToolArguments(h.tool, { name: "computer", id: "gate", arguments: {
    action: "sequence", window: "123", steps: [openStep, chooserStep,
      { action: "waitUntil", condition: "controlAppeared", window: "$dialog", control: { name: "Cancel", role: "Button" }, timeoutMs: 300 },
      { action: "move", window: "$dialog", x: "$window.centerX", y: "$cursor.y + 120", mode: "instant" }, dismissStep, goneStep,
      { action: "waitUntil", condition: "foreground", window: "123", timeoutMs: 500 },
      { action: "key", key: "F5", focusId: "expected" }],
  } });
  const result = (await perform(target, args, t.signal, undefined, { get lease() { return "test"; }, windowManagement: true })).data as any;
  assert.equal(result.completed, 8);
  assert.deepEqual(result.bindings, { $dialog: "456" });
  assert.equal(result.verification, "matched");
  assert.deepEqual(result.waits.map((w: any) => w.step), [2, 3, 6, 7]);
  assert.deepEqual(inputs().map(r => r.guard.id), ["123", "456", "123"]);
  assert.equal(inputs()[1].steps[0].x, 550);
  assert.equal(inputs()[1].steps[0].y, 230);
  assert.equal(inputs()[2].guard.title, "Saved as new file");
  assert.equal(inputs()[2].previousWindow, "123");
  assert.equal(inputs()[2].steps[0].focusId, "expected");
  assert.ok(!requests.some(r => r.action === "focus"));
  assert.ok(!JSON.stringify(requests).includes("$dialog"));
  const listeners = requests.filter(r => r.listen);
  assert.deepEqual(listeners.map(r => r.action), ["windows", "inspect", "windows", "windows"]);
  assert.ok(listeners.every(r => r.lease === "test" && r.eventWait === undefined && r.condition === undefined));
  assert.equal(listeners[1].watchWindow, chooser.id);
  assert.equal(requests.find(r => r.control).control.role, "ControlType.Button");
  assert.equal(result.imeMode, "alphanumeric");
  assert.ok(!JSON.stringify(result).includes("not for receipt"));
});

test("sequence preflight rejects invalid variables, missing grants, gestures, syntax and total budget before any input", async t => {
  const { target, inputs } = gateFixture();
  const run = (steps: Args["steps"]) => perform(target, { action: "sequence", window: "123", steps }, t.signal);
  for (const name of ["dialog", "$", "$window", "$cursor", "$screen", "$monitor", "$element", "$a.b", "$1", "$$dialog"]) {
    await assert.rejects(run([openStep, { ...chooserStep, as: name }]), /Step 2: .*\$variable/);
  }
  await assert.rejects(run([openStep, dismissStep, chooserStep]), /Step 2: Unknown or forward/);
  await assert.rejects(run([openStep, chooserStep, chooserStep]), /Step 3: .*\$variable/);
  await assert.rejects(run([openStep, chooserStep, { ...goneStep, as: "$again" }]), /Step 3: Only window/);
  await assert.rejects(run([openStep, chooserStep, { ...goneStep, title: "Chooser" }]), /without a title/);
  await assert.rejects(run([openStep, chooserStep, goneStep, dismissStep]), /Step 4: Cannot reuse a closed window/);
  await assert.rejects(run([openStep, { ...chooserStep, timeoutMs: 18000 }]), /too long/);
  await assert.rejects(run([openStep, { action: "mousedown" }, chooserStep, { action: "mouseup" }]), /Step 3: Release/);
  await assert.rejects(run([openStep, chooserStep, { action: "move", window: "$dialog", x: "$window.x / 0", y: 9 }]), /Step 3: Invalid x/);
  await assert.rejects(run([openStep, chooserStep, { action: "key", key: "NotAKey" }]), /Step 3:/);
  const needsControls: Args = { action: "sequence", window: "123", steps: [openStep, chooserStep,
    { action: "waitUntil", condition: "controlAppeared", window: "$dialog", control: { name: "Cancel" } }] };
  const restricted = featureDefaults({ controls: false });
  assert.throws(() => authorize(needsControls, restricted), /controls is disabled/);
  await assert.rejects(perform(target, needsControls, t.signal, undefined, { access: { features: restricted, session: "control", readOnly: false } }), /unavailable/);
  assert.equal(inputs().length, 0);
});

const bindButton = { action: "waitUntil", condition: "controlAppeared", window: "$dialog", as: "$cancel",
  control: { name: "Cancel", role: "Button" }, timeoutMs: 300 } as const;
const hitButton = { action: "click", window: "$dialog", element: "$cancel", x: "$element.centerX", y: "$element.centerY" } as const;
function controlGateFixture() {
  const h = gateFixture();
  const bounds = { x: 430, y: 222, width: 76, height: 32 };
  const button = { name: "Cancel", role: "ControlType.Button", enabled: true, element: "uia:" + "a".repeat(24), bounds };
  const tree = { elements: [button] as any[], truncated: false };
  const fresh = { ...bounds, x: 510 };
  const invoke = h.target.invoke;
  h.controls.onInput = () => { if (h.inputs().length === 1) h.controls.windows.push(chooser); };
  h.target.invoke = async (req: any, signal) => {
    if (req.action !== "inspect" && req.action !== "elementBounds") return invoke(req, signal);
    h.requests.push(req);
    assert.equal(req.guard.id, chooser.id);
    if (req.action === "inspect") {
      assert.deepEqual(req.control, { name: "Cancel", role: "ControlType.Button" });
      return Buffer.from(JSON.stringify(tree));
    }
    assert.equal(req.element, button.element);
    if (!fresh.width) throw new Error("Stale control");
    return Buffer.from(JSON.stringify(fresh));
  };
  return { ...h, tree, button, fresh, lookups: () => h.requests.filter(r => r.action === "elementBounds") };
}

test("computer keeps a bounded standing prompt and limits control variables to sequence steps", t => {
  const h = harness();
  t.after(h.shutdown);
  const { parameters, promptGuidelines, promptSnippet, description } = h.tool;
  const size = Buffer.byteLength(JSON.stringify(parameters) + promptGuidelines.join("\n") + promptSnippet + description);
  assert.ok(size < 15 * 1024, `Review repeated instructions: ${size} bytes`);
  const validate = (args: Args) => validateToolArguments(h.tool, { name: "computer", id: "scope", arguments: args });
  assert.throws(() => validate({ ...hitButton, window: "123" }));
  assert.throws(() => validate({ action: "click", x: 5, y: 8, captureAfter: { window: "123", element: "$cancel" } }));
  assert.throws(() => validate({ action: "sequence", steps: [{ ...hitButton, element: "$cancel.x" }] }));
  assert.doesNotThrow(() => validate({ action: "sequence", steps: [chooserStep, bindButton, hitButton] }));
});

test("sequence control bindings use the matched token, not the label or old bounds, and refresh across gates", async t => {
  const { target, controls, requests, inputs, button, fresh, lookups } = controlGateFixture();
  const h = harness();
  t.after(h.shutdown);
  const steps = [openStep, chooserStep, bindButton, hitButton,
    { action: "waitUntil", condition: "window", window: "$dialog", timeoutMs: 300 },
    { ...hitButton, action: "drag", toX: "$element.right - 1", toY: "$element.bottom - 1" }];
  const args = validateToolArguments(h.tool, { name: "computer", id: "binding", arguments: { action: "sequence", window: "123", steps } });
  const open = controls.onInput;
  controls.onInput = req => { open(req); if (inputs().length === 2) fresh.x += 20; };
  const result = (await perform(target, args, t.signal, undefined, { lease: "test" })).data as any;
  assert.deepEqual(result.bindings, { $dialog: chooser.id, $cancel: button.element });
  assert.equal(result.completed, 6);
  assert.equal(result.verification, "matched");
  assert.equal(lookups().length, 2);
  assert.ok(lookups().every(r => r.lease === "test"));
  assert.ok(!JSON.stringify(requests).includes("$cancel"));
  assert.deepEqual(inputs().map(r => r.guard.id), ["123", "456", "456"]);
  assert.deepEqual(inputs()[1].steps[0].anchor, { element: button.element, bounds: { ...fresh, x: 510 } });
  assert.equal(inputs()[1].steps[0].x, 548);
  const [press, move] = inputs()[2].steps;
  assert.deepEqual(press.anchor, { element: button.element, bounds: fresh });
  assert.deepEqual([press.x, press.y, move.x, move.y], [568, 238, 605, 253]);
  assert.throws(() => authorize(args, featureDefaults({ controls: false })), /controls is disabled/);
  assert.throws(() => authorize(args, featureDefaults({ pointer: false })), /pointer is disabled/);
});

test("sequence control bindings fail malformed, forward, conflicting and cross-window uses before input", async t => {
  const { target, inputs, lookups } = controlGateFixture();
  const run = (...steps: NonNullable<Args["steps"]>) => perform(target, { action: "sequence", window: "123", steps: [openStep, chooserStep, ...steps] }, t.signal);
  await assert.rejects(run(hitButton, bindButton), /Step 3: Unknown or forward control/);
  await assert.rejects(run({ ...bindButton, as: "$dialog" }), /non-reserved/);
  await assert.rejects(run({ ...bindButton, as: "$element" }), /non-reserved/);
  await assert.rejects(run({ ...bindButton, condition: "controlGone" }), /Only window/);
  await assert.rejects(run(bindButton, { ...chooserStep, as: "$cancel" }), /non-reserved/);
  await assert.rejects(run(bindButton, { ...hitButton, window: "$cancel" }), /forward window/);
  await assert.rejects(run(bindButton, { ...hitButton, element: "$dialog" }), /forward control/);
  await assert.rejects(run(bindButton, { ...hitButton, window: "123" }), /same window/);
  await assert.rejects(run(bindButton, { ...hitButton, x: "$element.zz" }), /Invalid x/);
  await assert.rejects(run(bindButton, { ...hitButton, x: "$element.x / 0" }), /Invalid x/);
  await assert.rejects(run(bindButton, { ...hitButton, x: 1, y: 1 }), /Use element/);
  await assert.rejects(run(bindButton, goneStep, hitButton), /closed window/);
  assert.equal(inputs().length + lookups().length, 0);
});

test("control bindings reject unreliable scans, expired or wrong references and unconfirmed segments without replay", async t => {
  for (const mode of ["duplicate", "hidden duplicate", "truncated", "scanIncomplete", "resultsLimited", "virtualizationPossible", "missing", "foreign", "stale", "outside", "gone", "lost"]) {
    const { target, controls, inputs, tree, fresh, button } = controlGateFixture();
    if (mode === "duplicate") tree.elements.push(button);
    if (mode === "hidden duplicate") tree.elements.push({ ...button, bounds: undefined });
    if (["truncated", "scanIncomplete", "resultsLimited", "virtualizationPossible"].includes(mode)) Object.assign(tree, { [mode]: true });
    if (mode === "missing") button.element = "";
    if (mode === "foreign") button.element = "ax:" + "a".repeat(24);
    if (mode === "stale") fresh.width = 0;
    if (mode === "outside") fresh.x = 900;
    let gates = 0;
    if (mode === "gone") controls.onGate = () => { if (++gates === 2) tree.elements = []; };
    if (mode === "lost") controls.onInput = () => { if (inputs().length === 1) controls.windows.push(chooser); else throw new Error("Connection lost"); };
    const steps: Args["steps"] = [openStep, chooserStep, { ...bindButton, condition: "controlState", control: { ...bindButton.control, enabled: true } }];
    if (mode === "gone") steps.push({ action: "waitUntil", condition: "controlGone", window: "$dialog", control: bindButton.control, timeoutMs: 300 });
    steps.push(hitButton, dismissStep);
    await assert.rejects(perform(target, { action: "sequence", window: "123", steps }, t.signal), (e: any) => {
      const bound = ["stale", "outside", "gone", "lost"].includes(mode);
      assert.equal(e.progress.completed, mode === "gone" ? 4 : bound ? 3 : 2, mode);
      assert.equal(e.progress.mayHaveRun, mode === "lost", mode);
      if (mode === "lost") { assert.equal(e.progress.failedStep, undefined); assert.match(e.message, /Steps 4–5 unconfirmed/); }
      if (mode === "gone") assert.match(e.message, /closed or unbound/);
      assert.equal(e.observation.data.bindings.$cancel, bound ? button.element : undefined, mode);
      return true;
    });
    assert.equal(inputs().length, mode === "lost" ? 2 : 1, mode);
  }
});

test("a dialog binding rejects ambiguity, stale candidates, different owners, truncation and replacement without replay", async t => {
  for (const mode of ["duplicate", "existing", "owner", "pid", "truncated", "replaced", "changed owner", "changed pid", "timeout"]) {
    const { target, controls, inputs } = gateFixture();
    if (mode === "existing") controls.windows.push(chooser);
    controls.onInput = () => {
      if (!["existing", "timeout"].includes(mode)) controls.windows.push({ ...chooser,
        ...(mode === "owner" && { owner: "789" }), ...(mode === "pid" && { pid: 30 }) });
      if (mode === "duplicate") controls.windows.push({ ...chooser, id: "999" });
      controls.truncated = mode === "truncated";
    };
    controls.onGate = () => {
      if (mode === "replaced") controls.windows[1] = { ...chooser, id: "789" };
      if (mode === "changed owner") controls.windows[1] = { ...chooser, owner: "789" };
      if (mode === "changed pid") controls.windows[1] = { ...chooser, pid: 30 };
    };
    await assert.rejects(perform(target, { action: "sequence", window: "123", steps: [openStep, chooserStep, dismissStep] }, t.signal), (e: any) => {
      assert.deepEqual(e.progress, { phase: "dispatch", failedStep: 2, completed: 1, mayHaveRun: false, total: 3 }, mode);
      return /do not replay/.test(e.message);
    });
    assert.equal(inputs().length, 1, mode);
  }
});

const previousPanel = { ...chooser, id: "789", width: 85, height: 50 };

test("a single wait binds only the new window even when earlier namesakes stay open", async t => {
  for (const order of ["old first", "new first", "two new"]) {
    const { target, controls, requests, inputs } = gateFixture();
    controls.windows.push(previousPanel, { ...previousPanel, id: "890" });
    controls.minimized.push({ ...previousPanel, id: "891" });
    controls.onInput = () => {
      if (inputs().length !== 1) return;
      controls.windows.push(controls.minimized.pop());
      if (order === "new first") controls.windows.unshift(chooser);
      else controls.windows.push(chooser);
      if (order === "two new") controls.windows.push({ ...chooser, id: "987" });
    };
    const run = perform(target, { action: "sequence", window: "123", steps: [openStep, chooserStep, dismissStep] }, t.signal);
    if (order === "two new") {
      await assert.rejects(run, /Step 2: Ambiguous/);
      assert.equal(inputs().length, 1);
    } else {
      const result = (await run).data as any;
      assert.deepEqual(result.bindings, { $dialog: chooser.id });
      assert.deepEqual(inputs().map(r => r.guard.id), [editor.id, chooser.id]);
    }
    const waits = requests.filter(r => r.listen);
    assert.equal(waits.length, 1);
    assert.equal(waits[0].action, "windows");
    assert.ok(!requests.some(r => r.eventWait || r.excludeIds || r.timeoutMs), "the bridge never gets a match policy");
    assert.ok(!requests.some(r => r.action === "focus"));
  }
});

test("windowGone lets a fresh binding use a reopened ID and its new bounds", async t => {
  for (const explicit of [false, true]) {
    const { target, controls, inputs, requests } = gateFixture();
    const reopened = { ...chooser, x: 210, y: 300, width: 420, height: 260 };
    controls.windows.push(previousPanel);
    controls.onInput = req => {
      controls.active = req.guard.id === chooser.id ? editor.id : chooser.id;
      if (req.guard.id === chooser.id) controls.windows.pop();
      else if (req.steps[0].action === "key") controls.windows.push(inputs().length === 1 ? chooser : reopened);
    };
    const check = { action: "waitUntil", condition: "controlAppeared", control: { role: "Button", name: "Open" }, timeoutMs: 500 } as const;
    const result = (await perform(target, { action: "sequence", window: editor.id, steps: [
      openStep, chooserStep, { ...check, window: "$dialog" }, dismissStep,
      { ...goneStep, window: explicit ? chooser.id : "$dialog" }, openStep,
      { ...chooserStep, as: "$again", ...(explicit && { window: chooser.id, condition: "foreground" as const }) },
      { ...check, window: "$again" },
      { action: "click", window: "$again", x: "$window.centerX", y: "$window.centerY", mode: "instant" },
      { ...goneStep, window: "$again" }, { action: "move", x: 30, y: 180, mode: "instant" },
    ] }, t.signal)).data as any;
    assert.equal(result.completed, 11);
    assert.deepEqual(result.bindings, { $dialog: chooser.id, $again: chooser.id });
    assert.deepEqual(result.waits.map((w: any) => w.step), [2, 3, 5, 7, 8, 10]);
    assert.deepEqual(controls.windows, [editor, previousPanel]);
    assert.deepEqual(inputs().map(req => req.guard), [editor, chooser, editor, reopened, editor]);
    assert.deepEqual([inputs()[3].steps[0].x, inputs()[3].steps[0].y], [420, 430]);
    assert.equal(requests.filter(r => r.listen).length, 6);
  }
});

test("reopening an ID never revives another alias or accepts a changed owner or process", async t => {
  for (const mode of ["old input", "old wait", "owner", "pid"]) {
    const { target, controls, inputs, requests } = gateFixture();
    controls.onInput = () => {
      if (inputs().length === 1) controls.windows.push(chooser);
      if (inputs().length === 2) controls.windows.pop();
      if (inputs().length === 3) controls.windows.push({ ...chooser,
        ...(mode === "owner" && { owner: "987" }), ...(mode === "pid" && { pid: 30 }) });
    };
    const stale = mode.startsWith("old");
    const steps: Args["steps"] = [openStep, chooserStep, { ...chooserStep, window: "$dialog", as: "$alias" },
      dismissStep, mode === "old wait" ? { ...goneStep, window: chooser.id } : goneStep,
      openStep, { ...chooserStep, window: chooser.id, as: "$again" },
      mode === "old wait" ? { ...goneStep, window: "$alias" } : { ...dismissStep, window: stale ? "$alias" : "$again" }];
    await assert.rejects(perform(target, { action: "sequence", window: editor.id, steps }, t.signal), (e: any) => {
      assert.equal(e.progress.failedStep, stale ? 8 : 7);
      assert.equal(e.progress.mayHaveRun, false);
      return stale ? /closed|unbound/.test(e.message) : /Window changed/.test(e.message);
    });
    assert.equal(inputs().length, 3);
    assert.equal(requests.filter(r => r.listen).length, 4);
  }
});

test("window coordinates follow the latest frame across gates, including an initially offscreen expression", async t => {
  const { target, controls, inputs } = gateFixture();
  const moved = { ...chooser, x: -1190, y: -120, width: 900, height: 480 };
  const settled = { ...moved, x: 120, y: 240, width: 540, height: 260 };
  const resized = { ...editor, title: "Resized", x: 250, y: 440, width: 900, height: 500 };
  controls.windows = [{ ...editor, x: -1350 }];
  controls.onInput = () => { if (inputs().length === 1) controls.windows.push(chooser); };
  controls.onGate = () => {
    if (inputs().length === 1) controls.windows[1] = moved;
    else if (inputs().length === 2) controls.windows[1] = settled;
    else controls.windows[0] = resized;
  };
  const result = (await perform(target, { action: "sequence", window: editor.id, steps: [
    openStep, chooserStep, { action: "move", window: "$dialog", x: "$window.centerX", y: "$window.centerY", mode: "instant" },
    { action: "waitUntil", condition: "controlAppeared", window: "$dialog", control: { name: "Open", role: "Button" } },
    { action: "click", window: "$dialog", x: "$window.right - 20", y: "$window.centerY", mode: "instant" },
    { action: "waitUntil", condition: "foreground", window: editor.id },
    { action: "click", x: "$window.x + 10", y: "$window.bottom - 5", mode: "instant" },
  ] }, t.signal)).data as any;
  assert.equal(result.completed, 7);
  assert.deepEqual(inputs().slice(1).map(r => r.guard), [moved, settled, resized]);
  assert.deepEqual(inputs().slice(1).map(r => [r.steps[0].x, r.steps[0].y]), [[-740, 120], [640, 370], [260, 935]]);
});

test("same-title overlap does not defer an explicit ID or a binding without prior input", async t => {
  for (const explicit of [true, false]) {
    const { target, controls, requests, inputs } = gateFixture();
    controls.windows.push(previousPanel);
    controls.onInput = () => { if (inputs().length === 1) controls.windows.push(chooser); };
    const steps = explicit ? [openStep, { ...chooserStep, window: chooser.id }, dismissStep] : [chooserStep, dismissStep];
    await perform(target, { action: "sequence", window: "123", steps }, t.signal);
    assert.equal(inputs().at(-1).guard.id, explicit ? chooser.id : previousPanel.id);
    assert.deepEqual(requests.filter(r => r.listen).map(r => r.action), ["windows"]);
  }
});

test("sequence binding follows the same ID through a rename, not a later namesake; a failed drag reports its original step", async t => {
  const { target, controls, inputs } = gateFixture();
  controls.onInput = () => {
    if (inputs().length === 1) controls.windows.push(chooser);
    if (inputs().length === 2) controls.windows = [editor, { ...chooser, title: "New title" }, { ...chooser, id: "789" }];
    if (inputs().length === 3) throw new Error("Step 3: Focus changed");
  };
  const steps: Args["steps"] = [openStep, chooserStep, { action: "key", window: "$dialog", key: "F2" },
    { action: "waitUntil", condition: "window", window: "$dialog", title: "New title" },
    { action: "key", window: "$dialog", key: "Tab" },
    { action: "drag", window: "$dialog", x: "$window.x + 4", y: 220, toX: "$cursor.x + 40", toY: 224 }, dismissStep];
  await assert.rejects(perform(target, { action: "sequence", window: "123", steps }, t.signal), (e: any) => {
    assert.deepEqual(e.progress, { phase: "dispatch", completed: 5, failedStep: 6, total: 7, mayHaveRun: true });
    assert.deepEqual(e.observation.data.bindings, { $dialog: "456" });
    assert.ok(e.observation.data.waits.every((w: any) => w.matched));
    return /Step 6: Focus changed/.test(e.message);
  });
  assert.equal(inputs().length, 3);
  assert.equal(inputs()[2].guard.id, chooser.id);
  assert.equal(inputs()[2].guard.title, "New title");
  assert.equal(inputs()[2].steps[2].x, 444);
  assert.equal(inputs()[2].autoActivate, false);
});

test("cancellation at a gate stops the remaining sequence; terminal observations expose only safe focus fields", async t => {
  const { target, controls, inputs, requests } = gateFixture();
  const stop = new AbortController();
  controls.onGate = () => stop.abort(new Error("cancelled"));
  const ready = { action: "waitUntil", condition: "foreground", window: "123" } as const;
  await assert.rejects(perform(target, { action: "sequence", window: "123", steps: [openStep, ready, openStep] }, stop.signal), /cancelled/);
  assert.equal(inputs().length, 1);
  controls.ime = "unexpected";
  const result = (await perform(target, { action: "sequence", window: "123", steps: [openStep, ready] }, t.signal)).data as any;
  assert.equal(requests.at(-1).action, "focus");
  assert.equal(result.focusStatus, "observed");
  assert.equal(result.focusWindow, "123");
  assert.equal(result.focusRole, "ControlType.Edit");
  assert.ok(!JSON.stringify(result).includes("not for receipt"));
  assert.equal(result.imeMode, undefined);
  controls.interrupt = true;
  const unavailable = (await perform(target, { action: "sequence", window: "123", steps: [openStep] }, t.signal)).data as any;
  assert.equal(unavailable.foregroundWindow, "123");
  assert.equal(unavailable.focusStatus, "unavailable");
  assert.equal(unavailable.focusId, undefined);
});

test("Windows receiver checks use the input plan and observed frame, not an application identity", async () => {
  const frame = { ...desktop.windows![0], pid: 42, title: "Untitled - Workspace" };
  const second = { ...frame, id: "456", pid: 77, title: "Draft - 文档" };
  const d = { ...desktop, windowsSessionId: 7, windows: [frame, second] };
  const key = (key: string) => ({ action: "key" as const, key });
  const wait = { action: "wait" as const, ms: 80 };
  const type = { action: "type" as const, text: "sample" };
  const plan = async (steps: Args["steps"], view: Desktop = d, window = frame.id) =>
    (await planSequence({ action: "sequence", window, steps }, view, false)).steps.map((s: any) => s.pinDocument);
  for (const edit of [type, { ...type, method: "paste" as const }, key("Control+V")]) {
    const result = await plan([key("Ctrl+A"), wait, edit, wait, key("Ctrl+A"), key("Ctrl+C")]);
    assert.equal(result[2], true);
    assert.equal(result.filter(Boolean).length, 1);
    assert.equal((await plan([edit, key("Home")], d, second.id))[0], true);
    assert.equal((await plan([edit, key("Home")], { ...d, windows: [{ ...frame, title: "保存成功" }] }))[0], true);
    assert.ok(!(await plan([edit, { ...key("Home"), window: second.id }])).some(Boolean));
    assert.ok(!(await plan([edit, { action: "click", x: 5, y: 150 }, key("Home")])).some(Boolean));
    assert.ok(!(await plan([edit, key("Home")], { ...d, windowsSessionId: undefined })).some(Boolean));
    assert.ok(!(await plan([edit, key("Home")], { ...d, windows: [{ ...frame, owner: second.id }] })).some(Boolean));
  }
  assert.ok(!(await plan([key("Return"), wait, key("Home")])).some(Boolean));
  // Plain Enter gets the same timing budget as any other key.
  await plan(Array.from({ length: 100 }, () => key("Enter")));
  assert.ok(!(await plan([key("Shift+Enter"), key("Home")])).some(Boolean));
  assert.ok(!(await plan([key("F7"), key("End")])).some(Boolean));
  await assert.rejects(plan([{ ...type, pinDocument: true } as any]), /Unexpected type field/);
});

test("literal input stays pinned across all parts and refuses an unverified text receiver", async t => {
  const frame = { ...desktop.windows![0], pid: 42 };
  const view = { ...desktop, windowsSessionId: 7, windows: [frame], focused: { window: frame, focusId: "field", textInput: true } };
  const requests: any[] = [];
  const target: Target = { label: "fixture", remote: false, windowsEvents: true, async invoke(req: any) {
    if (req.action !== "type") return Buffer.from(JSON.stringify(view));
    requests.push(req);
    return Buffer.from(JSON.stringify({ sent: true, handoff: { window: "999", focusId: "different" } }));
  } };
  const type = (args: Partial<Args>) => perform(target, { action: "type", text: "abc", ...args }, t.signal);
  for (const args of [{}, { window: frame.id }, { window: frame.id, focusId: "field" }, { window: frame.id, text: "a".repeat(1025) }]) {
    const { data } = await type(args);
    assert.equal(data.inputFocusId, "field");
    assert.equal(data.focusId, undefined, "a stale input pin is not a post-action observation");
    assert.equal(data.window, frame.id);
  }
  view.focused.textInput = false;
  await assert.rejects(type({ window: frame.id }), /No text sent/);
  await assert.rejects(type({ method: "paste" }), /No text sent/);
  assert.equal(requests.length, 5);
  assert.ok(requests.every(r => r.focusId === "field" && !("commandHandoff" in r)));
  assert.deepEqual(requests.map(r => r.guard), [undefined, frame, frame, frame, undefined]);
  assert.ok(requests.every(r => !r.autoActivate));
});

test("Windows keyboard preparation pins the actual owned receiver and cannot grant itself activation", async t => {
  const owner = { ...desktop.windows![0], pid: 41 };
  const panel = { ...owner, id: "456", title: "", owner: owner.id };
  const focused = { window: panel, focusId: "win:456:456:1.2.3", element: { password: false } };
  const calls: any[] = [];
  const target: Target = { label: "fixture", remote: true, windowsEvents: true, async invoke(req: any) {
    calls.push(req);
    const view = { ...desktop, windowsSessionId: 3, windows: [owner, panel] };
    if (req.action === "windows") return Buffer.from(JSON.stringify(view));
    if (req.action === "focus" || req.action === "prepareKeyboard") return Buffer.from(JSON.stringify({ ...view, focused }));
    assert.equal(req.action, "type");
    assert.equal(req.focusId, focused.focusId);
    assert.equal(req.autoActivate, undefined);
    return Buffer.from(JSON.stringify({ sent: true }));
  } };
  const run = async (args: Args) => (await perform(target, args, t.signal, undefined, { windowManagement: false })).data as any;
  assert.equal((await run({ action: "focus", window: owner.id })).window.id, panel.id);
  const input = { action: "type", window: owner.id, text: "x".repeat(1100) } as const;
  assert.equal((await run(input)).window, panel.id);
  assert.deepEqual(calls.map(r => r.action), ["focus", "windows", "prepareKeyboard", "type", "type"]);
  assert.deepEqual(calls[2].guard, owner);
  assert.equal(calls[2].autoActivate, false);
  for (const change of [{ pid: 42 }, { title: "Dialog" }, { owner: "789" }]) {
    focused.window = { ...panel, ...change };
    await assert.rejects(run(input), /Focus changed/);
  }
  focused.window = panel;
  focused.element.password = true;
  await assert.rejects(run(input), /protected/);
  assert.equal(calls.filter(r => r.action === "type").length, 2);
});

test("one sequence resolves per-step windows, inherits drag guards and refuses ambiguous targets", async t => {
  const main = desktop.windows![0];
  const panel = { ...main, id: "456", title: "", x: 200, y: 300 };
  const calls: any[] = [];
  const target: Target = { label: "fixture", remote: false, async invoke(req: any) {
    calls.push(req);
    if (req.action === "windows") return Buffer.from(JSON.stringify({ ...desktop, windows: [main, panel] }));
    assert.equal(req.action, "sequence");
    return Buffer.from(JSON.stringify({ completed: req.steps.length, cursor: { x: 210, y: 310 } }));
  } };
  const run = (steps: Args["steps"], window?: string, windowManagement = true) =>
    perform(target, { action: "sequence", window, steps }, t.signal, undefined, { windowManagement });
  const drag = { action: "drag", window: "456", x: "$window.left + 10", y: "$window.top + 10", toX: "$window.centerX", toY: 350 } as const;
  const key = { action: "key", window: "123", key: "Tab" } as const;
  const type = { action: "type", window: "456", focusId: "panel-field", text: "test" } as const;
  await run([key, drag, type, { action: "click", x: "$window.x + 10", y: 135 }], "123");
  assert.deepEqual(calls.map(c => c.action), ["windows", "sequence"]);
  const batch = calls[1];
  assert.equal(batch.autoActivate, true);
  assert.deepEqual(batch.guard, main);
  assert.deepEqual(batch.stepGuards, [null, panel, panel, panel, panel, null]);
  assert.deepEqual(batch.steps.map((s: any) => s.x), [undefined, 210, 600, undefined, undefined, -390]);
  assert.equal(batch.steps[4].focusId, "panel-field");
  await run([key, { action: "wait", ms: 20 }, type], undefined, false);
  assert.deepEqual(calls.at(-1).stepGuards, [main, null, panel]);
  assert.equal(calls.at(-1).autoActivate, false);
  await assert.rejects(run([key, type, { action: "key", key: "Enter" }]), /Step 3: Specify a window/);
  await assert.rejects(run([{ action: "mousedown", window: "456" }, { action: "move", window: "123", x: 1, y: 1 }, { action: "mouseup" }]), /Step 2: Cannot change/);
  await assert.rejects(run([key, { ...type, window: "missing" }]), /Step 2: Window not visible/);
  assert.equal(calls.filter(c => c.action === "sequence").length, 2);
});

test("sequence rejects unresolved or conflicting expression contexts before the first input", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const move = { action: "move", x: "$screen.centerX", y: "$screen.centerY" } as const;
  const run = (steps: Args["steps"]) => h.run({ action: "sequence", steps });
  await assert.rejects(run([move, { ...move, x: "$window.x + 5" }]), /Step 2: Invalid x\. Set window/);
  await assert.rejects(run([{ ...move, window: "123" }, { ...move, window: "456" }]), /Step 2: Window not visible/);
  await assert.rejects(run([move, { ...move, monitor: "missing" }]), /Step 2: Unknown monitor/);
  await assert.rejects(run([move, { action: "drag", x: 1, y: 2, toX: "$screen.width / 0", toY: 2 }]), /Step 2: Invalid x/);
  assert.ok(requests.every(r => ["status", "overlay", "windows"].includes(r.action)));
});

test("gesture modifiers stay on the press; paced multiline input stays one guarded command", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  await h.run({ action: "sequence", steps: [
    { action: "drag", x: 40, y: 80, toX: 200, toY: 160, modifiers: ["shift"] },
    { action: "scroll", delta: 2, modifiers: ["ctrl"] }, { action: "click" },
    { action: "type", text: "ab\r\n😀", typeDelayMs: 20, focusId: "entry" },
  ] });
  const { steps } = requests.at(-1);
  assert.deepEqual(steps.map((s: any) => s.modifiers), [["shift"], undefined, undefined, ["ctrl"], undefined, undefined]);
  assert.deepEqual(steps.at(-1), { action: "type", text: "ab\n😀", typeDelayMs: 20, focusId: "entry" });
  await h.run({ action: "type", text: "line 1\nline 2", typeDelayMs: 25 });
  assert.equal(requests.at(-1).typeDelayMs, 25);
  await assert.rejects(h.run({ action: "move", modifiers: ["shift"], x: 1, y: 2 }), /modifiers/);
  await assert.rejects(h.run({ action: "key", key: "Enter", typeDelayMs: 1 }), /typeDelayMs/);
  await assert.rejects(h.run({ action: "sequence", steps: Array(3).fill({ action: "type", text: "12345678", typeDelayMs: 1000 }) }), /too long/);
  assert.equal(requests.filter(r => r.action === "sequence").length, 1);
});

test("standalone doubleclick takes one approach and emits the same pair as click count 2", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const point = { x: 360, y: 120 };
  const result = await h.run({ action: "doubleclick", ...point });
  const dbl = requests.at(-1);
  assert.equal(result.details.action, "doubleclick");
  assert.equal(dbl.action, "click");
  assert.equal(dbl.count, 2);
  assert.deepEqual(dbl.motion, schedule(travel(desktop.cursor, point, "quick")));
  remote.moveMouse(desktop.cursor!.x, desktop.cursor!.y);
  await h.run({ action: "click", ...point, count: 2 });
  assert.deepEqual(requests.at(-1), dbl);
  await h.run({ action: "move", x: 0, y: 0, mode: "instant" });
  assert.equal(requests.at(-1).motion, undefined);
});

test("invalid sequences are rejected before any input, even when the error is at the end", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const down = { action: "mousedown" } as const;
  const up = { action: "mouseup" } as const;
  const cases: [NonNullable<Args["steps"]>, RegExp][] = [
    [[], /1–128/], [[up], /Step 1: mouseup/], [[down], /matching mouseup/],
    [[down, down, up], /Step 2: Release/], [[down, { ...up, button: "right" }], /must match/],
    [[down, { action: "click" }, up], /Step 2: Release/],
    [[down, { action: "move", x: 1 }, up], /Step 2: Invalid y/],
    [[down, { action: "move", x: -10, y: 900 }, up], /Step 2: Point is outside/],
    [[down, up, { action: "wait", ms: 5001 }], /Step 3: wait/],
    [[down, up, { action: "key", key: "Ctrl" }], /Step 3: Use one key/],
    [[down, up, { action: "type", text: "a\tb" }], /Step 3: Use 1/],
    [[down, up, { action: "type", text: "a", typeDelayMs: 1001 }], /Step 3: typeDelayMs/],
    [[down, up, { action: "type", text: "abc".repeat(10), typeDelayMs: 1000 }], /Step 3: Typing too long/],
    [[down, up, { action: "click", modifiers: ["shift", "shift"] }], /Step 3: Use distinct/],
    [[down, { action: "move", modifiers: ["alt"], x: 2, y: 1 }, up], /Unexpected move field/],
    [[down, up, { action: "doubleclick", count: 2 }], /Step 3: Unexpected/],
    [Array(129).fill({ action: "wait", ms: 0 }), /1–128/],
    [Array(4).fill({ action: "wait", ms: 5000 }), /too long/],
  ];
  for (const [steps, message] of cases) await assert.rejects(h.run({ action: "sequence", steps }), message);
  assert.ok(requests.every(r => r.action === "status" || r.action === "overlay"));
});

test("one automatic session covers focus, typing, shortcuts and dragging without prompts", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const text = "中文 --file - + \u0024()";
  const type = { action: "type", text, window: "123" } as const;
  const f = JSON.parse((await h.run({ action: "focus" })).content[0].text);
  assert.equal(f.window.id, type.window);
  assert.equal(f.element.role, "Edit");
  await assert.rejects(h.run({ ...type, window: "456" }), /Window not visible/);
  await assert.rejects(h.run({ ...type, focusId: "stale" }), /Focus changed/);
  assert.deepEqual(requests.map(r => r.action), ["status", "overlay", "focus", "windows", "windows", "prepareKeyboard"]);
  assert.equal(requests.at(-1).autoActivate, true);
  assert.equal(requests.at(-1).lease, requests[1].lease);
  const result = await h.run({ ...type, focusId: f.focusId });
  assert.equal(JSON.stringify(result).includes(text), false);
  assert.equal(requests.at(-1).text, text);
  assert.equal(requests.at(-1).remote, true);
  await h.run({ action: "key", key: "Ctrl+Shift+Tab" });
  assert.equal(requests.at(-1).chord.x11, "ctrl+shift+Tab");
  assert.deepEqual(requests.slice(-4).map(r => r.action), ["prepareKeyboard", "type", "focus", "key"]);
  await h.run({ action: "sequence", steps: [
    { action: "mousedown", x: 200, y: 80, button: "right" }, { action: "wait", ms: 500 },
    { action: "move", x: -800, y: 80 }, { action: "mouseup" },
  ] });
  assert.equal(requests.at(-1).steps.at(-1).button, "right");
  assert.equal(requests.filter(r => r.action === "overlay").length, 1);
  await h.command("stop");
  await assert.rejects(h.run(type), /stopped/);
  assert.equal(requests.at(-1).action, "closed");
});

test("noninteractive calls automatically start a session, explicit limits survive until resumed", async t => {
  const h = harness();
  t.after(h.shutdown);
  h.ctx.hasUI = false;
  const requests: any[] = [];
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const click = { action: "click", x: 100, y: 120 } as const;
  const shot = { action: "screenshot" } as const;
  await Promise.all([h.run(shot), h.run(click), h.run({ action: "key", key: "Enter" })]);
  assert.deepEqual(requests.map(r => r.action), ["status", "overlay", "status", "screenshot", "status", "click", "focus", "key"]);
  await h.command("view");
  await h.run(shot);
  await h.end();
  assert.equal((await h.run({ action: "status" })).details.readOnly, true);
  await assert.rejects(h.run(click), /view-only/);
  await assert.rejects(h.run({ ...click, action: "doubleclick" }), /view-only/);
  await assert.rejects(h.run({ action: "sequence", steps: [click] }), /view-only/);
  await assert.rejects(h.run({ action: "type", text: "blocked" }), /view-only/);
  await assert.rejects(h.run({ action: "uia", window: "123", operation: "invoke", element: "uia:0123456789abcdef01234567" }), /view-only/);
  await h.command("stop");
  assert.equal((await h.run({ action: "status" })).details.session, "stopped");
  await assert.rejects(h.run({ action: "start" }), /stopped/);
  await assert.rejects(h.run(shot), /stopped/);
  await assert.rejects(h.run(click), /stopped/);
  await h.command("start");
  await h.run(click);
  assert.equal(requests.filter(r => r.action === "click").length, 2);
  assert.equal(requests.filter(r => r.action === "overlay").length, 3);
});

test("live isolated X11: the registered tool can observe and move without UI or a setup command", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 15_000,
}, async t => {
  const h = harness(resolveTarget);
  t.after(h.shutdown);
  h.ctx.hasUI = false;
  h.start();
  const area = { action: "screenshot", x: 20, y: 20, width: 30, height: 30 } as const;
  const visible = () => execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8" }).includes("Pi Computer Use HUD");
  assert.equal(visible(), false);
  const shot = await h.run(area);
  assert.equal(visible(), true);
  assert.equal(shot.content[1].type, "image");
  const moved = await h.run({ action: "move", x: 190, y: 140 });
  assert.deepEqual(JSON.parse(moved.content[0].text).cursor, { x: 190, y: 140 });
  await h.run({ action: "stop" });
  assert.equal(visible(), false);
  await h.command("start");
  assert.equal(visible(), true);
  await h.end();
  assert.equal(visible(), false);
  await h.command("stop");
  await assert.rejects(h.run(area), /stopped/);
});

test("Windows single-line verification explains the restriction without dispatching text", async t => {
  const focused = { window: desktop.windows![0], focusId: "field", nativeInsert: false, element: { password: false } };
  const target = { label: "fake", remote: false, async invoke({ action }: { action: string }) {
    assert.equal(action, "focus");
    return Buffer.from(JSON.stringify({ ...desktop, windowsSessionId: 7, nativeText: true, focused }));
  } };
  await assert.rejects(perform(target, { action: "type", text: "测试", verifyText: true }, t.signal), /multiline editor.*No text sent.*auto without verifyText/);
});

test("keyboard rejects missing focus, protected fields and unavailable input before any visual or input", async t => {
  const focused = { window: desktop.windows![0], focusId: "field", element: { password: true } };
  for (const [extra, message] of [
    [{}, /No keyboard focus/], [{ focused }, /protected field/],
    [{ focused, keyboard: false }, /Keyboard input unavailable/],
  ] as const) {
    const target = { label: "fake", remote: false, async invoke({ action }: { action: string }) {
      assert.equal(action, "focus");
      return Buffer.from(JSON.stringify({ ...desktop, ...extra }));
    } };
    await assert.rejects(perform(target, { action: "type", text: "test" }, t.signal, async () => {
      assert.fail("unexpected visual");
    }), message);
  }
});

async function settleProbe(requests: any[], start = 0) {
  const signal = AbortSignal.timeout(5000);
  while (!requests.slice(start).some(r => r.action === "status")) await delay(5, undefined, { signal });
  await delay(0);
}

test("headless SSH startup and reconnect stay quiet until the user or agent requests desktop access", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const errors: Record<string, string> = { status: "No DISPLAY. Run in an authenticated X11 desktop session." };
  const remote = mockRemote(requests, errors);
  registerWorkspaceExec(h.pi, () => remote);
  h.start();
  await settleProbe(requests);
  assert.deepEqual(h.notices, []);
  h.bus.emit("ssh-remote:environment", { action: "connect", status: "succeeded" });
  await settleProbe(requests, 1);
  assert.deepEqual(h.notices, []);

  await h.command("status");
  assert.deepEqual(h.notices, [`Computer  devbox  Unavailable\n${errors.status}`]);
  await assert.rejects(h.run({ action: "status" }), /No DISPLAY/);
  await assert.rejects(h.run({ action: "screenshot" }), /No DISPLAY/);
  assert.equal(h.notices.length, 1, "tool errors are returned to Pi, not reported twice");
  delete errors.status;
  assert.equal((await h.run({ action: "status" })).details.session, "idle");
  assert.deepEqual(requests.map(r => r.action), Array(6).fill("status"));
});

test("TUI folds screenshots without losing the model image", async t => {
  const h = harness();
  t.after(h.shutdown);
  const remote = mockRemote([]);
  registerWorkspaceExec(h.pi, () => remote);
  Object.assign(h.ctx, { mode: "tui" });
  const result = await h.run({ action: "screenshot", x: 12, y: 15, width: 80, height: 60 }, "shot");
  assert.equal(result.content.length, 1);
  assert.ok(result.details.screenshot);
  const msg = { ...result, role: "toolResult", toolName: "computer", toolCallId: "shot" };
  h.hooks.emit("context", { messages: [msg] });
  h.hooks.emit("context", { messages: [msg] });
  assert.equal(msg.content.length, 2);
  assert.equal(msg.content[1].data, result.details.screenshot);
  assert.equal(result.content.length, 1);
  const render = (expanded: boolean, key = "f6") => h.tool.renderResult(result, { expanded }, { fg: (_: string, s: string) => s },
    { keyText: () => key, keyHint: () => `${key} to expand`, showImages: false }).render(100).join("\n");
  assert.match(render(false), /80×60.*f6 to expand/);
  assert.doesNotMatch(render(false, ""), /to expand|\(\)/);
  assert.doesNotMatch(render(false), /mapping/);
  assert.match(render(true), /mapping/);
  assert.ok(!render(true).includes(result.details.screenshot));
});

test("truncated computer rows keep Pi's background through the ellipsis and right padding", async t => {
  initTheme("dark", false);
  const h = harness();
  t.after(h.shutdown);
  const args = { action: "sequence", steps: Array(13).fill({ action: "click" }) };
  const row = new ToolExecutionComponent("computer", "test", args, {}, h.tool, { requestRender() {} } as TUI, h.ctx.cwd);
  const terminal = new xterm.Terminal({ cols: 80, rows: 8, allowProposedApi: true });
  t.after(() => terminal.dispose());
  for (const isError of [true, false]) {
    const text = isError ? "Step 3: Window changed. Check the target before retrying."
      : JSON.stringify({ window: { title: "窗口".repeat(12) } });
    row.updateResult({ isError, content: [{ type: "text", text }] });
    for (const width of [5, 15, 37]) {
      const lines = row.render(width);
      assert.ok(lines.every(line => visibleWidth(line) <= width));
      assert.equal(lines.filter(line => line.includes("...")).length, width === 37 ? 1 : 2);
      await new Promise<void>(resolve => terminal.write("\x1b[2J\x1b[H" + lines.join("\r\n"), resolve));
      // The left margin is painted by Pi's Box, independently of the renderer.
      for (const [y, line] of lines.entries()) {
        if (!line.includes("...")) continue;
        const cells = terminal.buffer.active.getLine(y)!;
        const margin = cells.getCell(0)!;
        assert.ok(!margin.isBgDefault());
        for (let x = 1; x < width; x++) {
          assert.equal(cells.getCell(x)!.getBgColor(), margin.getBgColor(), `width ${width}, row ${y}, column ${x}`);
        }
      }
    }
  }
});

test("collapsed validation errors keep the reason, not the arguments or a partial shortcut", t => {
  const h = harness();
  t.after(h.shutdown);
  const text = 'Validation failed for tool "computer":\n  - set: unknown field\n\nReceived arguments:\n{"set":"example"}';
  const render = (expanded: boolean, message = text) => h.tool.renderResult({ content: [{ type: "text", text: message }] }, { expanded },
    { fg: (_: string, s: string) => s }, { isError: true, keyHint: () => "f6 to expand" });
  const summary = render(false);
  const reason = "Validation failed: set: unknown field";
  assert.deepEqual(summary.render(80), [reason + "  f6 to expand"]);
  assert.deepEqual(summary.render(43), [reason]);
  assert.deepEqual(summary.render(15), ["Validation f..."]);
  assert.deepEqual(summary.render(80), [reason + "  f6 to expand"]);
  assert.equal(render(true).render(80).map((line: string) => line.trimEnd()).join("\n"), text);
  const wide = render(false, "中文😀".repeat(12));
  for (let width = 1; width <= 80; width++) assert.ok(visibleWidth(wide.render(width)[0]) <= width);
});

test("collapsed sequence keeps both ends on resize, counts only omitted steps and hides literal text", t => {
  const h = harness();
  t.after(h.shutdown);
  const steps = [{ action: "click" }, { action: "key", key: "Ctrl+A" }, { action: "type", method: "paste", text: "not for display" },
    { action: "wait", ms: 250 }, { action: "move" }, { action: "scroll" }, { action: "key", key: "Enter" }];
  const theme = { fg: (_: string, s: string) => `\x1b[32m${s}\x1b[0m`, bold: (s: string) => s };
  const call = (captureAfter = false, expanded = false, batch = steps) => h.tool.renderCall(
    { action: "sequence", steps: batch, captureAfter }, theme, { expanded });
  const row = call();
  const render = (width: number, view = row) => {
    const lines = view.render(width);
    assert.equal(lines.length, 1);
    assert.ok(visibleWidth(lines[0]) <= width);
    return stripVTControlCharacters(lines[0]).trimEnd();
  };
  const full = "computer sequence click → key Ctrl+A → paste → wait 250ms → move → scroll → key Enter";
  assert.equal(render(90), full);
  assert.equal(render(70), "computer sequence click → key → paste → wait → move → scroll → key");
  assert.equal(render(60), "computer sequence click → key → 3 steps → scroll → key Enter");
  assert.equal(render(40), "computer sequence click → 5 steps → key");
  assert.equal(render(30), "computer sequence 7 steps");
  assert.equal(render(90), full);
  const capture = call(true);
  assert.equal(render(100, capture), full + " → screenshot");
  assert.equal(render(40, capture), render(40));
  for (let w = 1; w < 120; w++) assert.doesNotMatch(render(w, capture), /not for display/);
  assert.equal(render(120, call(false, true)), full);
  assert.equal(render(80, call(false, false, [{ action: "type", text: "private" }, { action: "key", key: "invalid!" }])), "computer sequence type → key");
});

test("status shows two compact rows, keeps warnings and full details, and never inserts middle dots", async t => {
  const h = harness();
  t.after(h.shutdown);
  const remote = mockRemote([]);
  registerWorkspaceExec(h.pi, () => remote);
  const result = await h.run({ action: "status" });
  const render = (expanded = false, width = 100) => h.tool.renderResult(result, { expanded }, { fg: (_: string, s: string) => s },
    { keyHint: () => "ctrl+o", showImages: false }).render(width).map((s: string) => s.trimEnd());
  await h.command("status");
  assert.equal(render().join("\n").replace("  ctrl+o", ""), h.notices[0]);
  const data = { ...JSON.parse(result.content[0].text), windowsSessionId: 1,
    monitors: [{ width: 2560, height: 1440, primary: true }] };
  result.content[0].text = JSON.stringify(data);
  assert.deepEqual(render(), ["Computer  devbox  Session 1  Idle  ctrl+o", "2560×1440  Capture ✓  Mouse ✓  Keyboard ✓  UIA ✓"]);
  assert.equal(render(false, 28).length, 2);
  assert.match(render(true).join("\n"), /"windowsSessionId": 1/);
  result.content[0].text = JSON.stringify({ ...data, readOnly: true, session: "active", keyboard: false,
    focusAvailable: false, uia: false, notes: ["Missing\npermission"] });
  assert.deepEqual(render(), ["Computer  devbox  Session 1  Active  Read only  ctrl+o",
    "2560×1440  Capture ✓  Mouse ✓  Keyboard ✗  Focus ✗  UIA ✗", "Missing permission"]);
  result.content[0].text = JSON.stringify({ ...data, windowsSessionId: undefined, uia: false, session: "stopped" });
  assert.deepEqual(render(), ["Computer  devbox  Stopped  ctrl+o", "2560×1440  Capture ✓  Mouse ✓  Keyboard ✓"]);
  result.content[0].text = JSON.stringify({ completed: 3, area: { width: 64, height: 32 } });
  assert.deepEqual(render(), ["3 steps sent  64×32  ctrl+o"]);
  result.content[0].text = JSON.stringify({ elements: [], truncated: true, scanIncomplete: true, virtualizationPossible: true });
  assert.deepEqual(render(), ["0 elements  list may be virtualized  ctrl+o"]);
  result.content[0].text = JSON.stringify({ elements: [], truncated: true, scanIncomplete: true });
  assert.deepEqual(render(), ["0 elements  scan incomplete  ctrl+o"]);
  result.content[0].text = JSON.stringify({ elements: Array(20).fill({}), truncated: true, resultsLimited: true });
  assert.deepEqual(render(), ["20+ elements  ctrl+o"]);
  result.content[0].text = JSON.stringify({ action: "browser", operation: "read", text: "Hello", links: [{}, {}], nextOffset: 60 });
  assert.deepEqual(render(), ["5 chars  2 links  next offset 60  ctrl+o"]);
});

test("automatic SSH checks surface degraded capabilities without opening a session", async t => {
  const h = harness();
  t.after(h.shutdown);
  let launches = 0;
  h.bus.on(SSH_EXEC_REQUEST, request => request.claim({
    kind: "remote", platform: "windows", shell: "pwsh", target: "devbox",
    async run(command: string, opts: any) {
      if (probe(command, opts)) return ok;
      launches++;
      opts.onStdout(Buffer.from(JSON.stringify({ ...desktop, windowsSessionId: 2, uia: false })));
      return { exitCode: 0 };
    },
  }));
  const notified = once(h.hooks, "notified", { signal: AbortSignal.timeout(5000) });
  h.start();
  await notified;
  assert.equal(launches, 1);
  assert.match(h.notices[0], /devbox  Session 2  Idle\n.*UIA ✗\nUI Automation unavailable/);
});

test("SSH probes stay passive, switching cancels queued input and new targets start a fresh session", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  let active: any = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => active);
  h.start();
  await settleProbe(requests);
  assert.deepEqual(requests.map(r => r.action), ["status"]);
  assert.deepEqual(h.notices, []);
  await h.command("status");
  assert.equal(h.notices[0], "Computer  devbox  Idle\n1920×1080  2 displays  Capture ✓  Mouse ✓  Keyboard ✓  UIA ✓");
  const click = { action: "click", window: "123", x: "$window.x + 20", y: "$window.centerY" } as const;
  const result = await h.run({ action: "screenshot", window: "123" });
  assert.equal(result.content[1].type, "image");
  assert.equal(JSON.parse(result.content[0].text).area.x, -400);
  await h.run(click);
  assert.equal(requests.at(-1).x, -380);
  assert.equal(requests.at(-1).y, 250);
  assert.equal(requests.at(-1).guard.id, "123");
  const old = resolveTarget(h.pi, h.ctx.cwd);
  const queued = h.run(click);
  h.bus.emit("ssh-remote:environment", { action: "connect", status: "started" });
  await assert.rejects(queued, /changed/);
  active = { kind: "connecting" };
  assert.throws(() => resolveTarget(h.pi, h.ctx.cwd), /connecting/);
  active = { kind: "failed", error: "disconnected" };
  await assert.rejects(h.run({ action: "status" }), /disconnected/);
  active = mockRemote(requests);
  const before = requests.length;
  h.bus.emit("ssh-remote:environment", { action: "connect", status: "succeeded" });
  await settleProbe(requests, before);
  assert.equal(h.notices.length, 1);
  assert.equal(requests.at(-1).action, "status");
  await assert.rejects(old.invoke({ action: "status" }, t.signal), /connection changed/);
  await h.run(click);
  assert.equal(requests.filter(req => req.action === "overlay").length, 2);
  await h.command("view");
  h.bus.emit("ssh-remote:environment", { action: "connect", status: "started" });
  await assert.rejects(h.run(click), /view-only/);
  await h.command("stop");
  h.bus.emit("ssh-remote:environment", { action: "exit" });
  await assert.rejects(h.run(click), /stopped/);
  assert.equal(requests.filter(req => req.action === "click").length, 2);
});

test("SSH transport loss ends the session, cancels queued input and still allows tool stop", async t => {
  const h = harness();
  t.after(h.shutdown);
  h.start();
  const requests: any[] = [];
  let active: ReturnType<typeof mockRemote> | { kind: "failed"; error: string } = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => active);
  await h.run({ action: "start" });
  const queued = h.run({ action: "key", key: "Enter" });
  active = { kind: "failed", error: "connection lost" };
  h.bus.emit("ssh-remote:environment", { action: "disconnect", status: "failed", source: "transport" });
  await assert.rejects(queued, /changed/);
  await assert.rejects(h.run({ action: "start" }), /connection lost/);
  const stop = await h.run({ action: "stop" });
  assert.equal(stop.details.session, "idle");
  assert.deepEqual(requests.map(r => r.action), ["status", "overlay", "killed"]);
});

test("an open session cannot transfer its access to a replacement SSH client before notification", async t => {
  const h = harness();
  t.after(h.shutdown);
  h.start();
  const first: any[] = [];
  const second: any[] = [];
  let remote = mockRemote(first);
  registerWorkspaceExec(h.pi, () => remote);
  await h.run({ action: "start" });
  remote = mockRemote(second);
  await assert.rejects(h.run({ action: "key", key: "Enter" }), /connection changed/);
  assert.deepEqual(second, []);
  h.bus.emit("ssh-remote:environment", { action: "connect", status: "succeeded" });
  await settleProbe(second);
  await h.run({ action: "focus" });
  assert.deepEqual(second.map(r => r.action), ["status", "status", "overlay", "focus"]);
});

test("an incompatible remote or duplicate provider never falls back to local input", t => {
  const h = harness();
  t.after(h.shutdown);
  h.bus.on("@99percentpeople/pi-workspace-files/request-v1", req => req.claim("legacy", {}));
  assert.throws(() => resolveTarget(h.pi, h.ctx.cwd), /Update SSH Remote.*exec-v1.*Local desktop access is blocked/);
  h.bus.on(SSH_EXEC_REQUEST, req => { req.claim({}); req.claim({}); });
  assert.throws(() => resolveTarget(h.pi, h.ctx.cwd), /Multiple/);
});

test("only recent computer images are forwarded, original files and other tool images remain", async t => {
  const h = harness();
  t.after(h.shutdown);
  const active = mockRemote([]);
  registerWorkspaceExec(h.pi, () => active);
  const messages = [];
  for (const id of ["a", "b", "c"]) {
    const { content } = await h.run({ action: "screenshot" }, id);
    messages.push({ role: "toolResult", toolName: "computer", toolCallId: id, content });
  }
  await h.run({ action: "stop" });
  messages.push({ ...messages[0], toolName: "read" });
  h.hooks.emit("context", { messages });
  assert.deepEqual(messages.map(m => m.content.length), [1, 2, 2, 2]);
});

test("Wayland native status never connects, requests permission or selects XWayland when DISPLAY is also set", {
  skip: process.platform !== "linux" || !existsSync(new URL(`../extensions/computer-use/native/bin/linux-${process.arch}/pi-computer`, import.meta.url)),
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "computer-wayland-"));
  const path = join(root, "wayland-0");
  const socket = createServer(c => { c.destroy(); assert.fail("Unexpected connection during passive probe"); });
  t.after(async () => { socket.close(); await rm(root, { recursive: true, force: true }); });
  socket.listen(path);
  await once(socket, "listening");
  const file = fileURLToPath(new URL(`../extensions/computer-use/native/bin/linux-${process.arch}/pi-computer`, import.meta.url));
  const run = (request: object, display = "wayland-0", session = "wayland", mode = "once") => execFileSync(file, [mode], {
    env: { PATH: "", DISPLAY: ":123", WAYLAND_DISPLAY: display, XDG_SESSION_TYPE: session, XDG_RUNTIME_DIR: root,
      DBUS_SESSION_BUS_ADDRESS: "unix:path=" + path }, timeout: 3000, stdio: "pipe",
    input: Buffer.from(JSON.stringify({ ...request, remote: true })).toString("base64") + "\n",
  });
  const status = JSON.parse(run({ action: "status" }).toString());
  assert.equal(status.portal, "pending");
  assert.deepEqual(status.monitors, []);
  assert.deepEqual(JSON.parse(run({ action: "status" }, "", "wayland").toString()), status);
  assert.deepEqual(JSON.parse(run({ action: "status" }, "wayland-0", "").toString()), status);
  assert.throws(() => run({ action: "overlay", monitors: [], preview: false, lease: "a".repeat(32) },
    "wayland-0", "", "overlay"), /system sharing indicator/);
  assert.throws(() => run({ action: "status" }, "missing"), /Wayland display unavailable/);
  assert.throws(() => run({ action: "waylandStart", pointer: true, keyboard: true }), /persistent desktop worker/);
  assert.throws(() => run({ action: "screenshot", x: 0, y: 0, width: 1, height: 1 }), /portal stopped/);
});

test("headless desktop detection fails with an actionable reason", {
  skip: process.platform !== "linux" || !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland",
}, async t => {
  const built = existsSync(new URL(`../extensions/computer-use/native/bin/linux-${process.arch}/pi-computer`, import.meta.url));
  await assert.rejects(perform(createTarget(), { action: "status" }, t.signal), built ? /DISPLAY|Wayland/ : /No native build/);
});

test("screenshots are routed to the remote workspace, with overwrite checks", async t => {
  const h = harness();
  t.after(h.shutdown);
  const active = mockRemote([]);
  registerWorkspaceExec(h.pi, () => active);
  const output = new Map<string, Buffer>();
  h.bus.on("@99percentpeople/pi-workspace-files/request-v1", req => req.claim("test-remote", {
    resolvePath: (path: string) => "/srv/project/" + path,
    dirname: () => "/srv/project/artifacts",
    exists: async (path: string) => output.has(path),
    mkdir: async () => {},
    writeFile: async (path: string, data: Buffer) => output.set(path, data),
  }));
  const args = { action: "screenshot", path: "artifacts/example.png" } as const;
  const result = await h.run(args);
  assert.equal(output.get("/srv/project/artifacts/example.png")?.toString("base64"), result.content[1].data);
  await assert.rejects(h.run(args), /already exists/);
  await assert.rejects(h.run({ ...args, path: "a.jpg" }), /PNG/);
});

test("captureAfter validates before input, re-samples cursor, saves PNG and never replays a failed capture", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const errors: Record<string, string> = {};
  const active = mockRemote(requests, errors);
  registerWorkspaceExec(h.pi, () => active);
  const output = new Map<string, Buffer>();
  h.bus.on("@99percentpeople/pi-workspace-files/request-v1", req => req.claim("test-remote", {
    resolvePath: (path: string) => path, dirname: () => "/srv/project", mkdir: async () => {},
    exists: async (path: string) => output.has(path), writeFile: async (path: string, png: Buffer) => output.set(path, png),
  }));
  const args = { action: "click", x: 124, y: 310, holdMs: 40, settleMs: 0,
    captureAfter: { x: "$cursor.x - 10", y: "$cursor.y", width: 60, height: 20 } } as const;
  const clicks = () => requests.filter(r => r.action === "click");
  await assert.rejects(h.run({ ...args, captureAfter: { x: 99 } }), /Invalid y/);
  assert.equal(clicks().length, 0);
  const result = await h.run({ ...args, path: "frame.png" });
  assert.equal(result.content[1].data, output.get("frame.png")?.toString("base64"));
  assert.deepEqual(JSON.parse(result.content[0].text).area, { x: 114, y: 310, width: 60, height: 20 });
  assert.equal(clicks()[0].holdMs, 40);
  await assert.rejects(h.run({ ...args, path: "frame.png" }), /already exists/);
  assert.equal(clicks().length, 1);
  const typed = await h.run({ action: "type", text: "sample", window: "123", captureAfter: true, settleMs: 0 });
  assert.equal(JSON.parse(typed.content[0].text).sent, true);
  assert.equal(JSON.parse(typed.content[0].text).area.width, 800);
  errors.screenshot = "capture unavailable";
  await assert.rejects(h.run(args), /Action completed but capture failed/);
  assert.equal(clicks().length, 2);
});

function pixelFixture() {
  const area = { x: -110, y: 10, width: 8, height: 6 };
  const makePng = (delta = 0, deflateLevel = 9) => {
    const image = new PNG({ width: area.width, height: area.height });
    image.data.fill(255);
    image.data[(1 * area.width + 2) * 4] -= delta;
    image.data[(3 * area.width + 4) * 4 + 2] -= delta;
    return PNG.sync.write(image, { deflateLevel: deflateLevel as 0 | 9 });
  };
  const inputs: string[] = [];
  const replies: Buffer[] = [];
  const target = { label: "test", remote: false, async invoke(request: any) {
    if (request.action === "status") return Buffer.from(JSON.stringify(desktop));
    if (request.action === "screenshot") return replies.shift() ?? makePng();
    inputs.push(request.action);
    return Buffer.from(JSON.stringify({ cursor: { x: 20, y: 40 }, completed: request.steps?.length }));
  } };
  return { target, area, inputs, replies, makePng };
}

test("verifyChange compares RGB not compressed bytes, reports global bounds and never replays input", async t => {
  const { target, area, inputs, replies, makePng } = pixelFixture();
  const args: Args = { action: "sequence", steps: [{ action: "drag", x: 5, y: 6, toX: 20, toY: 40 }],
    verifyChange: true, diffOnly: true, captureAfter: area, settleMs: 0 };
  const invoke = (overrides: Partial<Args> = {}) => perform(target, { ...args, ...overrides }, t.signal);
  replies.push(makePng(), makePng(0, 0));
  const same = await invoke();
  assert.equal((same.data as any).changed, false);
  assert.equal((same.data as any).imageOmitted, true);
  assert.equal(same.png, undefined);
  assert.deepEqual(inputs, ["sequence"]);
  replies.push(makePng(), makePng(8));
  const diff = await invoke({ tolerance: 7, minChangedPixels: 2 });
  const info = diff.data as any;
  assert.equal(info.changed, true);
  assert.equal(info.changedPixels, 2);
  assert.equal(info.completed, 1);
  assert.deepEqual(info.comparedArea, area);
  assert.deepEqual(info.area, { x: -108, y: 11, width: 3, height: 3 });
  assert.deepEqual(info.changeBounds, info.area);
  const crop = PNG.sync.read(diff.png!);
  assert.equal(crop.data[0], 247);
  assert.equal(crop.data[34], 247);
  replies.push(makePng(), makePng(8));
  const ignored = await invoke({ tolerance: 8 });
  assert.equal((ignored.data as any).changedPixels, 0);
  replies.push(makePng(), makePng(8));
  const threshold = await invoke({ minChangedPixels: 3, diffOnly: false });
  assert.equal((threshold.data as any).changed, false);
  assert.equal((threshold.data as any).changedPixels, 2);
  assert.deepEqual((threshold.data as any).area, area);
  await assert.rejects(invoke({ minChangedPixels: 49 }), /minChangedPixels/);
  await assert.rejects(invoke({ tolerance: 255 }), /tolerance/);
  await assert.rejects(invoke({ captureAfter: false }), /captureAfter/);
  await assert.rejects(invoke({ path: "output.png" }), /diffOnly/);
  replies.push(Buffer.from("bad PNG"));
  await assert.rejects(invoke(), /Capture dimensions/);
  assert.equal(inputs.length, 4);
  replies.push(makePng(), Buffer.from("bad PNG"));
  await assert.rejects(invoke(), /Action completed but capture failed/);
  assert.equal(inputs.length, 5);
});

test("target RGB comparisons: metadata-only baseline, strict bounds, full/cropped inline or separate after-image", async t => {
  const { target, area, makePng } = pixelFixture();
  const first = { ...area, width: 1, height: 1 };
  const png = PNG.sync.write(new PNG({ width: 1, height: 1 }));
  for (const inlineRegion of [false, true]) {
    const ops: string[] = [];
    let id = "", bad = "";
    const worker = { ...target, remote: true, persistent: true, pixelComparison: true, inlineRegion, async invoke(req: any) {
      const p = req.pixels ?? req.afterRegion?.pixels;
      if (req.action === "sequence") ops.push("input");
      if (!p) return target.invoke(req);
      ops.push(p.op);
      if (p.op === "begin") {
        assert.equal(p.tolerance, 5);
        assert.deepEqual(p.regions, [first]);
        id = p.id;
        return Buffer.from(bad === "ack" ? "wrong" : id);
      }
      assert.equal(p.id, id);
      if (p.op === "discard") return Buffer.alloc(0);
      assert.equal(p.op, "finish");
      const metric = { changedPixels: 1, changeBounds: first };
      const metrics = [metric, bad === "bounds" ? { ...metric, changeBounds: { ...first, x: area.x + 1 } } : metric];
      const prefix = inlineRegion ? JSON.stringify({ completed: 1, cursor: { x: 5, y: 6 } }) + "\n" : "";
      return Buffer.concat([Buffer.from(prefix + JSON.stringify(metrics) + "\n"), p.crop ? png : makePng()]);
    } };
    const run = (diffOnly = true) => perform(worker, { action: "sequence", steps: [{ action: "click", x: 5, y: 6 }],
      verifyChange: true, diffOnly, captureAfter: area, tolerance: 5, minChangedPixels: 2, settleMs: 0,
      verifyRegions: [{ ...first, minChangedWidth: 1 }] }, t.signal);
    const small = await run();
    assert.deepEqual(ops.splice(0), ["begin", "input", "finish"]);
    assert.deepEqual(small.png, png);
    assert.deepEqual((small.data as any).area, first);
    assert.deepEqual((small.data as any).comparedArea, area);
    assert.equal((small.data as any).verification, "unmatched");
    assert.equal((small.data as any).regions[0].changed, true);
    assert.deepEqual((await run(false)).png, makePng());
    ops.length = 0;
    bad = "bounds";
    await assert.rejects(run(), /pixel measurements/);
    assert.deepEqual(ops.splice(0), ["begin", "input", "finish"]);
    bad = "ack";
    await assert.rejects(run(), /baseline not confirmed/);
    assert.deepEqual(ops, ["begin", "discard"]);
  }
});

test("target-side stable waits advance only on a significant change; cancelled watches discard their own baseline", async t => {
  const { target, area, makePng } = pixelFixture();
  const events: string[] = [];
  const ids = new Set<string>();
  const worker = { ...target, persistent: true, pixelComparison: true, async invoke(req: any) {
    if (req.action === "status") return target.invoke(req);
    const { op, id, advance } = req.pixels;
    events.push(advance ? "advance" : op);
    if (op === "begin") { ids.add(id); return Buffer.from(id); }
    assert.ok(ids.has(id));
    if (op === "sample") {
      const changed = !advance && events.length === 2;
      return Buffer.from(JSON.stringify([{ changedPixels: changed ? 48 : 0, changeBounds: changed ? area : null }]) + "\n");
    }
    ids.delete(id);
    return op === "image" ? makePng(8) : Buffer.alloc(0);
  } };
  const wait = await perform(worker, { action: "waitUntil", condition: "stable", captureAfter: area,
    stableMs: 50, intervalMs: 60, timeoutMs: 2000 }, t.signal);
  assert.equal((wait.data as any).matched, true);
  assert.deepEqual(events.splice(0), ["begin", "sample", "advance", "image"]);
  assert.deepEqual(wait.png, makePng(8));
  const cancel = new AbortController();
  const ready = Promise.withResolvers<void>();
  const watch = perform(worker, { action: "watch", event: "changed", captureAfter: area }, t.signal,
    undefined, { watch: { signal: cancel.signal, ready: ready.resolve } });
  await ready.promise;
  cancel.abort(new Error("watch stopped"));
  await assert.rejects(watch, /watch stopped/);
  assert.deepEqual(events, ["begin", "discard"]);
  assert.equal(ids.size, 0);
});

test("batch checks validate all rectangles before input and reject isolated endpoint changes", async t => {
  const { target, area, inputs, replies, makePng } = pixelFixture();
  const steps = Array(128).fill({ action: "wait", ms: 0 });
  const args: Args = { action: "sequence", steps, captureAfter: area, verifyChange: true, settleMs: 0 };
  const run = async (extra: Partial<Args>) => (await perform(target, { ...args, ...extra }, t.signal)).data as any;
  const first = { x: area.x + 2, y: area.y + 1, width: 1, height: 1 };
  const second = { x: area.x + 4, y: area.y + 3, width: 1, height: 1 };
  await assert.rejects(run({ verifyRegions: [{ ...area, x: area.x - 1 }] }), /inside captureAfter/);
  await assert.rejects(run({ verifyRegions: [{ ...first, minChangedHeight: 2 }] }), /minChangedHeight/);
  await assert.rejects(run({ verifyRegions: Array(17).fill(first) }), /1–16/);
  assert.equal(inputs.length, 0);
  replies.push(makePng(), makePng(9), makePng(), makePng(9), makePng(), makePng(9));
  const ok = await run({ minChangedWidth: 3, minChangedHeight: 3, verifyRegions: [first, second] });
  assert.equal(ok.completed, 128);
  assert.equal(ok.changed, true);
  assert.deepEqual(ok.regions.map((r: any) => r.changeBounds), [first, second]);
  const miss = await run({ verifyRegions: [first, { ...second, x: area.x }] });
  assert.equal(miss.changed, false);
  assert.equal(miss.regions[1].changedPixels, 0);
  assert.equal((await run({ minChangedWidth: 4 })).changed, false);
  assert.equal(inputs.length, 3);
  assert.equal(replies.length, 0);
});

test("verifyRegions binds expressions before input without adding a window guard to an absolute crop", async t => {
  const h = harness();
  t.after(h.shutdown);
  const { target, area, inputs, replies, makePng } = pixelFixture();
  const remote = { ...target, async invoke(req: any) {
    if (req.action === "windows") return Buffer.from(JSON.stringify(desktop));
    if (req.action === "screenshot") assert.equal(req.guard, undefined);
    return target.invoke(req);
  } };
  const args: Args = { action: "sequence", monitor: "left", steps: [{ action: "click", window: "123", x: -378, y: 111 }],
    captureAfter: { ...area, x: -380, y: 110 }, verifyChange: true };
  const first = { x: "$window.left + 22", y: "$window.top + 11", width: "$monitor.width / 1280", height: "$window.height / 300" };
  const second = { x: "$monitor.right - 376", y: 113, width: 1, height: "$screen.height / 1380" };
  const checked = (verifyRegions: object[]) => validateToolArguments(h.tool, { name: "computer", id: "regions", arguments: { ...args, verifyRegions } });
  assert.throws(() => checked([{ x: 1, y: 2, width: 1 }]));
  assert.throws(() => checked([{ ...first, height: "1+".repeat(64) + "1" }]));
  assert.throws(() => checked([{ ...first, minChangedWidth: "1+2" }]));
  const run = (regions: object[]) => perform(remote, checked(regions), t.signal);
  await assert.rejects(run([first, { ...second, x: "1 / 0" }]), /verifyRegions\[1\]\.x/);
  await assert.rejects(run([{ ...first, x: "$window.left" }]), /inside captureAfter/);
  // Pi can coerce 0 to "0" in an integer/string union. Check the resolved size.
  await assert.rejects(run([{ ...first, width: 0 }]), /inside captureAfter/);
  await assert.rejects(run([{ ...first, height: "1 - 1" }]), /inside captureAfter/);
  await assert.rejects(run([{ ...first, minChangedWidth: 2 }]), /minChangedWidth/);
  assert.deepEqual(inputs, []);
  replies.push(makePng(), makePng(9));
  const info = (await run([first, second])).data as any;
  assert.equal(info.verification, "matched");
  assert.equal(info.regions.length, 2);
  assert.deepEqual(info.regions.map((r: any) => r.changeBounds), [
    { x: -378, y: 111, width: 1, height: 1 }, { x: -376, y: 113, width: 1, height: 1 },
  ]);
  assert.deepEqual(inputs, ["sequence"]);
});

test("waitUntil fixes verifyRegions to the first sample even if the cursor moves", async t => {
  const { target, area, inputs, replies, makePng } = pixelFixture();
  let samples = 0;
  const moving = { ...target, async invoke(req: any) {
    if (req.action === "windows") return Buffer.from(JSON.stringify({ ...desktop, cursor: { x: -378 + samples++, y: 111 } }));
    return target.invoke(req);
  } };
  replies.push(makePng(), makePng(9));
  const result = await perform(moving, { action: "waitUntil", condition: "changed", intervalMs: 50, timeoutMs: 1500,
    captureAfter: { ...area, window: "123", x: "$window.left + 20", y: 110 },
    verifyRegions: [{ x: "$cursor.x", y: "$window.top + 11", width: 1, height: 1 }] }, t.signal);
  assert.equal((result.data as any).matched, true);
  assert.deepEqual((result.data as any).regions[0].changeBounds, { x: -378, y: 111, width: 1, height: 1 });
  assert.equal(samples, 2);
  assert.deepEqual(inputs, []);
});

test("short sampled waits recheck before timeout without overriding an explicit interval", async t => {
  const { target, area, replies, makePng } = pixelFixture();
  const args = { action: "waitUntil", condition: "changed", captureAfter: area, timeoutMs: 200 } as const;
  replies.push(makePng(), makePng(5));
  const change = await perform(target, args, t.signal);
  assert.ok(change.data.matched && change.data.samples === 2);
  const quiet = await perform(target, { ...args, condition: "stable", stableMs: 60 }, t.signal);
  assert.ok(quiet.data.matched && quiet.data.waitedMs >= 60);
  const explicit = await perform(target, { ...args, timeoutMs: 90, intervalMs: 500 }, t.signal);
  assert.ok(explicit.data.timedOut && explicit.data.samples === 1);
});

test("diffOnly crops the final changed sample on the PNG path and omits an unchanged image", async t => {
  const { target, area, replies, makePng, inputs } = pixelFixture();
  const args = { action: "waitUntil", condition: "changed", captureAfter: area, tolerance: 2, diffOnly: true } as const;
  replies.push(makePng(), makePng(2), makePng(8));
  const result = await perform(target, { ...args, intervalMs: 50 }, t.signal);
  const info = result.data as any;
  assert.ok(info.matched && info.samples === 3);
  assert.deepEqual(info.comparedArea, area);
  assert.deepEqual(info.area, { x: -108, y: 11, width: 3, height: 3 });
  assert.deepEqual(info.area, info.changeBounds);
  const crop = PNG.sync.read(result.png!);
  assert.deepEqual([crop.width, crop.height, crop.data[0], crop.data[34]], [3, 3, 247, 247]);
  const same = await perform(target, { ...args, timeoutMs: 100 }, t.signal);
  assert.ok(same.data.timedOut && same.data.imageOmitted && !same.png);
  await assert.rejects(perform(target, { ...args, condition: "stable" }, t.signal), /Unexpected stable wait field: diffOnly/);
  assert.deepEqual(inputs, []);
});

test("diffOnly watches request a cropped last frame from the helper, never a new screenshot", async t => {
  const { target, area, makePng } = pixelFixture();
  const changeBounds = { ...area, width: 2, height: 1 };
  const crop = PNG.sync.write(new PNG({ ...changeBounds }));
  const ops: string[] = [];
  let image = crop;
  const worker = { ...target, persistent: true, pixelComparison: true, async invoke(req: any) {
    if (req.action === "status") return target.invoke(req);
    const p = req.pixels;
    ops.push(p.op);
    if (p.op === "begin") return Buffer.from(p.id);
    if (p.op === "sample") return Buffer.from(JSON.stringify([{ changedPixels: 2, changeBounds }]) + "\n");
    if (p.op === "discard") return Buffer.alloc(0);
    assert.equal(p.crop, true);
    return image;
  } };
  const args = { action: "watch", event: "changed", captureAfter: area, diffOnly: true } as const;
  const result = await perform(worker, args, t.signal);
  assert.ok(result.data.matched);
  assert.deepEqual(result.data.area, changeBounds);
  assert.deepEqual(result.data.comparedArea, area);
  assert.deepEqual(result.png, crop);
  assert.deepEqual(ops.splice(0), ["begin", "sample", "image"]);
  const timeout = await perform(worker, { ...args, minChangedPixels: 3, timeoutMs: 200 }, t.signal);
  assert.ok(timeout.data.timedOut && !timeout.data.matched && !timeout.data.changed);
  assert.deepEqual(timeout.png, crop, "keep evidence even when the threshold was not reached");
  ops.length = 0;
  const baseline = await perform(worker, { ...args, intervalMs: 500, timeoutMs: 90 }, t.signal);
  assert.ok(baseline.data.imageOmitted && !baseline.png);
  assert.deepEqual(ops.splice(0), ["begin", "discard"]);
  image = makePng();
  await assert.rejects(perform(worker, args, t.signal), /Capture dimensions/);
  assert.deepEqual(ops, ["begin", "sample", "image"]);
});

test("visual waits use a fixed baseline, reset quiet time on change and return only the last sample", async t => {
  const { target, area, inputs, replies, makePng } = pixelFixture();
  const args = { action: "waitUntil", condition: "changed", intervalMs: 50, timeoutMs: 1500, captureAfter: area } as const;
  replies.push(makePng(), makePng(2), makePng(4));
  const changed = await perform(target, { ...args, tolerance: 2 }, t.signal);
  assert.equal((changed.data as any).matched, true);
  assert.equal((changed.data as any).samples, 3);
  assert.deepEqual(changed.png, makePng(4));
  replies.push(makePng(100), makePng(), makePng());
  const stable = await perform(target, { ...args, condition: "stable", stableMs: 50 }, t.signal);
  assert.equal((stable.data as any).matched, true);
  assert.ok((stable.data as any).samples >= 3);
  const timeout = await perform(target, { ...args, timeoutMs: 100 }, t.signal);
  assert.equal((timeout.data as any).timedOut, true);
  assert.equal((timeout.data as any).matched, false);
  assert.deepEqual(timeout.png, makePng());
  assert.deepEqual(inputs, []);
  await assert.rejects(perform(target, { ...args, captureAfter: false }, t.signal), /captureAfter/);
  await assert.rejects(perform(target, { ...args, intervalMs: 0 }, t.signal), /intervalMs/);
  await assert.rejects(perform(target, { ...args, timeoutMs: 30001 }, t.signal), /timeoutMs/);
});

test("pixel watches bind the first frame before ready and never dispatch input", async t => {
  const { target, area, inputs, replies, makePng } = pixelFixture();
  const observer = { ...target, persistent: true, windowsEvents: true, inlineRegion: true };
  const changed = { event: "changed", intervalMs: 50, timeoutMs: 1500, captureAfter: area } as const;
  const run = (args: Partial<Args>) => perform(observer, { action: "watch", ...changed, ...args }, t.signal);
  await assert.rejects(run({ captureAfter: false }), /captureAfter/);
  await assert.rejects(run({ stableMs: 100 }), /Unexpected/);
  await assert.rejects(run({ event: "stable", verifyRegions: [area] }), /Unexpected stable wait field: verifyRegions/);
  await assert.rejects(run({ minChangedPixels: 49 }), /minChangedPixels/);
  replies.push(makePng(), makePng(1), makePng(5), makePng(9));
  const watch = await arm(observer, { ...changed, tolerance: 2, minChangedPixels: 2 }, t.signal);
  assert.equal(replies.length, 3);
  const info = await watch.result;
  assert.ok(info.matched && info.changed && info.samples === 3);
  assert.equal(info.source, "sample");
  assert.equal(replies.length, 1);
  assert.ok((await run({ event: "stable", stableMs: 50 })).data.matched);
  replies.push(makePng(), Buffer.from("not a PNG"));
  await assert.rejects(run({}), /Capture dimensions/);
  assert.deepEqual(inputs, []);
});

function pulses(source: "ax" | "atspi" | "x11" | "winEvent" | "uia") {
  const listeners = new Set<() => void>();
  return { persistent: true, notify: () => listeners.forEach(f => f()),
    async listen(_request: unknown, _signal: AbortSignal, pulse: () => void) {
      const done = Promise.withResolvers<Buffer>();
      let armed = true;
      const wake = () => { if (armed) { armed = false; pulse(); } };
      listeners.add(wake);
      return { source, arm() { armed = true; }, result: done.promise, cancel() { listeners.delete(wake); done.resolve(Buffer.alloc(0)); } };
    } };
}

test("pushed transitions recheck a baseline and only match a new window, foreground or focus", async t => {
  const first = { ...desktop.windows![0], id: "0xabc" }, next = { ...first, id: "0xdef" };
  let visible = [first], active = first, clicks = 0, truncated = false;
  let effect = () => { visible = [first, next]; };
  const events = pulses("x11");
  const target: Target = { ...events, label: "fixture", remote: true, async invoke(req) {
    assert.equal(req.eventWait, undefined);
    if (req.action === "click") {
      clicks++; effect(); events.notify();
      return Buffer.from(JSON.stringify({ cursor: { x: 20, y: 110 }, focusAfter: { window: first.id, focusId: "old" } }));
    }
    const focused = { focusId: active === first ? "old" : "new", window: active, textInput: true, nativeInsert: true,
      element: { role: "Entry", name: "not for output" } };
    return Buffer.from(JSON.stringify({ ...desktop, platform: "x11", windows: visible, windowsTruncated: truncated, focused }));
  } };
  const click = async (event: Omit<Args, "action">) => {
    const armed = await arm(target, event, t.signal);
    await perform(target, { action: "click", x: 20, y: 110 }, t.signal);
    return armed.result;
  };
  const opened = await click({ event: "windowOpened", title: "EDITOR" });
  assert.equal(opened.window.id, next.id);
  assert.equal(opened.source, "x11");
  effect = () => { active = next; };
  const foreground = await click({ event: "foregroundChanged", window: next.id });
  assert.equal(foreground.window.id, next.id);
  assert.ok(foreground.matched && foreground.focusId === "new" && foreground.signals === 1);
  assert.doesNotMatch(JSON.stringify(foreground), /not for output/);
  effect = () => { active = first; visible = [first]; };
  const closed = await click({ event: "windowClosed", window: next.id });
  assert.ok(closed.matched && closed.window === null);
  await assert.rejects(click({ event: "windowClosed", window: next.id }), /No matching window/);
  const same = await click({ event: "windowOpened", title: "Editor", timeoutMs: 70 });
  assert.ok(same.timedOut && !same.matched);
  truncated = true;
  await assert.rejects(click({ event: "windowOpened", title: "Editor" }), /truncated/);
  await assert.rejects(perform(target, { action: "waitUntil", condition: "windowGone", window: next.id }, t.signal), /truncated/);
  assert.equal(clicks, 4);
});

test("UIA, AX and AT-SPI require a unique complete identity before testing state", async t => {
  for (const provider of ["uia", "ax", "atspi"] as const) {
    const window = provider === "atspi" ? "0x123" : "123";
    const control = { name: "Preview", role: { uia: "ControlType.CheckBox", ax: "AXCheckBox", atspi: "CheckBox" }[provider] };
    const state = { ...control, toggle: "On" } as const;
    const bounds = { x: 10, y: 100, width: 20, height: 20 };
    const on = { ...state, bounds };
    const off = { ...control, bounds, toggle: "Off" };
    let elements: object[] = [off, on], truncated = false, clicks = 0;
    const events = pulses(provider);
    const target: Target = { ...events, windowsEvents: provider === "uia", label: "fixture", remote: false, async invoke(req) {
      const json = (value: unknown) => Buffer.from(JSON.stringify(value));
      if (req.action === "windows") return json({ ...desktop, windows: [{ ...desktop.windows![0], id: window }], controls: provider, uia: provider === "uia" });
      if (req.action === "inspect") {
        assert.deepEqual(req.control, control);
        return json({ elements, truncated });
      }
      assert.equal(req.action, "click");
      clicks++; elements = [on]; events.notify();
      return json({ cursor: { x: 20, y: 110 } });
    } };
    const click = async () => {
      const watch = await arm(target, { event: "controlState", control: state, window }, t.signal);
      await perform(target, { action: "click", x: 20, y: 110, window }, t.signal);
      return watch.result;
    };
    await assert.rejects(click(), /Ambiguous/);
    elements = [on];
    await assert.rejects(click(), /already met/);
    const wait = (condition: "controlGone" | "controlAppeared") => perform(target, { action: "waitUntil", condition, window, control }, t.signal);
    assert.ok((await wait("controlAppeared")).data.matched);
    elements = []; truncated = true;
    await assert.rejects(wait("controlGone"), /incomplete/);
    await assert.rejects(click(), /incomplete/);
    assert.equal(clicks, 0);
    truncated = false;
    assert.ok((await wait("controlGone")).data.matched);
    elements = [off];
    const result = await click();
    assert.ok(result.matched && result.control.toggle === "On" && result.source === provider);
    assert.equal(clicks, 1);
  }
});

test("UIA signals recheck visibility and identity, never infer disappearance from incomplete or replaced roots", async t => {
  const events = pulses("uia");
  const control = { role: "ControlType.Button", name: "Preview" };
  let current = { ...editor }, virtual = false, visible = false, limited = false;
  const target: Target = { ...events, label: "test", remote: true, windowsEvents: true, async invoke(req) {
    const json = (data: unknown) => Buffer.from(JSON.stringify(data));
    if (req.action === "windows") return json({ ...desktop, windows: [current] });
    assert.equal(req.action, "inspect");
    assert.deepEqual(req.guard, current);
    return json({ truncated: false, resultsLimited: limited, virtualizationPossible: virtual,
      elements: [{ ...control, ...(visible && { bounds: current }) }] });
  } };
  const window = current.id;
  const gone: Args = { action: "waitUntil", condition: "controlGone", window, control: { name: control.name } };
  assert.ok((await perform(target, gone, t.signal)).data.matched, "collapsed UIA nodes have no bounds");
  virtual = true;
  await assert.rejects(perform(target, gone, t.signal), /incomplete/);
  virtual = false;
  limited = true;
  await assert.rejects(perform(target, gone, t.signal), /incomplete/);
  limited = false;
  const appearance = await arm(target, { event: "controlAppeared", window, control }, t.signal);
  current = { ...current, x: current.x + 500, title: "Renamed" };
  visible = true;
  events.notify();
  const result = await appearance.result;
  assert.equal(result.window.x, current.x);
  assert.deepEqual([result.matched, result.source, result.signals], [true, "uia", 1]);
  const disappearance = await arm(target, { event: "controlGone", window, control }, t.signal);
  current = { ...current, pid: 42 };
  visible = false;
  events.notify();
  await assert.rejects(disappearance.result, /window changed/);
});

test("wait deadlines interrupt a one-shot read but never revoke a shared worker; user stop wins", async t => {
  const args = { action: "waitUntil", condition: "window", title: "Editor", timeoutMs: 60 } as const;
  for (const persistent of [false, true]) {
    let interrupted = false;
    const target: Target = { remote: false, label: "fixture", persistent, async invoke(_req, signal) {
      try { await delay(100, undefined, { signal }); }
      catch (e) { interrupted = true; throw e; }
      return Buffer.from(JSON.stringify(desktop));
    } };
    const result = (await perform(target, args, t.signal)).data as any;
    assert.ok(result.timedOut && !result.matched);
    assert.equal(interrupted, !persistent);
    const stop = new AbortController();
    const pending = perform(target, args, stop.signal);
    stop.abort(new Error("operator stopped"));
    await assert.rejects(pending, /operator stopped/);
  }
});

test("window and focus waits are read-only, bounded and abortable, and reject unrelated fields", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const active = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => active);
  await h.command("view");
  const wait = async (args: object) => JSON.parse((await h.run({ action: "waitUntil", ...args })).content[0].text);
  assert.equal((await wait({ condition: "window", title: "DiTo" })).window.id, "123");
  assert.equal((await wait({ condition: "windowGone", window: "456" })).matched, true);
  assert.equal((await wait({ condition: "focusChanged", focusId: "old" })).focusId, "fake-1");
  assert.equal((await wait({ condition: "window", title: "missing", timeoutMs: 80 })).timedOut, true);
  await assert.rejects(wait({ condition: "windowGone" }), /window ID/);
  await assert.rejects(wait({ condition: "focusChanged" }), /previous focusId/);
  await assert.rejects(wait({ condition: "window", title: "Editor", text: "never" }), /Unexpected/);
  assert.ok(requests.every(r => ["status", "overlay", "windows", "focus"].includes(r.action)));
  const abort = new AbortController();
  const target = { label: "test", remote: false, async invoke() { return Buffer.from(JSON.stringify(desktop)); } };
  const pending = perform(target, { action: "waitUntil", condition: "window", title: "not here" }, abort.signal);
  abort.abort(new Error("operator stopped"));
  await assert.rejects(pending, /operator stopped/);
});

test("Windows UIA dispatch guards the element and window, validates selectors and never falls back to a click", async t => {
  const requests: any[] = [];
  const element = "uia:0123456789abcdef01234567";
  const control = { name: "Preview", role: "ControlType.CheckBox", toggle: "On" } as const;
  let capable = true, stale = false;
  const target = { ...pulses("uia"), label: "test", remote: true, windowsEvents: true, async invoke(req: any) {
    requests.push(req);
    const json = (data: unknown) => Buffer.from(JSON.stringify(data));
    if (req.action === "windows") return json({ ...desktop, mouse: false, uia: true, uiaActions: capable, nativeEvents: true });
    if (req.action === "inspect") return json({ truncated: false, elements: req.control?.automationId === "panel" ? [] :
      [{ ...control, selected: false, element, bounds: req.guard, operations: ["toggle"] }] });
    assert.equal(req.action, "uia");
    if (stale) throw new Error("Stale UIA element");
    return json({ sent: true });
  } };
  const run = async (args: Args) => (await perform(target, args, t.signal, undefined, { lease: "lease" })).data as any;
  const action = { action: "uia", window: "123", operation: "toggle", element } as const;
  const wait = { action: "waitUntil", window: "123", condition: "controlGone", control: { automationId: "panel" } } as const;
  await assert.rejects(run({ ...action, window: undefined }), /window ID/);
  await assert.rejects(run({ ...action, element: "button" }), /inspect/);
  await assert.rejects(run({ ...action, x: 1 }), /Unexpected/);
  await assert.rejects(run({ action: "watch", window: "123", event: "controlState", control: { name: "Preview" } }), /controlState/);
  await assert.rejects(run({ ...wait, control }), /controlState/);
  await assert.rejects(run({ ...wait, control: { role: "ControlType.Button" } }), /name or automationId/);
  for (const window of ["0x12", "0", "0003"]) await assert.rejects(run({ ...wait, window }), /window ID/);
  for (const name of [" ", "😀".repeat(81)]) await assert.rejects(run({ ...wait, control: { name } }), /Invalid control selector/);
  await assert.rejects(run({ ...wait, control: { name: "A", toggle: "Unknown" } } as unknown as Args), /Invalid control selector/);
  await assert.rejects(run({ ...wait, title: "Fixture" }), /Unexpected/);
  assert.equal(requests.length, 0);
  assert.equal((await run({ action: "inspect", window: "123" })).elements[0].element, element);
  const result = await run({ ...wait, condition: "controlState", control: { ...control, role: "CheckBox" } });
  assert.deepEqual(requests.at(-1).control, { name: "Preview", role: control.role });
  assert.equal(result.control.toggle, "On");
  assert.equal(requests.at(-1).guard.id, "123");
  assert.ok((await run(action)).sent);
  assert.equal(requests.at(-1).guard.id, "123");
  assert.equal(requests.at(-1).lease, "lease");
  assert.equal(requests.at(-1).eventWait, undefined);
  assert.equal(requests.at(-1).element, element);
  assert.equal((await run({ ...wait, control: { ...wait.control, role: "Button" } })).control, null);
  assert.equal(requests.at(-1).control.role, "ControlType.Button");
  await run(wait);
  assert.equal(requests.at(-1).control.checkCollections, true);
  await assert.rejects(run({ ...wait, control: { ...wait.control, role: "Buton" } }), /UIA role/);
  assert.equal((await run({ ...wait, condition: "controlState", control: { name: "Preview", selected: false } })).source, "uia");
  assert.equal(requests.at(-1).control.selected, undefined);
  capable = false;
  await assert.rejects(run(action), /unavailable/);
  capable = stale = true;
  await assert.rejects(run(action), /Stale/);
  assert.deepEqual(requests.filter(r => !["inspect", "windows"].includes(r.action)).map(r => r.action), ["uia", "uia"]);
});

test("click and sequence return only the stable new focus, including dialogs, with no follow-up command", async t => {
  const calls: string[] = [];
  let focusAfter: unknown = { window: "456", focusId: "new-dialog", role: "ControlType.Edit", textInput: true, nativeInsert: false, name: "private", text: "private" };
  const target: Target = { label: "fixture", remote: true, windowsEvents: true, async invoke(req) {
    calls.push(req.action);
    if (req.action === "windows") return Buffer.from(JSON.stringify(desktop));
    return Buffer.from(JSON.stringify({ completed: 1, cursor: { x: 50, y: 150 }, focusAfter }));
  } };
  const click = { action: "click", window: "123", x: 50, y: 150 } as const;
  const run = async (args: Args) => (await perform(target, args, t.signal)).data as any;
  const first = await run(click);
  assert.ok(first.sent && first.textInput && !first.nativeInsert);
  assert.equal(first.focusStatus, "stable");
  assert.equal(first.verification, "notRequested");
  assert.equal(first.focusId, "new-dialog");
  assert.equal(first.focusWindow, "456");
  assert.equal(first.focusRole, "ControlType.Edit");
  assert.doesNotMatch(JSON.stringify(first), /private/);
  focusAfter = { window: "123", focusId: "address-bar" };
  const sequence = await run({ action: "sequence", window: "123", steps: [{ action: "key", key: "Ctrl+L" }] });
  assert.equal(sequence.focusId, "address-bar");
  assert.equal(sequence.focusWindow, "123");
  for (focusAfter of [null, { window: "123", focusId: "bad\nvalue" }]) {
    const missing = await run(click);
    assert.equal(missing.focusStatus, "unavailable");
    assert.equal(missing.focusId, undefined);
  }
  assert.deepEqual(calls, ["windows", "click", "windows", "sequence", "windows", "click", "windows", "click"]);
});

test("WinEvent rechecks across invalidations, coalesces bursts and fails on listener loss", async t => {
  const events = pulses("winEvent");
  let probes = 0, lost = false;
  const end = Promise.withResolvers<Buffer>();
  const target: Target = { ...events, label: "test", remote: false, windowsEvents: true,
    async listen(req, signal, pulse) {
      assert.equal(req.action, "windows");
      const sub = await events.listen(req, signal, pulse);
      return lost ? { ...sub, result: end.promise } : sub;
    },
    async invoke(req) {
      assert.equal(req.action, "windows");
      probes++;
      if (probes === 2) events.notify(); // Change during the first recheck, not its result.
      const windows = probes === 3 ? [editor, chooser] : [editor];
      return Buffer.from(JSON.stringify({ ...desktop, windows }));
    },
  };
  const query = { event: "windowOpened", window: chooser.id } as const;
  const watch = await arm(target, query, t.signal);
  assert.equal(probes, 1);
  events.notify(); events.notify(); events.notify();
  const result = await watch.result;
  assert.deepEqual([result.matched, result.signals, result.samples, probes], [true, 2, 3, 3]);
  lost = true;
  const broken = await arm(target, query, t.signal);
  end.reject(new Error("provider disconnected"));
  await assert.rejects(broken.result, /provider disconnected/);
  assert.equal(probes, 4);
});

test("Windows watch registration validates independently of input and never replays on timeout or missing results", async t => {
  const calls: any[] = [];
  const focused = { window: desktop.windows![0], focusId: "field-1" };
  const events = pulses("winEvent");
  let supported = true, missing = false, transient = false, cancelled = 0;
  const target: Target = {
    label: "devbox", remote: true, windowsEvents: true, persistent: true,
    async listen(request, signal, pulse) {
      if (!supported) throw new Error("no input sent");
      assert.equal(request.eventWait, undefined);
      const sub = await events.listen(request, signal, pulse);
      return { ...sub, cancel() { cancelled++; sub.cancel(); } };
    },
    async invoke(request: any, _signal, _stream, probe) {
      calls.push({ ...request, probe });
      const json = (data: unknown) => Buffer.from(JSON.stringify(data));
      if (missing) return json({});
      if (request.action === "windows") return json({ ...desktop, activeWindow: "123", nativeEvents: true });
      if (request.action === "focus") return json(transient ? { ...desktop, focusError: "Focus changed" } : { ...desktop, focused });
      return json({ completed: request.steps?.length, cursor: { x: 10, y: 20 }, sent: true,
        focusAfter: { window: "123", focusId: "field-3", role: "ControlType.Edit" } });
    },
  };
  const run = async (args: Args) => (await perform(target, args, t.signal, undefined, { lease: "lease" })).data as any;
  const key = { action: "key", focusId: "field-1", key: "Tab" } as const;
  const watch = { action: "watch", event: "focusChanged" } as const;
  await assert.rejects(run({ ...watch, intervalMs: 0 }), /intervalMs/);
  await assert.rejects(run({ ...watch, event: "windowClosed" }), /window ID or title/);
  await assert.rejects(run({ ...watch, title: "Editor" }), /Unexpected/);
  await assert.rejects(run({ ...watch, timeoutMs: 30001 }), /timeoutMs/);
  await assert.rejects(run({ ...key, waitFor: { event: watch.event } } as Args), /separate watch/);
  assert.equal(calls.length, 0);
  const state = await run({ action: "waitUntil", condition: "window", title: "Editor", intervalMs: 2000, timeoutMs: 30000 });
  assert.equal(state.matched, true);
  assert.equal(state.source, "winEvent");
  assert.equal(calls[0].lease, "lease");
  const pending = await arm(target, watch, t.signal, "lease");
  transient = true;
  await assert.rejects(run({ action: "focus" }), /Focus changed/);
  events.notify();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(calls.at(-1).probe, "only a read-only probe may run during another action");
  assert.equal(calls.at(-1).lease, "lease");
  transient = false;
  focused.focusId = "field-2";
  events.notify();
  const change = await pending.result;
  assert.equal(change.focusId, "field-2");
  assert.deepEqual([change.source, change.samples, change.signals], ["winEvent", 3, 2]);
  focused.focusId = "field-1";
  const focus = await run(key);
  assert.equal(focus.inputFocusId, "field-1");
  assert.ok(focus.focusChanged && focus.verification === "notRequested");
  assert.equal(focus.focusId, "field-3");
  assert.equal(focus.focusWindow, "123");
  const timeout = await run({ action: "watch", event: "windowOpened", title: "New", timeoutMs: 60 });
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.signals, 0);
  assert.equal(calls.at(-1).action, "windows");
  const result = await run({ action: "sequence", window: "123", steps: [{ action: "click", x: 50, y: 150 }] });
  assert.equal(result.completed, 1);
  assert.equal(calls.at(-1).guard.id, "123");
  assert.ok(calls.every(c => !c.eventWait && c.action !== "waitUntil"));
  const current = await run({ action: "waitUntil", condition: "foreground", window: "123" });
  assert.equal(calls.at(-1).action, "windows", "no keyboard receiver needed for foreground");
  assert.ok(current.matched && current.condition === "foreground");
  supported = false;
  await assert.rejects(run(watch), /no input sent/);
  missing = supported = true;
  await assert.rejects(run(watch), /No valid desktop/);
  assert.equal(cancelled, 5, "release listeners on match, timeout and failed baseline");
  assert.equal(calls.filter(c => c.action === "key").length, 1);
});

test("straight drags preserve step numbers, preflight the endpoint and count the full timing budget", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const errors: Record<string, string> = {};
  const active = mockRemote(requests, errors);
  registerWorkspaceExec(h.pi, () => active);
  const stroke = { action: "drag", x: 20, y: 70, toX: "$cursor.x + 80", toY: "$cursor.y", button: "right", durationMs: 160 };
  const args = { action: "sequence", mode: "instant", steps: [stroke, { action: "wait", ms: 10 }, stroke] };
  const invalid = (last: object) => h.run({ ...args, steps: [stroke, last] });
  await assert.rejects(invalid({ ...stroke, toY: undefined }), /Step 2: drag needs/);
  await assert.rejects(invalid({ ...stroke, toX: 9000 }), /Step 2: Point/);
  await assert.rejects(invalid({ ...stroke, holdMs: 1 }), /Step 2: Unexpected/);
  await assert.rejects(h.run({ ...args, steps: [{ action: "mousedown" }, stroke] }), /Step 2: Release/);
  await assert.rejects(h.run({ ...args, steps: Array(4).fill({ ...stroke, durationMs: 5000 }) }), /too long/);
  assert.equal(requests.filter(r => r.action === "sequence").length, 0);
  const result = await h.run(args);
  assert.equal(JSON.parse(result.content[0].text).completed, 3);
  const steps = requests.find(r => r.action === "sequence").steps;
  assert.deepEqual(steps.map((s: any) => s.action), ["mousedown", "move", "mouseup", "wait", "mousedown", "move", "mouseup"]);
  assert.equal(steps[0].motion, undefined);
  assert.equal(steps[1].x, 100);
  assert.equal(steps[1].motion.endUs, 160_000);
  assert.equal(steps[2].button, "right");
  errors.sequence = "Step 1: Cannot confirm a writable text field. No text sent.";
  await assert.rejects(h.run({ action: "sequence", steps: [{ action: "type", text: "品名" }, { action: "key", key: "Enter" }] }), (e: Error) => {
    assert.match(e.message, /No text sent.*Completed 0\/2/);
    assert.doesNotMatch(e.message, /partially executed/);
    return true;
  });
  errors.sequence = "Step 6: preflight failed before any input: Window changed";
  const pre = await h.collect(args);
  assert.equal(pre.isError, true);
  assert.match(pre.details.error, /Step 3: preflight failed before any input: Window changed$/);
  assert.deepEqual(pre.details.progress, { phase: "preflight", failedStep: 3, completed: 0, total: 3, mayHaveRun: false });
  errors.sequence = "Step 6: Target window is covered";
  const partial = await h.collect(args);
  assert.equal(partial.isError, true);
  assert.match(partial.details.error, /Step 3: Target window is covered.*Completed 2\/.*do not replay/);
  assert.deepEqual(JSON.parse(partial.content[0].text).progress, { phase: "dispatch", failedStep: 3, completed: 2, total: 3, mayHaveRun: true });
});

test("Windows one-shot helpers pin the session across probes, HUD and input; a switch requires explicit resume", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  let sessionId = 7;
  let lost!: () => void;
  let closed = Promise.withResolvers<void>();
  const remote = { ...mockRemote([]), workspace: { platform: "windows" as const, shell: "pwsh" as const, cwd: "C:\\project", home: "C:\\project" } };
  remote.client.run = async (command, opts) => {
    if (probe(command, opts)) return ok;
    const r = JSON.parse(Buffer.from(opts.input.toString(), "base64").toString());
    requests.push(r);
    if (r.action === "dismiss") closed.resolve();
    else {
      assert.equal(command, windowsCache("pwsh", fakeHash, r.action === "overlay" ? "overlay" : "once"));
      if (r.action === "overlay") {
        closed = Promise.withResolvers<void>();
        lost = () => { opts.onStdout(Buffer.from("PI-HUD-DESKTOP-LOST\n")); closed.resolve(); };
        opts.onStdout(Buffer.from("PI-HUD-READY\n"));
        await closed.promise;
      } else if (r.action === "status") {
        opts.onStdout(Buffer.from(JSON.stringify({ ...desktop, windowsSessionId: sessionId })));
      } else assert.fail("unexpected dispatch " + r.action);
    }
    return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };
  registerWorkspaceExec(h.pi, () => remote);
  await h.run({ action: "start" });
  sessionId++;
  await assert.rejects(h.run({ action: "click", x: 5, y: 8 }), /changed Windows session/);
  assert.deepEqual(requests.map(r => [r.action, r.windowsSessionId]), [["status", undefined], ["overlay", 7], ["status", 7], ["dismiss", 7]]);
  await assert.rejects(h.run({ action: "start" }), /stopped/);
  assert.equal((await h.run({ action: "status" })).details.session, "stopped");
  await h.command("start");
  assert.equal(requests.at(-1).windowsSessionId, 8);
  lost();
  await assert.rejects(h.run({ action: "screenshot" }), /stopped/);
  assert.equal(requests.at(-1).action, "overlay");
});

test("negotiated Windows region capture shares the input RPC and guard errors preserve the worker", async t => {
  let launches = 0;
  const requests: any[] = [];
  let invalid = false;
  const target = createTarget({ kind: "remote", target: "devbox", platform: "windows", shell: "pwsh", duplex: true,
    async run(command, opts) {
      if (probe(command, opts)) return ok;
      launches++;
      const ended = Promise.withResolvers<void>();
      opts.onStdin!(line => {
        if (!line) return ended.resolve();
        const { id, req: request } = wire(line);
        const reply = (body: Buffer) => {
          const bytes = frame(id, body);
          opts.onStdout!(bytes.subarray(0, 24));
          opts.onStdout!(bytes.subarray(24));
        };
        requests.push(request);
        if (request.action === "status") return reply(Buffer.from(JSON.stringify({ ...desktop, nativeEvents: true, windowsSessionId: 4 })));
        if (request.action === "click") return reply(Buffer.from("!Target window is covered"));
        const meta = Buffer.from(JSON.stringify({ completed: 3, cursor: { x: 15, y: 30 } }) + "\n");
        const png = Buffer.alloc(24);
        Buffer.from("89504e470d0a1a0a", "hex").copy(png);
        png.writeUInt32BE(invalid ? 99 : 10, 16);
        png.writeUInt32BE(20, 20);
        reply(Buffer.concat([meta, png]));
      });
      opts.onStdout!(frame(0, Buffer.from("region-v1")));
      await ended.promise;
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
    },
  }, true, { artifacts });
  t.after(() => target.close?.());
  const area = { x: 1, y: 3, width: 10, height: 20 };
  const args: Args = { action: "sequence", steps: [{ action: "drag", x: 1, y: 3, toX: 15, toY: 30 }],
    captureAfter: area, settleMs: 85 };
  await assert.rejects(perform(target, { action: "click", x: 1, y: 3 }, t.signal), /covered/);
  const result = await perform(target, args, t.signal);
  assert.equal(launches, 1);
  assert.deepEqual(requests.map(r => r.action), ["status", "click", "status", "sequence"]);
  assert.deepEqual(requests.map(r => r.windowsSessionId), [undefined, 4, 4, 4]);
  assert.equal(requests[3].afterRegion.settleMs, 85);
  assert.equal(requests[3].eventWait, undefined);
  assert.deepEqual((result.data as any).area, area);
  assert.equal((result.data as any).completed, 1);
  assert.equal(result.png?.length, 24);
  invalid = true;
  await assert.rejects(perform(target, args, t.signal), /Input was dispatched/);
  assert.equal(requests.length, 6);
});

test("trajectory affects free travel but each polyline segment and drag opts in separately", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const active = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => active);
  const run = (args: Args) => h.run(validateToolArguments(h.tool, { name: "computer", id: "trajectory", arguments: args }));
  await run({ action: "move", x: 500, y: 110, trajectory: "curve" });
  assert.deepEqual(requests.at(-1).motion, { ...schedule(travel(desktop.cursor, { x: 500, y: 110 })), trajectory: "curve" });
  const stroke = { action: "drag", x: 20, y: 70, toX: 140, toY: 70 } as const;
  await run({ action: "sequence", trajectory: "curve", durationMs: 200, steps: [
    { action: "click", x: 200, y: 110 }, { action: "move", x: 200, y: 180, trajectory: "straight" },
    { action: "mousedown", x: 100, y: 100, mode: "instant" },
    { action: "move", x: 300, y: 100 }, { action: "move", x: 300, y: 250, trajectory: "curve" },
    { action: "move", x: 450, y: 250 }, { action: "mouseup" }, stroke, { ...stroke, trajectory: "curve" },
  ] });
  const { steps } = requests.at(-1);
  assert.deepEqual(steps.map((s: any) => s.motion?.trajectory ?? (s.motion ? "straight" : "-")), [
    "curve", "straight", "-", "straight", "curve", "straight", "-", "-", "straight", "-", "-", "curve", "-",
  ]);
  assert.deepEqual(steps.slice(2, 7).map((s: any) => s.action), ["mousedown", "move", "move", "move", "mouseup"]);
  assert.deepEqual(steps.slice(3, 6).map((s: any) => [s.x, s.y, s.motion.endUs]), [[300, 100, 200000], [300, 250, 200000], [450, 250, 200000]]);
  await assert.rejects(run({ action: "move", x: 1, y: 1, trajectory: "curve", mode: "instant" }), /Instant movement/);
  await assert.rejects(run({ action: "sequence", steps: [stroke, { action: "click", trajectory: "curve" }] }), /Step 2: Movement options require/);
  await assert.rejects(run({ action: "wait", ms: 10, trajectory: "curve" }), /Motion options require/);
  assert.equal(requests.filter(r => r.action === "sequence").length, 1);
});

test("motion defaults, per-step overrides, timing bounds and abortable observation waits", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const active = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => active);
  const args = { action: "sequence", durationMs: 120, moveSteps: 4, easing: "linear", captureAfter: true, settleMs: 0,
    steps: [{ action: "mousedown", x: 100, y: 100, mode: "instant" }, { action: "move", x: 150, y: 150 },
      { action: "move", x: 170, y: 160, durationMs: 25, moveSteps: 1 }, { action: "mouseup" }] } as const;
  const out = await h.run(args);
  assert.equal(JSON.parse(out.content[0].text).completed, 4);
  const { steps } = requests.find(r => r.action === "sequence");
  assert.equal(steps[0].motion, undefined);
  assert.deepEqual(steps[1].motion, { samples: [[30_000, 0.25], [60_000, 0.5], [90_000, 0.75]], endUs: 120_000, minDistance: 0 });
  assert.deepEqual(steps[2].motion, { samples: [], endUs: 25_000, minDistance: 0 });
  assert.deepEqual(schedule([0.25, 0.75]), { samples: [[0, 0.25], [16_667, 0.75]], endUs: 33_333, minDistance: 8 });
  for (const invalid of [{ mode: "instant" }, { durationMs: 5001 }, { moveSteps: 0 }, { settleMs: -1 }]) {
    await assert.rejects(h.run({ ...args, ...invalid }), /timing|durationMs|moveSteps|settleMs/);
  }
  const long = { action: "doubleclick", x: 100, y: 100, holdMs: 5000 };
  await assert.rejects(h.run({ action: "sequence", steps: [long, long] }), /too long/);
  assert.equal(requests.filter(r => r.action === "sequence").length, 1);
  await h.command("view");
  const wait = await h.run({ action: "wait", ms: 5, captureAfter: true });
  assert.equal(wait.content[1].type, "image");
  await assert.rejects(h.run({ action: "wait", ms: 5001 }), /wait needs/);
  const stop = new AbortController();
  const pending = perform(createTarget(), { action: "wait", ms: 5000 }, stop.signal);
  stop.abort();
  await assert.rejects(pending, /aborted/);
});

test("duplex helper frames survive fragmentation, reject a changed connection and never replay lost input", async t => {
  for (const platform of ["Linux", "Darwin", "Windows"]) {
    const h = harness();
    t.after(h.shutdown);
    let launches = 0, writes = 0, closes = 0;
    const client = {
      transport: "rsh" as const,
      async runChecked() { throw new Error("unexpected"); },
      async run(command: string, opts: any) {
        if (probe(command, opts, platform)) return ok;
        {
          launches++;
          const eof = Promise.withResolvers<void>();
          const fragment = (bytes: Buffer) => {
            for (let i = 0; i < bytes.length; i += 3) opts.onStdout(bytes.subarray(i, i + 3));
          };
          assert.equal(opts.input, undefined, "native server needs no startup script");
          opts.onStdin((line?: Buffer) => {
            if (!line) return eof.resolve();
            writes++;
            const { id, req } = wire(line);
            if (req.action === "click") { eof.resolve(); return; }
            fragment(frame(id, Buffer.from(JSON.stringify(platform === "Windows" ? { ...desktop, windowsSessionId: 7 } : desktop))));
          });
          fragment(frame(0));
          await eof.promise;
          closes++;
        }
        return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    };
    const state = { ...mockRemote([]), client, workspace: platform === "Windows"
      ? { platform: "windows" as const, shell: "pwsh" as const, cwd: "C:\\project", home: "C:\\project" }
      : mockRemote([]).workspace };
    let current = state;
    registerWorkspaceExec(h.pi, () => current);
    const target = resolveMock(h.pi, h.ctx.cwd, true);
    t.after(() => target.close?.());
    await perform(target, { action: "status" }, t.signal);
    await assert.rejects(perform(target, { action: "click", x: 55, y: 55 }, t.signal), /exited/);
    assert.equal(launches, 1);
    assert.equal(writes, 3);
    await perform(target, { action: "status" }, t.signal);
    current = { ...state, client: { ...client } };
    await assert.rejects(perform(target, { action: "status" }, t.signal), /connection changed/);
    await target.close?.();
    assert.equal(writes, 4);
    assert.equal(closes, 2);
  }
});

test("PI2: split and interleaved frames route signals, raw bytes and failures by ID; unknown replies close the pipe", async t => {
  const sent: string[] = [];
  const eof = Promise.withResolvers<void>();
  let emit!: (chunk: Buffer) => void;
  const worker = new DesktopWorker("serve", t.signal, {
    kind: "remote", target: "devbox", platform: "windows", shell: "pwsh", duplex: true,
    async run(_command, opts) {
      opts.onStdin!(line => { if (line) sent.push(line.toString().trim()); else eof.resolve(); });
      emit = bytes => {
        for (let i = 0; i < bytes.length; i += 19) opts.onStdout!(bytes.subarray(i, i + 19));
      };
      emit(frame(0));
      await eof.promise;
      return ok;
    },
  });
  t.after(() => worker.close());
  await worker.ready;
  let signals = 0;
  const listening = worker.listen("watch", t.signal, () => signals++);
  emit(frame(1, Buffer.from("atspi"), "ready"));
  const subscription = await listening;
  const action = worker.request("sequence", t.signal);
  const probe = worker.request("image", t.signal, 0, true);
  const failure = assert.rejects(worker.request("guard", t.signal, 0, true), DesktopError);
  const raw = Buffer.from([0, 10, 255, 33]);
  emit(Buffer.concat([frame(4, Buffer.from("guard"), "error"), frame(1, Buffer.alloc(0), "signal"), frame(3, raw)]));
  await failure;
  assert.deepEqual(await probe, raw);
  assert.equal(signals, 1);
  subscription.arm();
  subscription.cancel();
  emit(Buffer.concat([frame(1), Buffer.from("PI2 2 result 4\n!raw")]));
  assert.equal((await subscription.result).length, 0);
  assert.equal((await action).toString(), "!raw");
  subscription.arm(); subscription.cancel(); // Late acknowledgements cannot resurrect the ID.
  assert.deepEqual(sent, ["1 listen watch", "2 call sequence", "3 probe image", "4 probe guard", "1 arm", "1 cancel"]);
  const lost = assert.rejects(worker.request("sequence", t.signal), /Invalid desktop frame/);
  emit(frame(2));
  await lost;
  await eof.promise;
  assert.equal(sent.length, 7);
});

test("worker fallback is limited to startup and a corrupt or cancelled reply cannot replay input", async t => {
  for (const failure of ["startup", "oversize", "cancel"]) {
    let attempts = 0, dispatched = 0, legacy = 0;
    const stop = new AbortController();
    const target = createTarget({ kind: "remote", target: "devbox", platform: "windows", shell: "pwsh", duplex: true,
      async run(command, opts) {
        if (probe(command, opts)) return ok;
        if (!opts.onStdin) {
          legacy++;
          opts.onStdout!(Buffer.from(JSON.stringify({ ...desktop, windowsSessionId: 12 })));
        } else {
          attempts++;
          if (failure === "startup") throw new Error("No duplex support");
          const ended = Promise.withResolvers<void>();
          opts.onStdin(data => {
            if (!data) return ended.resolve();
            dispatched++;
            if (failure === "cancel") stop.abort();
            else opts.onStdout!(Buffer.from("PI2 1 result 33554433\n"));
          });
          opts.onStdout!(frame(0));
          await ended.promise;
        }
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
      },
    }, true, { artifacts });
    t.after(() => target.close?.());
    if (failure === "startup") {
      await perform(target, { action: "status" }, t.signal);
      await perform(target, { action: "status" }, t.signal);
      assert.equal(legacy, 2);
      assert.equal(dispatched, 0);
    } else {
      await assert.rejects(target.invoke({ action: "click" }, stop.signal), failure === "cancel" ? /cancelled/ : /32 MiB/);
      assert.equal(dispatched, 1);
      assert.equal(legacy, 0);
    }
    assert.equal(attempts, 1);
  }
});

test("live isolated X11: native capture and XTEST detection work with an empty PATH", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 15_000,
}, () => {
  const file = fileURLToPath(new URL(`../extensions/computer-use/native/bin/linux-${process.arch}/pi-computer`, import.meta.url));
  const invoke = (request: object) => execFileSync(file, ["once"], {
    input: Buffer.from(JSON.stringify(request)).toString("base64") + "\n",
    env: { ...process.env, PATH: "", GDK_SCALE: "2" }, timeout: 5000,
  });
  const status = JSON.parse(invoke({ action: "status" }).toString());
  assert.ok(status.capture && status.mouse && status.keyboard);
  assert.equal(status.platform, "x11");
  const image = PNG.sync.read(invoke({ action: "screenshot", x: 20, y: 40, width: 51, height: 23 }));
  assert.deepEqual([image.width, image.height], [51, 23]);
});

test("live isolated X11: native HUD runs without desktop CLI tools and revokes a stale lease on process loss", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 10_000,
}, async t => {
  const helper = fileURLToPath(new URL(`../extensions/computer-use/native/bin/linux-${process.arch}/pi-computer`, import.meta.url));
  const env = { ...process.env, PATH: "" };
  const line = (req: object) => Buffer.from(JSON.stringify({ ...req, remote: false })).toString("base64") + "\n";
  const run = (req: object) => execFileSync(helper, ["once"], { env, input: line(req), timeout: 3000, stdio: "pipe" });
  const { monitors, cursor } = JSON.parse(run({ action: "status" }).toString());
  const lease = randomBytes(16).toString("hex");
  const dir = "/tmp/pi-computer-" + lease;
  const child = spawn(helper, ["overlay"], { env });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  child.stdin.end(line({ action: "overlay", lease, monitors, preview: false }));
  const [hello] = await Promise.race([once(child.stdout, "data"), closed]);
  assert.match(String(hello), /^PI-HUD-READY/);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.ok((await stat(join(dir, "hud"))).isSocket());
  const image = run({ action: "screenshot", lease, x: 8, y: 8, width: 34, height: 21 });
  assert.equal(PNG.sync.read(image).width, 34);
  child.kill("SIGKILL");
  await closed;
  // Even the lease directory and socket inode survive a hard kill. A new
  // worker must check the owner, not just the presence of those files.
  assert.ok((await stat(join(dir, "hud"))).isSocket());
  assert.throws(() => run({ action: "move", lease, monitors, x: 121, y: 93, count: 1, button: "left" }), /control stopped/);
  assert.deepEqual(JSON.parse(run({ action: "status" }).toString()).cursor, cursor);
});

test("live isolated X11: native remote HUD supports preview, renewal and cleanup on both transports", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 15_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "computer-hud-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runner = new RemoteProcessRunner();
  const windows = () => execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8" });
  const launches: string[] = [];
  let uploads = 0;
  for (const duplex of [false, true]) {
    const target = createTarget({ kind: "remote", target: "devbox", platform: "unix", shell: "sh", duplex,
      async run(command, options) {
        assert.doesNotMatch(command, /python|xdotool|touch -c/);
        if (command.includes("mktemp")) uploads++;
        if (command.includes('exec "$bin" overlay')) {
          assert.equal(options.onStdin, undefined);
          const message = JSON.parse(Buffer.from(options.input!.toString(), "base64").toString());
          assert.equal(message.remote, true);
          assert.ok(!command.includes(message.lease));
          launches.push(message.action);
        }
        return runner.run({ file: "/bin/sh", args: ["-c", command], env: { ...process.env, HOME: home } }, options);
      },
    }, true);
    const indicator = new Takeover();
    t.after(() => Promise.all([indicator.close(), target.close?.()]));
    const status = async () => (await perform(target, { action: "status" }, t.signal)).data as Desktop;
    const d = await status();
    await indicator.show(target, d, t.signal, true);
    assert.equal(indicator.previewing, true);
    assert.match(windows(), /Pi Computer Use HUD/);
    await delay(100);
    assert.deepEqual((await status()).cursor, d.cursor, "preview must not move the shared pointer");
    await indicator.close();
    assert.doesNotMatch(windows(), /Pi Computer Use HUD/);
    await indicator.show(target, d, t.signal);
    const lease = indicator.lease!;
    await target.invoke({ action: "renew", lease }, t.signal);
    const shot = await perform(target, { action: "screenshot", x: 0, y: 0, width: 30, height: 24 }, t.signal, undefined, indicator);
    assert.equal(PNG.sync.read(shot.png!).height, 24);
    await target.close?.(); // Closing a busy worker cannot block HUD dismissal.
    await indicator.close();
    assert.deepEqual(launches.splice(0), ["overlay", "dismiss", "overlay", "renew", "dismiss"]);
    assert.doesNotMatch(windows(), /Pi Computer Use HUD/);
    await assert.rejects(stat("/tmp/pi-computer-" + lease), { code: "ENOENT" });
    assert.equal(uploads, 1);
  }
});

test("live isolated X11: native cancellation releases a held pointer and modifier without desktop CLI tools", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 10_000,
}, async t => {
  const helper = fileURLToPath(new URL(`../extensions/computer-use/native/bin/linux-${process.arch}/pi-computer`, import.meta.url));
  const env = { ...process.env, PATH: "" };
  const line = (req: object) => Buffer.from(JSON.stringify(req)).toString("base64") + "\n";
  const status = JSON.parse(execFileSync(helper, ["once"], { env, input: line({ action: "status" }) }).toString());
  assert.ok(status.mouse && status.keyboard && status.capture);
  const request = { action: "sequence", monitors: status.monitors, steps: [
    { action: "mousedown", button: "left", count: 1, x: 70, y: 80, modifiers: ["shift"] },
    { action: "wait", ms: 5000 }, { action: "mouseup", button: "left" },
  ] };
  const state = (kind: string) => execFileSync("xinput", ["query-state", "Virtual core XTEST " + kind], { encoding: "utf8" });
  const held = () => state("pointer").includes("button[1]=down");
  for (const mode of ["once", "serve"]) {
    const child = spawn(helper, [mode], { env });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const closed = once(child, "close");
    if (mode === "once") child.stdin.end(line(request));
    else {
      const [hello] = await once(child.stdout, "data");
      assert.equal(hello.toString(), "PI2 0 result 9\npixels-v1");
      child.stdin.write("1 call " + line(request));
    }
    for (let i = 0; i < 60 && !held(); i++) await delay(20);
    assert.ok(held());
    assert.match(state("keyboard"), /key\[\d+\]=down/);
    const started = performance.now();
    if (mode === "once") child.kill("SIGTERM");
    else child.stdin.end(); // A dropped SSH pipe does not always deliver SIGHUP.
    assert.deepEqual(await closed, [mode === "once" ? 1 : 0, null]);
    assert.ok(performance.now() - started < 2000, "must not finish the five-second hold");
    assert.ok(!held());
    assert.doesNotMatch(state("keyboard"), /key\[\d+\]=down/);
  }
});

test("live isolated X11: native remote cache stays passive, verifies uploads and never replays input", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 15_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "computer cache '"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };
  const runner = new RemoteProcessRunner();
  const root = join(home, ".cache/pi-computer");
  let uploads = 0, actions = 0, corrupt = true;
  const remote = {
    kind: "remote" as const, target: "devbox", platform: "unix" as const, shell: "sh" as const, duplex: false,
    async run(command: string, options: Parameters<RemoteProcessRunner["run"]>[1]) {
      if (command.includes("mktemp")) {
        uploads++;
        if (corrupt) options = { ...options, input: Buffer.from("bad upload") };
      }
      if (command.includes('exec "$bin" once')) actions++;
      assert.doesNotMatch(command, /python|xdotool/);
      return runner.run({ file: "/bin/sh", args: ["-c", command], env }, options);
    },
  };
  const status = (passive = false) => perform(createTarget(remote, true, { passive }), { action: "status" }, t.signal);
  await assert.rejects(status(true), /not yet cached/);
  await assert.rejects(stat(root), { code: "ENOENT" });
  await assert.rejects(status(), /checksum mismatch/);
  assert.equal(actions, 0);
  const [digest] = await readdir(root);
  assert.match(digest, /^[a-f0-9]{64}$/);
  const dir = join(root, digest);
  assert.deepEqual(await readdir(dir), []);
  corrupt = false;
  const target = createTarget(remote, true);
  const shot = await perform(target, { action: "screenshot", x: 1, y: 1, width: 21, height: 17 }, t.signal);
  assert.equal(PNG.sync.read(shot.png!).height, 17);
  assert.equal((await stat(join(dir, "pi-computer"))).mode & 0o777, 0o700);
  await status(true);
  assert.equal(uploads, 2);
  await writeFile(join(dir, "pi-computer"), "modified");
  const before = actions;
  await assert.rejects(target.invoke({ action: "click" }, t.signal), /helper changed/);
  assert.equal(actions, before + 1);
  assert.equal(uploads, 2);
  await rm(dir, { recursive: true });
  await symlink(home, dir);
  await assert.rejects(status(), /Unsafe native desktop cache/);
});

test("live isolated X11: one remote process serves timed motion, clicks and binary captures until EOF", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 15_000,
}, async t => {
  const runner = new RemoteProcessRunner();
  const home = await mkdtemp(join(tmpdir(), "computer-worker-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let processes = 0, exits = 0;
  const target = createTarget({ kind: "remote", target: "devbox", platform: "unix", shell: "sh", duplex: true,
    async run(command, options) {
      const helper = !!options.onStdin;
      if (helper) processes++;
      const result = await runner.run({ file: "/bin/sh", args: ["-c", command], env: { ...process.env, HOME: home } }, options);
      if (helper) exits++;
      return result;
    },
  }, true);
  t.after(() => target.close?.());
  const invoke = (args: Args) => perform(target, args, t.signal);
  await invoke({ action: "move", mode: "instant", x: 52, y: 90 });
  const start = performance.now();
  const result = await invoke({ action: "click", x: 53, y: 90, durationMs: 110, moveSteps: 1, holdMs: 100,
    captureAfter: { x: "$cursor.x", y: 90, width: 90, height: 75 }, settleMs: 30 });
  assert.ok(performance.now() - start >= 235);
  assert.equal(result.png?.readUInt32BE(16), 90);
  assert.equal((result.data as any).area.x, 53);
  assert.equal(target.pixelComparison, true);
  const captureAfter = { x: 1, y: 1, width: 128, height: 80 };
  const same = await invoke({ action: "move", mode: "instant", x: 53, y: 90, captureAfter,
    verifyChange: true, diffOnly: true, settleMs: 0, verifyRegions: [captureAfter] });
  assert.equal((same.data as any).regions[0].changedPixels, 0);
  assert.ok((same.data as any).imageOmitted && !same.png);
  const quiet = await invoke({ action: "waitUntil", condition: "stable", captureAfter, stableMs: 50, intervalMs: 60 });
  assert.ok((quiet.data as any).matched && quiet.png);
  assert.equal(PNG.sync.read(quiet.png).width, 128);
  // Observe the actual X pointer during the flight, not only the final reply.
  const flight = invoke({ action: "move", x: 453, y: 90, durationMs: 600, trajectory: "curve" });
  let bent = false;
  for (let i = 0; i < 35 && !bent; i++) {
    await delay(20);
    const position = execFileSync("xdotool", ["getmouselocation", "--shell"], { encoding: "utf8" });
    bent = Number(position.match(/^Y=(\d+)/m)?.[1]) > 100;
  }
  assert.deepEqual(((await flight).data as Desktop).cursor, { x: 453, y: 90 });
  assert.ok(bent, "curve should leave the horizontal chord");
  const strokes = await invoke({ action: "sequence", steps: [
    { action: "drag", x: 60, y: 90, toX: 120, toY: 110, durationMs: 120 },
    { action: "drag", x: 60, y: 120, toX: 140, toY: 130, durationMs: 120 },
  ] });
  assert.equal((strokes.data as any).completed, 2);
  assert.deepEqual((strokes.data as any).cursor, { x: 140, y: 130 });
  const root = execFileSync("xwininfo", ["-root"], { encoding: "utf8" }).match(/Window id: (0x[0-9a-f]+)/i)![1];
  await assert.rejects(target.invoke({ action: "move", x: 60, y: 120, button: "left", count: 1, monitors: desktop.monitors,
    guard: { id: root, title: "stale", x: 0, y: 0, width: 1, height: 1 } }, t.signal), /Window changed/);
  assert.deepEqual(((await invoke({ action: "status" })).data as Desktop).cursor, { x: 140, y: 130 }, "stale pointer plan must not move");
  assert.equal(processes, 1);
  assert.equal(exits, 0);
  await target.close?.();
  assert.equal(exits, 1);
  await assert.rejects(invoke({ action: "status" }), /session closed/);
});

test("host derives permission guidance from capabilities without exposing bridge-only fields", async t => {
  const raw = { ...desktop, platform: "darwin", capture: false, focusAvailable: false, inputMonitoring: false };
  const target = { label: "devbox", remote: true, invoke: async () => Buffer.from(JSON.stringify(raw)) };
  const { data } = await perform(target, { action: "status" }, t.signal);
  assert.deepEqual((data as Desktop).notes, ["Grant Screen Recording permission", "Grant Accessibility permission", "Grant Input Monitoring permission for the Esc indicator"]);
  assert.equal(Object.hasOwn(data, "inputMonitoring"), false);
});

test("native macOS selects the SSH target OS once and never treats uname output as source", async t => {
  const seen: string[] = [];
  const remote = { kind: "remote" as const, target: "devbox", platform: "unix" as const, shell: "sh" as const,
    async run(command: string, opts: Parameters<RemoteProcessRunner["run"]>[1]) {
      seen.push(command);
      const result = command === "uname -s" ? "Darwin" : command === "uname -m" ? seen.length === 2 ? "arm64;exit 0" : "arm64"
        : command === unixCache("darwin", fakeHash, "probe") ? "hit" : "{}";
      opts.onStdout!(Buffer.from(result));
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
  };
  const invoke = (target: ReturnType<typeof createTarget>) => target.invoke({ action: "status" }, t.signal);
  await assert.rejects(invoke(createTarget(remote)), /Unsupported macOS architecture/);
  const target = createTarget(remote, false, { artifacts });
  await invoke(target);
  await invoke(target);
  const once = unixCache("darwin", fakeHash, "once");
  assert.deepEqual(seen, ["uname -s", "uname -m", "uname -s", "uname -m", unixCache("darwin", fakeHash, "probe"), once, once]);
});

test("native macOS cache uses BSD stat, verifies bytes and leaves the PI2 pipe intact", {
  skip: process.platform === "win32",
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "computer mac cache '"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bytes = Buffer.from("#!/bin/sh\nprintf '%s:' \"$1\"\ncat\n");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const command = (action: Parameters<typeof unixCache>[2], input?: Buffer) => {
    let source = unixCache("darwin", hash, action);
    assert.match(source, /stat -f %u:%Lp/);
    assert.match(source, /shasum -a 256/);
    assert.doesNotMatch(source, /sha256sum|stat -c|mv -fT|swift/);
    if (action === "probe") assert.doesNotMatch(source, /mkdir|mktemp|chmod|exec "\$bin"/);
    // Check the macOS commands before adapting them to Linux for execution.
    if (process.platform === "linux") {
      source = source
        .replaceAll("stat -f ", "stat -c ")
        .replaceAll("%Lp", "%a")
        .replaceAll("shasum -a 256", "sha256sum");
    }
    return execFileSync("/bin/sh", ["-c", source], { input, env: { ...process.env, HOME: home }, stdio: "pipe" });
  };
  assert.throws(() => unixCache("darwin", hash + ";", "once"), /digest/);
  assert.equal(command("probe").toString(), "miss");
  assert.deepEqual(await readdir(home), []);
  assert.throws(() => command("install", Buffer.from("incomplete")), /checksum mismatch/);
  command("install", bytes);
  assert.equal(command("probe").toString(), "hit");
  const payload = Buffer.from([0, 10, 13, 255]);
  for (const mode of ["once", "serve", "overlay"] as const) {
    assert.deepEqual(command(mode, payload), Buffer.concat([Buffer.from(mode + ":"), payload]));
  }
  const file = join(home, ".cache/pi-computer", hash, "pi-computer");
  assert.equal((await stat(file)).mode & 0o777, 0o700);
  await writeFile(file, "modified");
  assert.throws(() => command("once"), /helper changed/);
  await rm(file);
  await symlink(home, file);
  assert.throws(() => command("install", bytes), /Unsafe native desktop cache/);
});

test("native macOS rejects stale leases before desktop access in local and SSH worker and HUD processes", {
  skip: process.platform !== "darwin" || process.env.PI_TEST_COMPUTER_MACOS_NATIVE !== "1", timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "computer mac '"));
  const runner = new RemoteProcessRunner();
  t.after(async () => { runner.dispose(); await rm(root, { recursive: true, force: true }); });
  const lease = randomBytes(16).toString("hex");
  const launches: string[] = [];
  let uploads = 0;
  for (const local of [false, true]) for (const duplex of [false, true]) {
    const make = (passive = false) => createTarget(local ? undefined : { kind: "remote", platform: "unix", target: "devbox", shell: "sh", duplex,
      run(command, options) {
        assert.doesNotMatch(command, /swift|python|touch -c/);
        assert.ok(!command.includes(lease));
        if (command.includes("mktemp")) uploads++;
        const mode = command.match(/exec "\$bin" (serve|once|overlay)/)?.[1];
        if (mode) launches.push(mode);
        return runner.run({ file: "/bin/sh", args: ["-c", command], env: { ...process.env, HOME: root } }, options);
      },
    }, duplex, { passive });
    if (!local && !duplex) {
      await assert.rejects(make(true).invoke({ action: "status", lease }, t.signal), /not yet cached/);
      assert.equal(uploads, 0);
    }
    const target = make();
    try {
      // Even if lease validation regresses, the invalid wait must fail the
      // entire plan before input. Never send a standalone real key from CI.
      for (const req of [{ action: "status" }, { action: "focus" },
        { action: "sequence", steps: [{ action: "wait", ms: 5001 }, { action: "key", chord: chord("Cmd+F4") }] }]) {
        await assert.rejects(target.invoke({ ...req, lease }, t.signal), /Computer control stopped/);
      }
      await assert.rejects(target.invoke({ action: "browserFind", port: 9222, tab: "../invalid", control: { role: "button" } }, t.signal), /Unknown tab ID/);
      await assert.rejects(target.invoke({ action: "renew", lease }, t.signal), /Invalid control indicator directory/);
    } finally { await target.close?.(); }
    await assert.rejects(target.invoke({ action: "dismiss", lease }, t.signal), /Invalid control indicator directory/);
  }
  assert.equal(uploads, 1);
  assert.deepEqual(launches, ["once", "once", "once", "once", "overlay", "overlay", "serve", "overlay", "overlay"]);
});

test("live isolated macOS: native HUD preserves focus and pointer, excludes all panels and revokes control", {
  skip: process.platform !== "darwin" || process.env.PI_TEST_COMPUTER_MACOS_LIVE !== "1", timeout: 60_000,
}, async t => {
  const target = createTarget(undefined, true);
  const hud = new Takeover();
  t.after(async () => { await hud.close(); await target.close?.(); });
  const status = async () => (await perform(target, { action: "status" }, t.signal)).data as Desktop;
  const focus = async () => ((await perform(target, { action: "focus" }, t.signal)).data as Focus).focusId;
  const d = await status();
  const m = d.monitors.find(m => m.primary)!;
  const cursor = d.cursor!;
  const crop = async (x: number, y: number) => {
    const shot = await perform(target, { action: "screenshot", x, y, width: 80, height: 80 }, t.signal, undefined, hud);
    const pixels = PNG.sync.read(shot.png!);
    assert.deepEqual([pixels.width, pixels.height], [80, 80]);
    return pixels.data;
  };
  const banner = () => crop(m.x + Math.floor(m.width / 2) - 40, m.y);
  const pointer = () => crop(cursor.x - 40, cursor.y - 40);
  const focused = await focus();
  const top = await banner(), tip = await pointer();
  await hud.show(target, d, t.signal, true);
  await delay(150);
  assert.deepEqual((await status()).cursor, cursor);
  await hud.close();
  await hud.show(target, d, t.signal);
  const lease = hud.lease!;
  await target.invoke({ action: "renew", lease }, t.signal);
  assert.equal(await focus(), focused);
  assert.deepEqual(await banner(), top);
  assert.deepEqual(await pointer(), tip);
  assert.deepEqual((await status()).cursor, cursor);
  await hud.close();
  await assert.rejects(target.invoke({ action: "status", lease }, t.signal), /Computer control stopped/);
  await assert.rejects(stat("/tmp/pi-computer-" + lease), { code: "ENOENT" });
});

function windowsSource(command: string) {
  assert.match(command, /^(pwsh|powershell)\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand [a-zA-Z0-9+/=]+$/);
  assert.ok(command.length < 8192);
  return Buffer.from(command.split(" ").at(-1)!, "base64").toString("utf16le");
}

test("native Windows SSH bootstrap is passive until explicit use and never interpolates a reported architecture", async t => {
  const hash = "a".repeat(64);
  const probe = windowsSource(windowsCache("pwsh", hash, "probe"));
  assert.doesNotMatch(probe, /CreateDirectory|CreateNew|ProcessStartInfo/);
  assert.match(probe, /GetAccessRules/);
  assert.match(probe, /ComputeHash/);
  assert.throws(() => windowsCache("pwsh", hash + ";", "once"), /digest/);
  let calls = 0;
  const target = createTarget({ kind: "remote", target: "devbox", platform: "windows", shell: "pwsh",
    async run(command, opts) {
      assert.equal(command, windowsArchitecture("pwsh"));
      calls++;
      opts.onStdout!(Buffer.from("AMD64;not-an-architecture"));
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
    },
  }, true, { passive: true });
  await assert.rejects(target.invoke({ action: "status" }, t.signal), /Unsupported Windows architecture/);
  assert.equal(calls, 1);
});

test("native Windows SSH routes controls through the worker, keeps HUD separate and never replays failed input", {
  skip: !existsSync(new URL("../extensions/computer-use/native/bin/win32-x64/pi-computer.exe", import.meta.url)),
}, async t => {
  const exe = await readFile(new URL("../extensions/computer-use/native/bin/win32-x64/pi-computer.exe", import.meta.url));
  const hash = createHash("sha256").update(exe).digest("hex");
  for (const duplex of [false, true]) {
    const shell = duplex ? "pwsh" : "powershell";
    const seen: string[] = [];
    const lease = randomBytes(16).toString("hex");
    let uploaded = false;
    const make = (passive = false) => createTarget({ kind: "remote", target: "devbox", platform: "windows", shell, duplex,
      async run(command, opts) {
        const source = windowsSource(command);
        assert.ok(!source.includes(lease));
        const ok = { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        const write = (s: string) => opts.onStdout!(Buffer.from(s));
        if (command === windowsArchitecture(shell)) write("AMD64");
        else if (command === windowsCache(shell, hash, "probe")) write(uploaded ? "hit" : "miss");
        else if (command === windowsCache(shell, hash, "install")) {
          assert.ok(!passive && !uploaded);
          assert.deepEqual(opts.input, exe);
          uploaded = true;
        } else {
          assert.doesNotMatch(source, /ScriptBlock/, "no PowerShell desktop helper in Rust mode");
          const mode = opts.onStdin ? "serve" : source.includes("'overlay'") ? "overlay" : "once";
          assert.equal(command, windowsCache(shell, hash, mode));
          assert.ok(uploaded);
          const request = (data: Buffer) => {
            const { id, op, req } = mode === "serve" ? wire(data) : { id: "0", op: "call", req: JSON.parse(Buffer.from(data.toString(), "base64").toString()) };
            if (op === "cancel") { seen.push("cancel"); opts.onStdout!(frame(id)); return; }
            seen.push(op === "listen" ? "listen:" + req.action : mode + ":" + req.action);
            if (req.action === "tabs" || req.action === "browserFind") {
              assert.equal(req.windowsSessionId, undefined);
              assert.equal(req.port, 9222);
              if (req.action === "browserFind") assert.equal(req.tab, "fixture");
            } else if (req.action !== "status") {
              assert.equal(req.windowsSessionId, 7);
              assert.equal(req.lease, lease);
            }
            assert.equal(req.eventWait, undefined);
            if (op === "listen") {
              assert.equal(req.watchWindow, "123");
              assert.equal(req.control, undefined);
              opts.onStdout!(frame(id, Buffer.from("uia"), "ready"));
              return;
            }
            if (["uia", "inspect"].includes(req.action)) assert.deepEqual(req.guard, desktop.windows![0]);
            if (req.action === "inspect" && req.control) assert.equal(req.control.name, "Fixture");
            if (req.action === "uia") assert.equal(req.operation, "toggle");
            const result = req.action === "click" ? "!Input failed" : req.action === "uia" ? "!UIA element changed" :
              JSON.stringify(req.action === "inspect" ? { elements: [], truncated: false } : { ...desktop, windowsSessionId: 7 });
            if (mode === "serve") write(frame(id, Buffer.from(result)).toString());
            else if (result.startsWith("!")) { opts.onStderr!(Buffer.from(result.slice(1))); ok.exitCode = 1; }
            else write(result);
          };
          if (opts.onStdin) {
            const end = Promise.withResolvers<void>();
            opts.onStdin(chunk => chunk ? request(chunk) : end.resolve());
            write("PI2 0 result 19\nregion-v1 pixels-v1");
            await end.promise;
          } else request(opts.input!);
        }
        return ok;
      },
    }, true, { passive });
    await assert.rejects(make(true).invoke({ action: "status" }, t.signal), /not yet cached/);
    assert.equal(uploaded, false);
    const target = make();
    t.after(() => target.close?.());
    await perform(target, { action: "status" }, t.signal);
    assert.equal(target.inlineRegion, duplex);
    assert.equal(target.pixelComparison, duplex);
    await target.invoke({ action: "tabs", port: 9222 }, t.signal);
    await target.invoke({ action: "browserFind", port: 9222, tab: "fixture", control: { role: "button" } }, t.signal);
    for (const action of ["overlay", "renew"]) await target.invoke({ action, lease }, t.signal);
    const guard = desktop.windows![0];
    await target.invoke({ action: "inspect", guard, lease }, t.signal);
    const wait = await perform(target, { action: "waitUntil", window: guard.id, condition: "controlGone",
      control: { name: "Fixture" }, timeoutMs: 500 }, t.signal, undefined, { lease });
    assert.equal((wait.data as any).source, duplex ? "uia" : "sample");
    await assert.rejects(target.invoke({ action: "uia", lease, guard, element: "uia:0123456789abcdef01234567",
      operation: "toggle" }, t.signal), /UIA element changed/);
    await target.invoke({ action: "sequence", steps: [{ action: "wait", ms: 10 }], lease }, t.signal);
    await assert.rejects(target.invoke({ action: "click", lease }, t.signal), /Input failed/);
    await target.close?.();
    await target.invoke({ action: "dismiss", lease }, t.signal);
    const mode = duplex ? "serve" : "once";
    assert.deepEqual(seen, [mode + ":status", mode + ":tabs", mode + ":browserFind", "overlay:overlay", "overlay:renew", mode + ":inspect",
      ...(duplex ? ["listen:inspect"] : []), mode + ":windows", mode + ":inspect", ...(duplex ? ["cancel"] : []),
      mode + ":uia", mode + ":sequence", mode + ":click", "overlay:dismiss"]);
  }
});

test("native Windows cache commands parse as PowerShell", {
  skip: process.platform !== "win32" && !process.env.PI_TEST_PWSH,
}, () => {
  const commands = [windowsArchitecture("powershell"), ...(["probe", "install", "serve", "once", "overlay"] as const)
    .map(mode => windowsCache("powershell", "a".repeat(64), mode))];
  const code = commands.map(c => `[void][ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(windowsSource(c)).toString("base64")}')))`);
  execFileSync(process.env.PI_TEST_PWSH || "powershell.exe", ["-NoLogo", "-NonInteractive", "-NoProfile", "-Command",
    "$ErrorActionPreference='Stop'; & ([ScriptBlock]::Create([Console]::In.ReadToEnd()))"], { input: code.join("\n") });
});

test("native Windows rejects a different session over local and bootstrapped Windows pipes before touching a desktop", {
  skip: process.platform !== "win32" || process.env.PI_TEST_COMPUTER_WIN32_NATIVE !== "1", timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(process.env.LOCALAPPDATA || tmpdir(), "computer windows '"));
  const runner = new RemoteProcessRunner();
  t.after(async () => { runner.dispose(); await rm(root, { recursive: true, force: true }); });
  for (const local of [true, false]) for (const duplex of [false, true]) {
    const target = createTarget(local ? undefined : { kind: "remote", platform: "windows", target: "devbox", shell: "powershell", duplex,
      run(command, options) {
        // Isolate cache files without replacing any ACL or digest checks.
        const script = windowsSource(command).replace("[Environment]::GetFolderPath('LocalApplicationData')", "$env:PI_CACHE_FIXTURE");
        // The Actions runner launches Node from pwsh. Let Windows PowerShell
        // resolve its own inbox Security module instead of importing PS7's.
        const env = { ...process.env, PI_CACHE_FIXTURE: root } as NodeJS.ProcessEnv;
        for (const key of Object.keys(env)) if (key.toLowerCase() === "psmodulepath") delete env[key];
        return runner.run({ file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64")], env }, options);
      },
    }, duplex);
    try {
      target.bindWindowsSession!(0xfffffffe);
      await assert.rejects(target.invoke({ action: "status" }, t.signal), /Windows desktop unavailable/);
      assert.equal(target.inlineRegion, duplex);
      if (duplex) {
        // A native helper must parse these requests and enforce session binding
        // before querying UIA or dispatching even a single sequence step.
        const guard = desktop.windows![0];
        await assert.rejects(target.listen!({ action: "inspect", watchWindow: guard.id }, t.signal, () => {}), /Windows desktop unavailable/);
        for (const request of [{ action: "inspect", guard },
          { action: "uia", guard, element: "uia:0123456789abcdef01234567", operation: "invoke" },
          { action: "sequence", steps: [{ action: "wait", ms: 10 }] }]) {
          await assert.rejects(target.invoke(request, t.signal), /Windows desktop unavailable/);
        }
      }
    } finally { await target.close?.(); }
  }
});

// Synthetic samples matching the reported lengths, including a request split
// just after a newline. The 1,642-unit document is not a single type action.
function windowsTypingSamples() {
  const mixed = "中文，English１２。".repeat(5);
  const sample = "长文本输入测试 ABC abc " + mixed;
  const lines = Array.from({ length: 12 }, (_, i) => `${i + 10}${"Xy1".repeat(23)}${mixed}`);
  lines[11] = lines[11].slice(1);
  const first = lines.slice(0, 6).join("\n") + "\n";
  const second = lines.slice(6).join("\n");
  assert.equal(sample.length, 81);
  assert.equal((first + second).length, 1642);
  assert.equal((first + second).match(/。/g)?.length, 60);
  return ["电脑操作测试 OK 123", "Aa1!?_".repeat(95).slice(0, 566), sample, first, second, "😀，结束。"];
}

test("native Windows type preserves mixed text across the PI2 boundary without replay or truncation", async t => {
  const sent: string[] = [];
  const focused = { focusId: "entry", window: desktop.windows![0], element: { password: false } };
  const target = createTarget({ kind: "remote", target: "devbox", platform: "windows", shell: "pwsh",
    async run(command, opts) {
      if (probe(command, opts)) return ok;
      assert.equal(command, windowsCache("pwsh", fakeHash, "once"));
      const req = JSON.parse(Buffer.from(opts.input!.toString(), "base64").toString());
      if (req.action === "focus") opts.onStdout!(Buffer.from(JSON.stringify({ ...desktop, focused, windowsSessionId: 7 })));
      else {
        assert.equal(req.action, "type");
        assert.equal(req.focusId, focused.focusId);
        assert.equal(req.windowsSessionId, 7);
        sent.push(req.text);
        if (req.text === "uncertain") {
          opts.onStderr!(Buffer.from("Insertion uncertain. Observe before retrying."));
          return { ...ok, exitCode: 1 };
        }
        const typeMethod = req.typeDelayMs ? "sendInput" : "replaceSelection";
        opts.onStdout!(Buffer.from(JSON.stringify({ sent: true, typeMethod, text: req.text })));
      }
      return ok;
    },
  }, false, { artifacts });
  const samples = windowsTypingSamples();
  for (const text of samples) {
    const result = await perform(target, { action: "type", focusId: focused.focusId, text: text.replaceAll("\n", "\r\n") }, t.signal);
    assert.equal((result.data as any).typeMethod, "replaceSelection");
    assert.ok(!JSON.stringify(result.data).includes(text));
  }
  const paced = await perform(target, { action: "type", text: "paced", typeDelayMs: 25 }, t.signal);
  assert.equal((paced.data as any).typeMethod, "sendInput");
  const long = samples[3] + samples[4];
  const result = await perform(target, { action: "type", text: long }, t.signal);
  assert.equal((result.data as any).parts, 2);
  assert.equal(sent.slice(-2).join(""), long);
  assert.ok(sent.slice(-2).every(part => part.length <= 1024 && !/[\uD800-\uDFFF]/u.test(part)));
  await assert.rejects(perform(target, { action: "type", text: "x".repeat(16385) }, t.signal), /16384/);
  await assert.rejects(perform(target, { action: "type", text: "uncertain" }, t.signal), /Insertion uncertain/);
  assert.deepEqual(sent, [...samples, "paced", long.slice(0, 1024), long.slice(1024), "uncertain"]);
});

for (const control of ["RichTextBox", "TextBox"]) test(`live isolated Windows: type reaches a dedicated ${control} intact, including mixed punctuation and newlines`, {
  skip: process.platform !== "win32" || process.env.PI_TEST_COMPUTER_WIN32_TYPING !== "1", timeout: 90_000,
}, async t => {
  // Explicit opt-in only. The fixture reports a match index after a quiet
  // interval, never the editor text. Only observe while waiting for a match.
  const title = "Pi typing fixture " + randomBytes(12).toString("hex");
  const samples = [...windowsTypingSamples(), "编辑 😀".repeat(400), "ok"];
  const hashes = samples.map((_, i) => createHash("sha256").update("[" + samples.slice(0, i + 1).join("") + "]").digest("hex").toUpperCase());
  const fixture = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$form = [Windows.Forms.Form]::new()
$box = [Windows.Forms.${control}]::new()
$box.Dock = 'Fill'
$box.Multiline = $true
$box.Text = '[replace]'
$form.Controls.Add($box)
$box.TabIndex = 0; $box.AcceptsTab = $false
$second = [Windows.Forms.TextBox]::new(); $second.Dock = 'Bottom'; $second.TabIndex = 1
$second.Add_TextChanged({ $form.Text = '${title} ' + $(if ($second.Text -ceq 'ok') { 'second' } else { 'unexpected' }) })
# Change the marker during the next receiver check, then rename the frame.
# Neither title update replaces the HWND or the selected edit control.
$dirty = [Windows.Forms.Timer]::new()
$dirty.Interval = 20
$dirty.Add_Tick({ $dirty.Stop(); $form.Text = '* ${title} second' })
$second.Add_KeyDown({
  if ($_.KeyCode -eq 'Escape') { $form.Text = '${title} escape received'; $_.SuppressKeyPress = $true }
  if ($_.KeyCode -eq 'F6') { $dirty.Start() }
  if ($_.KeyCode -eq 'F7') { $form.Text = '${title} another document' }
})
$form.Controls.Add($second)
$hash = [Security.Cryptography.SHA256]::Create()
$expected = @('${hashes.join("','")}')
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 300
$timer.Add_Tick({
  $timer.Stop()
  $text = $box.Text -replace '\\r\\n?', [string][char]10
  $digest = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-','')
  $form.Text = '${title} match ' + [Array]::IndexOf($expected, $digest)
})
$box.Add_TextChanged({ $timer.Stop(); $timer.Start() })
$form.Add_Shown({ if ($box.Focus()) { $box.Select(1, 7); $form.Text = '${title} ready' } })
[void]$form.ShowDialog()`;
  const app = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand",
    Buffer.from(fixture, "utf16le").toString("base64")], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  const target = createTarget(undefined, true);
  const hud = new Takeover();
  t.after(async () => {
    if (app.exitCode === null && app.signalCode === null) app.kill();
    await hud.close();
    await target.close?.();
  });
  const run = async (args: Args) => (await perform(target, args, t.signal, undefined, hud)).data as any;
  const status = await run({ action: "status" });
  const opened = await run({ action: "waitUntil", condition: "window", title: title + " ready", timeoutMs: 12000 });
  assert.ok(opened.matched && opened.window.title === title + " ready");
  const window = opened.window.id;
  await hud.show(target, status, t.signal);
  const focus = await run({ action: "focus", window });
  assert.equal(focus.window.id, window);
  assert.equal(focus.element?.password, false);
  assert.match(focus.imeMode, /^(native|alphanumeric|closed|unknown)$/);
  for (const [index, text] of samples.entries()) {
    const paced = index === samples.length - 1;
    const verifyText = text.length > 1024;
    const typed = await run({ action: "type", text, window, focusId: focus.focusId, verifyText, typeDelayMs: paced ? 25 : undefined });
    if (verifyText) assert.equal(typed.verified, true);
    assert.equal(typed.typeMethod, paced ? "sendInput" : "replaceSelection");
    const expected = `${title} match ${index}`;
    const result = await run({ action: "waitUntil", condition: "window", title: expected, timeoutMs: 4000 });
    assert.ok(result.matched && result.window.id === window && result.window.title === expected, `Unexpected ${control} contents after sample ${index}`);
  }
  const tabbed = await run({ action: "key", window, key: "Tab" });
  assert.equal(tabbed.focusWindow, window);
  assert.equal(tabbed.inputFocusId, focus.focusId);
  assert.ok(tabbed.focusId && tabbed.focusId !== focus.focusId);
  await assert.rejects(run({ action: "type", window, text: "wrong", focusId: focus.focusId }), /Focus changed/);
  const back = await run({ action: "key", window, key: "Shift+Tab", focusId: tabbed.focusId });
  assert.equal(back.focusId, focus.focusId);
  const switched = await run({ action: "sequence", window, steps: [{ action: "key", key: "Tab" }, { action: "type", text: "ok" }] });
  assert.equal(switched.focusId, tabbed.focusId);
  assert.equal(switched.focusWindow, window);
  const result = await run({ action: "waitUntil", condition: "window", title: title + " second", timeoutMs: 4000 });
  assert.ok(result.matched && result.window.id === window);
  const marked = await run({ action: "sequence", window, steps: [
    { action: "key", key: "F6" }, { action: "key", key: "Home", focusId: tabbed.focusId },
  ] });
  assert.equal(marked.completed, 2);
  const dirty = await run({ action: "waitUntil", condition: "window", title: "* " + title + " second", timeoutMs: 2000 });
  assert.ok(dirty.matched && dirty.window.id === window);
  const renamed = await run({ action: "sequence", window, steps: [
    { action: "key", key: "F7" }, { action: "wait", ms: 150 }, { action: "key", key: "End", focusId: tabbed.focusId },
  ] });
  assert.equal(renamed.completed, 3);
  assert.equal(renamed.focusWindow, window);
  assert.match(renamed.imeMode, /^(native|alphanumeric|closed|unknown)$/);
  assert.equal((await run({ action: "focus", window })).window.title, title + " another document");
  const lease = hud.lease;
  await run({ action: "key", window, focusId: tabbed.focusId, key: "Escape" });
  const escaped = await run({ action: "waitUntil", condition: "window", title: title + " escape received", timeoutMs: 2000 });
  assert.ok(escaped.matched && escaped.window.id === window);
  assert.ok(lease && hud.lease === lease);
  await target.invoke({ action: "renew", lease }, t.signal);
});

for (const control of ["TextBox", "RichTextBox"]) test(`live isolated Windows: temporary paste replaces a ${control} selection and restores the clipboard`, {
  skip: process.platform !== "win32" || process.env.PI_TEST_COMPUTER_WIN32_PASTE !== "1", timeout: 45_000,
}, async t => {
  const target = createTarget(undefined, true);
  const hud = new Takeover();
  t.after(async () => { await hud.close(); await target.close?.(); });
  const run = async (args: Args) => (await perform(target, args, t.signal, undefined, hud)).data as any;
  const status = await run({ action: "status" });
  const empty = async () => (await run({ action: "clipboard", operation: "status" })).empty;
  assert.equal(await empty(), true, "Use a disposable VM with an empty clipboard and no clipboard sharing");
  const title = "Pi paste fixture " + randomBytes(12).toString("hex");
  const fixture = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$form = [Windows.Forms.Form]::new()
$box = [Windows.Forms.${control}]::new()
$box.Dock = 'Fill'
$box.Multiline = $true
$box.Text = '[replace]'
$form.Controls.Add($box)
$box.Add_TextChanged({
  $form.Text = '${title} ' + $(if ($box.Text -ceq '[first]') { 'first' } elseif ($box.Text -ceq '[first粘贴]') { 'second' } else { 'unexpected' })
})
$form.Add_Shown({ if ($box.Focus()) { $box.Select(1, 7); $form.Text = '${title} ready' } })
[void]$form.ShowDialog()`;
  const app = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand",
    Buffer.from(fixture, "utf16le").toString("base64")], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  t.after(() => { if (app.exitCode === null && app.signalCode === null) app.kill(); });
  const observe = async (state: string) => {
    const expected = `${title} ${state}`;
    const result = await run({ action: "waitUntil", condition: "window", title: expected, timeoutMs: 10000 });
    assert.ok(result.matched && result.window.title === expected);
    return result.window.id;
  };
  const window = await observe("ready");
  await hud.show(target, status, t.signal);
  assert.equal((await run({ action: "focus", window })).element?.password, false);
  const active = await run({ action: "window", window, operation: "activate" });
  assert.equal(active.foreground, true);
  assert.equal(active.sent, false);
  const original = "fixture-" + randomBytes(12).toString("hex");
  assert.equal(await empty(), true);
  await run({ action: "clipboard", operation: "write", text: original });
  const sent = await run({ action: "sequence", window, steps: [{ action: "type", method: "paste", text: "first" }] });
  assert.equal(sent.completed, 1);
  assert.equal(await observe("first"), window);
  assert.ok((await run({ action: "clipboard", operation: "read" })).text === original, "Initial clipboard not restored");
  await run({ action: "clipboard", operation: "clear" });
  const second = await run({ action: "type", window, method: "paste", text: "粘贴" });
  assert.equal(second.typeMethod, "paste");
  assert.equal(await observe("second"), window);
  assert.equal(await empty(), true);
});

test("live isolated Windows: native preview, lease revocation, screenshot exclusion, events and inline crop", {
  skip: process.platform !== "win32" || process.env.PI_TEST_COMPUTER_WIN32_LIVE !== "1", timeout: 45_000,
}, async t => {
  // Opt-in only. The fixture must have a stationary cursor and static pixels
  // under the banner. No clicks, keys or application input are needed.
  const target = createTarget(undefined, true);
  const hud = new Takeover();
  t.after(async () => { await hud.close(); await target.close?.(); });
  const d = (await perform(target, { action: "status" }, t.signal)).data as Desktop;
  assert.ok(d.windowsSessionId && d.nativeEvents && target.inlineRegion);
  const m = d.monitors.find(m => m.primary)!;
  const area = { x: m.x + Math.floor(m.width / 2) - 36, y: m.y, width: 72, height: 135 };
  const capture = async () => (await perform(target, { action: "screenshot", ...area }, t.signal, undefined, hud)).png!;
  const before = await capture();
  await hud.show(target, d, t.signal, true);
  await hud.close();
  await hud.show(target, d, t.signal);
  const lease = hud.lease!;
  await target.invoke({ action: "renew", lease }, t.signal);
  assert.deepEqual(await capture(), before);
  const result = await perform(target, { action: "sequence", steps: [{ action: "wait", ms: 20 }], captureAfter: area }, t.signal, undefined, hud);
  assert.deepEqual(result.png, before);
  const gone = await perform(target, { action: "waitUntil", condition: "windowGone", title: "Pi nonexistent fixture", timeoutMs: 500 }, t.signal, undefined, hud);
  assert.equal((gone.data as { matched: boolean }).matched, true);
  await hud.close();
  await assert.rejects(target.invoke({ action: "status", lease }, t.signal), /control stopped/);
  assert.deepEqual((await perform(target, { action: "status" }, t.signal)).data.cursor, d.cursor);
});

test("live isolated Windows: native UIA guards a WPF fixture, watches transitions and captures without mouse input", {
  skip: process.platform !== "win32" || process.env.PI_TEST_COMPUTER_WIN32_LIVE !== "1", timeout: 60_000,
}, async t => {
  // No keyboard, click, foreground switch or arbitrary application target. The
  // window advertises its unique title only once the fixture has rendered.
  const title = "Pi UIA fixture " + randomBytes(12).toString("hex");
  const fixture = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
$form = [Windows.Markup.XamlReader]::Parse(@'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
    WindowStartupLocation="CenterScreen" Width="400" Height="380">
  <StackPanel Margin="20">
    <CheckBox AutomationProperties.AutomationId="preview" Content="Preview" />
    <PasswordBox AutomationProperties.Name="OmittedLabel" AutomationProperties.AutomationId="OmittedId" />
    <ListBox Height="80"><ListBoxItem AutomationProperties.AutomationId="choice" Content="Choice" /></ListBox>
    <Button Name="Reveal" AutomationProperties.AutomationId="reveal" Content="Reveal" />
    <Button Content="Duplicate" /><Button Content="Duplicate" />
    <Button Name="Ready" AutomationProperties.AutomationId="ready" Content="Ready" Visibility="Collapsed" />
    <Button Name="Populate" AutomationProperties.AutomationId="populate" Content="Populate" />
    <WrapPanel Name="Items" />
  </StackPanel>
</Window>
'@)
$timer = [Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromMilliseconds(350)
$timer.Add_Tick({ $timer.Stop(); $form.FindName('Ready').Visibility = 'Visible' })
$form.FindName('Reveal').Add_Click({ $timer.Start() })
$form.FindName('Ready').Add_Click({ $form.FindName('Ready').Visibility = 'Collapsed' })
$form.FindName('Populate').Add_Click({
  $items = $form.FindName('Items')
  foreach ($i in 1..215) {
    $cell = [Windows.Controls.TextBlock]::new()
    $cell.Width = 8; $cell.Height = 8; $cell.Text = '.'
    [Windows.Automation.AutomationProperties]::SetAutomationId($cell,"cell$i")
    [void]$items.Children.Add($cell)
  }
})
$form.Add_ContentRendered({ $form.Title = '${title}' })
[void]$form.ShowDialog()`;
  const app = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand",
    Buffer.from(fixture, "utf16le").toString("base64")], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  const target = createTarget(undefined, true);
  const hud = new Takeover();
  t.after(async () => {
    if (app.exitCode === null && app.signalCode === null) app.kill();
    await hud.close();
    await target.close?.();
  });
  const d = (await perform(target, { action: "status" }, t.signal)).data as Desktop;
  assert.ok(d.uiaActions && target.inlineRegion);
  const opened = (await perform(target, { action: "waitUntil", condition: "window", title, timeoutMs: 12000 }, t.signal)).data as any;
  assert.ok(opened.matched && opened.window.title === title);
  const window = opened.window.id as string;
  await hud.show(target, d, t.signal);
  const run = async (args: Args) => (await perform(target, { ...args, window }, t.signal, undefined, hud)).data as any;
  const inspect = async () => {
    const tree = await run({ action: "inspect" });
    assert.equal(tree.truncated, false);
    assert.doesNotMatch(JSON.stringify(tree), /OmittedLabel|OmittedId/);
    return (id: string) => tree.elements.find((item: any) => item.automationId === id);
  };
  const box = (await inspect())("preview");
  assert.equal(box.toggle, "Off");
  assert.ok(box.operations.includes("toggle"));
  const shot = await run({ action: "screenshot", element: box.element, x: "$element.x", y: "$element.y",
    width: "$element.width", height: "$element.height" });
  assert.deepEqual(shot.area, box.bounds);
  const toggle = { action: "uia", window, operation: "toggle", element: box.element } as const;
  const state = (value: "On" | "Off") => ({ event: "controlState", control: { automationId: "preview", toggle: value } } as const);
  await assert.rejects(run({ action: "watch", ...state("Off") }), /already met before input/);
  await assert.rejects(run({ action: "watch", event: "controlAppeared", control: { name: "Duplicate" } }), /Ambiguous/);
  assert.equal((await inspect())("preview").toggle, "Off");
  const watch = (spec: Omit<Args, "action">) => arm(target, { window, ...spec }, t.signal, hud.lease);
  const watching = await watch(state("On"));
  const changed = await perform(target, { ...toggle, captureAfter: box.bounds }, t.signal, undefined, hud);
  assert.ok(changed.png && (await watching.result).matched);
  assert.equal((await watching.result).control.toggle, "On");
  await assert.rejects(run(toggle), /Stale|changed/);
  const controls = await inspect();
  assert.equal(controls("preview").toggle, "On");
  const selected = await watch({ event: "controlState", control: { automationId: "choice", selected: true } });
  await run({ action: "uia", operation: "select", element: controls("choice").element });
  assert.ok((await selected.result).matched && (await selected.result).control.selected);
  const control = { automationId: "ready" };
  const missing = await run({ action: "waitUntil", condition: "controlAppeared", control, timeoutMs: 100 });
  assert.ok(missing.timedOut && !missing.matched && missing.control === null);
  const reveal = await watch({ event: "controlAppeared", control });
  await run({ action: "uia", operation: "invoke", element: (await inspect())("reveal").element });
  const appeared = await reveal.result;
  assert.ok(appeared.matched && appeared.source === "uia");
  assert.ok(appeared.signals > 0, "delayed WPF notification should wake UIA");
  const hide = await watch({ event: "controlGone", control });
  await run({ action: "uia", operation: "invoke", element: (await inspect())("ready").element });
  const gone = await hide.result;
  assert.ok(gone.matched && gone.control === null);
  await run({ action: "uia", operation: "invoke", element: (await inspect())("populate").element });
  const last = { automationId: "cell215", role: "Text" };
  const appearedLast = await run({ action: "waitUntil", condition: "controlAppeared", control: last });
  assert.ok(appearedLast.matched);
  assert.equal((await run({ action: "inspect" })).scanIncomplete, true);
  assert.deepEqual((await run({ action: "find", control: last })).elements, [appearedLast.control]);
  assert.ok((await run({ action: "waitUntil", condition: "controlState", control: { ...state("On").control, role: "CheckBox" } })).matched);
  assert.deepEqual((await perform(target, { action: "status" }, t.signal)).data.cursor, d.cursor);
});

test("live isolated Windows: untitled WPF command panel belongs to the frame, not other windows", {
  skip: process.platform !== "win32" || process.env.PI_TEST_COMPUTER_WIN32_LIVE !== "1", timeout: 35_000,
}, async t => {
  // Reproduce a modeless command bar with a windowless UIA Edit inside an
  // owned HWND. Do not inject mouse or keyboard events on the test desktop.
  const title = "Pi panel fixture " + randomBytes(12).toString("hex");
  const fixture = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
$app = [Windows.Application]::new()
$other = [Windows.Window]::new(); $other.Title = 'Sibling ${title}'; $other.ShowActivated = $false
$other.Width = 160; $other.Height = 110; $other.Show()
$frame = [Windows.Window]::new(); $frame.Width = 440; $frame.Height = 280
$frame.WindowStartupLocation = 'CenterScreen'
$box = [Windows.Controls.CheckBox]::new(); $box.Content = 'Behind'
$box.VerticalAlignment = 'Center'; $box.HorizontalAlignment = 'Center'; $frame.Content = $box
$panel = [Windows.Window]::new(); $panel.WindowStyle = 'None'; $panel.ShowInTaskbar = $false
$panel.Width = 300; $panel.Height = 60; $panel.WindowStartupLocation = 'CenterOwner'
$entry = [Windows.Controls.TextBox]::new(); $panel.Content = $entry
$panel.Add_ContentRendered({ [void]$panel.Activate(); [void]$entry.Focus(); $frame.Title = 'Frame ${title}' })
$frame.Add_ContentRendered({ $panel.Owner = $frame; $panel.Show() })
[void]$app.Run($frame)`;
  const app = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand",
    Buffer.from(fixture, "utf16le").toString("base64")], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  const target = createTarget(undefined, true);
  t.after(async () => { app.kill(); await target.close?.(); });
  const run = async (args: Args) => (await perform(target, args, t.signal)).data as any;
  await run({ action: "status" });
  const opened = await run({ action: "waitUntil", condition: "window", title: "Frame " + title, timeoutMs: 12000 });
  assert.equal(opened.window?.title, "Frame " + title);
  const d = await run({ action: "windows" }) as Desktop;
  const frame = d.windows!.find(w => w.id === opened.window.id)!;
  const sibling = d.windows!.find(w => w.title === "Sibling " + title)!;
  assert.equal(sibling.pid, frame.pid);
  await assert.rejects(target.invoke({ action: "prepareKeyboard", guard: sibling, autoActivate: false }, t.signal), /activation is disabled/);
  const f = await run({ action: "focus", window: frame.id });
  assert.equal(f.window.owner, frame.id);
  assert.equal(f.window.pid, frame.pid);
  assert.equal(f.window.title, "");
  assert.equal(f.element.role, "ControlType.Edit");
  assert.equal(f.element.password, false);
  assert.ok(d.windows!.some(w => w.id === f.window.id && w.owner === frame.id));
  for (const guard of [frame, f.window]) {
    const prepared = JSON.parse((await target.invoke({ action: "prepareKeyboard", guard, autoActivate: false }, t.signal)).toString());
    assert.equal(prepared.focused.focusId, f.focusId);
  }
  const found = await run({ action: "find", window: frame.id, control: { name: "Behind", role: "CheckBox" } });
  const watch = await arm(target, { window: frame.id, event: "controlState", control: { name: "Behind", toggle: "On" } }, t.signal);
  await run({ action: "control", window: frame.id, operation: "toggle", element: found.elements[0].element });
  assert.equal((await watch.result).matched, true);
  assert.deepEqual((await run({ action: "status" })).cursor, d.cursor);
});

test("live isolated Windows: default full-screen PNG preserves the pixels under the pointer and the banner", {
  skip: process.platform !== "win32" || process.env.PI_TEST_COMPUTER_WIN32_LIVE !== "1", timeout: 45_000,
}, async t => {
  const target = createTarget(undefined, true);
  const hud = new Takeover();
  t.after(async () => { await hud.close(); await target.close?.(); });
  const d = (await perform(target, { action: "status" }, t.signal)).data as Desktop;
  const m = d.monitors.find(m => m.primary)!;
  const cursor = d.cursor!;
  const pointer = { x: cursor.x - 64, y: cursor.y - 64, width: 128, height: 128 };
  const banner = { x: m.x + Math.floor(m.width / 2) - 50, y: m.y, width: 100, height: 110 };
  assert.ok(pointer.x >= m.x && pointer.y >= m.y && pointer.x + 128 <= m.x + m.width && pointer.y + 128 <= m.y + m.height,
    "Place the test pointer on the primary monitor at least 64 pixels from any edge");
  const shot = async (args: Args) => {
    const { data, png } = await perform(target, args, t.signal, undefined, hud);
    assert.deepEqual((data as Desktop).cursor, cursor);
    const image = PNG.sync.read(png!);
    const { area } = data as { area: typeof pointer };
    return [pointer, banner].map(rect => {
      const pixels = new PNG({ width: rect.width, height: rect.height });
      PNG.bitblt(image, pixels, rect.x - area.x, rect.y - area.y, rect.width, rect.height, 0, 0);
      assert.ok(pixels.data.every((byte, i) => i % 4 !== 3 || byte === 255), "screen pixels must be opaque");
      return pixels.data;
    });
  };
  const before = await shot({ action: "screenshot" });
  await hud.show(target, d, t.signal);
  for (const args of [{ action: "screenshot" }, { action: "screenshot", scope: "all" },
    { action: "sequence", steps: [{ action: "wait", ms: 20 }], captureAfter: true }] as Args[]) {
    const actual = await shot(args);
    assert.ok(actual[0].equals(before[0]), "the cursor or its halo leaked into the full-screen PNG");
    assert.ok(actual[1].equals(before[1]), "the banner leaked into the full-screen PNG");
  }
});

test("manual sessions follow the shared cursor, end with the agent and respect Esc in the next session", async t => {
  const h = harness();
  t.after(h.shutdown);
  const requests: any[] = [];
  const active = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => active);
  const actions = () => requests.map(r => r.action);
  await h.command("view");
  await h.run({ action: "windows" });
  const observed = JSON.parse((await h.run({ action: "screenshot" })).content[0].text);
  assert.deepEqual(observed.systemCursor, desktop.cursor);
  assert.deepEqual(actions().slice(0, 3), ["status", "overlay", "windows"]);
  await h.command("control");
  const overlay = requests.at(-1);
  assert.equal(overlay.action, "overlay");
  assert.deepEqual(overlay.start, observed.cursor);
  await assert.rejects(h.command("preview"), /already active/);
  const move = { action: "move", x: -500, y: -200 } as const;
  await h.run(move);
  assert.deepEqual(requests.at(-1).motion, schedule(travel(overlay.start, move)));
  active.moveMouse(123, 80);
  const shot = JSON.parse((await h.run({ action: "screenshot" })).content[0].text);
  assert.deepEqual(shot.cursor, { x: 123, y: 80 });
  assert.deepEqual(shot.systemCursor, shot.cursor);
  assert.equal(requests.at(-1).lease, overlay.lease);
  await h.end();
  assert.equal(actions().at(-1), "closed");
  const click = { action: "click", x: "$cursor.x + 650", y: 240 } as const;
  await h.run(click);
  const command = requests.at(-1);
  assert.equal(command.x, 773);
  assert.deepEqual(command.motion, schedule(travel(shot.cursor, { x: 773, y: 240 }, "quick")));
  const next = requests.filter(r => r.action === "overlay").at(-1);
  assert.notEqual(next.lease, overlay.lease);
  assert.equal(command.lease, next.lease);
  const queued = h.run(move);
  next.escape();
  await assert.rejects(queued, /Computer stopped: Esc/);
  assert.equal((await h.run({ action: "status" })).details.stopReason, "Esc");
  await h.end();
  await h.run({ action: "stop" });
  await assert.rejects(h.run({ action: "start" }), /stopped/);
  await assert.rejects(h.run(move), /stopped/);
  await h.command("preview");
  assert.equal(requests.at(-1).preview, true);
  assert.ok(requests.at(-1).path.some((p: any) => p.angle !== 0 && p.x < 0));
  await h.command("stop");
  assert.deepEqual(actions().slice(-3), ["status", "overlay", "closed"]);
  await assert.rejects(h.run(move), /stopped/);
});

test("indicator stop reason survives worker teardown, and explicit restart clears it", async t => {
  for (const [marker, reason] of [
    ["PI-HUD-ESC", "Esc"],
    ["PI-HUD-DESKTOP-LOST", "Windows desktop unavailable: session locked, disconnected or switched"],
    ["", "Indicator disconnected"],
  ]) {
    const sent = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Buffer>();
    let exited = Promise.withResolvers<Buffer>();
    let emit!: (chunk: Buffer) => void;
    const h = harness(() => ({
      label: "fixture", remote: false, windowsEvents: true,
      async invoke(request, _signal, stream) {
        if (request.action === "overlay") {
          emit = stream!;
          emit(Buffer.from("PI-HUD-READY\n"));
          return exited.promise;
        }
        if (request.action === "dismiss") exited.resolve(Buffer.alloc(0));
        if (request.action === "windows") { sent.resolve(); return pending.promise; }
        return Buffer.from(JSON.stringify(desktop));
      },
      async close() { pending.reject(new Error("Desktop helper stopped")); },
    }));
    t.after(h.shutdown);
    const running = h.run({ action: "windows" });
    await sent.promise;
    if (marker) emit(Buffer.from(marker + "\n"));
    exited.resolve(Buffer.alloc(0));
    await assert.rejects(running, new RegExp(`Computer stopped: ${reason}`));
    const status = await h.run({ action: "status" });
    assert.equal(status.details.session, "stopped");
    assert.equal(status.details.stopReason, reason);
    assert.equal(JSON.parse(status.content[0].text).stopReason, reason);
    await assert.rejects(h.run({ action: "start" }), /stopped/);
    exited = Promise.withResolvers<Buffer>();
    await h.command("start");
    const resumed = (await h.run({ action: "status" })).details;
    assert.equal(resumed.session, "active");
    assert.equal(resumed.stopReason, undefined);
    await h.command("stop");
    assert.equal((await h.run({ action: "status" })).details.stopReason, "User command");
  }
});

test("a Windows lease revoked before the HUD notification preserves step progress and stops access", async t => {
  const done = Promise.withResolvers<Buffer>();
  const h = harness(() => ({
    label: "fixture", remote: false, windowsEvents: true,
    async invoke(request, _signal, stream) {
      if (request.action === "overlay") { stream!(Buffer.from("PI-HUD-READY\n")); return done.promise; }
      if (request.action === "dismiss") done.resolve(Buffer.alloc(0));
      if (request.action === "sequence") throw new Error("Step 2: Computer control stopped: Esc");
      return Buffer.from(JSON.stringify(desktop));
    },
  }));
  t.after(h.shutdown);
  await assert.rejects(h.run({ action: "sequence", steps: [{ action: "wait", ms: 5 }, { action: "wait", ms: 5 }] }),
    /Step 2: Computer control stopped: Esc.*Completed 1\/2 steps/);
  assert.equal((await h.run({ action: "status" })).details.stopReason, "Esc");
  await assert.rejects(h.run({ action: "windows" }), /stopped: Esc/);
});

test("reordered monitor data preserves the indicator until screen geometry actually changes", async t => {
  const requests: any[] = [];
  const h = harness();
  t.after(h.shutdown);
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const target = resolveMock(h.pi, h.ctx.cwd);
  const indicator = new Takeover();
  t.after(() => indicator.close());
  await indicator.show(target, desktop, t.signal);
  const original = indicator.lease;
  const monitors = [...desktop.monitors].reverse().map(({ primary, id, x, y, width, height }) =>
    ({ height, width, y, x, primary, id }));
  await indicator.show(target, { ...desktop, monitors }, t.signal);
  assert.equal(indicator.lease, original);
  assert.deepEqual(requests.map(r => r.action), ["overlay"]);
  monitors[0].width += 20;
  await indicator.show(target, { ...desktop, monitors }, t.signal);
  assert.notEqual(indicator.lease, original);
  assert.deepEqual(requests.map(r => r.action), ["overlay", "closed", "overlay"]);
});

test("automatic indicators close on agent end and all indicators close on abort or workspace switch", async t => {
  const requests: any[] = [];
  const h = harness();
  t.after(h.shutdown);
  const remote = mockRemote(requests);
  registerWorkspaceExec(h.pi, () => remote);
  const target = resolveMock(h.pi, h.ctx.cwd);
  const indicator = new Takeover();
  const scope = new AbortController();
  await indicator.show(target, desktop, scope.signal);
  scope.abort();
  await indicator.close();
  assert.equal(requests.at(-1).action, "closed");
  h.start();
  const move = { action: "move", x: 23, y: 38 } as const;
  await h.run(move);
  await h.end();
  assert.equal(requests.at(-1).action, "closed");
  await h.command("control");
  await h.command("view");
  assert.deepEqual(requests.slice(-3).map(r => r.action), ["closed", "status", "overlay"]);
  await h.command("control");
  h.bus.emit("ssh-remote:environment", { action: "connect", status: "started" });
  await delay(0);
  assert.equal(requests.at(-1).action, "closed");
});

test("live isolated X11: captures exclude visible indicator windows without unmapping them", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 15_000,
}, async t => {
  const target = createTarget();
  const indicator = new Takeover();
  t.after(() => indicator.close());
  const d = (await perform(target, { action: "status" }, t.signal)).data as Desktop;
  const monitor = d.monitors.find(m => m.primary) ?? d.monitors[0];
  const x = monitor.x + Math.floor(monitor.width / 2);
  const y = monitor.y;
  const app = spawn("xmessage", ["-title", "Under the banner", "-geometry", "400x180+" + (x - 200) + "+" + y,
    "-bg", "#999922", "Test content"], { stdio: "ignore" });
  t.after(() => { app.kill(); });
  execFileSync("xdotool", ["search", "--sync", "--onlyvisible", "--name", "^Under the banner$"], { timeout: 3000 });
  execFileSync("xdotool", ["mousemove", String(x), String(y + 26)]);
  await delay(200);
  const area = { action: "screenshot", x: x - 140, y, width: 280, height: 80 } as const;
  const pixels = async () => execFileSync("convert", ["png:-", "-depth", "8", "rgb:-"],
    { input: (await perform(target, area, t.signal, undefined, indicator)).png });
  const visible = () => execFileSync("xdotool", ["search", "--onlyvisible", "--name", "^Pi Computer Use HUD$"],
    { encoding: "utf8" }).trim().split(/\s+/).sort();
  const before = await pixels();
  await indicator.show(target, d, t.signal);
  await delay(120);
  const ids = visible();
  assert.ok(ids.length >= 6);
  const events: string[] = [];
  for (const id of ids) {
    const observer = spawn("xev", ["-id", id, "-event", "structure"]);
    t.after(() => { observer.kill(); });
    observer.stdout.on("data", data => events.push(data.toString()));
  }
  await delay(100);
  const actual = execFileSync("import", ["-silent", "-window", "root", "-crop",
    "280x80+" + area.x + "+" + area.y, "+repage", "-depth", "8", "rgb:-"]);
  assert.equal(actual.length, before.length);
  assert.ok(!actual.equals(before), "the user must see the banner over the application");
  for (let i = 0; i < 3; i++) assert.ok((await pixels()).equals(before), "the model must see the application");
  assert.deepEqual(visible(), ids);
  assert.doesNotMatch(events.join(""), /UnmapNotify|MapNotify/);
});

test("physical pointer and AI share one hotspot, capture excludes the indicator and Esc exits", {
  skip: process.env.PI_TEST_COMPUTER_X11 !== "1" || process.platform !== "linux", timeout: 15_000,
}, async t => {
  const target = createTarget(undefined, true);
  t.after(() => target.close?.());
  const exits: string[] = [];
  const indicator = new Takeover(reason => exits.push(reason));
  t.after(() => indicator.close());
  const invoke = (args: Args) => perform(target, args, t.signal, d => indicator.show(target, d, t.signal), indicator);
  const d = (await invoke({ action: "status" })).data as Desktop;
  const area = { action: "screenshot", x: "$monitor.centerX - 100", y: 12, width: 200, height: 30 } as const;
  const pixels = async () => execFileSync("convert", ["png:-", "-depth", "8", "rgb:-"], { input: (await invoke(area)).png });
  const before = await pixels();
  await indicator.show(target, d, t.signal);
  const lease = indicator.lease;
  const verifyTip = async (x: number, y: number) => {
    const where = "40x40+" + (x - 20) + "+" + (y - 20);
    for (let i = 0; i < 30; i++) {
      if (execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8" }).includes(where)) return;
      await delay(20);
    }
    assert.fail("No custom cursor at the system hotspot " + where);
  };
  execFileSync("xdotool", ["mousemove", "190", "240"]);
  await verifyTip(190, 240);
  const moving = invoke({ action: "move", x: "$cursor.x - 100", y: "$cursor.y + 120" });
  await delay(280);
  execFileSync("xdotool", ["mousemove", "260", "220"]);
  const result = (await moving).data as Desktop;
  assert.deepEqual(result.cursor, { x: 90, y: 360 });
  assert.deepEqual(result.systemCursor, result.cursor);
  await verifyTip(90, 360);
  execFileSync("xdotool", ["mousemove", "380", "180"]);
  await verifyTip(380, 180);
  assert.deepEqual(((await invoke({ action: "status" })).data as Desktop).cursor, { x: 380, y: 180 });
  assert.ok((await pixels()).equals(before), "screenshot includes the indicator");
  execFileSync("xdotool", ["mousemove", "295", "190"]);
  await verifyTip(295, 190);
  assert.equal(indicator.lease, lease);
  const held = () => execFileSync("xinput", ["query-state", "Virtual core XTEST pointer"],
    { encoding: "utf8" }).includes("button[1]=down");
  const cancelled = assert.rejects(invoke({ action: "sequence", steps: [
    { action: "mousedown", x: 295, y: 190, modifiers: ["shift"] }, { action: "wait", ms: 2000 },
    { action: "move", x: 420, y: 400 }, { action: "mouseup" },
  ] }), /control stopped/);
  for (let i = 0; i < 60 && !held(); i++) await delay(20);
  assert.ok(held(), "the test must interrupt a held system button");
  const keyboardState = () => execFileSync("xinput", ["query-state", "Virtual core XTEST keyboard"], { encoding: "utf8" });
  assert.match(keyboardState(), /key\[\d+\]=down/);
  execFileSync("xdotool", ["keydown", "Escape"]);
  try {
    for (let i = 0; i < 40 && !exits.length; i++) await delay(20);
  } finally {
    execFileSync("xdotool", ["keyup", "Escape"]);
  }
  assert.deepEqual(exits, ["Esc"]);
  await cancelled;
  assert.equal(held(), false, "Esc must release the system button");
  assert.doesNotMatch(keyboardState(), /key\[\d+\]=down/, "Esc must release the gesture modifier");
  await indicator.close();
  assert.equal(indicator.lease, undefined);
  assert.doesNotMatch(execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8" }), /Pi Computer Use HUD/);
});
