/**
 * Trigger wiring only.
 *
 * Every trigger below funnels into the same controller entry points. The
 * recording engine lives in lib/recording-controller.js and has no knowledge of
 * which trigger fired, so a future agent bridge plugs in here as one more
 * listener without touching the engine.
 *
 * Triggers today:
 *   1. chrome.commands  - the configurable keyboard shortcut (primary)
 *   2. chrome.action    - clicking the toolbar icon (no popup by design)
 *   3. chrome.runtime   - messages from other extension contexts
 *
 * Lifecycle listeners (tab closed, offscreen reports) also live here.
 */

import { MSG, OFFSCREEN_TARGET } from './lib/messages.js';
import * as controller from './lib/recording-controller.js';

const TOGGLE_COMMAND = 'toggle-recording';

// --- Trigger 1: keyboard shortcut -----------------------------------------
// Invoking a command grants activeTab for the tab it was pressed in, which is
// what makes chrome.tabCapture legal here.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== TOGGLE_COMMAND) return;
  controller.toggle({ source: 'command', tab });
});

// --- Trigger 2: toolbar click ---------------------------------------------
// The manifest declares no default_popup, so clicks reach this listener.
chrome.action.onClicked.addListener((tab) => {
  controller.toggle({ source: 'action', tab });
});

// --- Trigger 3: runtime messages ------------------------------------------
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Offscreen-bound messages are broadcast to this context too; ignore them.
  if (!message || message.target === OFFSCREEN_TARGET) return false;

  const handled = route(message, sender);
  if (!handled) return false;

  handled.then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
  return true; // keep the message channel open for the async response
});

function route(message, sender) {
  switch (message.type) {
    case MSG.RECORDING_READY:
      return controller.handleRecordingReady(message);
    case MSG.RECORDING_FAILED:
      return controller.handleRecordingFailed(message);
    case MSG.STREAM_ENDED:
      return controller.handleStreamEnded(message);
    case MSG.GET_STATUS:
      return controller.getStatus();
    case MSG.TOGGLE_RECORDING:
      // Reserved for an in-extension trigger. Only same-extension senders reach
      // this listener (no externally_connectable in the manifest), and a future
      // agent bridge must still authenticate before calling in - see
      // docs/agent-control-bridge.md.
      return controller.toggle({ source: message.source ?? `message:${sender.id ?? 'unknown'}` });
    default:
      return null;
  }
}

// --- Lifecycle ------------------------------------------------------------

// If the tab being recorded goes away, save what was captured instead of
// leaving the extension pinned to a dead tab.
chrome.tabs.onRemoved.addListener((tabId) => {
  controller.stopIfRecordingTab(tabId, 'tab-closed');
});

chrome.runtime.onInstalled.addListener(({ reason }) => {
  controller.log(`installed (${reason})`);
});

// Runs on every worker wake-up, including after a suspension mid-recording.
controller.reconcile().catch((error) => controller.logError('reconcile failed:', error));

// --- Debug seam -----------------------------------------------------------
// Exposes the controller on the worker's global scope so scripts/smoke-test.mjs
// can drive a real recording over the DevTools protocol. This adds no attack
// surface: web pages cannot reach a service worker's global scope, and anything
// that can evaluate here (a --remote-debugging-port client, or extension code
// itself) already has full control of the extension.
globalThis.tabRecorder = controller;
