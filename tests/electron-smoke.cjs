const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { app } = require('electron');
const profile = path.join(__dirname, '..', 'work', 'smoke-profile-' + process.pid);
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const filename = path.join(__dirname, '..', 'main.js');
const source = fs.readFileSync(filename, 'utf8');
const smoke = `
app.whenReady().then(async () => {
  const assert = require('node:assert/strict');
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const loaded = contents => new Promise(resolve => contents.once('did-finish-load', resolve));
  const until = async predicate => {
    for (let i = 0; i < 350; i++) { if (await predicate()) return; await delay(100); }
    throw new Error('Timed out waiting for recovery');
  };
  try {
    const tab = getTab(activeTabId);
    tab.url = 'data:text/html,<body style="background:white">Recovery smoke test</body>';
    let finished = loaded(tab.view.webContents);
    tab.recovery.retry();
    await finished;
    finished = loaded(tab.view.webContents);
    tab.view.webContents.forcefullyCrashRenderer();
    await until(() => /Recovering/.test(tab.status));
    await finished;
    assert.match(await tab.view.webContents.executeJavaScript('document.body.innerText'), /Recovery smoke test/);
    finished = loaded(chromeView.webContents);
    chromeView.webContents.forcefullyCrashRenderer();
    await until(() => /Recovering/.test(chromeStatus));
    await finished;
    assert.equal(await chromeView.webContents.executeJavaScript('!!window.chatgptLocal'), true);
    await tab.view.webContents.executeJavaScript('location.hash = "navigation-test"');
    await delay(200);
    assert.equal(tab.status, '');
    assert.equal(await chromeView.webContents.executeJavaScript('document.getElementById("status").hidden'), true);
    mainWindow.minimize();
    await delay(200);
    mainWindow.restore();
    refreshVisibleViews();
    assert.equal(mainWindow.contentView.children.length, 2);
    tab.view.webContents.emit('did-fail-load', {}, -200, 'ERR_CERT_AUTHORITY_INVALID', '', true);
    await until(() => /Page could not load/.test(tab.status));
    assert.match(await chromeView.webContents.executeJavaScript('document.getElementById("status").textContent'), /Page could not load/);
    const http = require('node:http');
    const server = http.createServer((_req, res) => res.end('<body>Connection restored</body>'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    const attempts = [];
    tab.view.webContents.on('did-start-loading', () => attempts.push(performance.now()));
    const failures = [];
    tab.view.webContents.on('did-fail-load', (_event, _code, description, _url, mainFrame) => {
      if (mainFrame && description === 'ERR_CONNECTION_REFUSED') failures.push(Date.now());
    });
    tab.url = 'http://127.0.0.1:' + port + '/';
    mainWindow.minimize();
    assert.equal(mainWindow.isMinimized(), true);
    tab.view.webContents.emit('did-fail-load', {}, -138, 'ERR_NETWORK_ACCESS_DENIED', tab.url, true);
    assert.match(tab.status, /ERR_NETWORK_ACCESS_DENIED.*automatically every 9 seconds/);
    const deniedAt = performance.now();
    await until(() => failures.length >= 2);
    for (const ms of [attempts[0] - deniedAt, attempts[1] - attempts[0]]) {
      assert.ok(ms >= 8500 && ms < 10000, "Retry started after " + ms + "ms");
    }
    assert.match(tab.status, /automatically every 9 seconds/);
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    await until(async () => {
      try { return await tab.view.webContents.executeJavaScript('document.body.innerText === "Connection restored"'); }
      catch { return false; }
    });
    assert.equal(mainWindow.isMinimized(), true);
    mainWindow.restore();
    assert.equal(tab.status, '');
    assert.equal(await chromeView.webContents.executeJavaScript('document.getElementById("status").hidden'), true);
    await new Promise(resolve => server.close(resolve));

    // The first request receives no headers, so there is no Electron load error.
    let requests = 0;
    let firstRequestAt;
    let secondRequestAt;
    const stallServer = http.createServer((_req, res) => {
      requests += 1;
      if (requests === 1) firstRequestAt = performance.now();
      if (requests === 2) {
        secondRequestAt = performance.now();
        res.end('<body>Recovered from stalled startup</body>');
      }
    });
    await new Promise(resolve => stallServer.listen(0, '127.0.0.1', resolve));
    mainWindow.minimize();
    tab.url = 'http://127.0.0.1:' + stallServer.address().port + '/';
    tab.recovery.retry();
    await until(async () => {
      try { return await tab.view.webContents.executeJavaScript('document.body.innerText === "Recovered from stalled startup"'); }
      catch { return false; }
    });
    assert.ok(secondRequestAt - firstRequestAt < 10000);
    assert.equal(mainWindow.isMinimized(), true);
    assert.equal(tab.status, '');
    stallServer.closeAllConnections();
    await new Promise(resolve => stallServer.close(resolve));

    // Wake during a recovery delay, and verify the failed view reloads now.
    const onWake = loaded(tab.view.webContents);
    tab.url = 'data:text/html,<body>Recovered on wake</body>';
    tab.view.webContents.emit('did-fail-load', {}, -138, 'ERR_NETWORK_ACCESS_DENIED', tab.url, true);
    const wakeAt = performance.now();
    powerMonitor.emit('resume');
    await onWake;
    assert.ok(performance.now() - wakeAt < 3000);
    assert.match(await tab.view.webContents.executeJavaScript('document.body.innerText'), /Recovered on wake/);
    assert.equal(tab.status, '');
    const hungAt = performance.now();
    const watchdogRecovery = loaded(tab.view.webContents);
    tab.view.webContents.executeJavaScript('while (true) {}').catch(() => {});
    let hangDeadline;
    try {
      await Promise.race([
        watchdogRecovery,
        new Promise((_, reject) => {
          hangDeadline = setTimeout(() => reject(new Error('Minimized renderer did not recover')), 12000);
        }),
      ]);
    } finally {
      clearTimeout(hangDeadline);
    }
    assert.ok(performance.now() - hungAt < 10000);
    assert.equal(mainWindow.isMinimized(), true);
    assert.match(await tab.view.webContents.executeJavaScript('document.body.innerText'), /Recovered on wake/);
    mainWindow.restore();
    console.log('PASS: crashes, access denied, refused connections, stalled first load, wake and a real minimized renderer hang');
    app.exit(0);
  } catch (error) { console.error(error); app.exit(1); }
});
`;
const compiled = new Module(filename, module);
compiled.filename = filename;
compiled.paths = Module._nodeModulePaths(path.dirname(filename));
compiled._compile(source + smoke, filename);
