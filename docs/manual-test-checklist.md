# Manual test checklist

Run this in **normal Google Chrome**, which is the environment users actually
install into and the one `npm run smoke` cannot use (branded Chrome refuses
`--load-extension` from the command line).

Automated coverage for comparison:

- `npm test` — 43 unit tests: state machine, format selection, filename
  sanitization, manifest, and source wiring invariants.
- `npm run smoke` — end-to-end in Chromium / Chrome for Testing, including the
  real keyboard shortcut. Covers steps 1–9 below automatically when the terminal
  has macOS Accessibility permission.

Takes about five minutes. Tick each box; note the Chrome version you used.

---

## Setup

- [ ] **0.1** `chrome://extensions` → Developer mode on → **Load unpacked** →
      select this directory. The card shows **Unblock Tab Recorder** with no
      errors and no red "Errors" button.
- [ ] **0.2** Pin the extension to the toolbar (puzzle icon → pin), so the badge
      is visible.
- [ ] **0.3** `chrome://extensions/shortcuts` shows *Start or stop recording the
      active tab* with a shortcut assigned. If it is blank, another extension
      took the combination — assign a free one and use that below.

## Recording lifecycle

- [ ] **1** Open an ordinary page with movement and sound (a video, or
      `scripts/fixtures/test-page.html`). **Do not open the extension popup —
      there isn't one.**
- [ ] **2** Press the shortcut. The badge turns **red `REC`** within a second.
- [ ] **3** Use the tab normally for ~15 seconds: scroll, click, type into a
      field, and navigate to a different URL.
- [ ] **4** The badge still reads **`REC`** after all of that, including after
      the navigation.
- [ ] **5** Press the shortcut again. The badge shows `...` briefly, then
      **`OK`** in green.
- [ ] **6** Hover the toolbar icon: the tooltip names the saved file and its
      size. `Downloads/tab-recordings/` contains
      `YYYY-MM-DD_HH-MM-SS_<tab-title>.mp4` (or `.webm` on an older/unsupported
      browser), and the title matches the page you recorded (sanitized to
      letters, digits and dashes).
- [ ] **7** Open the file in a player (or drag it into a new Chrome tab). It
      plays, shows the scrolling/clicking/typing from step 3, **and the
      navigation is in the same file** — one recording spans the whole session.

## Audio

- [ ] **8.1** During a recording of a page playing sound, **you can still hear
      the tab.** (Chrome mutes a captured tab by default; the offscreen document
      routes the audio back. If the tab goes silent while recording, this is
      broken.)
- [ ] **8.2** The saved file has audible audio on playback.
- [ ] **8.3** Record a *silent* page. It still saves and still plays — a silent
      or missing audio track is expected, not an error.

## No microphone or webcam, ever

- [ ] **9.1** Starting a recording produces **no permission prompt** of any kind.
- [ ] **9.2** No camera or microphone indicator appears — no macOS menu-bar dot,
      no OS recording indicator, nothing in the address bar.
- [ ] **9.3** `chrome://settings/content/microphone` and
      `.../content/camera` list no entry for this extension.
- [ ] **9.4** On the `chrome://extensions` card, **Details** shows site access
      "On click" only, and the permission list mentions downloads only — no
      "Use your microphone" or "Use your camera".

## Failure handling

- [ ] **10.1** Start a recording, then **close the recorded tab.** The badge
      leaves `REC` on its own, and a recording containing everything up to the
      close is saved. The extension does not get stuck.
- [ ] **10.2** With that finished, press the shortcut again on another tab — it
      starts a new recording normally. (If it refuses, stale state was not
      cleaned up.)
- [ ] **10.3** Start a recording and press the shortcut **twice quickly**. You
      end with one saved file and an idle badge, never two recordings or a wedged
      state.
- [ ] **10.4** Focus a `chrome://extensions` tab and press the shortcut. The
      badge shows **`ERR`**, and hovering explains that Chrome pages cannot be
      captured. Nothing crashes.
- [ ] **10.5** While recording, go to `chrome://extensions` and click the
      service worker's **service worker** link → Console. Logs read
      `[tab-recorder] recording started ...`, and no red errors are present.
- [ ] **10.6** Start a recording and leave the tab alone for **40+ seconds**
      without touching Chrome, so the service worker suspends (the
      `chrome://extensions` card shows the worker go inactive). Then press the
      shortcut to stop. **The file still saves** — this is the offscreen document
      doing its job. *(This is the one case `npm run smoke` cannot check: an
      attached debugger keeps the worker alive.)*

## Alongside an OpenClaw agent

- [ ] **11.1** Start a recording with the shortcut, then let OpenClaw's browser
      tool drive that same tab (navigate, click, type, screenshot). The badge
      stays `REC` and the agent's actions are captured.
- [ ] **11.2** Stop with the shortcut; the file contains the agent's session.
- [ ] **11.3** Confirm the documented boundary: ask OpenClaw to
      `browser press "Meta+Shift+9"` (or your shortcut) on the tab. **Nothing
      happens** — no recording starts. This is expected; see
      [agent-control-bridge.md](agent-control-bridge.md).

## Toolbar trigger

- [ ] **12** Click the extension icon. It toggles recording exactly like the
      shortcut, and no popup opens.

---

## Result

| | |
| --- | --- |
| Chrome version | |
| OS | |
| Date | |
| Failures | |
