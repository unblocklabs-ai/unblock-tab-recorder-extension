import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  EVENT,
  PREFERRED_MIME_TYPES,
  STATUS,
  buildFilename,
  busyReason,
  describeCaptureBlocker,
  describeError,
  extensionForMimeType,
  formatBytes,
  formatTimestamp,
  idleSession,
  pickMimeType,
  sanitizeTitle,
  toggleIntent,
  transition,
} from '../src/lib/recorder-core.js';

describe('state machine', () => {
  it('starts from idle', () => {
    assert.equal(transition(STATUS.IDLE, EVENT.START_REQUESTED), STATUS.STARTING);
  });

  it('reaches recording only through starting', () => {
    assert.equal(transition(STATUS.STARTING, EVENT.START_SUCCEEDED), STATUS.RECORDING);
    assert.equal(transition(STATUS.IDLE, EVENT.START_SUCCEEDED), null);
  });

  it('rejects a second start while recording (single-recording invariant)', () => {
    assert.equal(transition(STATUS.RECORDING, EVENT.START_REQUESTED), null);
    assert.equal(transition(STATUS.STARTING, EVENT.START_REQUESTED), null);
    assert.equal(transition(STATUS.STOPPING, EVENT.START_REQUESTED), null);
  });

  it('rejects a stop unless recording', () => {
    assert.equal(transition(STATUS.RECORDING, EVENT.STOP_REQUESTED), STATUS.STOPPING);
    assert.equal(transition(STATUS.IDLE, EVENT.STOP_REQUESTED), null);
    assert.equal(transition(STATUS.STOPPING, EVENT.STOP_REQUESTED), null);
  });

  it('returns to idle after a failed start or a settled stop', () => {
    assert.equal(transition(STATUS.STARTING, EVENT.START_FAILED), STATUS.IDLE);
    assert.equal(transition(STATUS.STOPPING, EVENT.STOP_SETTLED), STATUS.IDLE);
  });

  it('ignores unknown events and statuses', () => {
    assert.equal(transition(STATUS.IDLE, 'nonsense'), null);
    assert.equal(transition('nonsense', EVENT.START_REQUESTED), null);
  });

  it('starts life idle', () => {
    assert.equal(idleSession().status, STATUS.IDLE);
    assert.equal(idleSession().tabId, null);
  });
});

describe('toggleIntent', () => {
  it('maps each status to one action', () => {
    assert.equal(toggleIntent(STATUS.IDLE), 'start');
    assert.equal(toggleIntent(STATUS.RECORDING), 'stop');
    assert.equal(toggleIntent(STATUS.STARTING), 'busy');
    assert.equal(toggleIntent(STATUS.STOPPING), 'busy');
  });

  it('explains transient states but not stable ones', () => {
    assert.match(busyReason(STATUS.STARTING), /starting/);
    assert.match(busyReason(STATUS.STOPPING), /saved/);
    assert.equal(busyReason(STATUS.IDLE), null);
    assert.equal(busyReason(STATUS.RECORDING), null);
  });
});

describe('describeCaptureBlocker', () => {
  it('blocks pages Chrome refuses to capture', () => {
    for (const url of [
      'chrome://extensions',
      'chrome://newtab/',
      'devtools://devtools/bundled/x.html',
      'about:blank',
      'chrome-extension://abcdef/popup.html',
      'https://chromewebstore.google.com/detail/x',
      'https://chrome.google.com/webstore/detail/x',
    ]) {
      assert.ok(describeCaptureBlocker(url), `expected ${url} to be blocked`);
    }
  });

  it('allows ordinary pages', () => {
    for (const url of ['https://example.com/a?b=c', 'http://localhost:3000/', 'file:///tmp/page.html']) {
      assert.equal(describeCaptureBlocker(url), null, `expected ${url} to be allowed`);
    }
  });

  it('defers to tabCapture when the URL is unknown', () => {
    assert.equal(describeCaptureBlocker(undefined), null);
    assert.equal(describeCaptureBlocker(''), null);
  });

  it('is case insensitive on the scheme', () => {
    assert.ok(describeCaptureBlocker('CHROME://settings'));
  });
});

