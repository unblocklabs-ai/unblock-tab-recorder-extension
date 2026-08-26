/**
 * Pure recording logic: state machine, filename building, codec selection and
 * capture pre-flight checks.
 *
 * Nothing in this module touches `chrome.*` or the DOM, so it can be unit
 * tested under plain Node.
 */

/** @typedef {'idle' | 'starting' | 'recording' | 'stopping'} RecordingStatus */

export const STATUS = {
  IDLE: 'idle',
  STARTING: 'starting',
  RECORDING: 'recording',
  STOPPING: 'stopping',
};

export const EVENT = {
  START_REQUESTED: 'start-requested',
  START_SUCCEEDED: 'start-succeeded',
  START_FAILED: 'start-failed',
  STOP_REQUESTED: 'stop-requested',
  STOP_SETTLED: 'stop-settled',
};

const TRANSITIONS = {
  [STATUS.IDLE]: {
    [EVENT.START_REQUESTED]: STATUS.STARTING,
  },
  [STATUS.STARTING]: {
    [EVENT.START_SUCCEEDED]: STATUS.RECORDING,
    [EVENT.START_FAILED]: STATUS.IDLE,
  },
  [STATUS.RECORDING]: {
    [EVENT.STOP_REQUESTED]: STATUS.STOPPING,
  },
  [STATUS.STOPPING]: {
    [EVENT.STOP_SETTLED]: STATUS.IDLE,
  },
};

/**
 * @param {RecordingStatus} status
 * @param {string} event
 * @returns {RecordingStatus | null} the next status, or null if the event is
 *   not legal in this status. Rejecting illegal events is what prevents a
 *   second simultaneous recording.
 */
export function transition(status, event) {
  return TRANSITIONS[status]?.[event] ?? null;
}

/** A session record with no recording in flight. */
export function idleSession() {
  return {
    status: STATUS.IDLE,
    tabId: null,
    tabTitle: '',
    startedAt: null,
    source: null,
    stopReason: null,
    stoppingSince: null,
    lastError: null,
  };
}

/**
 * Why a toggle request cannot proceed right now, or null when it can.
 * @param {RecordingStatus} status
 */
export function busyReason(status) {
  if (status === STATUS.STARTING) return 'A recording is already starting.';
  if (status === STATUS.STOPPING) return 'The previous recording is still being saved.';
  return null;
}

/**
 * What a toggle should do from the current status.
 * @param {RecordingStatus} status
 * @returns {'start' | 'stop' | 'busy'}
 */
export function toggleIntent(status) {
  if (status === STATUS.IDLE) return 'start';
  if (status === STATUS.RECORDING) return 'stop';
  return 'busy';
}

const BLOCKED_SCHEMES = ['chrome:', 'chrome-untrusted:', 'devtools:', 'edge:', 'about:'];

/**
 * Pages Chrome refuses to capture. Detecting them up front produces a useful
 * message instead of an opaque tabCapture failure.
 * @param {string | undefined} url
 * @returns {string | null} reason the tab cannot be captured, or null
 */
export function describeCaptureBlocker(url) {
  if (!url) return null; // No host access yet - let tabCapture decide.
  const scheme = url.slice(0, url.indexOf(':') + 1).toLowerCase();
  if (BLOCKED_SCHEMES.includes(scheme)) {
    return `Chrome does not allow capturing ${scheme}// pages.`;
  }
  if (scheme === 'chrome-extension:') {
    return 'Chrome does not allow capturing extension pages.';
  }
  if (
    url.startsWith('https://chromewebstore.google.com') ||
    url.startsWith('https://chrome.google.com/webstore')
  ) {
    return 'Chrome does not allow capturing the Chrome Web Store.';
  }
  return null;
}

/** Ordered by preference; the first supported entry wins. */
export const PREFERRED_MIME_TYPES = [
  'video/mp4;codecs=avc1.42001E,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4;codecs=avc1',
  'video/mp4',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9',
  'video/webm',
];

/**
 * @param {string[]} candidates
 * @param {(type: string) => boolean} isSupported
 * @returns {string} the first supported type, or '' to let the browser choose.
 */
export function pickMimeType(candidates, isSupported) {
  for (const candidate of candidates) {
    if (isSupported(candidate)) return candidate;
  }
  return '';
}

// Control characters, which are legal in a tab title but not in a filename.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
// Combining diacritics left behind by NFKD normalization.
const COMBINING_MARKS = /[\u0300-\u036f]/g;

/**
 * Reduces a tab title to a safe filename fragment.
 * @param {string | undefined} title
 * @param {number} maxLength
 */
export function sanitizeTitle(title, maxLength = 60) {
  const cleaned = String(title ?? '')
    .replace(CONTROL_CHARS, ' ')
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/^-+|-+$/g, '');
  return cleaned || 'tab';
}

/**
 * Local-time timestamp that sorts lexicographically and is filename safe.
 * @param {Date} date
 */
export function formatTimestamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
  );
}

export const DOWNLOAD_DIRECTORY = 'tab-recordings';

/** Returns the filename extension matching a MediaRecorder MIME type. */
export function extensionForMimeType(mimeType) {
  return String(mimeType ?? '').toLowerCase().startsWith('video/mp4') ? 'mp4' : 'webm';
}

/**
 * @param {{ title?: string, date: Date, mimeType?: string, directory?: string }} params
 * @returns {string} a relative path safe for chrome.downloads.download
 */
export function buildFilename({ title, date, mimeType, directory = DOWNLOAD_DIRECTORY }) {
  const extension = extensionForMimeType(mimeType);
  return `${directory}/${formatTimestamp(date)}_${sanitizeTitle(title)}.${extension}`;
}

/** @param {number} bytes */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 10 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}

/** Normalizes anything thrown into a short, badge-friendly message. */
export function describeError(error) {
  if (!error) return 'Unknown error';
  if (typeof error === 'string') return error;
  const name = error.name && error.name !== 'Error' ? `${error.name}: ` : '';
  return `${name}${error.message ?? String(error)}`;
}
