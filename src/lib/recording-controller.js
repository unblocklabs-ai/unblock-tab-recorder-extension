/**
 * The recording engine.
 *
 * This module owns the whole lifecycle - capture, offscreen document, saving,
 * badge and persisted state - and knows nothing about *why* it was called. Every
 * trigger (keyboard command, toolbar click, and later an agent bridge) calls the
 * same `toggle` / `start` / `stop` entry points and passes a `source` string
 * that is only used for logging. Adding a trigger must never mean touching this
 * file.
 */

import { MSG, OFFSCREEN_TARGET } from './messages.js';
import * as badge from './badge.js';
import {
  EVENT,
  STATUS,
  buildFilename,
  busyReason,
  describeCaptureBlocker,
  describeError,
  formatBytes,
  idleSession,
  toggleIntent,
  transition,
} from './recorder-core.js';

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
const SESSION_KEY = 'recordingSession';
const DOWNLOAD_TIMEOUT_MS = 60_000;
// How long a stop may stay unfinished across a worker restart before it is
// treated as lost. Generous: assembling a long recording takes real time.
const STOPPING_GRACE_MS = 120_000;
const LOG_PREFIX = '[tab-recorder]';

export function log(...args) {
  console.log(LOG_PREFIX, ...args);
}

export function logError(...args) {
  console.error(LOG_PREFIX, ...args);
}

// ---------------------------------------------------------------------------
// Persisted session state
//
// The service worker can be suspended at any moment while the offscreen
// document keeps recording, so the session lives in chrome.storage.session
// (memory-only, cleared when the browser closes) rather than in a module
// variable.
// ---------------------------------------------------------------------------

export async function readSession() {
  const stored = await chrome.storage.session.get(SESSION_KEY);
  return { ...idleSession(), ...(stored[SESSION_KEY] ?? {}) };
}

async function writeSession(session) {
  await chrome.storage.session.set({ [SESSION_KEY]: session });
  return session;
}

/**
 * Serializes control operations within one service worker lifetime so two
 * shortcut presses in the same tick cannot both pass the state check. Across
 * lifetimes, the persisted `starting` / `stopping` status is what rejects the
 * second request.
 */
let queue = Promise.resolve();
function serialize(operation) {
  const result = queue.then(operation, operation);
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

// ---------------------------------------------------------------------------
// Offscreen document
// ---------------------------------------------------------------------------

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return contexts.length > 0;
}

let creatingOffscreen = null;
async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK', 'BLOBS'],
        justification:
          'Runs MediaRecorder on the captured tab stream so recording survives service worker suspension.',
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function closeOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    await chrome.offscreen.closeDocument();
  }
}

async function sendToOffscreen(message) {
  return chrome.runtime.sendMessage({ ...message, target: OFFSCREEN_TARGET });
}

// ---------------------------------------------------------------------------
// Public control surface
// ---------------------------------------------------------------------------

/**
 * @param {{ source: string, tab?: chrome.tabs.Tab }} params
 * @returns {Promise<{ ok: boolean, action?: string, error?: string }>}
 */
export function toggle({ source, tab }) {
  return serialize(async () => {
    const session = await readSession();
    const intent = toggleIntent(session.status);
    if (intent === 'start') return startUnguarded({ source, tab });
    if (intent === 'stop') return stopUnguarded({ reason: `${source}-stop` });

    const reason = busyReason(session.status);
    log(`toggle from ${source} ignored: ${reason}`);
    return { ok: false, action: 'busy', error: reason };
  });
}

export function start({ source, tab }) {
  return serialize(() => startUnguarded({ source, tab }));
}

export function stop({ reason }) {
  return serialize(() => stopUnguarded({ reason }));
}

