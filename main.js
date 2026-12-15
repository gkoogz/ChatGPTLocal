const path = require('node:path');
const fs = require('node:fs');
const { watchContents } = require('./recovery');
const {
  app,
  BaseWindow,
  globalShortcut,
  WebContentsView,
  ipcMain,
  powerMonitor,
  session,
  shell,
} = require('electron');

const APP_NAME = 'ChatGPT Local';
const HOME_URL = 'https://chatgpt.com/';
const START_MINIMIZED_ARG = '--start-minimized';
const IDLE_RETURN_MS = 60 * 60 * 1000;
const CHROME_HEIGHT = 36;
const BACKGROUND_PROBE_MS = 3000;
const APP_PARTITION = 'persist:chatgpt-local';
const WEBSITE_NO_DRAG_CSS = `
  *, *::before, *::after {
    -webkit-app-region: no-drag !important;
    app-region: no-drag !important;
  }
`;

let mainWindow;
let chromeView;
let nextTabId = 1;
let activeTabId = 1;
let tabs = [];
let idleTimer;
const startMinimized = process.argv.includes(START_MINIMIZED_ARG);
let chromeRecovery;
let chromeStatus = '';
let updateVersion = '';
let updates;

function logRecovery(event, detail = '') {
  // No URLs, page content, cookies, or conversation identifiers.
  try {
    const file = path.join(app.getPath('userData'), 'recovery.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) {
      fs.renameSync(file, `${file}.previous`);
    }
    fs.appendFileSync(file, `${new Date().toISOString()} ${event} ${detail}\n`);
  } catch { /* Logging must never prevent recovery. */ }
}

function refreshVisibleViews() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
  showActiveView();
  for (const view of [chromeView, getTab(activeTabId)?.view]) {
    if (view && !view.webContents.isDestroyed()) view.webContents.invalidate();
  }
}

function retryUnavailableViews() {
  chromeRecovery?.retryIfWaiting();
  for (const tab of tabs) tab.recovery.retryIfWaiting();
  refreshVisibleViews();
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isChatGptUrl(value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname === 'chatgpt.com' || hostname.endsWith('.chatgpt.com');
  } catch {
    return false;
  }
}

function isChatGptHomeUrl(value) {
  try {
    const url = new URL(value);
    return (url.hostname === 'chatgpt.com' || url.hostname.endsWith('.chatgpt.com'))
      && url.pathname === '/';
  } catch {
    return false;
  }
}

function isOpenAiAuthUrl(value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname === 'auth.openai.com'
      || hostname === 'accounts.openai.com'
      || hostname === 'chat.openai.com';
  } catch {
    return false;
  }
}

function getTab(tabId) {
  return tabs.find((tab) => tab.id === tabId);
}

function publicTab(tab) {
  return {
    id: tab.id,
    title: tab.title || (tab.pinned ? 'ChatGPT' : 'New tab'),
    url: tab.url,
    pinned: tab.pinned,
    active: tab.id === activeTabId,
    status: tab.status || '',
  };
}

function sendState() {
  if (!mainWindow || mainWindow.isDestroyed()
      || !chromeView || chromeView.webContents.isDestroyed() || chromeView.webContents.isCrashed()) return;
  chromeView.webContents.send('tabs:state', {
    tabs: tabs.map(publicTab),
    activeTabId,
    isMaximized: mainWindow.isMaximized(),
    chromeStatus,
    updateVersion,
  });
}

function layoutActiveView() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [width, height] = mainWindow.getContentSize();
  const top = CHROME_HEIGHT + ((chromeStatus || getTab(activeTabId)?.status) ? 48 : 0);
  if (chromeView && !chromeView.webContents.isDestroyed()) {
    chromeView.setBounds({
      x: 0,
      y: 0,
      width,
      height: top,
    });
  }
  const tab = getTab(activeTabId);
  if (!tab) return;
  tab.view.setBounds({
    x: 0,
    y: top,
    width,
    height: Math.max(0, height - top),
  });
}

function showActiveView() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (chromeView && !mainWindow.contentView.children.includes(chromeView)) {
    mainWindow.contentView.addChildView(chromeView);
  }
  for (const tab of tabs) {
    if (tab.id === activeTabId) {
      if (!mainWindow.contentView.children.includes(tab.view)) {
        mainWindow.contentView.addChildView(tab.view);
      }
    } else if (mainWindow.contentView.children.includes(tab.view)) {
      mainWindow.contentView.removeChildView(tab.view);
    }
  }
  layoutActiveView();
  sendState();
}

function disposeTabView(tab) {
  tab.recovery?.dispose();
  if (mainWindow && !mainWindow.isDestroyed()
      && mainWindow.contentView.children.includes(tab.view)) {
    mainWindow.contentView.removeChildView(tab.view);
  }
  tab.view.webContents.close();
}

function resetIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    const homeTab = tabs.find((tab) => tab.pinned);
    if (!homeTab) return;

    for (const tab of tabs.filter((candidate) => !candidate.pinned)) {
      tabs.splice(tabs.indexOf(tab), 1);
      disposeTabView(tab);
    }

    activeTabId = homeTab.id;
    showActiveView();
  }, IDLE_RETURN_MS);
}

