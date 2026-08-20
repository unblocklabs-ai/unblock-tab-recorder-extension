/**
 * The extension badge is the only status surface: this extension deliberately
 * has no popup so that a recording can be driven entirely from the keyboard.
 *
 * Badge state is browser UI state, so it survives service worker suspension.
 * There is no timer that clears it - a terminal badge (saved / error) stays put
 * until the next toggle, so a status is never missed by looking away.
 */

const COLORS = {
  recording: '#d93025', // red
  busy: '#f9ab00', // amber
  saved: '#188038', // green
  error: '#c5221f', // dark red
};

async function setBadge(text, backgroundColor, title) {
  await Promise.all([
    chrome.action.setBadgeText({ text }),
    chrome.action.setBadgeBackgroundColor({ color: backgroundColor }),
    chrome.action.setBadgeTextColor({ color: '#ffffff' }),
    chrome.action.setTitle({ title }),
  ]);
}

export async function showIdle() {
  await setBadge('', COLORS.saved, 'Tab Recorder - idle. Press the shortcut to record this tab.');
}

export async function showBusy(label) {
  await setBadge('...', COLORS.busy, `Tab Recorder - ${label}`);
}

export async function showRecording(tabTitle) {
  await setBadge('REC', COLORS.recording, `Tab Recorder - RECORDING${tabTitle ? `: ${tabTitle}` : ''}`);
}

export async function showSaved(filename, size) {
  await setBadge('OK', COLORS.saved, `Tab Recorder - saved ${filename} (${size})`);
}

export async function showError(message) {
  await setBadge('ERR', COLORS.error, `Tab Recorder - error: ${message}`);
}
