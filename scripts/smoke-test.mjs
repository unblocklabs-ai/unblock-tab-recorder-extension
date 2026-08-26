#!/usr/bin/env node
/**
 * End-to-end smoke test against a real Chrome instance.
 *
 * Launches Chrome with the extension loaded unpacked and a throwaway profile,
 * starts and stops recording with the *real* keyboard shortcut (a genuine OS
 * key event via AppleScript, not a synthetic one), and drives the recorded tab
 * over the DevTools protocol at the same time - which is how OpenClaw's browser
 * tool drives Chrome, so this doubles as the "does it work while an agent
 * controls the same tab" check.
 *
 * Usage: node scripts/smoke-test.mjs [--keep-open]
 *
 * Requirements:
 *   - macOS, with Accessibility permission for the terminal running this
 *     (needed to send the real shortcut). Without it the recording checks are
 *     skipped and reported as skipped, not passed.
 *   - A Chromium or Chrome for Testing build: branded Google Chrome refuses
 *     --load-extension outright.
 *   - ffprobe on PATH to verify the recording is playable.
 *
 * Nothing here touches the real Chrome profile or the real Downloads folder.
 * It does briefly steal keyboard focus, because that is the point.
 */

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KEEP_OPEN = process.argv.includes('--keep-open');
const CDP_PORT = 9333;
const FIXTURE_URL = `file://${path.join(ROOT, 'scripts', 'fixtures', 'test-page.html')}`;

// Branded Google Chrome logs "--load-extension is not allowed in Google Chrome,
// ignoring" and starts without the extension, so an unbranded build is required
// here. Humans still load the extension by hand in normal Chrome.
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const results = [];
function check(name, passed, detail = '') {
  results.push({ name, passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
}
function skip(name, why) {
  results.push({ name, passed: true, skipped: true, detail: why });
  console.log(`SKIP  ${name} - ${why}`);
}
function info(message) {
  console.log(`      ${message}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Minimal CDP client ----------------------------------------------------

class CdpSession {
  constructor(webSocketUrl) {
    this.url = webSocketUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }

  async open() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
      }
    });
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error(`cannot connect to ${this.url}`)), { once: true });
    });
    return this;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${method} timed out`));
      }, 30_000);
    });
  }

  /** Evaluates an async expression body and returns its resolved value. */
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails));
    }
    return result.result.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

async function cdpGet(pathname) {
  const response = await fetch(`http://127.0.0.1:${CDP_PORT}${pathname}`);
  return response.json();
}

async function waitFor(predicate, { timeoutMs = 20_000, intervalMs = 250, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

// --- Real keyboard input ---------------------------------------------------
//
// chrome.commands shortcuts are handled by the browser UI layer, so CDP's
// Input.dispatchKeyEvent (which targets a renderer) cannot fire them. Only a
// genuine OS key event works - which is exactly the boundary this extension
// documents, so the test uses one.

function osascript(script) {
  return execFileSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 15_000 }).trim();
}

function appNameFor(binaryPath) {
  const match = binaryPath.match(/([^/]+)\.app\//);
  return match ? match[1] : path.basename(binaryPath);
}

/**
 * Reading the frontmost process and *sending* keystrokes are separate macOS
 * privileges, so probing the first one is not enough. Sending a modifier-only
 * keystroke (Shift alone, which types nothing anywhere) is a harmless probe for
 * the second.
 */
function keystrokesAvailable() {
  if (process.platform !== 'darwin') return { ok: false, reason: `unsupported platform: ${process.platform}` };
  try {
    osascript('tell application "System Events" to key code 56');
    return { ok: true };
  } catch (error) {
    const message = String(error.stderr ?? error.message ?? error).trim().split('\n').pop();
    return { ok: false, reason: message };
  }
}

const ACCESSIBILITY_HELP = [
  'Grant Accessibility to the terminal running this test:',
  '  System Settings > Privacy & Security > Accessibility > enable your terminal app',
  'then re-run. Until then, run docs/manual-test-checklist.md by hand.',
].join('\n      ');

/**
 * Sends the real Cmd+Shift+9 to the browser window. Refuses to type into
 * anything else: an errant keystroke must never land in another app.
 */
async function pressToggleShortcut(appName) {
  let frontmost = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    osascript(`tell application "${appName}" to activate`);
    await sleep(1200);
    frontmost = osascript('tell application "System Events" to return name of first process whose frontmost is true');
    if (frontmost.toLowerCase().includes('chrom')) {
      // Key code 25 is the physical "9" key. `keystroke "9" using {shift down}`
      // can be delivered as the shifted character "(" instead, which matches no
      // accelerator.
      osascript('tell application "System Events" to key code 25 using {command down, shift down}');
      await sleep(1500);
      return;
    }
    // Something else stole focus (a notification, a screen-sharing window).
    // Never type into it; just try to take focus back.
    info(`frontmost app is "${frontmost}"; retrying activation`);
  }
  throw new Error(`could not focus the test browser: frontmost app is "${frontmost}"`);
}

