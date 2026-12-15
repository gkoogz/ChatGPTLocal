// Recovery never treats a slow network or a verification page as a crashed renderer.
const RETRY_MS = 9000;
const HANG_GRACE_MS = 8000;
const PROBE_TIMEOUT_MS = 5000;
const GATEWAY_ERRORS = new Set([502, 504]);
const TRANSIENT_NETWORK_ERRORS = new Set([
  'ERR_TIMED_OUT', 'ERR_NETWORK_CHANGED', 'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_RESET', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_ABORTED',
  'ERR_CONNECTION_FAILED', 'ERR_NAME_NOT_RESOLVED', 'ERR_INTERNET_DISCONNECTED',
  'ERR_ADDRESS_UNREACHABLE', 'ERR_CONNECTION_TIMED_OUT', 'ERR_PROXY_CONNECTION_FAILED',
  'ERR_NAME_RESOLUTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED',
  'ERR_NETWORK_ACCESS_DENIED', 'ERR_EMPTY_RESPONSE', 'ERR_SOCKET_NOT_CONNECTED',
  'ERR_HTTP2_PROTOCOL_ERROR', 'ERR_HTTP2_SERVER_REFUSED_STREAM', 'ERR_QUIC_PROTOCOL_ERROR',
]);

function watchContents(contents, { load, status, changed = () => {}, log = () => {}, retryGatewayError = () => false }, timers = globalThis) {
  let loadingTimer;
  let recoveryTimer;
  let hangTimer;
  let networkTimer;
  let probeTimer;
  let networkRecovery = false;
  let waitingForRetry = false;
  let attempts = [];
  let disposed = false;
  let unresponsive = false;
  let manualCrash = false;
  let failed = false;
  let loading = false;
  const clearLoading = () => timers.clearTimeout(loadingTimer);
  const cancelProbe = () => {
    timers.clearTimeout(probeTimer);
    probeTimer = null;
  };
  const clearNetwork = () => {
    timers.clearTimeout(networkTimer);
    networkTimer = null;
  };
  const scheduleLoadRetry = () => {
    networkTimer ??= timers.setTimeout(() => {
      if (!waitingForRetry && !networkRecovery) {
        log('load-stalled');
        networkRecovery = true;
        status(`No response yet. Retrying automatically every ${RETRY_MS / 1000} seconds…`);
      }
      retry();
    }, RETRY_MS);
  };
  const retryAfterFailure = (message) => {
    failed = true;
    networkRecovery = true;
    waitingForRetry = true;
    status(`${message} Retrying automatically every ${RETRY_MS / 1000} seconds…`);
    scheduleLoadRetry();
  };
  const retry = () => {
    if (disposed || contents.isDestroyed()) return;
    clearNetwork();
    cancelProbe();
    waitingForRetry = false;
    if (unresponsive) {
      unresponsive = false;
      manualCrash = true;
      contents.forcefullyCrashRenderer();
      return;
    }
    clearLoading();
    timers.clearTimeout(hangTimer);
    timers.clearTimeout(recoveryTimer);
    recoveryTimer = null;
    if (!networkRecovery) status('');
    // App-initiated loads are safe to repeat if no document commits.
    scheduleLoadRetry();
    // loadURL/loadFile reject on network errors and on superseded navigation.
    Promise.resolve().then(() => {
      if (!disposed && !contents.isDestroyed()) return load();
    }).catch(() => {});
  };
  const gone = (_event, details) => {
    if (disposed) return;
    unresponsive = false;
    loading = false;
    cancelProbe();
    timers.clearTimeout(hangTimer);
    clearNetwork();
    networkRecovery = false;
    if (manualCrash) { manualCrash = false; retry(); return; }
    clearLoading();
    log('renderer-gone', details.reason);
    const now = Date.now();
    attempts = attempts.filter(time => now - time < 120000);
    const delay = attempts.length >= 2 ? RETRY_MS : 1000;
    attempts.push(now);
    waitingForRetry = true;
    status('This view stopped. Recovering…');
    timers.clearTimeout(recoveryTimer);
    recoveryTimer = timers.setTimeout(retry, delay);
  };
  contents.on('did-start-loading', () => {
    cancelProbe();
    loading = true;
    failed = false;
    clearLoading();
    // Routine loads and SPA navigation should not occupy an error banner.
    if (!networkRecovery) status('');
    loadingTimer = timers.setTimeout(() => {
      status('Taking longer than expected. Complete any verification below, or use Reload to retry.');
    }, 45000);
  });
  contents.on('did-navigate', (_event, url, responseCode) => {
    // Chromium's internal error document is not a successful HTTP response.
    if ((responseCode < 100 && /^https?:/i.test(url)) || url.startsWith('chrome-error:')) return;
    if (GATEWAY_ERRORS.has(responseCode) && retryGatewayError(url)) {
      clearLoading();
      log('http-error', responseCode);
      retryAfterFailure(`ChatGPT is temporarily unavailable (HTTP ${responseCode}).`);
      return;
    }
    networkRecovery = false;
    waitingForRetry = false;
    failed = false;
    clearNetwork();
    status('');
  });
  const finishLoading = () => {
    clearLoading();
    if (loading && !failed && !unresponsive && !networkRecovery) status('');
    loading = false;
    changed();
  };
  // Same-document navigation and cancelled loads can stop without finish-load.
  contents.on('did-stop-loading', finishLoading);
  contents.on('did-finish-load', finishLoading);
  contents.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
    if (!mainFrame || code === -3) return;
    failed = true;
    clearLoading();
    log('load-failed', code);
    if (TRANSIENT_NETWORK_ERRORS.has(description)) {
      retryAfterFailure(`Connection unavailable (${description}).`);
    } else {
      networkRecovery = false;
      waitingForRetry = false;
      clearNetwork();
      status(`Page could not load (${description}). Use Reload to try again.`);
    }
  });
  contents.on('unresponsive', () => {
    if (unresponsive) return;
    cancelProbe();
    unresponsive = true;
    log('unresponsive');
    status('This view stopped responding. Recovering automatically…');
    hangTimer = timers.setTimeout(() => {
      if (!disposed && unresponsive && !contents.isDestroyed()) contents.forcefullyCrashRenderer();
    }, HANG_GRACE_MS);
  });
  contents.on('responsive', () => {
    if (!unresponsive) return;
    unresponsive = false;
    timers.clearTimeout(hangTimer);
    if (!failed && !networkRecovery) status('');
    changed();
  });
  contents.on('render-process-gone', gone);
  const dispose = () => {
    disposed = true;
    cancelProbe();
    clearNetwork();
    clearLoading();
    timers.clearTimeout(hangTimer);
    timers.clearTimeout(recoveryTimer);
  };
  contents.once('destroyed', dispose);
  const retryIfWaiting = () => {
    if (waitingForRetry) retry();
  };
  const probe = () => {
    if (disposed || probeTimer || loading || failed || unresponsive || networkTimer
      || waitingForRetry || contents.isDestroyed() || contents.isCrashed() || !contents.getURL()) return;

    const startedAt = Date.now();
    const timer = timers.setTimeout(() => {
      probeTimer = null;
      // A callback delayed by sleep or system load cannot diagnose a renderer hang.
      if (Date.now() - startedAt > PROBE_TIMEOUT_MS + 2000 || contents.isDestroyed()) return;
      log('renderer-probe-timeout');
      contents.forcefullyCrashRenderer();
    }, PROBE_TIMEOUT_MS);
    probeTimer = timer;
    const settled = () => {
      if (probeTimer === timer) cancelProbe();
    };
    // Check the renderer's event loop without reading the page or making a request.
    Promise.resolve().then(() => contents.mainFrame.executeJavaScript('true')).then(settled, settled);
  };
  return { retry, retryIfWaiting, probe, cancelProbe, dispose };
}

module.exports = { watchContents };