function routePinnedNavigation(tab, url, event) {
  if (!tab.pinned || isChatGptUrl(url) || isOpenAiAuthUrl(url)) return false;
  if (event) event.preventDefault();
  createTab(url);
  return true;
}

function attachTabEvents(tab) {
  const contents = tab.view.webContents;

  // Websites can supply their own native drag regions, even on invisible headers.
  // Only the separate app chrome may drag the window. User-origin CSS also wins
  // over author !important rules and covers elements added by SPA navigation.
  contents.on('dom-ready', () => {
    contents.insertCSS(WEBSITE_NO_DRAG_CSS, { cssOrigin: 'user' }).catch((error) => {
      console.error('Could not disable website drag regions:', error);
    });
  });

  contents.on('page-title-updated', (event, title) => {
    event.preventDefault();
    tab.title = title || (tab.pinned ? 'ChatGPT' : 'New tab');
    sendState();
  });

  contents.on('did-navigate', (_event, url, responseCode) => {
    if ((isHttpUrl(url) && responseCode < 100) || url.startsWith('chrome-error:')) return;
    tab.url = url;
    sendState();
  });

  contents.on('did-navigate-in-page', (_event, url) => {
    tab.url = url;
    resetIdleTimer();
    sendState();
  });

  contents.on('will-navigate', (event, url) => {
    if (routePinnedNavigation(tab, url, event)) return;
    tab.url = url;
    resetIdleTimer();
  });

  contents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) createTab(url);
    else if (url) shell.openExternal(url);
    return { action: 'deny' };
  });

  contents.on('input-event', resetIdleTimer);
  tab.recovery = watchContents(contents, {
    load: () => contents.loadURL(tab.url),
    retryGatewayError: isChatGptUrl,
    status: (message) => {
      tab.status = message;
      layoutActiveView();
      sendState();
    },
    log: logRecovery,
  });
  contents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r'))) {
      event.preventDefault();
      tab.recovery.retry();
    }
  });
}

function createTab(url = HOME_URL, options = {}) {
  const tab = {
    id: nextTabId++,
    title: options.pinned ? 'ChatGPT' : 'New tab',
    url,
    pinned: Boolean(options.pinned),
    view: new WebContentsView({
      webPreferences: {
        session: session.fromPartition(APP_PARTITION),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    }),
  };

  tab.view.setBackgroundColor('#000000');
  attachTabEvents(tab);
  if (options.focusComposer) {
    tab.view.webContents.once('did-finish-load', () => focusComposer(tab));
  }
  if (tab.pinned) tabs.unshift(tab);
  else tabs.push(tab);
  if (options.select !== false) activeTabId = tab.id;
  tab.recovery.retry();
  showActiveView();
  resetIdleTimer();
  return tab;
}

let composerFocusRequested = false;
let composerFocusBusy = false;

function focusComposer(tab) {
  if (!mainWindow?.isFocused() || activeTabId !== tab.id || !isChatGptUrl(tab.url)) {
    return Promise.resolve(false);
  }
  return tab.view.webContents.executeJavaScript(`(() => {
    if (!document.hasFocus()) return false;
    const composer = document.querySelector('#prompt-textarea');
    if (!composer || !composer.getClientRects().length || composer.disabled
      || composer.getAttribute('aria-disabled') === 'true') return false;
    composer.focus({ preventScroll: true });
    return document.activeElement === composer;
  })()`).catch(() => false);
}

function requestComposerFocus() {
  composerFocusRequested = true;
  const tab = getTab(activeTabId);
  if (tab && isChatGptUrl(tab.url)) tab.view.webContents.focus();
  tryComposerFocus();
}

function tryComposerFocus() {
  if (!composerFocusRequested || composerFocusBusy || !mainWindow?.isFocused()) return;
  const tab = getTab(activeTabId);
  if (!tab) return;
  composerFocusBusy = true;
  focusComposer(tab).then(focused => {
    if (focused) composerFocusRequested = false;
  }).finally(() => { composerFocusBusy = false; });
}

function openNewChat() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  let tab = getTab(activeTabId);
  if (!tab || !isChatGptUrl(tab.url)) {
    tab = tabs.find(candidate => candidate.pinned);
    if (tab) {
      activeTabId = tab.id;
      showActiveView();
    }
  }
  requestComposerFocus();
}

function closeTab(tabId) {
  const tab = getTab(tabId);
  if (!tab || tab.pinned) return;
  const index = tabs.indexOf(tab);
  tabs.splice(index, 1);
  disposeTabView(tab);
  if (activeTabId === tabId) {
    activeTabId = tabs[Math.max(0, index - 1)]?.id || 1;
  }
  showActiveView();
  resetIdleTimer();
}