export async function getStatus() {
  const session = await readSession();
  return {
    status: session.status,
    tabId: session.tabId,
    tabTitle: session.tabTitle,
    startedAt: session.startedAt,
    source: session.source,
    lastError: session.lastError,
  };
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function startUnguarded({ source, tab }) {
  const session = await readSession();
  if (!transition(session.status, EVENT.START_REQUESTED)) {
    const reason = busyReason(session.status) ?? 'A recording is already running.';
    log(`start from ${source} rejected: ${reason}`);
    return { ok: false, action: 'start', error: reason };
  }

  await writeSession({ ...idleSession(), status: STATUS.STARTING, source });
  await badge.showBusy('starting');

  try {
    const targetTab = tab ?? (await getActiveTab());
    if (!targetTab?.id) throw new Error('No active tab to record.');

    const blocker = describeCaptureBlocker(targetTab.url);
    if (blocker) throw new Error(blocker);

    // Requires an active invocation on this tab (activeTab), which the keyboard
    // command and the toolbar click both grant. See docs/agent-control-bridge.md.
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: targetTab.id });

    await ensureOffscreenDocument();
    const response = await sendToOffscreen({
      type: MSG.START_RECORDING,
      streamId,
      includeAudio: true,
    });
    if (!response?.ok) {
      throw new Error(response?.error ?? 'The offscreen recorder did not start.');
    }

    await writeSession({
      ...idleSession(),
      status: STATUS.RECORDING,
      tabId: targetTab.id,
      tabTitle: targetTab.title ?? '',
      startedAt: Date.now(),
      source,
    });
    await badge.showRecording(targetTab.title);
    log(
      `recording started (source=${source}, tabId=${targetTab.id}, audio=${response.hasAudio}, mimeType=${response.mimeType || 'browser default'})`,
    );
    if (response.warning) log(`warning: ${response.warning}`);
    return { ok: true, action: 'start', tabId: targetTab.id };
  } catch (error) {
    const message = describeError(error);
    logError(`failed to start recording (source=${source}):`, error);
    await teardownAfterFailure(message);
    return { ok: false, action: 'start', error: message };
  }
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

// ---------------------------------------------------------------------------
// Stop
// ---------------------------------------------------------------------------

async function stopUnguarded({ reason }) {
  const session = await readSession();
  if (!transition(session.status, EVENT.STOP_REQUESTED)) {
    log(`stop (${reason}) ignored: status is ${session.status}`);
    return { ok: false, action: 'stop', error: `Not recording (status: ${session.status}).` };
  }

  await writeSession({ ...session, status: STATUS.STOPPING, stopReason: reason, stoppingSince: Date.now() });
  await badge.showBusy('saving');
  log(`stopping recording (reason=${reason})`);

  try {
    const response = await sendToOffscreen({ type: MSG.STOP_RECORDING });
    if (!response?.ok) {
      throw new Error(response?.error ?? 'The offscreen recorder did not stop.');
    }
    if (response.alreadyFinalized) {
      // The tab closed, so the recorder stopped itself before this request
      // arrived. Its blob is already on the way; do not tear anything down.
      log('the recorder had already finalized; waiting for its blob');
    }
    // The recording is finalized asynchronously; handleRecordingReady() below
    // completes the transition when the blob arrives.
    return { ok: true, action: 'stop' };
  } catch (error) {
    const message = describeError(error);
    logError(`failed to stop cleanly (reason=${reason}):`, error);
    await teardownAfterFailure(message);
    return { ok: false, action: 'stop', error: message };
  }
}

/**
 * Stops only if the given tab is the one being recorded. Used by the tab-close
 * listener so an unrelated tab closing is a no-op.
 */
export function stopIfRecordingTab(tabId, reason) {
  return serialize(async () => {
    const session = await readSession();
    if (session.tabId !== tabId) return { ok: false, action: 'stop', error: 'Not the recorded tab.' };
    if (session.status !== STATUS.RECORDING) {
      // Nothing to save yet, but the session must not stay pinned to a dead tab.
      if (session.status === STATUS.STARTING) {
        await teardownAfterFailure('The recorded tab closed while starting.');
      }
      return { ok: false, action: 'stop', error: `Status is ${session.status}.` };
    }
    return stopUnguarded({ reason });
  });
}

// ---------------------------------------------------------------------------
// Completion handlers, driven by messages from the offscreen document
// ---------------------------------------------------------------------------

/** @param {{ blobUrl: string, mimeType: string, byteLength: number, durationMs: number }} payload */
export function handleRecordingReady(payload) {
  return serialize(async () => {
    const session = await readSession();
    const { blobUrl, mimeType, byteLength, durationMs } = payload;

    try {
      if (!byteLength) throw new Error('The recording contained no data.');

      const filename = buildFilename({ title: session.tabTitle, date: new Date(), mimeType });
      const downloadId = await chrome.downloads.download({ url: blobUrl, filename, saveAs: false });
      // The blob URL must stay alive until Chrome has finished reading it, so
      // wait for completion before revoking and tearing down the offscreen doc.
      const finalState = await waitForDownload(downloadId);
      if (finalState === 'interrupted') throw new Error(`The download of ${filename} was interrupted.`);

      const size = formatBytes(byteLength);
      log(
        `saved ${filename} (${size}, ${Math.round(durationMs / 1000)}s, ${mimeType}, download id ${downloadId})`,
      );
      await badge.showSaved(filename, size);
      return { ok: true, filename, byteLength };
    } catch (error) {
      const message = describeError(error);
      logError('failed to save the recording:', error);
      await badge.showError(message);
      return { ok: false, error: message };
    } finally {
      await revokeBlob(blobUrl);
      await closeOffscreenDocument();
      const current = await readSession();
      await writeSession({
        ...idleSession(),
        status: transition(current.status, EVENT.STOP_SETTLED) ?? STATUS.IDLE,
      });
    }
  });
}

