// The update state of the desktop app, against a stand-in for electron-updater. test/update-smoke.mjs does a real update.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUpdater } from '../desktop/updater.cjs';

/** What GitHub offers can change between checks: a version, or an Error for the check or for the download. */
function setup({ latest = '1.0.0', manual = false, active = true } = {}) {
  const github = { latest, download: async () => {}, checks: 0, downloads: 0 };
  const autoUpdater = {
    autoDownload: true,
    isUpdaterActive: () => active,
    async checkForUpdates() {
      github.checks++;
      if (github.latest instanceof Error) throw github.latest;
      const isUpdateAvailable = github.latest !== '1.0.0';
      const get = isUpdateAvailable && this.autoDownload;
      if (get) github.downloads++;
      return { isUpdateAvailable, updateInfo: { version: github.latest }, downloadPromise: get ? github.download() : null };
    },
  };
  const seen = [];
  return { github, seen, updater: createUpdater({ autoUpdater, manual, onChange: (s) => seen.push(s) }) };
}

test('a newer version is downloaded and then ready, and each step is announced', async () => {
  const { updater, seen } = setup({ latest: '1.1.0' });
  assert.deepEqual(updater.state, { kind: 'idle' });
  await updater.check();
  assert.deepEqual(updater.state, { kind: 'ready', version: '1.1.0' });
  assert.deepEqual(seen, [{ kind: 'checking' }, { kind: 'downloading', version: '1.1.0' }, { kind: 'ready', version: '1.1.0' }]);
});

test('where the app cannot install by itself, a newer version is available and not downloaded', async () => {
  const { updater, github } = setup({ latest: '1.1.0', manual: true });
  await updater.check();
  assert.deepEqual(updater.state, { kind: 'available', version: '1.1.0' });
  assert.equal(github.downloads, 0);
  // Offline at the next check: the user can still get it.
  github.latest = new Error('net::ERR_INTERNET_DISCONNECTED');
  await updater.check();
  assert.deepEqual(updater.state, { kind: 'available', version: '1.1.0' });
});

test('the same version is current, and a later check finds the next one', async () => {
  const { updater, github } = setup();
  await updater.check();
  assert.deepEqual(updater.state, { kind: 'current' });
  github.latest = '1.1.0';
  await updater.check();
  assert.deepEqual(updater.state, { kind: 'ready', version: '1.1.0' });
});

test('a failed check or download is reported in one short line, and a later check recovers', async () => {
  const { updater, github } = setup({ latest: new Error(`Cannot parse releases feed: ${'x'.repeat(500)}\nXML:\n<feed/>`) });
  await updater.check();
  assert.equal(updater.state.kind, 'failed');
  assert.match(updater.state.message, /^Cannot parse releases feed: x+$/);
  assert.ok(updater.state.message.length <= 200);
  github.latest = '1.1.0';
  github.download = async () => { throw new Error('sha512 checksum mismatch'); };
  await updater.check();
  assert.deepEqual(updater.state, { kind: 'failed', message: 'sha512 checksum mismatch' });
  github.download = async () => {};
  await updater.check();
  assert.deepEqual(updater.state, { kind: 'ready', version: '1.1.0' });
});

test('one check at a time, and none once a version is ready', async () => {
  const { updater, github } = setup({ latest: '1.1.0' });
  let finish;
  github.download = () => new Promise((resolve) => (finish = resolve));
  const first = updater.check();
  await updater.check();
  while (!finish) await new Promise(setImmediate);
  assert.deepEqual(updater.state, { kind: 'downloading', version: '1.1.0' });
  await updater.check();
  finish();
  await first;
  github.latest = '1.2.0';
  await updater.check();
  assert.deepEqual(updater.state, { kind: 'ready', version: '1.1.0' });
  assert.equal(github.checks, 1);
});

test('off in a build that cannot update itself, also when asked to check', async () => {
  const { updater, github } = setup({ latest: '1.1.0', active: false });
  await updater.check();
  assert.deepEqual(updater.state, { kind: 'off' });
  assert.equal(github.checks, 0);
});