function createMainWindow() {
  mainWindow = new BaseWindow({
    width: 1280,
    height: 820,
    minWidth: 680,
    minHeight: 460,
    frame: false,
    resizable: true,
    backgroundColor: '#000000',
    show: false,
    title: APP_NAME,
    icon: path.join(__dirname, 'assets', 'icons', 'chatgpt-local.ico'),
  });

  chromeView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  chromeView.setBackgroundColor('#000000');
  mainWindow.contentView.addChildView(chromeView);
  chromeRecovery = watchContents(chromeView.webContents, {
    load: () => chromeView.webContents.loadFile(path.join(__dirname, 'renderer', 'index.html')),
    status: message => { chromeStatus = message; layoutActiveView(); sendState(); },
    changed: refreshVisibleViews,
    log: logRecovery,
  });
  chromeRecovery.retry();
  mainWindow.on('resize', layoutActiveView);
  mainWindow.on('maximize', sendState);
  mainWindow.on('unmaximize', sendState);
  // The persistent Alt+Space helper also signals repeated summons of an active window.
  mainWindow.hookWindowMessage(0x8001, openNewChat);
  mainWindow.on('focus', requestComposerFocus);
  mainWindow.on('blur', () => { composerFocusRequested = false; });
  mainWindow.on('focus', resetIdleTimer);
  mainWindow.on('focus', retryUnavailableViews);
  mainWindow.on('restore', retryUnavailableViews);
  mainWindow.on('show', refreshVisibleViews);
  // Make the native window available even if its renderer has not loaded yet.
  if (startMinimized) mainWindow.minimize();
  else mainWindow.show();
  mainWindow.on('closed', () => {
    chromeRecovery?.dispose();
    if (idleTimer) clearTimeout(idleTimer);
    if (chromeView && !chromeView.webContents.isDestroyed()) {
      chromeView.webContents.close();
    }
    for (const tab of tabs) {
      tab.recovery?.dispose();
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    }
    chromeView = null;
    tabs = [];
    nextTabId = 1;
    activeTabId = 1;
    mainWindow = null;
  });
}

function registerIpc() {
  ipcMain.on('updates:install', event => {
    if (event.sender === chromeView?.webContents && event.senderFrame === chromeView.webContents.mainFrame) {
      updates?.install();
    }
  });
  ipcMain.on('window:minimize', () => mainWindow?.minimize());
  ipcMain.on('window:toggle-maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('window:close', () => mainWindow?.close());
  ipcMain.on('tabs:new', (_event, url) => {
    createTab(isHttpUrl(url) ? url : HOME_URL);
  });
  ipcMain.on('tabs:select', (_event, tabId) => {
    if (!getTab(tabId)) return;
    activeTabId = tabId;
    showActiveView();
    resetIdleTimer();
  });
  ipcMain.on('tabs:close', (_event, tabId) => closeTab(tabId));
  ipcMain.on('tabs:home', () => {
    activeTabId = 1;
    showActiveView();
    resetIdleTimer();
  });
  ipcMain.on('tabs:reload', () => getTab(activeTabId)?.recovery.retry());
  ipcMain.on('tabs:return-home', () => {
    activeTabId = 1;
    showActiveView();
  });
}

app.whenReady().then(() => {
  app.setName(APP_NAME);
  if (process.platform === 'win32' && app.isPackaged) {
    app.setLoginItemSettings({
      openAtLogin: true,
      args: [START_MINIMIZED_ARG],
    });
  }
  registerIpc();
  if (app.isPackaged && process.platform === 'win32') {
    const { startUpdates } = require('./updates');
    updates = startUpdates({
      updater: require('electron-updater').autoUpdater,
      installDir: process.env.PORTABLE_EXECUTABLE_FILE ? null : path.dirname(process.execPath),
      onReady(version) {
        updateVersion = version;
        sendState();
      },
      log: logRecovery,
    });
    app.once('before-quit', updates.stop);
  }
  setInterval(tryComposerFocus, 250).unref();
  let suspended = false;
  powerMonitor.on('suspend', () => {
    suspended = true;
    chromeRecovery?.cancelProbe();
    for (const tab of tabs) tab.recovery.cancelProbe();
  });
  powerMonitor.on('resume', () => {
    suspended = false;
    retryUnavailableViews();
  });
  powerMonitor.on('unlock-screen', retryUnavailableViews);
  setInterval(() => {
    if (suspended || !mainWindow?.isMinimized()) return;
    chromeRecovery?.probe();
    const active = getTab(activeTabId);
    const home = tabs.find(tab => tab.pinned);
    home?.recovery.probe();
    if (active !== home) active?.recovery.probe();
  }, BACKGROUND_PROBE_MS).unref();
  if (!globalShortcut.register('Alt+Space', openNewChat)) {
    console.warn('Could not register the Alt+Space global shortcut.');
  }
  createMainWindow();
  createTab(HOME_URL, { pinned: true });
  resetIdleTimer();
  app.on('activate', () => {
    if (BaseWindow.getAllWindows().length === 0) {
      createMainWindow();
      createTab(HOME_URL, { pinned: true });
      resetIdleTimer();
    }
  });
});

app.on('will-quit', () => globalShortcut.unregisterAll());

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