/** The offscreen document hit an unrecoverable error. */
export function handleRecordingFailed({ error }) {
  return serialize(async () => {
    const message = describeError(error);
    logError('the offscreen recorder reported a failure:', message);
    await teardownAfterFailure(message);
    return { ok: false, error: message };
  });
}

/**
 * The capture stream ended on its own - the tab closed, crashed, or the user
 * clicked Chrome's "Stop sharing" affordance. Whatever was captured so far is
 * still worth saving, so this stops cleanly rather than discarding it.
 */
export function handleStreamEnded({ reason }) {
  return serialize(async () => {
    const session = await readSession();
    if (session.status !== STATUS.RECORDING) return { ok: false };
    log(`capture stream ended (${reason}); saving what was captured`);
    return stopUnguarded({ reason: `stream-ended:${reason}` });
  });
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

async function teardownAfterFailure(message) {
  try {
    await sendToOffscreen({ type: MSG.STOP_RECORDING });
  } catch {
    // The offscreen document may already be gone; that is the state we want.
  }
  await closeOffscreenDocument().catch((error) => logError('failed to close offscreen doc:', error));
  await writeSession({ ...idleSession(), lastError: message });
  await badge.showError(message);
}

/**
 * Runs on every service worker wake-up.
 *
 * The worker is a fresh instance each time, so any promise that was mid-flight
 * when it was suspended is gone. Only `recording` can legitimately outlive a
 * restart - the offscreen document keeps going on its own. Every other non-idle
 * status means a transition was interrupted and will never complete, and must be
 * cleared, or the extension would refuse to ever start again.
 */
export async function reconcile() {
  const session = await readSession();
  if (session.status === STATUS.IDLE) return;

  const offscreenAlive = await hasOffscreenDocument();

  if (session.status === STATUS.RECORDING && offscreenAlive) {
    await badge.showRecording(session.tabTitle); // still going; re-assert the badge
    return;
  }

  // A stop is finalized by a message from the offscreen document, which will
  // wake this worker again. Give that message a chance to arrive before
  // deciding the stop is lost.
  if (session.status === STATUS.STOPPING && offscreenAlive) {
    const stuckFor = Date.now() - (session.stoppingSince ?? 0);
    if (stuckFor < STOPPING_GRACE_MS) {
      log(`a stop is still finalizing (${Math.round(stuckFor / 1000)}s); leaving it alone`);
      return;
    }
    logError(`a stop has been finalizing for ${Math.round(stuckFor / 1000)}s; giving up on it`);
  }

  const message =
    session.status === STATUS.RECORDING
      ? 'The previous recording was interrupted.'
      : `The previous recording did not finish ${session.status === STATUS.STARTING ? 'starting' : 'saving'}.`;
  logError(`stale session recovered: status was "${session.status}", offscreen document ${offscreenAlive ? 'alive' : 'gone'}`);
  await closeOffscreenDocument().catch((error) => logError('failed to close offscreen doc:', error));
  await writeSession({ ...idleSession(), lastError: message });
  await badge.showError(message);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function revokeBlob(blobUrl) {
  try {
    await sendToOffscreen({ type: MSG.REVOKE_BLOB, blobUrl });
  } catch {
    // Closing the offscreen document releases the blob anyway.
  }
}

/**
 * @returns {Promise<'complete' | 'interrupted'>} resolves when the download
 *   settles, or 'complete' optimistically if it takes longer than the timeout.
 */
function waitForDownload(downloadId) {
  return new Promise((resolve) => {
    let timer = null;
    const finish = (state) => {
      chrome.downloads.onChanged.removeListener(onChanged);
      if (timer) clearTimeout(timer);
      resolve(state);
    };
    function onChanged(delta) {
      if (delta.id !== downloadId || !delta.state) return;
      if (delta.state.current === 'complete') finish('complete');
      if (delta.state.current === 'interrupted') finish('interrupted');
    }
    chrome.downloads.onChanged.addListener(onChanged);
    timer = setTimeout(() => {
      logError(`timed out waiting for download ${downloadId}; releasing the blob anyway`);
      finish('complete');
    }, DOWNLOAD_TIMEOUT_MS);

    // The download may already have completed before the listener was attached.
    chrome.downloads.search({ id: downloadId }, (items) => {
      const state = items?.[0]?.state;
      if (state === 'complete') finish('complete');
      if (state === 'interrupted') finish('interrupted');
    });
  });
}
