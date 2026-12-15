const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { watchContents } = require('../recovery');

function fixture(options = {}) {
  const contents = new EventEmitter();
  contents.isDestroyed = () => false;
  contents.forcefullyCrashRenderer = () => contents.emit('render-process-gone', {}, { reason: 'killed' });
  const pending = new Map();
  let id = 0;
  let loads = 0;
  let message;
  const recovery = watchContents(contents, {
    load: () => { loads++; return Promise.reject(new Error('offline')); },
    status: value => { message = value; },
    ...options,
  }, {
    setTimeout: (fn, delay) => { pending.set(++id, { fn, delay }); return id; },
    clearTimeout: key => pending.delete(key),
  });
  return { contents, recovery, pending, get loads() { return loads; }, get message() { return message; },
    tick(delay) { for (const [key, item] of [...pending]) if (item.delay === delay) { pending.delete(key); item.fn(); } },
  };
}

test('repeated crashes keep recovering at a slower cadence', async () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) {
    f.contents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.match(f.message, /Recovering/);
    f.tick(1000);
    await Promise.resolve();
    assert.equal(f.loads, i + (i < 2 ? 1 : 0));
    if (i >= 2) f.tick(9000);
    await Promise.resolve();
    assert.equal(f.loads, i + 1);
  }
});

test('slow verification remains interactive and is never automatically reloaded', () => {
  const f = fixture();
  f.contents.emit('did-start-loading');
  f.tick(45000);
  assert.match(f.message, /verification/);
  assert.equal(f.loads, 0);
  f.contents.emit('did-finish-load');
  assert.equal(f.message, '');
});

test('SPA and cancelled loads stop without finish-load and leave no banner', () => {
  const f = fixture();
  f.contents.emit('did-start-loading');
  assert.equal(f.message, '');
  f.tick(45000);
  assert.match(f.message, /Taking longer/);
  f.contents.emit('did-stop-loading');
  assert.equal(f.message, '');
  f.contents.emit('did-start-loading');
  f.contents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', '', true);
  f.contents.emit('did-stop-loading');
  assert.equal(f.message, '');
  assert.equal(f.pending.size, 0);
});

test('stop-loading preserves failure and renderer recovery notices', () => {
  const f = fixture();
  f.contents.emit('did-start-loading');
  f.contents.emit('did-fail-load', {}, -7, 'ERR_TIMED_OUT', '', true);
  f.contents.emit('did-stop-loading');
  assert.match(f.message, /ERR_TIMED_OUT/);
  f.contents.emit('render-process-gone', {}, { reason: 'crashed' });
  f.contents.emit('did-stop-loading');
  assert.match(f.message, /Recovering/);
});

test('main-frame network failures are visible; aborted navigations and iframe errors are ignored', () => {
  const f = fixture();
  f.contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', '', true);
  assert.match(f.message, /ERR_NAME_NOT_RESOLVED/);
  f.contents.emit('did-finish-load'); // Chromium may finish its internal error document.
  assert.match(f.message, /ERR_NAME_NOT_RESOLVED/);
  const message = f.message;
  f.contents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', '', true);
  f.contents.emit('did-fail-load', {}, -7, 'ERR_TIMED_OUT', '', false);
  assert.equal(f.message, message);
});

test('closing cancels pending crash recovery', async () => {
  const f = fixture();
  f.contents.emit('render-process-gone', {}, { reason: 'crashed' });
  f.recovery.dispose();
  f.tick(1000);
  await Promise.resolve();
  assert.equal(f.loads, 0);
});

test('a hung renderer restarts automatically after a grace period', async () => {
  const f = fixture();
  f.contents.emit('unresponsive');
  assert.equal(f.loads, 0);
  f.tick(8000);
  f.tick(1000);
  await Promise.resolve();
  assert.equal(f.loads, 1);
});

test('a briefly unresponsive renderer stays open if it responds again', async () => {
  const f = fixture();
  f.contents.emit('unresponsive');
  f.contents.emit('responsive');
  f.tick(8000);
  f.tick(1000);
  await Promise.resolve();
  assert.equal(f.loads, 0);
  assert.equal(f.message, '');
});

