/**
 * The offscreen recorder.
 *
 * MediaRecorder needs a DOM context, and the service worker can be suspended
 * mid-recording, so all capture work happens here. The service worker hands
 * over a tabCapture stream ID and gets back a blob URL when recording stops.
 *
 * This document only ever consumes a stream ID minted by the service worker
 * from chrome.tabCapture. It never calls getUserMedia for a real device, so no
 * microphone or camera permission is ever requested.
 */

import { MSG, OFFSCREEN_TARGET } from '../lib/messages.js';
import { PREFERRED_MIME_TYPES, describeError, pickMimeType } from '../lib/recorder-core.js';

const LOG_PREFIX = '[tab-recorder:offscreen]';
const TIMESLICE_MS = 1000; // flush a chunk every second to bound data loss

/** @type {{ recorder: MediaRecorder, stream: MediaStream, audioContext: AudioContext | null, chunks: Blob[], startedAt: number, mimeType: string } | null} */
let active = null;
// True once finalize() has handed a blob to the service worker. When the
// recorded tab closes, the tracks end and MediaRecorder stops on its own, so
// finalization can already be in flight by the time the stop request arrives.
// Without this flag that request looks like "nothing was recording", and the
// caller would tear down the offscreen document - taking the blob URL with it
// before the download had finished reading it.
let finalized = false;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== OFFSCREEN_TARGET) return false;

  switch (message.type) {
    case MSG.START_RECORDING:
      startRecording(message).then(sendResponse, (error) =>
        sendResponse({ ok: false, error: describeError(error) }),
      );
      return true;
    case MSG.STOP_RECORDING:
      sendResponse(stopRecording());
      return false;
    case MSG.REVOKE_BLOB:
      URL.revokeObjectURL(message.blobUrl);
      finalized = false; // the blob has been consumed; nothing is in flight now
      sendResponse({ ok: true });
      return false;
    default:
      return false;
  }
});

/**
 * @param {{ streamId: string, includeAudio: boolean }} params
 */
async function startRecording({ streamId, includeAudio }) {
  if (active) return { ok: false, error: 'The offscreen recorder is already recording.' };
  finalized = false;

  let warning = null;
  let stream;
  try {
    stream = await getTabStream(streamId, includeAudio);
  } catch (error) {
    if (!includeAudio) throw error;
    // Some tabs refuse the audio constraint (for example when no audio device
    // is available). Video-only is better than no recording at all.
    warning = `Tab audio unavailable (${describeError(error)}); recording video only.`;
    console.warn(LOG_PREFIX, warning);
    stream = await getTabStream(streamId, false);
  }

  const audioTracks = stream.getAudioTracks();
  // Capturing tab audio silently mutes the tab, so route it back to the
  // speakers. This is playback of already-captured audio, not a new capture.
  const audioContext = audioTracks.length ? new AudioContext() : null;
  if (audioContext) {
    audioContext.createMediaStreamSource(new MediaStream(audioTracks)).connect(audioContext.destination);
  }

  const mimeType = pickMimeType(PREFERRED_MIME_TYPES, (type) => MediaRecorder.isTypeSupported(type));
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks = [];

  recorder.ondataavailable = (event) => {
    if (event.data?.size) chunks.push(event.data);
  };
  recorder.onerror = (event) => {
    console.error(LOG_PREFIX, 'MediaRecorder error', event.error);
    notifyWorker({ type: MSG.RECORDING_FAILED, error: describeError(event.error) });
    cleanup();
  };
  recorder.onstop = finalize;

  // The tab closing, crashing, or the user hitting Chrome's stop-sharing chip
  // all surface as the track ending.
  for (const track of stream.getTracks()) {
    track.addEventListener('ended', () => {
      if (!active) return;
      console.log(LOG_PREFIX, `${track.kind} track ended`);
      notifyWorker({ type: MSG.STREAM_ENDED, reason: `${track.kind}-track-ended` });
    });
  }

  active = { recorder, stream, audioContext, chunks, startedAt: Date.now(), mimeType: recorder.mimeType };
  recorder.start(TIMESLICE_MS);
  console.log(LOG_PREFIX, `recording started (mimeType=${recorder.mimeType}, audioTracks=${audioTracks.length})`);

  return { ok: true, mimeType: recorder.mimeType, hasAudio: audioTracks.length > 0, warning };
}

/**
 * Builds a tab-capture stream from a stream ID minted by the service worker.
 * `chromeMediaSource: 'tab'` is what restricts this to the target tab's own
 * content - it cannot reach the screen, another tab, a camera or a microphone.
 */
function getTabStream(streamId, includeAudio) {
  const constraints = {
    video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
  };
  if (includeAudio) {
    constraints.audio = { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } };
  }
  return navigator.mediaDevices.getUserMedia(constraints);
}

function stopRecording() {
  if (active) {
    if (active.recorder.state !== 'inactive') {
      active.recorder.stop(); // finalize() runs from the onstop handler
    } else {
      finalize();
    }
    return { ok: true, pending: true };
  }
  if (finalized) {
    // The recording already finalized itself; its blob is on its way to the
    // service worker. Report success so the caller waits for it.
    return { ok: true, pending: true, alreadyFinalized: true };
  }
  return { ok: false, error: 'The offscreen recorder is not recording.' };
}

function finalize() {
  if (!active) return;
  finalized = true;
  const { chunks, startedAt, mimeType } = active;
  const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
  const blobUrl = URL.createObjectURL(blob);
  const durationMs = Date.now() - startedAt;

  cleanup();
  console.log(LOG_PREFIX, `finalized ${blob.size} bytes after ${Math.round(durationMs / 1000)}s`);

  notifyWorker({
    type: MSG.RECORDING_READY,
    blobUrl,
    mimeType: blob.type,
    byteLength: blob.size,
    durationMs,
  });
}

/** Releases the capture so Chrome drops the tab's recording indicator. */
function cleanup() {
  if (!active) return;
  for (const track of active.stream.getTracks()) track.stop();
  active.audioContext?.close().catch(() => {});
  active = null;
}

function notifyWorker(message) {
  // The worker may be asleep; sending wakes it. Failures are logged, not
  // thrown, because there is nothing left to unwind here.
  chrome.runtime.sendMessage(message).catch((error) => {
    console.error(LOG_PREFIX, 'failed to notify the service worker', error);
  });
}