// --- Service worker attachment ---------------------------------------------
//
// An MV3 service worker is replaced (not just suspended) around install and
// idle timeouts, which leaves a CDP session pointing at a dead execution
// context where `chrome` is undefined. Re-attach and retry instead of failing.

let workerSession = null;
const workerExceptions = [];

async function attachWorker() {
  if (workerSession) {
    workerExceptions.push(
      ...workerSession.events.filter(
        (e) => e.method === 'Runtime.exceptionThrown' || e.method === 'Runtime.consoleAPICalled',
      ),
    );
    workerSession.close();
  }
  const target = await waitFor(
    async () =>
      (await cdpGet('/json/list')).find((t) => t.type === 'service_worker' && t.url.includes('src/service-worker.js')),
    { label: 'the extension service worker', timeoutMs: 45_000 },
  );
  const session = await new CdpSession(target.webSocketDebuggerUrl).open();
  await session.send('Runtime.enable');
  // Attaching can catch the worker paused at its first line, before any
  // chrome.* bindings exist.
  await session.send('Runtime.runIfWaitingForDebugger').catch(() => {});
  workerSession = session;
  return target;
}

/** Evaluates in the service worker, re-attaching if its context went away. */
async function swEval(expression) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await workerSession.evaluate(expression);
    } catch (error) {
      lastError = error;
      await sleep(500);
      await attachWorker().catch(() => {});
    }
  }
  throw lastError;
}

/** Service worker console output, newest last. */
function workerConsole(limit = 12) {
  const lines = [...workerExceptions, ...(workerSession?.events ?? [])]
    .filter((e) => e.method === 'Runtime.consoleAPICalled')
    .map((e) => `${e.params.type}: ${(e.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')}`);
  return lines.slice(-limit);
}

function collectedExceptions() {
  return [...workerExceptions, ...(workerSession?.events ?? [])].filter((e) => e.method === 'Runtime.exceptionThrown');
}

// --- Chrome lifecycle ------------------------------------------------------

/** Chrome for Testing builds downloaded by Playwright or Puppeteer. */
function cachedTestingBuilds() {
  const roots = [
    path.join(homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(homedir(), '.cache', 'puppeteer'),
    path.join(homedir(), '.cache', 'ms-playwright'),
  ];
  const found = [];
  for (const root of roots) {
    let entries = [];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^chrom/.test(entry.name)) continue;
      for (const suffix of [
        path.join('chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join('chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join('chrome-linux', 'chrome'),
      ]) {
        found.push(path.join(root, entry.name, suffix));
      }
    }
  }
  return found;
}

function resolveChrome() {
  for (const candidate of [...CHROME_CANDIDATES, ...cachedTestingBuilds()]) {
    try {
      statSync(candidate);
      return candidate;
    } catch {
      /* try the next one */
    }
  }
  throw new Error(
    'No Chromium or Chrome for Testing build found. Branded Google Chrome cannot load\n' +
      'an unpacked extension from the command line, so this test needs one of:\n' +
      '  - Chromium in /Applications\n' +
      '  - a Playwright or Puppeteer Chrome for Testing download\n' +
      '  - CHROME_PATH=/path/to/chromium\n' +
      'Otherwise run docs/manual-test-checklist.md by hand in normal Chrome.',
  );
}

function createProfile() {
  const dir = mkdtempSync(path.join(tmpdir(), 'tab-recorder-smoke-'));
  const downloads = path.join(dir, 'downloads');
  mkdirSync(downloads, { recursive: true });
  mkdirSync(path.join(dir, 'profile', 'Default'), { recursive: true });
  // Keep downloads inside the throwaway profile and never prompt for a location.
  writeFileSync(
    path.join(dir, 'profile', 'Default', 'Preferences'),
    JSON.stringify({
      download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true },
    }),
  );
  return { dir, downloads, userDataDir: path.join(dir, 'profile') };
}

