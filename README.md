# Unblock Tab Recorder

A minimal Chrome Manifest V3 extension that records the **active tab** to a local
MP4 file (with a WebM fallback). One keyboard shortcut starts and stops it, a red
`REC` badge shows while it runs, and the file lands in your Downloads folder
automatically.

No popup. No accounts, analytics or uploads. No microphone, no webcam, no screen
capture — only the content of the tab you were on when you pressed the shortcut.

---

## Install

Branded Google Chrome refuses `--load-extension` on the command line
(`--load-extension is not allowed in Google Chrome, ignoring`), so install it
through the UI:

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this directory.
4. Pin the extension so you can see the badge (puzzle icon → pin).

Chrome 116 or newer is required (`chrome.runtime.getContexts`).

## Configure the shortcut

The default is **`Cmd+Shift+9`** on macOS and **`Ctrl+Shift+9`** elsewhere.

To change it, or if it shows as unassigned because another extension claimed the
same combination, open `chrome://extensions/shortcuts`, find **Unblock Tab
Recorder**, and set *Start or stop recording the active tab*.

> Chrome silently leaves a command unassigned when the suggested key conflicts.
> If nothing happens when you press the shortcut, check that page first.

## Use

| Action | What happens |
| --- | --- |
| Press the shortcut on the tab you want | Recording starts; badge turns red `REC` |
| Press it again (any tab) | Recording stops and saves |
| Click the toolbar icon | Same toggle — there is no popup |

The file is written to
`Downloads/tab-recordings/YYYY-MM-DD_HH-MM-SS_<tab-title>.mp4`, with the tab
title sanitized to safe filename characters. Chrome 126 and newer record H.264
+ AAC MP4 directly; older or unsupported environments fall back to a `.webm`
file automatically.

The badge is the whole status surface:

| Badge | Meaning |
| --- | --- |
| *(none)* | Idle |
| `...` (amber) | Starting, or saving |
| `REC` (red) | Recording |
| `OK` (green) | Saved — hover the icon for the filename and size |
| `ERR` (red) | Something failed — hover the icon for the reason |

`OK` and `ERR` stay until the next toggle, so a result is never missed by looking
away. Detailed logs are in the service worker console
(`chrome://extensions` → **service worker** → Console).

## Permissions

Five permissions, no host permissions, no optional permissions:

| Permission | Why |
| --- | --- |
| `activeTab` | The only way to be allowed to capture the tab, granted when *you* invoke the extension. Also supplies the tab title for the filename. |
| `tabCapture` | Captures the tab's video and audio. |
| `offscreen` | Runs `MediaRecorder` in a document that outlives the service worker. |
| `downloads` | Writes the finished `.mp4` or `.webm` to disk. |
| `storage` | Holds the recording state in `storage.session` (memory-only) so a suspended service worker can recover it. |

Deliberately **not** requested: `tabs`, `<all_urls>` or any host permission,
`audioCapture`, `videoCapture`, `desktopCapture`, `nativeMessaging`, `debugger`,
`externally_connectable`. `tests/manifest.test.js` fails the build if any of them
reappear.

### Why no microphone or webcam is possible

The offscreen document calls `getUserMedia` exactly once, and only with
`chromeMediaSource: 'tab'` plus a stream ID minted by `chrome.tabCapture`. That
constraint form can only resolve to the target tab; it cannot address a device.
There is no `audio: true`, no `video: true`, no `enumerateDevices`, and no
`getDisplayMedia` anywhere in the source, and no camera or microphone permission
is declared, so Chrome has nothing to prompt for.

## Architecture

```
                triggers                        engine                 output
  ┌──────────────────────────┐      ┌──────────────────────────┐
  │ chrome.commands (shortcut)│─┐   │ recording-controller.js  │
  │ chrome.action (icon click)│─┼──▶│  state machine + capture │──▶ offscreen doc
  │ chrome.runtime (messages) │─┘   │  badge, download, errors │      │
  └──────────────────────────┘      └──────────────────────────┘      │
        service-worker.js                                              ▼
        (wiring only)                                       getUserMedia(tab stream)
                                                            MediaRecorder → Blob
                                                                   │
                                                     blob URL ─────┘
                                                          ▼
                                         chrome.downloads → .mp4 / .webm
```

