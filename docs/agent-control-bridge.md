# Architecture note: a secure agent-control bridge

**Status:** design only. Nothing in this document is implemented, and the MVP
ships with no bridge, no native host and no listening socket.

**Problem:** an OpenClaw agent should be able to start and stop a tab recording
without a human pressing a key, without weakening Chrome's security model and
without opening an unauthenticated local port.

---

## 1. The constraint everything else follows from

`chrome.tabCapture.getMediaStreamId()` refuses to mint a stream unless the
extension has been *invoked* on the target tab. Measured against Chrome for
Testing 149:

```
Extension has not been invoked for the current page (see activeTab permission).
```

Two experiments, both reproducible (see `scripts/smoke-test.mjs`):

| Experiment | Result |
| --- | --- |
| Call `getMediaStreamId` from the service worker with no invocation | Refused, message above |
| Same call with `"host_permissions": ["<all_urls>"]` added to the manifest | **Refused identically** |

The second result is the important one. The check is not "does this extension
have access to the page" — it is "has a human just invoked this extension". No
permission grant satisfies it. Broad host permissions would cost real privacy and
buy nothing.

An invocation comes from exactly three sources, all of them trusted OS input:

- the registered `chrome.commands` keyboard shortcut,
- a click on the extension's toolbar icon,
- a click on a context menu item the extension added.

CDP's `Input.dispatchKeyEvent` — how OpenClaw's `browser press` action works —
targets the renderer and never reaches the browser UI layer that owns
`chrome.commands`. Content-script synthetic events carry `isTrusted: false`.
Neither can produce an invocation, and the extension must not try to fake one.

**Therefore: a bridge cannot make Chrome start a capture. It can only carry an
authenticated request to something that produces a genuine activation.**

Stopping is different, and worth stating plainly: **stop needs no activation at
all.** Only `getMediaStreamId` is gated. A bridge can stop a recording
programmatically the moment it can talk to the extension, which is already useful
on its own — an agent can guarantee it never leaves a recording running.

## 2. Why not a localhost HTTP endpoint

Ruled out. A listening port on `127.0.0.1` is reachable by every process on the
machine *and* by any web page the browser loads — a page can `fetch` a loopback
URL, and DNS rebinding turns a remote page into a local client. It would need its
own authentication, its own CORS and `Origin` policy, and its own lifecycle, and
a mistake in any of them is a remote "start recording this tab" primitive. The
threat model is not worth the convenience.

## 3. Chosen design: Native Messaging host with an OS-level activation step

```
  OpenClaw agent
       │  (1) spawn / write to stdin, or a unix socket with 0600 perms
       ▼
  native host process  (user-owned binary, registered by manifest for one extension ID)
       │  (2) verify: shared secret + nonce + tab allow-list
       │  (3) START only: synthesize a real OS key event for the registered shortcut
       │      STOP / STATUS: no activation needed
       ▼
  Chrome browser UI layer  ── trusted activation ──▶ chrome.commands.onCommand
       │                                                     │
       │  (4) chrome.runtime.connectNative for status/stop ──┘
       ▼
  recording-controller.js   (unchanged: one engine, many triggers)
```

Native Messaging is the right transport because Chrome starts the host itself,
connects it over stdio, and — critically — the host's manifest names the exact
`allowed_origins` extension ID. There is **no socket for another process to
connect to**, which removes the entire class of problems in section 2.

### Step by step

1. **The agent asks the host.** OpenClaw talks to the native host directly, not
   to Chrome. Transport is a unix domain socket owned by the user with mode
   `0600`, or plain stdin if the host is spawned per request. Never a TCP port.
2. **The host authenticates the request.** A secret generated at install time and
   stored `0600` under the user's config dir, plus a monotonic nonce or timestamp
   to make replay useless. Requests name the intent (`start` / `stop` / `status`)
   and, for `start`, the tab the agent believes it is recording.
3. **For `start`, the host produces a real activation.** It synthesizes an
   OS-level key event for the configured shortcut — `CGEventPost` on macOS,
   `xdotool`/`XTEST` on X11, `ydotool` on Wayland. This is a genuine OS input
   event from a binary the user installed, so it is the same trust path as the
   user's own keyboard. It is *not* a bypass: Chrome's check is satisfied because
   a real activation happened, not because it was tricked. `scripts/smoke-test.mjs`
   already proves this path works end to end (it drives the shortcut through
   AppleScript).
4. **For `stop` and `status`, the host talks to the extension.** No activation is
   required, so the host connects over Native Messaging and the service worker
   calls `controller.stop()` / `controller.getStatus()` directly.

### Honest costs of step 3

- **It requires an accessibility/input privilege** (macOS Accessibility, an X11
  or Wayland input tool). The user must grant it once, knowingly.
- **It types into whatever is frontmost.** The host must verify the frontmost
  application is the intended browser before sending, and refuse otherwise —
  `pressToggleShortcut()` in the smoke test already does exactly this check and
  is the reference implementation.
- **It is inherently machine-local and headful.** It cannot work on a headless
  agent runner. If that is the target environment, the honest answer is that
  automatic tab recording is not available there, and OpenClaw should fall back
  to CDP screencast frames (`Page.startScreencast`), which needs no extension at
  all.

## 4. Changes required in this extension

The engine is already trigger-agnostic, so the bridge is additive:

| Change | File | Size |
| --- | --- | --- |
| Add `"nativeMessaging"` permission | `manifest.json` | 1 line |
| Add a `chrome.runtime.onConnectNative` listener that calls `controller.stop()` / `controller.getStatus()` | `src/service-worker.js` | ~15 lines |
| Nothing | `src/lib/recording-controller.js` | 0 — this is the point of the split |

Plus, outside the extension: the native host binary, its host manifest, an
install script that registers it and generates the secret, and the OpenClaw-side
client.

## 5. Rejected alternatives

| Alternative | Why not |
| --- | --- |
| Localhost HTTP endpoint | Section 2 — reachable by any local process and by web pages |
| `externally_connectable` from a local page | Requires a page origin the agent controls; that origin then becomes a recording trigger for anything that can navigate there |
| Broad host permissions to skip activation | **Measured not to work** (section 1), and costs real privacy |
| `chrome.debugger` / CDP screencast inside the extension | The `debugger` permission is far broader than recording needs, and it fights OpenClaw for the CDP session |
| A content script that fakes a key event | `isTrusted: false`; Chrome ignores it. Attempting this is the bypass the MVP was explicitly told not to build |
| Enterprise policy to auto-grant capture | No such policy exists for `tabCapture` activation, and machine-wide policy is far too blunt |

## 6. Recommended sequencing

1. **Now (MVP):** keyboard shortcut and toolbar click. A human arms the
   recording; the agent then drives the tab freely. Verified working.
2. **Next, small and safe:** Native Messaging for **stop and status only**. No
   activation needed, no input privilege, no new attack surface beyond the host
   itself — and it already lets an agent guarantee it never orphans a recording.
3. **Then, if programmatic start is genuinely required:** add the OS-level
   activation step, with the frontmost-window guard and an explicit one-time
   permission grant from the user.
4. **If the target is headless:** stop here and use CDP screencast instead. Do
   not weaken the extension to fit an environment it does not suit.