function launchChrome(profile, binary) {
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile.userDataDir}`,
    `--load-extension=${ROOT}`,
    `--disable-extensions-except=${ROOT}`,
    // Chrome 137+ gates the switch behind this feature flag.
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--autoplay-policy=no-user-gesture-required',
    FIXTURE_URL,
  ];
  const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    if (/not allowed in Google Chrome|Failed to load extension|Manifest/i.test(text)) {
      info(`chrome: ${text.trim().slice(0, 300)}`);
    }
  });
  return child;
}

// --- The test --------------------------------------------------------------

async function main() {
  const binary = resolveChrome();
  const appName = appNameFor(binary);
  const keystrokes = keystrokesAvailable();
  info(`browser binary: ${binary}`);
  if (keystrokes.ok) {
    info(`real keystrokes enabled (app: ${appName})`);
  } else {
    info(`cannot send real keystrokes: ${keystrokes.reason}`);
    info(ACCESSIBILITY_HELP);
  }

  const profile = createProfile();
  info(`downloads: ${profile.downloads}`);
  const chrome = launchChrome(profile, binary);

  let worker;
  let page;
  try {
    const version = await waitFor(() => cdpGet('/json/version'), { label: 'the CDP endpoint', timeoutMs: 45_000 });
    info(`browser: ${version.Browser}`);

    // 1. The extension loads unpacked and its service worker starts.
    const workerTarget = await attachWorker();
    worker = workerSession;
    const extensionId = new URL(workerTarget.url).host;
    check('extension loads unpacked and its service worker starts', true, `id ${extensionId}`);

    await waitFor(async () => (await swEval('return typeof chrome;')) === 'object', {
      label: 'the extension bindings in the service worker',
    });

    const manifestName = await swEval('return chrome.runtime.getManifest().name;');
    check('manifest parses inside Chrome', manifestName === 'Unblock Tab Recorder', `name: ${manifestName}`);

    // 2. The shortcut is actually bound. An unassigned shortcut (the usual
    //    silent failure for MV3 commands) shows up as an empty string.
    const commands = await swEval('return await chrome.commands.getAll();');
    const toggle = commands.find((c) => c.name === 'toggle-recording');
    check(
      'toggle command is registered with a live shortcut',
      Boolean(toggle?.shortcut),
      toggle ? `shortcut: ${toggle.shortcut || '(unassigned - conflict)'}` : 'command missing',
    );

    // 3. Only the declared permissions are granted; no camera or microphone.
    const permissions = await swEval('return await chrome.permissions.getAll();');
    const forbidden = ['audioCapture', 'videoCapture', 'desktopCapture', 'nativeMessaging', 'debugger'];
    const leaked = permissions.permissions.filter((p) => forbidden.includes(p));
    check(
      'no camera / microphone / desktop-capture permission is granted',
      leaked.length === 0 && permissions.origins.length === 0,
      `granted: ${permissions.permissions.join(', ')}; host origins: ${permissions.origins.length}`,
    );

    // 4. Attach to the fixture tab, opened at launch.
    const pageTarget = await waitFor(
      async () => (await cdpGet('/json/list')).find((t) => t.type === 'page' && t.url.startsWith('file://')),
      { label: 'the fixture tab' },
    );
    page = await new CdpSession(pageTarget.webSocketDebuggerUrl).open();
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    const tabId = await swEval(
      // No url filter: that would need the "tabs" permission, which this
      // extension deliberately does not request.
      'const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); return t ? t.id : null;',
    );
    check('fixture tab is reachable from the extension', typeof tabId === 'number', `tabId ${tabId}`);
    info(`fixture AudioContext state: ${await page.evaluate('return window.__audioState;')}`);

    // 5. The activation boundary. This decides whether an agent can start a
    //    recording programmatically, so record the real answer rather than
    //    assuming it.
    const ungestured = await swEval(`
      try {
        const id = await chrome.tabCapture.getMediaStreamId({ targetTabId: ${tabId} });
        return { ok: true, streamId: id };
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) };
      }
    `);
    check(
      'tabCapture refuses to start without a trusted activation (documented boundary)',
      ungestured.ok === false,
      ungestured.ok ? 'UNEXPECTED: capture started with no gesture' : ungestured.error,
    );

    if (!keystrokes.ok) {
      // Not a product failure: Chrome only starts a capture from a trusted
      // activation, and this machine will not let the test synthesize one.
      skip('recording lifecycle driven by the real shortcut', `cannot send keystrokes (${keystrokes.reason})`);
      return;
    }

    // 6. Start with the real shortcut, with no popup involved.
    await pressToggleShortcut(appName);
    const started = await waitFor(
      async () => {
        const status = await swEval('return await globalThis.tabRecorder.getStatus();');
        return status.status === 'recording' ? status : null;
      },
      { label: 'the recording to start', timeoutMs: 15_000 },
    ).catch(() => null);
    check(
      'the keyboard shortcut starts recording with no popup',
      Boolean(started),
      started ? `source: ${started.source}, tab: "${started.tabTitle}"` : 'never reached the recording state',
    );
    if (!started) {
      for (const line of workerConsole()) info(`sw ${line}`);
      throw new Error('cannot continue without a recording');
    }

    const badgeDuring = await swEval('return await chrome.action.getBadgeText({});');
    check('REC badge shows while recording', badgeDuring === 'REC', `badge: "${badgeDuring}"`);

    // 7. A second start is refused (single-recording invariant).
    const second = await swEval("return await globalThis.tabRecorder.start({ source: 'smoke-test-second' });");
    check('a second simultaneous recording is refused', second.ok === false, second.error ?? '');

    // 8. An agent drives the same tab over CDP while it records - navigate,
    //    click, type, scroll - exactly what OpenClaw's browser tool does.
    await page.evaluate("document.getElementById('typed').focus(); return true;");
    for (const text of ['openclaw', ' drives', ' this tab']) {
      await page.send('Input.insertText', { text });
      await sleep(150);
    }
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 100, y: 120, button: 'left', clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 100, y: 120, button: 'left', clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 200, y: 200, deltaX: 0, deltaY: 400 });
    await sleep(2000);
    await page.send('Page.navigate', { url: `${FIXTURE_URL}#navigated` });
    await sleep(2500);

    const typed = await page.evaluate("return document.getElementById('typed').value;");
    const statusDuring = await swEval('return await globalThis.tabRecorder.getStatus();');
    check(
      'recording survives agent-driven typing, clicking, scrolling and navigation',
      statusDuring.status === 'recording',
      `status: ${statusDuring.status}, typed: "${typed}"`,
    );
    const badgeAfterActivity = await swEval('return await chrome.action.getBadgeText({});');
    check('REC badge is still visible after all that activity', badgeAfterActivity === 'REC', `badge: "${badgeAfterActivity}"`);

    // 9. Stop with the real shortcut and confirm a playable recording lands on disk.
    const supportsMp4 = await page.evaluate(
      "return MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42001E,mp4a.40.2');",
    );
    await pressToggleShortcut(appName);
    const file = await waitFor(() => findRecording(profile.downloads), {
      label: 'the downloaded recording',
      timeoutMs: 30_000,
    });
    const relative = path.relative(profile.downloads, file);
    check('the shortcut stops recording and a media file is written to disk', true, `${relative} (${statSync(file).size} bytes)`);
    const expectedExtension = supportsMp4 ? '.mp4' : '.webm';
    check(
      `the filename carries a timestamp, sanitized title, and ${expectedExtension} extension`,
      new RegExp(`^tab-recordings/\\d{4}-\\d{2}-\\d{2}_\\d{2}-\\d{2}-\\d{2}_.+\\${expectedExtension}$`).test(relative),
      relative,
    );

    const probe = probeMedia(file);
    check('the recording is a playable media file with a video stream', probe.hasVideo, probe.summary);
    check('tab audio is captured into the recording', probe.hasAudio, probe.hasAudio ? probe.summary : 'no audio stream');

    const statusAfter = await waitFor(
      async () => {
        const status = await swEval('return await globalThis.tabRecorder.getStatus();');
        return status.status === 'idle' ? status : null;
      },
      { label: 'the idle state after saving', timeoutMs: 15_000 },
    ).catch(() => ({ status: 'stuck' }));
    check('state returns to idle after saving', statusAfter.status === 'idle', `status: ${statusAfter.status}`);
    const badgeAfter = await swEval('return await chrome.action.getBadgeText({});');
    check('badge reports the save', badgeAfter === 'OK', `badge: "${badgeAfter}"`);

    // 10. Failure handling: close the recorded tab mid-recording.
    await pressToggleShortcut(appName);
    const restarted = await waitFor(
      async () => {
        const status = await swEval('return await globalThis.tabRecorder.getStatus();');
        return status.status === 'recording' ? status : null;
      },
      { label: 'the second recording to start', timeoutMs: 15_000 },
    ).catch(() => null);

    if (!restarted) {
      check('closing the recorded tab is handled cleanly', false, 'could not start the second recording');
    } else {
      await sleep(3000);
      const before = countRecordings(profile.downloads);
      // Keep a tab alive: closing the last one quits the browser, which would
      // test nothing but the shutdown path.
      await swEval("await chrome.tabs.create({ url: 'about:blank' }); return true;");
      await sleep(500);
      await swEval(`return await chrome.tabs.remove(${restarted.tabId});`);
      const recovered = await waitFor(
        async () => {
          const status = await swEval('return await globalThis.tabRecorder.getStatus();');
          return status.status === 'idle' ? status : null;
        },
        { label: 'recovery after the recorded tab closed', timeoutMs: 30_000 },
      ).catch(() => ({ status: 'stuck' }));
      const after = countRecordings(profile.downloads);
      const closedOk = recovered.status === 'idle' && after > before;
      check(
        'closing the recorded tab stops cleanly and keeps the partial recording',
        closedOk,
        `status: ${recovered.status}, files: ${before} -> ${after}`,
      );
      if (!closedOk) for (const line of workerConsole(20)) info(`sw ${line}`);
    }

    // 11. No microphone or camera permission was ever requested.
    const contentSettings = readContentSettings(profile.userDataDir);
    check('no microphone or camera permission was requested during the run', contentSettings.clean, contentSettings.detail);

    // 12. Nothing left an unhandled exception in the service worker.
    const exceptions = collectedExceptions();
    check(
      'the service worker threw no unhandled exceptions',
      exceptions.length === 0,
      exceptions.map((e) => e.params.exceptionDetails?.text).join('; '),
    );
  } finally {
    workerSession?.close();
    page?.close();
    if (!KEEP_OPEN) {
      chrome.kill();
      await sleep(500);
      try {
        rmSync(profile.dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    } else {
      info(`Chrome left running on port ${CDP_PORT}; profile at ${profile.dir}`);
    }

    const failed = results.filter((r) => !r.passed);
    const skipped = results.filter((r) => r.skipped);
    const ran = results.length - skipped.length;
    console.log(`\n${ran - failed.length}/${ran} checks passed${skipped.length ? `, ${skipped.length} skipped` : ''}`);
    if (failed.length) {
      console.log('failed:');
      for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`);
      process.exitCode = 1;
    }
  }
}

function findRecording(downloadsDir) {
  const files = listRecordings(downloadsDir);
  if (!files.length) return null;
  const newest = files[files.length - 1];
  // Chrome writes .crdownload until the download settles.
  return statSync(newest).size > 1000 ? newest : null;
}

function listRecordings(downloadsDir) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.mp4') || entry.name.endsWith('.webm')) found.push(full);
    }
  };
  try {
    walk(downloadsDir);
  } catch {
    return [];
  }
  return found.sort();
}

function countRecordings(downloadsDir) {
  return listRecordings(downloadsDir).length;
}

function probeMedia(file) {
  try {
    const raw = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name,width,height',
        '-show_entries', 'format=duration,format_name',
        '-of', 'json',
        file,
      ],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(raw);
    const streams = parsed.streams ?? [];
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');
    return {
      hasVideo: Boolean(video),
      hasAudio: Boolean(audio),
      summary: `format=${parsed.format?.format_name}, duration=${parsed.format?.duration}s, video=${video ? `${video.codec_name} ${video.width}x${video.height}` : 'none'}, audio=${audio ? audio.codec_name : 'none'}`,
    };
  } catch (error) {
    return { hasVideo: false, hasAudio: false, summary: `ffprobe failed: ${error.message}` };
  }
}

function readContentSettings(userDataDir) {
  try {
    const preferences = JSON.parse(readFileSync(path.join(userDataDir, 'Default', 'Preferences'), 'utf8'));
    const exceptions = preferences.profile?.content_settings?.exceptions ?? {};
    const mic = Object.keys(exceptions.media_stream_mic ?? {});
    const camera = Object.keys(exceptions.media_stream_camera ?? {});
    return {
      clean: mic.length === 0 && camera.length === 0,
      detail: `mic grants: ${mic.length}, camera grants: ${camera.length}`,
    };
  } catch (error) {
    return { clean: false, detail: `could not read Preferences: ${error.message}` };
  }
}

main().catch((error) => {
  console.error('\nsmoke test aborted:', error.message);
  process.exitCode = 1;
});