| File | Role |
| --- | --- |
| `manifest.json` | MV3 manifest: permissions, command, module service worker |
| `src/service-worker.js` | **Trigger wiring only** — every trigger calls the same controller |
| `src/lib/recording-controller.js` | The recording engine: lifecycle, offscreen document, download, badge, recovery |
| `src/lib/recorder-core.js` | Pure logic: state machine, filenames, codec choice, blocked URLs (unit tested) |
| `src/lib/badge.js` | The badge status surface |
| `src/lib/messages.js` | Message protocol shared by worker and offscreen document |
| `src/offscreen/offscreen.{html,js}` | `getUserMedia` + `MediaRecorder`, survives worker suspension |
| `scripts/smoke-test.mjs` | End-to-end test in a real browser |
| `scripts/generate-icons.py` | Regenerates the icons |

The engine is deliberately separate from the triggers: a trigger's only job is to
call `controller.toggle({ source, tab })`. Adding a fourth trigger later (an agent
bridge) means adding a listener to `service-worker.js` and touching nothing else.

**Single recording at a time** is enforced by the state machine in
`recorder-core.js`: `idle → starting → recording → stopping → idle`. Any event
that is illegal for the current state is rejected rather than queued, so a second
start is refused instead of corrupting the first.

**Surviving service worker suspension** works because `MediaRecorder` lives in
the offscreen document, and the session state lives in `chrome.storage.session`
rather than a module variable. On every wake-up, `reconcile()` compares the
stored state against whether the offscreen document still exists and clears stale
state so the extension can never wedge into a permanently "recording" state.

## Tests

```bash
npm test              # 43 unit tests: state machine, formats, filenames, manifest, wiring
npm run smoke         # end-to-end in a real browser (see below)
```

`npm test` needs only Node ≥ 20 — no dependencies.

The smoke test currently reports **20/20 checks passed** against Chrome for
Testing 149 on macOS, covering the whole lifecycle: shortcut start, `REC` badge,
refusal of a second recording, agent-driven input and navigation during
recording, shortcut stop, a playable H.264 + AAC MP4 (or VP9 + Opus WebM
fallback) on disk, the filename format, return to idle, and clean recovery when
the recorded tab is closed mid-recording.

`npm run smoke` launches a real browser with a throwaway profile, presses the
**real** keyboard shortcut, drives the recorded tab over the DevTools protocol at
the same time, and verifies the resulting file with `ffprobe`. It needs:

- a **Chromium or Chrome for Testing** build (branded Chrome cannot load an
  unpacked extension from the command line). It finds Playwright and Puppeteer
  downloads automatically, or set `CHROME_PATH`.
- **Accessibility permission** for your terminal (System Settings → Privacy &
  Security → Accessibility), because `chrome.commands` shortcuts can only be
  fired by a genuine OS key event. Without it the recording checks report as
  `SKIP`, not as passes.
- `ffprobe` on `PATH`.

`docs/manual-test-checklist.md` covers the same ground by hand in normal Chrome.

## Limitations

- **Chrome will not let anything but a real invocation start a capture.** See
  "Agent automation" below — this is the central constraint of the design.
- **Some pages cannot be captured at all**: `chrome://*`, `devtools://`,
  `about:`, other extensions' pages, and the Chrome Web Store. The extension
  detects these up front and shows the reason on the badge instead of failing
  obscurely.
- **One recording at a time.** Starting a second is refused by design.
- **The recording follows the tab, not the window.** Navigating is fine and is
  captured; switching to a different tab is not — the original tab keeps being
  recorded, which is usually what you want for an agent session.
- **Capturing tab audio normally mutes the tab.** The offscreen document routes
  the captured audio back to the speakers so you still hear it. A tab that is
  silent produces a recording with a silent audio track, or none at all.
- **Closing the recorded tab ends the recording**, but whatever was captured up
  to that point is still saved.
- **No pause/resume or region selection.** MP4 is preferred when the browser
  supports it; otherwise the extension falls back to WebM.
- **A fallback WebM may carry no duration metadata.** `MediaRecorder` writes a
  live stream, so the container can have no total duration — `ffprobe` reports
  none, and some players show an unknown length or seek poorly. The video itself
  is complete; remuxing fixes the metadata
  (`ffmpeg -i in.webm -c copy out.webm`).
