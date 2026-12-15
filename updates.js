function startUpdates({ updater, installDir, onReady, log }) {
  let ready = false;
  let busy = false;
  let installing = false;
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = false;
  updater.allowPrerelease = true;
  updater.allowDowngrade = false;
  if (installDir) updater.installDirectory = installDir;
  updater.on('error', error => {
    installing = false;
    log('update-error', error.code || 'unknown');
  });
  updater.on('update-downloaded', info => {
    ready = true;
    onReady(info.version);
  });
  async function check() {
    if (ready || busy) return;
    busy = true;
    try {
      const result = await updater.checkForUpdates();
      await result?.downloadPromise;
    } catch {
      // The updater emits errors separately. Retry quietly after an outage.
    } finally {
      busy = false;
    }
  }
  const first = setTimeout(check, 15000);
  const interval = setInterval(check, 6 * 60 * 60 * 1000);
  return {
    check,
    install() {
      if (!ready || installing) return;
      installing = true;
      updater.quitAndInstall(true, true);
    },
    stop() {
      clearTimeout(first);
      clearInterval(interval);
    },
  };
}

module.exports = { startUpdates };