test('an app-initiated first load with no response retries without an error event', async () => {
  const f = fixture();
  f.recovery.retry();
  f.contents.emit('did-start-loading');
  f.tick(9000);
  await Promise.resolve();
  assert.equal(f.loads, 2);
  assert.match(f.message, /No response yet/);
});

test('restoring while a transient error is waiting retries immediately only once', async () => {
  const f = fixture();
  f.contents.emit('did-fail-load', {}, -324, 'ERR_EMPTY_RESPONSE', '', true);
  f.recovery.retryIfWaiting();
  f.recovery.retryIfWaiting();
  await Promise.resolve();
  assert.equal(f.loads, 1);
  f.contents.emit('did-navigate', {}, 'https://chatgpt.com/', 200);
  f.recovery.retryIfWaiting();
  f.tick(9000);
  await Promise.resolve();
  assert.equal(f.loads, 1);
});

test('ChatGPT gateway failures retry, then leave a verification response open', async () => {
  const f = fixture({ retryGatewayError: url => url === 'https://chatgpt.com/' });
  f.contents.emit('did-navigate', {}, 'https://chatgpt.com/', 502);
  assert.match(f.message, /HTTP 502/);
  f.tick(9000);
  await Promise.resolve();
  assert.equal(f.loads, 1);
  f.contents.emit('did-navigate', {}, 'https://chatgpt.com/', 403);
  f.tick(9000);
  await Promise.resolve();
  assert.equal(f.loads, 1);
  assert.equal(f.message, '');
});

test('network access denied on startup retries every nine seconds without exhausting the crash budget', async () => {
  const f = fixture();
  for (let attempt = 0; attempt < 6; attempt++) {
    f.contents.emit('did-start-loading');
    f.contents.emit('did-fail-load', {}, -138, 'ERR_NETWORK_ACCESS_DENIED', '', true);
    f.contents.emit('did-finish-load');
    f.contents.emit('did-stop-loading');
    assert.match(f.message, /ERR_NETWORK_ACCESS_DENIED.*automatically every 9 seconds/);
    f.tick(1000);
    assert.equal(f.loads, attempt);
    f.tick(9000);
    await Promise.resolve();
    assert.equal(f.loads, attempt + 1);
  }
  f.contents.emit('did-start-loading');
  f.contents.emit('did-navigate', {}, 'https://chatgpt.com/', 200);
  f.contents.emit('did-finish-load');
  f.tick(9000);
  await Promise.resolve();
  assert.equal(f.loads, 6);
  assert.equal(f.message, '');
});

test('a stalled reconnect retries, but a committed verification page cancels the retry', async () => {
  const f = fixture();
  f.contents.emit('did-fail-load', {}, -106, 'ERR_INTERNET_DISCONNECTED', '', true);
  f.tick(9000);
  await Promise.resolve();
  f.contents.emit('did-start-loading');
  f.tick(9000);
  await Promise.resolve();
  assert.equal(f.loads, 2);
  f.contents.emit('did-start-loading');
  f.contents.emit('did-navigate', {}, 'https://chatgpt.com/', 403);
  f.tick(9000);
  await Promise.resolve();
  assert.equal(f.loads, 2);
});

test('manual retry replaces the pending retry and closing cancels it', async () => {
  for (const action of ['retry', 'dispose']) {
    const f = fixture();
    f.contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', '', true);
    const [originalTimer] = f.pending.keys();
    f.recovery[action]();
    await Promise.resolve();
    assert.equal(f.pending.has(originalTimer), false);
    assert.equal(f.loads, action === 'retry' ? 1 : 0);
    if (action === 'retry') f.recovery.dispose();
    assert.equal(f.pending.size, 0);
  }
});

test('certificate errors and blocked URLs do not get automatic network retries', async () => {
  for (const description of ['ERR_CERT_AUTHORITY_INVALID', 'ERR_UNSAFE_PORT', 'ERR_BLOCKED_BY_CLIENT']) {
    const f = fixture();
    f.contents.emit('did-fail-load', {}, -200, description, '', true);
    f.tick(9000);
    await Promise.resolve();
    assert.equal(f.loads, 0);
  }
});
