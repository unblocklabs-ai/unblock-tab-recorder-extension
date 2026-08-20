import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = path.dirname(fileURLToPath(new URL('.', import.meta.url)));
const read = (relative) => readFileSync(path.join(root, relative), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const exists = (relative) => existsSync(path.join(root, relative));

describe('manifest', () => {
  it('is Manifest V3', () => {
    assert.equal(manifest.manifest_version, 3);
  });

  it('requests only the permissions the feature needs', () => {
    assert.deepEqual(
      [...manifest.permissions].sort(),
      ['activeTab', 'downloads', 'offscreen', 'storage', 'tabCapture'],
    );
  });

  it('requests no host permissions and no optional permissions', () => {
    assert.equal(manifest.host_permissions, undefined);
    assert.equal(manifest.optional_permissions, undefined);
    assert.equal(manifest.optional_host_permissions, undefined);
  });

  it('never asks for camera, microphone, or remote access', () => {
    const forbidden = ['audioCapture', 'videoCapture', 'desktopCapture', 'nativeMessaging', 'debugger'];
    for (const permission of forbidden) {
      assert.ok(!manifest.permissions.includes(permission), `unexpected permission: ${permission}`);
    }
    // No page may be opened to this extension by a website.
    assert.equal(manifest.externally_connectable, undefined);
  });

  it('declares a module service worker that exists', () => {
    assert.equal(manifest.background.type, 'module');
    assert.ok(exists(manifest.background.service_worker));
  });

  it('has an action with no popup so clicks reach onClicked', () => {
    assert.ok(manifest.action);
    assert.equal(manifest.action.default_popup, undefined);
  });

  it('declares a configurable toggle command with a suggested key', () => {
    const command = manifest.commands['toggle-recording'];
    assert.ok(command, 'toggle-recording command is missing');
    assert.ok(command.description);
    assert.ok(command.suggested_key.default);
    assert.ok(command.suggested_key.mac);
    // Chrome requires a modifier and rejects reserved combinations.
    for (const key of Object.values(command.suggested_key)) {
      assert.match(key, /^(Ctrl|Alt|Command|MacCtrl)\+/, `${key} needs a primary modifier`);
    }
  });

  it('points at icons that exist', () => {
    for (const file of [...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon)]) {
      assert.ok(exists(file), `missing icon: ${file}`);
    }
  });

  it('sets a minimum Chrome version that supports runtime.getContexts', () => {
    assert.ok(Number(manifest.minimum_chrome_version) >= 116);
  });
});

describe('source wiring', () => {
  const worker = read('src/service-worker.js');
  const controller = read('src/lib/recording-controller.js');
  const offscreen = read('src/offscreen/offscreen.js');

  it('ships the offscreen document the controller loads', () => {
    const match = controller.match(/OFFSCREEN_PATH = '([^']+)'/);
    assert.ok(match, 'OFFSCREEN_PATH not found');
    assert.ok(exists(match[1]), `missing offscreen document: ${match[1]}`);
  });

  it('registers every trigger against the same controller', () => {
    assert.match(worker, /chrome\.commands\.onCommand\.addListener/);
    assert.match(worker, /chrome\.action\.onClicked\.addListener/);
    assert.match(worker, /chrome\.runtime\.onMessage\.addListener/);
    assert.match(worker, /chrome\.tabs\.onRemoved\.addListener/);
    // Triggers delegate; they never drive capture or recording directly.
    assert.ok(!worker.includes('MediaRecorder'));
    assert.ok(!worker.includes('getMediaStreamId'));
    assert.ok(!worker.includes('chrome.offscreen'));
  });

  it('keeps capture constrained to the tab and never touches a device', () => {
    assert.match(offscreen, /chromeMediaSource: 'tab'/);
    assert.ok(!offscreen.includes("chromeMediaSource: 'desktop'"));
    assert.ok(!offscreen.includes('getDisplayMedia'));
    // The only getUserMedia call site must be the tab-constrained one.
    assert.equal(offscreen.match(/navigator\.mediaDevices\.getUserMedia/g).length, 1);
    assert.ok(!offscreen.includes('enumerateDevices'));
    assert.ok(!offscreen.includes('audio: true'));
    assert.ok(!offscreen.includes('video: true'));
  });

  it('sends nothing off the machine', () => {
    for (const [name, source] of Object.entries({ worker, controller, offscreen })) {
      for (const forbidden of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'navigator.sendBeacon']) {
        assert.ok(!source.includes(forbidden), `${name} must not use ${forbidden}`);
      }
    }
  });
});