describe('sanitizeTitle', () => {
  it('keeps readable text', () => {
    assert.equal(sanitizeTitle('Example Domain'), 'Example-Domain');
  });

  it('strips path separators and shell-hostile characters', () => {
    assert.equal(sanitizeTitle('a/../../etc/passwd'), 'a-etc-passwd');
    assert.equal(sanitizeTitle('rm -rf ~/ && echo "x"'), 'rm-rf-echo-x');
    assert.equal(sanitizeTitle('..'), 'tab');
  });

  it('strips control characters', () => {
    assert.equal(sanitizeTitle(['a', 'b', 'c'].join(String.fromCharCode(0)) + String.fromCharCode(31, 127)), 'a-b-c');
  });

  it('collapses separators and trims them from both ends', () => {
    assert.equal(sanitizeTitle('  ***hello***world***  '), 'hello-world');
  });

  it('transliterates accents rather than dropping the word', () => {
    assert.equal(sanitizeTitle('Café Münster'), 'Cafe-Munster');
  });

  it('falls back when nothing survives', () => {
    assert.equal(sanitizeTitle(''), 'tab');
    assert.equal(sanitizeTitle(undefined), 'tab');
    assert.equal(sanitizeTitle('日本語'), 'tab');
    assert.equal(sanitizeTitle('!!!'), 'tab');
  });

  it('truncates without leaving a trailing separator', () => {
    // Slicing at 60 would land exactly on the separator.
    assert.equal(sanitizeTitle('a'.repeat(59) + ' ' + 'b'.repeat(20)), 'a'.repeat(59));
    assert.equal(sanitizeTitle('a'.repeat(40) + ' ' + 'b'.repeat(40)).length, 60);
    assert.ok(sanitizeTitle('x'.repeat(200)).length <= 60);
    assert.equal(sanitizeTitle('long title here', 6), 'long-t');
  });
});

describe('filenames', () => {
  it('pads every timestamp field', () => {
    assert.equal(formatTimestamp(new Date(2026, 0, 5, 9, 8, 7)), '2026-01-05_09-08-07');
    assert.equal(formatTimestamp(new Date(2026, 11, 31, 23, 59, 59)), '2026-12-31_23-59-59');
  });

  it('builds a sortable, sanitized, relative path', () => {
    const filename = buildFilename({
      title: 'Example Domain',
      date: new Date(2026, 7, 19, 14, 3, 9),
      mimeType: 'video/mp4;codecs=avc1.42001E,mp4a.40.2',
    });
    assert.equal(filename, 'tab-recordings/2026-08-19_14-03-09_Example-Domain.mp4');
  });

  it('never escapes the downloads directory', () => {
    const filename = buildFilename({ title: '../../../etc/passwd', date: new Date(2026, 7, 19, 1, 2, 3) });
    assert.ok(!filename.includes('..'), filename);
    assert.ok(filename.startsWith('tab-recordings/'), filename);
    assert.ok(filename.endsWith('.webm'), filename);
  });

  it('uses the extension matching the recorded container', () => {
    assert.equal(extensionForMimeType('video/mp4;codecs=avc1'), 'mp4');
    assert.equal(extensionForMimeType('VIDEO/MP4'), 'mp4');
    assert.equal(extensionForMimeType('video/webm;codecs=vp9,opus'), 'webm');
    assert.equal(extensionForMimeType(''), 'webm');
  });
});

describe('pickMimeType', () => {
  it('prefers the first supported candidate', () => {
    assert.equal(pickMimeType(PREFERRED_MIME_TYPES, () => true), 'video/mp4;codecs=avc1.42001E,mp4a.40.2');
  });

  it('falls back through the list', () => {
    const supported = new Set(['video/webm']);
    assert.equal(pickMimeType(PREFERRED_MIME_TYPES, (t) => supported.has(t)), 'video/webm');
  });

  it('returns empty so the browser can choose when nothing matches', () => {
    assert.equal(pickMimeType(PREFERRED_MIME_TYPES, () => false), '');
  });

  it('offers MP4 before WebM fallbacks', () => {
    const firstWebm = PREFERRED_MIME_TYPES.findIndex((type) => type.startsWith('video/webm'));
    assert.ok(firstWebm > 0);
    for (const type of PREFERRED_MIME_TYPES.slice(0, firstWebm)) assert.ok(type.startsWith('video/mp4'), type);
    for (const type of PREFERRED_MIME_TYPES.slice(firstWebm)) assert.ok(type.startsWith('video/webm'), type);
  });
});

describe('formatting helpers', () => {
  it('formats byte sizes', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(-1), '0 B');
    assert.equal(formatBytes(NaN), '0 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
    assert.equal(formatBytes(20 * 1024 * 1024), '20 MB');
  });

  it('describes errors from anything throwable', () => {
    assert.equal(describeError(new Error('boom')), 'boom');
    assert.equal(describeError(new DOMException('denied', 'NotAllowedError')), 'NotAllowedError: denied');
    assert.equal(describeError('plain string'), 'plain string');
    assert.equal(describeError(null), 'Unknown error');
  });
});