- **The recording is buffered in memory until you stop it.** `MediaRecorder`
  emits a chunk every second, but those chunks are only assembled and written to
  disk on stop — so a browser crash or a forced extension reload mid-recording
  loses the whole take, not just the last second. There is also no size cap, so a
  long recording of a busy page holds a correspondingly large buffer. Streaming
  chunks straight to disk would fix both and is the obvious next improvement.
- **The recording is not encrypted** and is written to your normal Downloads
  folder.

## Agent automation (OpenClaw)

### The boundary, measured

`chrome.tabCapture.getMediaStreamId()` refuses to start a capture unless the
extension has been *invoked* on that tab. Called from the service worker with no
invocation, Chrome returns:

```
Extension has not been invoked for the current page (see activeTab permission).
```

Two things were verified experimentally against Chrome for Testing 149, not
assumed:

1. **A trusted activation is required.** `scripts/smoke-test.mjs` asserts this
   refusal as a checked expectation, so a future Chrome that relaxes it will show
   up as a failing test rather than a silent behaviour change.
2. **Broad host permissions do not substitute for it.** Re-running the same call
   with `"host_permissions": ["<all_urls>"]` added to the manifest produced the
   *identical* refusal. Granting the extension access to every site buys nothing
   here, which is why this extension asks for no host permissions at all.

What counts as an invocation: pressing the registered keyboard shortcut, clicking
the toolbar icon, or clicking a context menu item. All three are trusted OS-level
user input.

### Can an OpenClaw agent trigger the shortcut? Not through the browser tool.

OpenClaw's browser tool drives Chrome over CDP — its `press` action goes through
Playwright to `Input.dispatchKeyEvent`
(`extensions/browser/src/browser/pw-tools-core.interactions.ts`). Those events are
injected into the **renderer**, so they reach the page's JavaScript but never the
browser UI layer that owns `chrome.commands`. A synthetic `KeyboardEvent` from a
content script has `isTrusted: false` and is ignored for the same reason.

So `browser press "Meta+Shift+9"` cannot start a recording, and no amount of
extension code can work around it. That is a Chrome security boundary, and this
extension does not attempt to bypass it.

### What does work today

| Approach | Works | Notes |
| --- | --- | --- |
| Human presses the shortcut | Yes | The intended path |
| Human clicks the toolbar icon | Yes | Same toggle |
| OpenClaw `browser press` over CDP | **No** | Renderer-only; cannot reach `chrome.commands` |
| Synthetic `KeyboardEvent` from a content script | **No** | `isTrusted: false` |
| OS-level key injection (AppleScript, `xdotool`) | Yes | A real OS event; this is what `npm run smoke` uses |

The practical pattern today is: **a human arms the recording with the shortcut,
then hands the tab to the agent.** Recording is unaffected by CDP control of the
same tab — `npm run smoke` types, clicks, scrolls and navigates over CDP while
recording and asserts the `REC` badge and recording state survive it.

### Loading the extension into OpenClaw's managed browser

OpenClaw launches Chrome with `browser.extraArgs` appended
(`buildOpenClawChromeLaunchArgs` in `extensions/browser/src/browser/chrome.ts`),
so the extension can be loaded at launch:

```jsonc
{
  "browser": {
    // Branded Google Chrome (OpenClaw's default) refuses --load-extension.
    "executablePath": "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "extraArgs": [
      "--load-extension=/absolute/path/to/unblock-tab-recorder-extension",
      "--disable-features=DisableLoadExtensionCommandLineSwitch"
    ]
  }
}
```

If you would rather keep OpenClaw on branded Chrome, run it in attach mode
against a Chrome profile where you installed the extension by hand instead.

### Next step: a secure agent-control bridge

Programmatic start/stop needs a channel that ends in a *trusted* activation, not
a way around one. The design — Native Messaging host, authenticated, no localhost
HTTP endpoint — is written up in
**[docs/agent-control-bridge.md](docs/agent-control-bridge.md)**.

## Privacy

Everything stays on the machine. The extension makes no network requests of any
kind: `tests/manifest.test.js` asserts that `fetch`, `XMLHttpRequest`,
`WebSocket` and `sendBeacon` appear nowhere in the source, and the manifest
declares no host permissions, so there is nowhere for data to go even if it
tried.

## License

[MIT](LICENSE) © Unblock Labs
