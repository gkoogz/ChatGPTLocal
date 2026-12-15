const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { startUpdates } = require('../updates');

test('a failed check recovers and only a ready, approved update installs once', async t => {
  const updater = new EventEmitter();
  const installs = [];
  const prompts = [];
  let checks = 0;
  updater.checkForUpdates = async () => {
    if (++checks === 1) throw new Error('offline');
    updater.emit('update-downloaded', { version: '0.1.0-beta.21' });
  };
  updater.quitAndInstall = (...args) => installs.push(args);
  const updates = startUpdates({ updater, installDir: 'C:/Apps/ChatGPT Local',
    onReady: version => prompts.push(version), log() {} });
  t.after(updates.stop);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.allowPrerelease, true);
  assert.equal(updater.allowDowngrade, false);
  assert.equal(updater.installDirectory, 'C:/Apps/ChatGPT Local');
  await updates.check();
  updates.install();
  assert.deepEqual(installs, []);
  await updates.check();
  await updates.check();
  assert.deepEqual(prompts, ['0.1.0-beta.21']);
  assert.deepEqual(installs, []);
  updates.install();
  updates.install();
  assert.deepEqual(installs, [[true, true]]);
});
