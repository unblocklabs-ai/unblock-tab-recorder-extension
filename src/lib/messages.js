/**
 * Message protocol shared by the service worker and the offscreen document.
 *
 * Both contexts receive every `chrome.runtime.sendMessage` broadcast, so each
 * message carries an explicit `target` and every listener ignores messages that
 * are not addressed to it.
 */

export const OFFSCREEN_TARGET = 'offscreen';
export const WORKER_TARGET = 'service-worker';

export const MSG = {
  // service worker -> offscreen
  START_RECORDING: 'start-recording',
  STOP_RECORDING: 'stop-recording',
  REVOKE_BLOB: 'revoke-blob',

  // offscreen -> service worker
  RECORDING_READY: 'recording-ready',
  RECORDING_FAILED: 'recording-failed',
  STREAM_ENDED: 'stream-ended',

  // any extension context (action, future agent bridge) -> service worker
  TOGGLE_RECORDING: 'toggle-recording',
  GET_STATUS: 'get-status',
};
