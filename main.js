const { app, BrowserWindow, ipcMain, clipboard, shell, Tray, Menu, nativeImage, dialog, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const { DownloadManager, youtubeLogDir } = require('./src/download-manager');
const { destroyAgents } = require('./src/engine/agents');
const { ClipboardMonitor } = require('./src/clipboard-monitor');
const { IPCServer } = require('./src/server');
const { AiService, hostOf, DEFAULT_BASE_URL } = require('./src/ai-service');
const resolvers = require('./src/resolvers');
const locationDialog = require('./src/location-dialog');
const { Scheduler, parseSpeedRules, speedLimitAt, validateSchedule } = require('./src/scheduler');
const cli = require('./src/cli');
const { KeepAwake, countActiveTransfers } = require('./src/keep-awake');
const { isAllowedSavePath, canonicalSavePath } = require('./src/save-paths');
const { isOwnedPath } = require('./src/owned-paths');
const { sanitizeImportedSettings } = require('./src/settings-import');
const { publicSettings } = require('./src/settings-view');
const { pairExtension } = require('./src/extension-pairing');
const { BridgeServer } = require('./src/mcp/bridge-server');
const { AuditLog } = require('./src/mcp/audit');
const { bridgeFile } = require('./src/mcp/paths');
const { exec } = require('child_process');

let mainWindow;
let tray = null;
let isQuitting = false;
let downloadManager;
let clipboardMonitor;
let ipcServer;
let aiService;
let mcpBridge = null;
const approvedSaveFolders = new WeakMap();
// Download scheduler (v4.3.0) + its active session, if any.
let scheduler = null;
let schedulerSession = null;

// ── Global crash guards ───────────────────────────────────────────────────────
// An uncaught exception in a download callback (e.g. fs.openSync on a missing
// or OneDrive-locked file) used to show a blocking "JavaScript error occurred"
// dialog that persisted until the process was killed from Task Manager.
// Log and keep running instead — individual downloads already surface errors
// to the UI via download-error events.
process.on('uncaughtException', (err) => {
  console.error('[AiDM] uncaughtException:', err && err.stack || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[AiDM] unhandledRejection:', reason && reason.stack || reason);
});

// Command-line intake (v5.4.0). AiDM used to read argv only for `--hidden`,
// so `AiDM.exe <url>`, a batch file, or "Open with AiDM" all did nothing.
// Parsing lives in src/cli.js (pure, tested); dispatch happens after the
// manager + local server exist, because URLs must go through the SAME resolver
// routing as the browser extension.
function launchArgs(argv) {
  // Packaged: [AiDM.exe, …args]   Dev: [electron, ., …args]
  return (Array.isArray(argv) ? argv : []).slice(app.isPackaged ? 1 : 2);
}

const LAUNCH_INTAKE = cli.parseArgs(launchArgs(process.argv), {
  existsSync: (p) => { try { return fs.existsSync(p); } catch (e) { return false; } },
  readFileSync: (p, enc) => fs.readFileSync(p, enc),
});

// `--version` / `--help` answer without creating a window, and without taking
// the single-instance lock (so they work while AiDM is already running).
// Synchronous write: process.exit() can otherwise truncate a piped stdout.
if ((LAUNCH_INTAKE.version || LAUNCH_INTAKE.help) && !LAUNCH_INTAKE.urls.length) {
  const text = LAUNCH_INTAKE.version ? app.getVersion() : cli.USAGE;
  try { fs.writeSync(1, text + '\n'); } catch (e) { /* no console attached */ }
  process.exit(0);
}

// Launched by Windows at login (openAtLogin) or with an explicit flag:
// start hidden in the tray so the app is "just always there".
const START_HIDDEN = LAUNCH_INTAKE.hidden || LAUNCH_INTAKE.minimized ||
  process.argv.some(a => /--hidden|--minimized/i.test(a));

function getAppIcon() {
  const candidates = [
    path.join(__dirname, 'build', 'icon.ico'), // packaged build
    path.join(__dirname, 'ui', 'icon.png'),    // dev fallback
    path.join(__dirname, 'icon.png'),          // dev fallback
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

function applyLoginItem(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      // Relaunch hidden in the tray after login / reboot.
      args: enabled ? ['--hidden'] : [],
    });
  } catch (e) {
    console.warn('[AiDM] setLoginItemSettings failed:', e.message);
  }
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!mainWindow.isVisible()) mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

/**
 * Queue URLs that arrived on the command line (cold start, second launch, or
 * a file association). Goes through `IPCServer.addUrl()` so the resolver layer,
 * the YouTube-CDN guard and the single `addDownload()` door all apply exactly
 * as they do for the browser extension.
 *
 * Never throws: a bad argument must not stop the app from starting.
 * @param {string[]} urls
 * @param {{ reveal?: boolean }} [opts]
 * @returns {Promise<number>} how many URLs were accepted
 */
async function queueLaunchUrls(urls, opts = {}) {
  const list = Array.isArray(urls) ? urls.filter(Boolean) : [];
  if (!list.length) return 0;
  if (opts.reveal !== false) showWindow();
  if (!ipcServer) {
    console.warn('[AiDM] CLI URL(s) dropped — local server not ready:', list.length);
    return 0;
  }
  let queued = 0;
  for (const url of list) {
    try {
      const result = await ipcServer.addUrl(url);
      if (result && result.body && result.body.success !== false) queued++;
      else console.warn('[AiDM] CLI URL refused:', url, (result && result.body && result.body.error) || '');
    } catch (e) {
      console.warn('[AiDM] CLI URL failed:', url, e && e.message ? e.message : e);
    }
  }
  return queued;
}

function createTray() {
  if (tray) return;
  try {
    const iconPath = getAppIcon();
    const img = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
    tray = new Tray(img.isEmpty() ? undefined : img);
    tray.setToolTip('AiDM - Download Manager');
    const rebuildMenu = () => {
      const s = downloadManager ? downloadManager.getSettings() : {};
      const ctx = Menu.buildFromTemplate([
        { label: 'Open AiDM', click: showWindow },
        { type: 'separator' },
        {
          label: 'Start with Windows',
          type: 'checkbox',
          checked: s.launchAtStartup !== false,
          click: (item) => {
            const saved = downloadManager.saveSettings({ launchAtStartup: item.checked });
            applyLoginItem(saved.launchAtStartup !== false);
          },
        },
        { type: 'separator' },
        {
          label: 'Quit AiDM', click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ]);
      tray.setContextMenu(ctx);
    };
    rebuildMenu();
    tray.on('double-click', showWindow);
    tray.on('click', showWindow);
    tray._rebuild = rebuildMenu;
  } catch (e) {
    console.warn('[AiDM] Tray unavailable:', e.message);
  }
}

function getAiService() {
  if (!aiService) {
    const s = downloadManager ? downloadManager.getSettings() : {};
    aiService = new AiService({
      baseURL: s.aiBaseURL,
      apiKey: process.env.TOKENHARBOR_API_KEY || s.aiApiKey || '',
      primaryModel: s.aiPrimaryModel,
      fallbackModel: s.aiFallbackModel,
    });
  }
  return aiService;
}

function syncAiConfig() {
  if (!downloadManager) return;
  const s = downloadManager.getSettings();
  const base = String(s.aiBaseURL || '');
  // The environment key belongs to the default provider only. A custom host
  // must use a key the user entered for THAT host, so a base-URL change can
  // never carry a credential to a new destination.
  const envKey = process.env.TOKENHARBOR_API_KEY || '';
  const usingDefaultHost = !base || hostOf(base) === hostOf(DEFAULT_BASE_URL);
  getAiService().configure({
    baseURL: base || undefined,
    apiKey: (usingDefaultHost ? envKey : '') || s.aiApiKey || '',
    primaryModel: s.aiPrimaryModel,
    fallbackModel: s.aiFallbackModel,
  });
}

/**
 * Start or stop the MCP bridge, so it follows the setting live.
 *
 * The bridge is the door an AI assistant uses to drive this app. It is off
 * until the user turns it on, and the access level the app allows is the
 * ceiling for every connection — a client may ask for less, never for more.
 * @returns {Promise<void>}
 */
async function syncMcpBridgeOnce() {
  if (!downloadManager) return;
  const settings = downloadManager.getSettings();
  const wanted = settings.mcpEnabled === true;
  try {
    if (wanted && !mcpBridge) {
      mcpBridge = new BridgeServer({
        manager: downloadManager,
        level: settings.mcpAccessLevel || 'standard',
        audit: new AuditLog({}),
        file: bridgeFile(),
      });
      await mcpBridge.start();
    } else if (!wanted && mcpBridge) {
      const bridge = mcpBridge;
      mcpBridge = null;
      await bridge.stop();
    }
  } catch (e) {
    // A bridge that cannot start must never take the app with it.
    console.warn('[AiDM] MCP bridge:', e && e.message);
    mcpBridge = null;
  }
}

let mcpBridgeSync = Promise.resolve();
/** Serialize bridge toggles so two fast changes cannot start two listeners. */
function syncMcpBridge() {
  mcpBridgeSync = mcpBridgeSync.then(syncMcpBridgeOnce, syncMcpBridgeOnce);
  return mcpBridgeSync;
}

// Origins the user blocked this session. A denial is deliberately NOT
// persisted: a mis-click must not lock the real extension out forever, and a
// restart simply asks again.
const deniedExtensionOrigins = new Set();
/**
 * Ask the user to allow a browser extension (AUD-012).
 *
 * The local API is reachable by every installed extension, so identity is
 * proved by an explicit approval, not by the chrome-extension:// prefix. The
 * server holds the requesting call during this dialog, so "Allow" completes
 * the action the user just triggered.
 */
async function requestExtensionPairing(origin) {
  const key = String(origin || '').trim().toLowerCase();
  if (!key || deniedExtensionOrigins.has(key)) return false;
  const opts = {
    type: 'question',
    buttons: ['Allow', 'Block'],
    // Secure default: Enter / closing the dialog must BLOCK, never grant an
    // extension the full API. Approving is a deliberate choice.
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'Allow browser extension?',
    message: 'A browser extension wants to control AiDM.',
    detail: `${origin}\n\nAllow access only if this is the AiDM extension you installed. ` +
      'Other extensions could otherwise read your download list and start downloads. ' +
      'Blocking stops further prompts for this extension until AiDM restarts.',
  };
  let response = 1;
  try {
    // Parent only a VISIBLE window: a sheet attached to a hidden tray window
    // would never be seen.
    const parent = (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) ? mainWindow : null;
    const result = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts);
    response = result.response;
  } catch (e) { response = 1; }
  if (response === 0) {
    try {
      const list = downloadManager.getSettings().trustedExtensionOrigins || [];
      downloadManager.saveSettings({ trustedExtensionOrigins: pairExtension(list, origin) });
      return true;
    } catch (e) { return false; }
  }
  deniedExtensionOrigins.add(key);
  return false;
}

function createWindow() {
  const iconPath = getAppIcon();
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 900,
    minHeight: 600,
    title: 'AiDM - Download Manager',
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Explicit, not implicit: Electron 45 sandboxes renderers when
      // nodeIntegration is off, but that is a default, not a guarantee — a
      // future flag could change it silently.
      sandbox: true,
    },
    backgroundColor: '#080807',
    frame: false,
    titleBarStyle: 'hidden',
  });

  // The window only ever shows the app's own ui/index.html. A navigation (or a
  // new window) would re-run the preload in a REMOTE page's context, handing
  // it every IPC channel — read-clipboard, delete-file-from-disk,
  // add-download. Both are refused outright.
  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
    console.warn('[AiDM] navigation refused — the main window stays on ui/index.html');
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));

  downloadManager = new DownloadManager();
  downloadManager.setAiService(getAiService());
  try {
    const { safeStorage } = require('electron');
    const { createSessionVault } = require('./src/session-vault');
    downloadManager.setSessionVault(createSessionVault(safeStorage));
  } catch (e) { /* safeStorage unavailable — cookies stay in-memory only */ }
  clipboardMonitor = new ClipboardMonitor({
    // Gate the Jev link-triage fallback on the settings toggle (live).
    jevAssist: () => downloadManager.getSettings().jevAssist !== false,
  });
  ipcServer = new IPCServer(downloadManager, {
    // AUD-012: only extension origins the user explicitly allowed may drive
    // the local API. The allowlist is read live from settings so an approval
    // takes effect without restarting the server.
    pairedOrigins: () => downloadManager.getSettings().trustedExtensionOrigins || [],
    onUnpairedExtension: (origin) => requestExtensionPairing(origin),
    // Headless-node foundation: a remote CLI asks for a short code; the user
    // approves it in a native dialog before a queue-only token is issued.
    onDeviceCode: (code) => {
      const opts = {
        type: 'question',
        buttons: ['Allow queue access', 'Block'],
        defaultId: 1, cancelId: 1, noLink: true,
        title: 'Allow remote AiDM control?',
        message: 'A remote client wants to manage your download queue.',
        detail: `Verification code: ${code}\n\nApproving grants ADD / LIST / PAUSE / RESUME / CANCEL only. ` +
          'It never grants settings access, file deletion or arbitrary file paths. ' +
          'If you did not start this client, choose Block.',
      };
      const parent = (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) ? mainWindow : null;
      try {
        const p = parent ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts);
        Promise.resolve(p).then((r) => ipcServer && ipcServer.remote.setDecision(code, r.response === 0))
          .catch(() => ipcServer && ipcServer.remote.setDecision(code, false));
      } catch (e) {
        try { ipcServer.remote.setDecision(code, false); } catch (e2) { /* never grant on error */ }
      }
    },
  });

  // ── Download scheduler (v4.3.0, original implementation) ──────────────
  // Fires one-time/daily/weekly queue runs, enforces the timetabled speed
  // limits, and runs the per-schedule completion action when the queue
  // drains. All decisions live in src/scheduler.js (pure, tested); this file
  // only owns the queue, the engine limit, and the OS-level actions.
  scheduler = new Scheduler();
  scheduler.configure(downloadManager.getSettings());
  scheduler.on('schedule-start', onScheduleStart);
  scheduler.on('schedule-stop', onScheduleStop);
  setInterval(() => { try { scheduler.tick(new Date()); } catch (e) {} }, 20000);
  setInterval(applyTimetableSpeed, 30000);
  try { scheduler.tick(new Date()); } catch (e) {}
  applyTimetableSpeed();

  // Topmost download-location dialog (its own window, not an in-page overlay)
  locationDialog.init({
    getMainWindow: () => mainWindow,
    getDownloadManager: () => downloadManager,
    getIconPath: () => getAppIcon(),
  });

  // Forward all download events to renderer
  const events = [
    'download-added', 'download-progress', 'download-complete',
    'download-error', 'download-paused', 'download-resumed',
    'download-removed', 'download-updated', 'download-ask-location', 'video-detected',
    'download-hash', 'persist-error', 'persist-recovered',
  ];
  events.forEach(event => {
    downloadManager.on(event, (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(event, ipcRow(data));
      }
      // Every lifecycle event is a chance for the active set to have changed.
      refreshKeepAwake();
    });
  });

  // When a scheduler session is active, a drained queue triggers its
  // completion action (notify / shutdown / hibernate).
  downloadManager.on('download-complete', () => maybeSchedulerComplete());
  downloadManager.on('download-error', () => maybeSchedulerComplete());
  // "Ask every time": raise the topmost location dialog. The download stays
  // in "pending-approval" until the user picks a folder or cancels, so the
  // workflow is modal without blocking any other application.
  downloadManager.on('download-ask-location', (data) => locationDialog.requestLocation(data));
  // (download-ask-location already carries suggestedPath = the default; the
  //  dialog treats it as the default location and lets the user override it.)

  // When the real file name/size is learned after the dialog opened, refresh
  // the still-open dialog (and the pending row) with the improved values.
  downloadManager.on('download-updated', (d) => {
    locationDialog.patch(d.id, {
      filename: d.filename,
      savePath: d.savePath,
      totalSize: (typeof d.totalSize === 'number' && d.totalSize > 0) ? d.totalSize : null,
      sizeEstimated: !!d.sizeEstimated,
      contentType: (d._probe && d._probe.contentType) ||
        (d.meta && d.meta.contentType) ||
        (d.quality && d.quality.contentType) || d.mimeType || null,
    });
  });

  // App-aware bandwidth: a busy<->idle flip must recompute the effective
  // limit at once (the timetable timer alone would lag up to 30s).
  downloadManager.on('adaptive-changed', () => applyTimetableSpeed());

  clipboardMonitor.on('link-found', (url) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('clipboard-link', url);
    }
  });

  ipcServer.start();
  // Honor the persisted "Clipboard monitoring" toggle (it used to be saved by
  // the settings dialog but never actually applied to the monitor).
  if (downloadManager.getSettings().clipboardMonitor !== false) {
    clipboardMonitor.start();
  }
  createTray();

  // Honor the persisted auto-start preference on every launch, and if the
  // user asked to start with Windows, make sure the login item exists.
  try {
    const s = downloadManager.getSettings();
    if (s.launchAtStartup !== false) applyLoginItem(true);
  } catch {}

  // ── Installed-app window behavior ─────────────────────────────────────
  // Closing the window keeps AiDM alive in the tray (clipboard monitor +
  // browser-integration API keep running) unless the user opted out.
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    let toTray = true;
    try { toTray = downloadManager.getSettings().minimizeToTray !== false; } catch {}
    if (toTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  if (START_HIDDEN) {
    // Start quietly in the tray (Windows login launch).
    mainWindow.hide();
  } else {
    mainWindow.show();
  }
}

// ── Scheduler session handling ─────────────────────────────────────────────

function notifyScheduler(message) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('scheduler-event', { message, at: Date.now() });
    }
  } catch (e) { /* renderer gone — skip */ }
}

function onScheduleStart({ schedule }) {
  if (!downloadManager) return;
  try {
    // Optional: retry previously failed downloads first.
    if (schedule.retryFailed) {
      downloadManager.getAllDownloads()
        .filter(d => d && d.status === 'error')
        .forEach(d => { try { downloadManager.resumeDownload(d.id); } catch (e) {} });
    }
    const prevSpeed = (downloadManager.engine && downloadManager.engine.globalSpeedLimit) || 0;
    let speed = null;
    const overrideKBs = schedule.speedLimitKBs !== '' && schedule.speedLimitKBs != null
      ? Number(schedule.speedLimitKBs) : NaN;
    if (Number.isFinite(overrideKBs) && overrideKBs >= 0) {
      speed = Math.round(overrideKBs * 1024);
      try { downloadManager.engine.setSpeedLimit(speed); downloadManager.resyncScheduler(); } catch (e) {}
    }
    schedulerSession = {
      id: schedule.id,
      name: schedule.name || 'Scheduled run',
      prevSpeed,
      speed,
      onComplete: schedule.onComplete || 'none',
    };
    downloadManager.startQueue();
    applyTimetableSpeed();
    refreshKeepAwake();
    notifyScheduler(`Scheduler started: ${schedulerSession.name}`);
    // An empty queue drains instantly — settle the session on next tick.
    setTimeout(maybeSchedulerComplete, 10000);
  } catch (e) {
    console.warn('[AiDM] schedule start failed:', e.message);
  }
}

function onScheduleStop({ schedule }) {
  if (!downloadManager) return;
  try {
    if (schedulerSession && schedulerSession.id === schedule.id) {
      try { downloadManager.engine.setSpeedLimit(schedulerSession.prevSpeed || 0); downloadManager.resyncScheduler(); } catch (e) {}
      schedulerSession = null;
    }
    downloadManager.pauseQueue();
    applyTimetableSpeed();
    refreshKeepAwake();
    notifyScheduler(`Scheduler stopped${schedule && schedule.name ? ': ' + schedule.name : ''}`);
  } catch (e) {
    console.warn('[AiDM] schedule stop failed:', e.message);
  }
}

/** True when nothing is downloading and nothing is queued. */
function managerIsIdle() {
  try {
    if (!downloadManager) return true;
    const active = downloadManager._getActiveCount();
    const queued = Array.isArray(downloadManager.queue) ? downloadManager.queue.length : 0;
    return active === 0 && queued === 0;
  } catch (e) { return false; }
}

function maybeSchedulerComplete() {
  if (!schedulerSession || !managerIsIdle()) return;
  const sess = schedulerSession;
  schedulerSession = null;
  refreshKeepAwake();
  try { downloadManager.engine.setSpeedLimit(sess.prevSpeed || 0); } catch (e) {}
  downloadManager.resyncScheduler();
  applyTimetableSpeed();
  runCompletionAction(sess.onComplete, sess.name);
}

async function runCompletionAction(action, name) {
  const label = name ? ` (${name})` : '';
  if (!action || action === 'none') {
    notifyScheduler(`Scheduler finished${label} — queue drained`);
    return;
  }
  if (action === 'notify') {
    notifyScheduler(`Downloads finished${label} — queue drained`);
    return;
  }
  if (action === 'shutdown' || action === 'hibernate') {
    // OS power actions are destructive: they NEVER run without an explicit,
    // in-the-moment confirmation, even though the schedule opted in.
    if (process.platform !== 'win32') {
      notifyScheduler(`"${action}" is only supported on Windows`);
      return;
    }
    const verb = action === 'shutdown' ? 'Shut down' : 'Hibernate';
    try { showWindow(); } catch (e) {}
    let response = { response: 0 };
    try {
      response = await dialog.showMessageBox(
        mainWindow && !mainWindow.isDestroyed() ? mainWindow : null,
        {
          type: 'warning',
          buttons: ['Cancel', `${verb} now`],
          defaultId: 0,
          cancelId: 0,
          title: 'AiDM Scheduler',
          message: `Downloads finished${label}. ${verb} this PC now?`,
          detail: action === 'shutdown'
            ? 'Windows will shut down in 30 seconds (abort anytime with: shutdown /a).'
            : 'Unsaved work in other apps may be lost.',
        }
      );
    } catch (e) { response = { response: 0 }; }
    if (!response || response.response !== 1) {
      notifyScheduler(`${verb} cancelled`);
      return;
    }
    notifyScheduler(`${verb} initiated`);
    exec(action === 'shutdown' ? 'shutdown /s /t 30' : 'shutdown /h', (err) => {
      if (err) notifyScheduler(`Could not ${verb.toLowerCase()}: ${err.message}`);
    });
    return;
  }
  notifyScheduler(`Unknown completion action "${action}" — ignored`);
}

/** Enforce the timetabled speed limit (schedule override > table > default). */
function applyTimetableSpeed() {
  if (!downloadManager || !downloadManager.engine) return;
  try {
    const s = downloadManager.getSettings();
    let desired = s.speedLimit || 0;
    let source = 'default';
    if (schedulerSession && schedulerSession.speed !== null && schedulerSession.speed !== undefined) {
      desired = schedulerSession.speed;
      source = 'schedule';
    } else {
      const { rules } = parseSpeedRules(s.speedRules || '');
      const hit = speedLimitAt(new Date(), rules);
      if (hit !== null) {
        desired = Math.round(hit * 1024);
        source = 'timetable';
      }
    }
    // App-aware bandwidth (cycle 3): only when NOTHING above imposed a limit
    // — an explicit user limit, timetable entry or schedule always wins. When
    // the config would otherwise be unlimited and other applications are
    // consuming the network, hold a polite cap until they go idle again.
    if (source === 'default' && desired === 0 &&
        s.adaptiveBandwidth === true && downloadManager.adaptiveBusy) {
      desired = 1024 * 1024; // 1 MB/s polite cap
      source = 'adaptive';
    }
    if (downloadManager.engine.globalSpeedLimit !== desired) {
      downloadManager.engine.setSpeedLimit(desired);
      downloadManager.resyncScheduler();
      notifyScheduler(source === 'adaptive'
        ? 'Network busy — download speed capped at 1 MB/s (app-aware)'
        : source === 'default'
          ? 'Speed limit restored to default'
          : `Speed limit: ${Math.round(desired / 1024)} KB/s (${source})`);
    }
  } catch (e) { /* never break the app for a limit tweak */ }
}

// ── IPC Handlers ──────────────────────────────────────────────────────────────

/**
 * File-hoster credentials from the saved settings (Settings › File hosts).
 * Kept here so no credential ever travels through the renderer: the resolver
 * reads it server-side, and the row only ever stores the resulting direct URL.
 */
/** Opt-in: let yt-dlp read a browser's own cookie store (empty = off). */
function youtubeCookiesFromBrowser() {
  try {
    const v = String((downloadManager && downloadManager.getSettings().youtubeCookiesFromBrowser) || '').trim();
    return v || null;
  } catch (e) { return null; }
}

/**
 * Opt-in: a user-exported Netscape cookies.txt for yt-dlp (Settings ›
 * YouTube). Chromium browsers now encrypt their cookie stores (app-bound
 * encryption), which defeats --cookies-from-browser on many machines, so an
 * exported file is the reliable path. Only returned when the file EXISTS —
 * a stale setting must never break every YouTube download.
 */
function youtubeCookieFile() {
  try {
    const p = String((downloadManager && downloadManager.getSettings().youtubeCookiesFile) || '').trim();
    return p && fs.existsSync(p) ? p : null;
  } catch (e) { return null; }
}

function fileHostCredentials() {
  try {
    const hosts = (downloadManager && downloadManager.getSettings().fileHosts) || {};
    return { ...(hosts.rapidgator || {}) };
  } catch (e) {
    return {};
  }
}

function assertAllowedSavePath(savePath, event) {
  const settings = downloadManager ? downloadManager.getSettings() : null;
  const approved = approvedSaveFolders.get(event.sender) || [];
  const canonical = canonicalSavePath(savePath);
  if (!canonical || !isAllowedSavePath(settings, canonical, approved)) {
    throw new Error('savePath is outside the configured AiDM save folders. Use Browse to choose and approve a different folder.');
  }
  // Return the path that was actually validated. Storing the raw lexical
  // path let a junction planted after approval redirect the write.
  return canonical;
}

function assertAllowedImportPaths(items, event) {
  if (!Array.isArray(items)) return items;
  for (const item of items) {
    if (item && typeof item === 'object' && item.savePath != null) {
      // Keep the array identity the caller passed; only replace the path.
      item.savePath = assertAllowedSavePath(item.savePath, event);
    }
  }
  return items;
}

function assertAllowedSettingsPaths(settings, event) {
  if (!settings || typeof settings !== 'object') throw new Error('settings must be an object');
  if (Object.prototype.hasOwnProperty.call(settings, 'defaultSavePath')) {
    assertAllowedSavePath(settings.defaultSavePath, event);
  }
  for (const folder of Object.values(settings.categoryPaths || {})) {
    if (folder) assertAllowedSavePath(folder, event);
  }
}

// Row-shaped IPC payloads must cross the boundary sanitized: a probed row
// carries `_probePromise` (a real Promise — structured clone always fails on
// it, taking the whole send/handler return down with "An object could not be
// cloned"), speed samples, probe scratch and session cookies. Everything
// else (progress deltas, video-detected payloads, plain ids) passes through
// untouched. See download-manager.rowForIpc().
function ipcRow(data) {
  try {
    return (data && typeof data === 'object' && typeof data.id === 'string' && typeof data.url === 'string')
      ? downloadManager.rowForIpc(data)
      : data;
  } catch (e) {
    return data;
  }
}

ipcMain.handle('add-download', async (event, opts) => {
  if (opts && opts.savePath != null) {
    opts = { ...opts, savePath: assertAllowedSavePath(opts.savePath, event) };
  }
  // A page URL (e.g. a tweet) is not a file — adding it directly would
  // download HTML. The resolver layer turns it into normalised media variants
  // and the UI shows the normal quality picker instead. Provider support is
  // determined by the strict resolver registry (identifier-only parsing, so
  // media URLs with long digit ids are never mistaken for posts).
  //
  // Exception: when the caller already picked a quality from the picker
  // (meta.ytFormat is set), fall straight through to addDownload with the
  // chosen format ids. Otherwise the picker re-opens immediately after the
  // user just confirmed it — the "Select Video Quality" popup returns for
  // every video, even ones the user already chose.
  const ytFormat = (opts && opts.meta && opts.meta.ytFormat && typeof opts.meta.ytFormat === 'object')
    ? opts.meta.ytFormat : null;
  try {
    if (opts && opts.url && resolvers.hasResolverFor(opts.url) && !ytFormat) {
      // File hosters (Rapidgator …) need the account the user saved in
      // Settings › File hosts; every other provider ignores the option.
      // yt-dlp (YouTube) additionally gets the session the extension captured,
      // plus the opt-in "read cookies from this browser" setting, so a
      // logged-in user's own private/members-only video can be listed at all.
      const resolved = await resolvers.resolveMedia(opts.url, {
        credentials: fileHostCredentials(),
        cookies: (opts && opts.cookies) || null,
        referer: (opts && opts.pageUrl) || null,
        cookiesFromBrowser: youtubeCookiesFromBrowser(),
        cookieFile: youtubeCookieFile(),
      });
      // The quality picker replays pageUrl as Referer when downloading. For
      // embed providers (mydaddy/hqporner) the CDN only honours the PLAYER
      // page, so prefer the resolver's canonical URL over the pasted one
      // (for tweets they are equivalent).
      // A hoster that answered with a wait (free-user timer) instead of a file
      // must say so, not open an empty quality picker.
      if (!resolved.pickerVideos || !resolved.pickerVideos.length) {
        // Free-host WAIT (timer) auto-retry — NEVER captcha (anti-abuse).
        const waitSec = Number(resolved.waitSeconds) || 0;
        const blocked = String(resolved.blocked || resolved.kind || '').toLowerCase();
        const isCaptcha = blocked.includes('captcha') || /captcha/i.test(String(resolved.hint || resolved.error || ''));
        const autoWait = downloadManager.getSettings().filehostAutoWait !== false;
        if (waitSec > 0 && !isCaptcha && autoWait) {
          const delayMs = Math.min(waitSec + 5, 300) * 1000;
          setTimeout(async () => {
            try {
              const again = await resolvers.resolveMedia(opts.url, {
                credentials: fileHostCredentials(),
                cookies: (opts && opts.cookies) || null,
                referer: (opts && opts.pageUrl) || null,
                cookiesFromBrowser: youtubeCookiesFromBrowser(),
                cookieFile: youtubeCookieFile(),
              });
              if (again && again.pickerVideos && again.pickerVideos.length) {
                const pageUrl2 = again.canonicalUrl || opts.url;
                downloadManager.emit('video-detected', {
                  pageUrl: pageUrl2,
                  pageTitle: again.title || `${again.provider} ${again.id}`,
                  provider: again.provider,
                  thumbnail: again.thumbnail || null,
                  duration: again.duration || null,
                  videos: again.pickerVideos || [],
                  autoWaited: true,
                });
              }
            } catch (e) { /* user can retry manually */ }
          }, delayMs);
          return {
            resolveFailed: true,
            provider: resolved.provider,
            waitSeconds: waitSec,
            autoRetryIn: waitSec + 5,
            requiresCredentials: !!resolved.requiresCredentials,
            error: `Waiting ${waitSec}s for the free-host timer… AiDM will retry automatically.`,
          };
        }
        return {
          resolveFailed: true,
          provider: resolved.provider,
          waitSeconds: resolved.waitSeconds || 0,
          requiresCredentials: !!resolved.requiresCredentials,
          error: resolved.hint || resolved.error ||
            `No downloadable file was found on this ${resolved.provider || 'hoster'} page.`,
        };
      }
      const pageUrl = resolved.canonicalUrl || opts.url;
      const payload = {
        pageUrl,
        pageTitle: resolved.title || `${resolved.provider} ${resolved.id}`,
        provider: resolved.provider,
        thumbnail: resolved.thumbnail || null,
        duration: resolved.duration || null,
        videos: resolved.pickerVideos || [],
      };
      downloadManager.emit('video-detected', payload);
      return {
        twitterResolved: true, // legacy renderer/extension flag
        provider: resolved.provider,
        tweetId: resolved.id,
        videos: payload.videos,
      };
    }
  } catch (e) {
    // Resolution failed (page unreachable, embed changed, DASH-only…).
    // Report the reason INSTEAD of falling through: adding the page URL
    // directly would download the page HTML as a file (e.g. an hqporner page
    // saved as "..._kidnapped_body_heat.html"), which looks exactly like
    // "AiDM can't download the video".
    const message = (e && e.message) || 'Could not resolve this page URL';
    return { resolveFailed: true, error: message };
  }
  return ipcRow(downloadManager.addDownload(opts));
});

ipcMain.handle('pause-download', async (event, { id }) => {
  return ipcRow(downloadManager.pauseDownload(id));
});

ipcMain.handle('resume-download', async (event, { id }) => {
  return ipcRow(downloadManager.resumeDownload(id));
});

ipcMain.handle('cancel-download', async (event, { id }) => {
  return ipcRow(downloadManager.cancelDownload(id));
});

ipcMain.handle('remove-download', async (event, { id }) => {
  return ipcRow(downloadManager.removeDownload(id));
});

ipcMain.handle('set-download-priority', async (event, { id, priority }) => {
  return ipcRow(downloadManager.setDownloadPriority(id, priority));
});

ipcMain.handle('set-download-speed-limit', async (event, { id, bytesPerSecond }) => {
  return ipcRow(downloadManager.setDownloadSpeedLimit(id, bytesPerSecond));
});

ipcMain.handle('get-torrent-info', async (event, { id }) => downloadManager.getTorrentInfo(id));
ipcMain.handle('set-torrent-selection', async (event, { id, selection }) => downloadManager.setTorrentSelection(id, selection));
ipcMain.handle('set-torrent-seed-policy', async (event, { id, policy }) => downloadManager.setTorrentSeedPolicy(id, policy));

ipcMain.handle('approve-download', async (event, { id, savePath, filename }) => {
  const safePath = assertAllowedSavePath(savePath, event);
  return ipcRow(downloadManager.approveDownload(id, safePath, filename));
});

ipcMain.handle('reject-download', async (event, { id }) => {
  return ipcRow(downloadManager.rejectDownload(id));
});

ipcMain.handle('get-downloads', async () => {
  return downloadManager.getAllDownloads().map(ipcRow);
});

/** Settings-free diagnostics for the per-download Health view. */
ipcMain.handle('get-transfer-health', async (event, id) => {
  if (!downloadManager || !downloadManager.engine || typeof id !== 'string') return null;
  const row = downloadManager.getAllDownloads().find((d) => d.id === id);
  return downloadManager.engine.getTransferHealth(id, row);
});

/**
 * Guard against path traversal: the renderer sends a path, but we only open
 * files that actually exist on disk and refuse null-bytes / relative tricks.
 * For open-file/open-folder the path must additionally belong to AiDM: a
 * recorded download's file, a location inside a configured save/category
 * folder, or AiDM's own yt-dlp log folder. Existence alone would let a
 * compromised renderer open ANY path on disk.
 *
 * The decision itself lives in src/owned-paths.js — pure and unit-tested —
 * so the containment rules can be exercised against real symlinks and
 * junctions. It resolves every path through realpath: a purely lexical
 * check (path.resolve) let a junction planted inside a download folder
 * escape the save root.
 */
function isAiOwnedPath(p) {
  const downloads = [];
  const roots = [];
  try {
    for (const d of downloadManager.downloads.values()) downloads.push(d);
  } catch {}
  try {
    if (downloadManager.settings.defaultSavePath) roots.push(downloadManager.settings.defaultSavePath);
    const cp = downloadManager.settings.categoryPaths || {};
    Object.values(cp).forEach(v => { if (v) roots.push(v); });
  } catch {}
  let logDir = null;
  try { logDir = youtubeLogDir(); } catch {}
  return isOwnedPath(p, { downloads, roots, logDir });
}

ipcMain.handle('open-file', async (event, { filePath }) => {
  if (!isAiOwnedPath(filePath)) return;
  shell.openPath(filePath);
});

ipcMain.handle('open-folder', async (event, { folderPath }) => {
  if (!isAiOwnedPath(folderPath)) return;
  shell.showItemInFolder(folderPath);
});

// Open the redacted yt-dlp log for a failed YouTube download. The path must be
// the one the manager recorded for THIS row and must live inside AiDM's own log
// folder — a row is user-visible data, so it must never be able to point
// anywhere else on disk.
ipcMain.handle('open-download-log', async (event, { id }) => {
  try {
    const dl = downloadManager.downloads.get(String(id || ''));
    const p = dl && dl.ytLogPath;
    if (!p || typeof p !== 'string' || p.includes('\0')) return false;
    // Resolve symlinks on both sides: a lexical startsWith let a symlinked
    // log path point the shell at any file outside AiDM's log folder.
    const dir = canonicalSavePath(youtubeLogDir());
    const abs = canonicalSavePath(p);
    if (!dir || !abs || !abs.startsWith(dir + path.sep) || !fs.existsSync(abs)) return false;
    const opened = await shell.openPath(abs);
    return !opened; // empty string = success
  } catch (e) {
    return false;
  }
});

// Re-open the topmost location dialog for a download that is still waiting
// (e.g. the 📁 button on a "pending" row).
ipcMain.handle('request-location', async (event, { id }) => {
  if (!downloadManager || !id) return false;
  const dl = downloadManager.getAllDownloads().find(d => d.id === id);
  if (!dl) return false;
  locationDialog.requestLocation({
    id: dl.id,
    filename: dl.filename,
    category: dl.category,
    suggestedPath: dl.savePath || downloadManager.settings.defaultSavePath,
    defaultPath: downloadManager.settings.categoryPaths[dl.category] || downloadManager.settings.defaultSavePath,
    url: dl.url,
    totalSize: (typeof dl.totalSize === 'number' && dl.totalSize > 0) ? dl.totalSize : null,
    sizeEstimated: !!dl.sizeEstimated,
    contentType: (dl._probe && dl._probe.contentType) || null,
  });
  return true;
});

ipcMain.handle('select-folder', async (event) => {
  // Owned by the topmost location dialog when one is open, otherwise by a
  // temporary topmost owner (created and destroyed inside pickFolder).
  const selected = await locationDialog.pickFolder();
  if (selected) {
    const approved = approvedSaveFolders.get(event.sender) || new Set();
    approved.add(selected);
    approvedSaveFolders.set(event.sender, approved);
  }
  return selected;
});

/**
 * Pick a Netscape cookies.txt for yt-dlp (Settings › YouTube). Chromium's
 * app-bound encryption defeats --cookies-from-browser on many machines, so an
 * exported file is the reliable way to pass a signed-in YouTube session.
 */
ipcMain.handle('select-cookie-file', async () => {
  try {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose a cookies.txt file (exported from your browser)',
      properties: ['openFile'],
      filters: [
        { name: 'Cookies', extensions: ['txt'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    return r.filePaths[0];
  } catch (e) { return null; }
});

// ── yt-dlp engine management (Settings › YouTube) ───────────────────────────
// AiDM never BUNDLES yt-dlp: it installs per-user (no elevation) with
// src/yt-dlp-install.js — the very module tools/fetch-yt-dlp.js wraps. These
// handlers give the UI the detected version and a one-click update.

ipcMain.handle('yt-dlp-status', async () => {
  try {
    const { detectRunner } = require('./src/yt-dlp.js');
    const jsRuntime = require('./src/js-runtime.js');
    const runner = await detectRunner(true);
    // The JS runtime is reported alongside the binary: YouTube's JS challenge
    // and PO-token step cannot run without one, so "yt-dlp installed" alone is
    // not enough to know YouTube extraction is healthy.
    let js = null;
    try { js = await jsRuntime.detectJsRuntime(true); } catch (e) { js = null; }
    const jsStatus = {
      found: !!js,
      name: js ? js.runtime : null,
      version: js ? js.version : null,
      path: js ? js.path : null,
      describe: jsRuntime.describeJsRuntime(js),
      installDir: jsRuntime.installDir(),
    };
    if (!runner) return { found: false, version: null, source: null, path: null, jsRuntime: jsStatus };
    return { found: true, version: runner.version, source: runner.source, path: runner.argv[0], jsRuntime: jsStatus };
  } catch (e) {
    return { found: false, version: null, source: null, path: null, error: String(e && e.message || e) };
  }
});

ipcMain.handle('update-yt-dlp', async () => {
  const send = (stage, message) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('yt-dlp-update-status', { stage, message });
      }
    } catch (e) { /* window gone mid-update */ }
  };
  try {
    const { installYtDlp } = require('./src/yt-dlp-install.js');
    send('start', 'Checking the yt-dlp nightly channel…');
    const res = await installYtDlp({ channel: 'nightly', log: (m) => send('progress', m) });
    send('done', 'Installed ' + res.version);
    return { ok: true, version: res.version, tag: res.tag, verified: res.verified, channel: res.channel };
  } catch (e) {
    const message = String(e && e.message || e);
    send('error', message);
    return { ok: false, error: message };
  }
});

// ── gallery-dl engine management (Settings › gallery-dl, v5.9.0) ────────────
// Same shape as the yt-dlp handlers above: never bundled, installed per-user
// (no elevation) from the official release channel, reported + updatable here.

ipcMain.handle('gallery-dl-status', async () => {
  try {
    const gallerydl = require('./src/gallery-dl.js');
    const runner = await gallerydl.detectRunner(true);
    if (!runner) return { found: false, version: null, source: null, path: null, installDir: gallerydl.installTarget() };
    return { found: true, version: runner.version, source: runner.source, path: runner.argv[0], installDir: gallerydl.installTarget() };
  } catch (e) {
    return { found: false, version: null, source: null, path: null, error: String(e && e.message || e) };
  }
});

ipcMain.handle('update-gallery-dl', async () => {
  const send = (stage, message) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('gallery-dl-update-status', { stage, message });
      }
    } catch (e) { /* window gone mid-install */ }
  };
  try {
    const { installGalleryDl } = require('./src/gallery-dl.js');
    send('start', 'Checking the gallery-dl release channel…');
    const res = await installGalleryDl({ channel: 'stable', log: (m) => send('progress', m) });
    send('done', 'Installed gallery-dl ' + res.version);
    return { ok: true, version: res.version, tag: res.tag, channel: res.channel };
  } catch (e) {
    const message = String(e && e.message || e);
    send('error', message);
    return { ok: false, error: message };
  }
});

ipcMain.handle('window-minimize', () => mainWindow.minimize());
ipcMain.handle('window-maximize', () => {
  mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
});
ipcMain.handle('window-close', () => mainWindow.close());
ipcMain.handle('show-window', () => showWindow());

ipcMain.handle('read-clipboard', async () => {
  try { return clipboard.readText(); } catch { return ''; }
});

ipcMain.handle('window-always-on-top', async (event, on) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.setAlwaysOnTop(!!on, 'screen-saver'); } catch {}
});
ipcMain.handle('quit-app', () => {
  isQuitting = true;
  app.quit();
});
ipcMain.handle('get-autostart', () => {
  // Report the persisted setting — applyLoginItem enforces it, while the OS
  // login item can be flipped by other tools and momentarily disagree.
  try {
    const enabled = downloadManager && downloadManager.settings
      ? downloadManager.settings.launchAtStartup !== false
      : app.getLoginItemSettings().openAtLogin;
    return { enabled };
  } catch { return { enabled: false }; }
});

ipcMain.handle('get-app-version', () => {
  return {
    version: app.getVersion(),
    // The server auto-increments past a stale 18765 holder — the UI's
    // extension-status check must probe the port actually in use.
    apiPort: ipcServer ? ipcServer.port : 18765,
  };
});

/**
 * Open an external link from the renderer. Allowlist-only: the About panel
 * links to the project's own GitHub pages, and a compromised renderer must
 * never be able to make the shell open an arbitrary URL (v5.9.2 posture).
 *
 * The allowlist is checked by PARSED host + path, not by string prefix: a
 * prefix check also accepts "…/AiDM/../../other/repo" and any host that
 * merely starts with the allowed text.
 */
const ALLOWED_EXTERNAL_HOST = 'github.com';
const ALLOWED_EXTERNAL_PATH_PREFIX = '/manjayofficial01-ui/AiDM';
ipcMain.handle('open-external', async (event, raw) => {
  const url = String(raw || '');
  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.hostname.toLowerCase() !== ALLOWED_EXTERNAL_HOST) return false;
  // The path must be the allowed repo itself or something INSIDE it. A bare
  // startsWith also accepted "/manjayofficial01-ui/AiDM-evil" — a different
  // repository whose name merely extends the allowed one.
  if (parsed.pathname !== ALLOWED_EXTERNAL_PATH_PREFIX &&
      !parsed.pathname.startsWith(ALLOWED_EXTERNAL_PATH_PREFIX + '/')) return false;
  try {
    await shell.openExternal(parsed.toString());
    return true;
  } catch (e) {
    console.warn('[AiDM] open-external refused:', e.message);
    return false;
  }
});

/**
 * Delete a downloaded file from disk. Only files inside the configured save
 * paths are allowed — this prevents a compromised renderer from deleting
 * arbitrary system files via a crafted filepath.
 */
ipcMain.handle('delete-file-from-disk', async (event, { filepath }) => {
  if (!filepath || typeof filepath !== 'string' || filepath.includes('\0')) return false;
  try {
    // Realpath-canonicalising containment: a symlink inside the download
    // folder must not become a door to an arbitrary file on disk.
    const settings = downloadManager ? downloadManager.getSettings() : null;
    // Decide and delete on the SAME canonical path. A lexical path could be
    // retargeted through a junction between the check and unlinkSync.
    const abs = canonicalSavePath(filepath);
    if (!abs || !isAllowedSavePath(settings, abs, [])) {
      console.warn('[AiDM] delete refused — outside save paths:', filepath);
      return false;
    }
    if (!fs.existsSync(abs)) return false;
    fs.unlinkSync(abs);
    return true;
  } catch (e) {
    console.warn('[AiDM] delete failed:', e.message);
    return false;
  }
});

ipcMain.handle('get-settings', async () => {
  return publicSettings(downloadManager.getSettings());
});

/**
 * What the Settings pane shows about the MCP bridge: whether it is on,
 * whether it is listening, where the connection file is and what access
 * level the app currently allows.
 */
ipcMain.handle('get-mcp-status', async () => {
  const settings = downloadManager.getSettings();
  return {
    enabled: settings.mcpEnabled === true,
    running: !!mcpBridge,
    level: settings.mcpAccessLevel || 'standard',
    file: bridgeFile(),
    // Where the client program lives. In a packaged app the script cannot
    // live inside the asar — a plain `node` process cannot read that — so it
    // ships unpacked next to the app and the relative layout of
    // src/mcp/ is preserved beside it.
    command: app.isPackaged
      ? path.join(process.resourcesPath, 'aidm-mcp', 'aidm-mcp.js')
      : path.join(__dirname, 'tools', 'aidm-mcp.js'),
  };
});

ipcMain.handle('get-network-interfaces', async () => {
  // "Combine networks" availability for the Settings UI: the eligible physical
  // NICs plus whether the app will actually combine (>=2 up). Never throws.
  try {
    return downloadManager.getNetworkInterfaceInfo();
  } catch (e) {
    const { listActiveInterfaces, eligibleForCombine } = require('./src/network-interfaces');
    const pool = eligibleForCombine(listActiveInterfaces());
    return { interfaces: pool, canCombine: pool.length >= 2 };
  }
});

ipcMain.handle('save-settings', async (event, settings) => {
  assertAllowedSettingsPaths(settings, event);
  const payload = { ...(settings && typeof settings === 'object' ? settings : {}) };
  // The AI API key belongs to the host it was issued for. Pointing the client
  // at a DIFFERENT host must not carry the stored key along — the key is
  // dropped unless this very save carries a freshly typed one (the renderer
  // never receives the stored key, so a key in the payload is always new).
  const current = downloadManager ? downloadManager.getSettings() : {};
  if (payload.aiBaseURL && hostOf(payload.aiBaseURL) !== hostOf(current.aiBaseURL) && !payload.aiApiKey) {
    payload.aiApiKey = '';
  }
  const saved = downloadManager.saveSettings(payload);
  syncAiConfig();
  // The MCP bridge follows its toggle live: turning it on starts the
  // listener, turning it off closes it and removes the connection file.
  syncMcpBridge();
  // Keep the scheduler and the timetabled speed limit in sync with edits.
  try { if (scheduler) scheduler.configure(saved); } catch (e) {}
  try { applyTimetableSpeed(); } catch (e) {}
  // Apply the clipboard-monitor toggle live (start/stop, not just persist).
  if (clipboardMonitor) {
    if (saved.clipboardMonitor === false) clipboardMonitor.stop();
    else clipboardMonitor.start();
  }
  if (settings && typeof settings.launchAtStartup !== 'undefined') {
    applyLoginItem(saved.launchAtStartup !== false);
  }
  if (tray && tray._rebuild) tray._rebuild();
  return publicSettings(saved);
});

ipcMain.handle('queue-download', async (event, opts) => {
  if (opts && opts.savePath != null) {
    opts = { ...opts, savePath: assertAllowedSavePath(opts.savePath, event) };
  }
  return downloadManager.queueDownload(opts);
});

ipcMain.handle('start-queue', async () => {
  return downloadManager.startQueue();
});

ipcMain.handle('pause-queue', async () => {
  return downloadManager.pauseQueue();
});

// ── Scheduler (v4.3.0) ─────────────────────────────────────────────────────

ipcMain.handle('get-schedules', async () => {
  if (!downloadManager) return [];
  return downloadManager.getSettings().schedules || [];
});

ipcMain.handle('save-schedules', async (event, schedules) => {
  if (!downloadManager || !scheduler) throw new Error('Scheduler not ready');
  if (!Array.isArray(schedules) || schedules.length > 50) {
    throw new Error('Schedules must be a list of at most 50 entries');
  }
  const clean = schedules.map((s, i) => {
    const v = validateSchedule(s || {});
    if (!v.ok) throw new Error(`Schedule ${i + 1} ("${(s && s.name) || 'untitled'}"): ${v.error}`);
    return {
      id: String((s && s.id) || `${Date.now()}-${i}-${Math.floor(Math.random() * 1e6)}`),
      name: String((s && s.name) || '').trim().slice(0, 60) || `Schedule ${i + 1}`,
      enabled: (s && s.enabled) !== false,
      type: s.type,
      time: String(s.time).trim(),
      date: s.type === 'once' ? String(s.date || '').trim() : null,
      days: s.type === 'weekly'
        ? [...new Set((s.days || []).map(Number).filter(d => d >= 0 && d <= 6))].sort()
        : null,
      stopAfterMinutes: (s.stopAfterMinutes === '' || s.stopAfterMinutes == null)
        ? null : Number(s.stopAfterMinutes),
      retryFailed: !!(s && s.retryFailed),
      speedLimitKBs: (s.speedLimitKBs === '' || s.speedLimitKBs == null)
        ? null : Number(s.speedLimitKBs),
      onComplete: (s && s.onComplete) || 'none',
    };
  });
  downloadManager.saveSettings({ schedules: clean });
  scheduler.configure(downloadManager.getSettings());
  return clean;
});

ipcMain.handle('scheduler-next', async () => {
  if (!scheduler) return [];
  return scheduler.getNextRuns(new Date()).map(e => ({
    id: e.schedule.id,
    name: e.schedule.name || 'Scheduled run',
    at: e.at.getTime(),
  }));
});

// ── AI (TokenHarbor) ──────────────────────────────────────────────────────────

ipcMain.handle('ai-status', async () => {
  syncAiConfig();
  const s = getAiService().getConfigStatus();
  return { ...s, envKeyPresent: Boolean(process.env.TOKENHARBOR_API_KEY) };
});

ipcMain.handle('ai-chat', async (event, { messages, opts }) => {
  syncAiConfig();
  return getAiService().chat(messages, opts || {});
});

ipcMain.handle('ai-smart-filename', async (event, { url, hint }) => {
  syncAiConfig();
  return { filename: await getAiService().smartFilename(url, hint) };
});

ipcMain.handle('ai-categorize', async (event, { url, filename }) => {
  syncAiConfig();
  return { category: await getAiService().categorize(url, filename) };
});

ipcMain.handle('ai-explain-error', async (event, { error, url }) => {
  syncAiConfig();
  return { explanation: await getAiService().explainError(error, url) };
});

ipcMain.handle('ai-health', async () => {
  syncAiConfig();
  return getAiService().healthCheck();
});

ipcMain.handle('ai-health-draft', async (event, draft) => {
  // Test the UNSAVED form values. The old "Test" button saved the whole
  // draft first, so Cancel still left a half-checked API key on disk.
  const saved = downloadManager.getSettings();
  const d = draft || {};
  const base = String(d.baseURL || '').trim() || String(saved.aiBaseURL || '');
  const tester = new AiService({
    baseURL: base,
    primaryModel: d.primaryModel || saved.aiPrimaryModel,
    fallbackModel: d.fallbackModel || saved.aiFallbackModel,
  });
  // Constructor falls back to the env key; a custom host must never inherit
  // a credential meant for the default provider.
  const usingDefaultHost = !base || hostOf(base) === hostOf(DEFAULT_BASE_URL);
  tester.apiKey = (usingDefaultHost ? (process.env.TOKENHARBOR_API_KEY || '') : '') ||
    String(d.apiKey || '').trim();
  tester.keyHost = hostOf(tester.baseURL);
  return tester.healthCheck();
});

ipcMain.handle('ai-models', async () => {
  syncAiConfig();
  return { models: await getAiService().listModels() };
});

ipcMain.handle('ai-summarize', async (event, { text, title }) => {
  syncAiConfig();
  return { summary: await getAiService().summarize(text, { title }) };
});

// ── Export / Import / Batch ───────────────────────────────────────────────────

ipcMain.handle('export-downloads', async () => {
  return downloadManager.exportDownloads();
});

ipcMain.handle('import-downloads', async (event, items) => {
  return downloadManager.importDownloads(assertAllowedImportPaths(items, event));
});

ipcMain.handle('export-settings', async () => {
  return publicSettings(downloadManager.getSettings(), true);
});

ipcMain.handle('import-settings', async (event, settings) => {
  assertAllowedSettingsPaths(settings, event);
  // Trust decisions are device-local (AUD-012): importing a settings file
  // must never pre-approve an extension origin on this machine.
  const payload = (settings && typeof settings === 'object' && !Array.isArray(settings))
    ? { ...settings } : settings;
  if (payload && typeof payload === 'object') delete payload.trustedExtensionOrigins;
  // An import is a FILE, not a local action: it must not carry a command to
  // run, the host that receives the AI key, or the binary yt-dlp executes.
  // Those are set by hand in Settings instead. See src/settings-import.js.
  const { payload: safe, skipped } = sanitizeImportedSettings(payload);
  downloadManager.saveSettings(safe);
  syncAiConfig();
  const result = publicSettings(downloadManager.getSettings());
  result.skippedOnImport = skipped;
  return result;
});

// The renderer's extension indicator asks the main process instead of
// fetching the local API itself. A file:// page sends `Origin: null`, which
// the origin gate rightly refuses (AUD-012: `null` is forgeable by any
// sandboxed page), so a direct fetch could only ever report "Degraded".
ipcMain.handle('api-status', async () => {
  const port = ipcServer && ipcServer.port;
  if (!port) return { running: false };
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let req;
    try {
      req = require('http').get({ host: '127.0.0.1', port, path: '/api/status', timeout: 1500 }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(body); } catch (e) { /* non-JSON → not running */ }
          done({ running: res.statusCode === 200, status: res.statusCode, body: parsed });
        });
      });
    } catch (e) { done({ running: false }); return; }
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} done({ running: false, timeout: true }); });
    req.on('error', () => done({ running: false }));
  });
});

/**
 * Settings › Trust: a single read-only snapshot of every local door —
 * the HTTP API gates, paired/blocked extensions, MCP bridge and audit tail.
 * Counters, never request bodies or credentials, leave the main process.
 */
ipcMain.handle('get-trust-status', async () => {
  const settings = downloadManager ? downloadManager.getSettings() : {};
  const api = ipcServer && typeof ipcServer.getStats === 'function' ? ipcServer.getStats() : null;
  let audit = [];
  try { audit = new AuditLog({}).read(6).reverse(); } catch (e) { /* no log yet */ }
  return {
    api,
    mcp: {
      enabled: settings.mcpEnabled === true,
      running: !!mcpBridge,
      level: settings.mcpAccessLevel || 'standard',
      file: bridgeFile(),
    },
    deniedThisSession: [...deniedExtensionOrigins],
    remote: ipcServer && typeof ipcServer.getRemoteStatus === 'function'
      ? ipcServer.getRemoteStatus()
      : { enabled: false, activeTokens: 0, pendingCodes: 0, scope: 'queue' },
    audit,
  };
});

ipcMain.handle('get-remote-status', async () => {
  if (!ipcServer || typeof ipcServer.getRemoteStatus !== 'function') {
    return { enabled: false, activeTokens: 0, pendingCodes: 0, scope: 'queue' };
  }
  return ipcServer.getRemoteStatus();
});

ipcMain.handle('revoke-remote-tokens', async () => {
  if (!ipcServer || typeof ipcServer.revokeRemoteTokens !== 'function') return 0;
  const n = ipcServer.revokeRemoteTokens();
  try {
    new AuditLog({}).append({ tool: 'revoke-remote-tokens', level: 'standard', outcome: 'ok', detail: { count: n } });
  } catch (e) { /* audit is best-effort */ }
  return n;
});

ipcMain.handle('reset-api-stats', async () => {
  if (!ipcServer || typeof ipcServer.resetStats !== 'function') return false;
  ipcServer.resetStats();
  return true;
});

/** Issue a fresh bridge token: every currently paired assistant must reconnect. */
ipcMain.handle('rotate-mcp-token', async () => {
  if (!mcpBridge) return { rotated: false, reason: 'The AI bridge is off' };
  const old = mcpBridge;
  mcpBridge = null;
  try { await old.stop(); } catch (e) { /* the file is removed by stop() */ }
  await syncMcpBridge();
  let level = 'standard';
  try { level = (downloadManager.getSettings().mcpAccessLevel || level); } catch (e) {}
  try {
    new AuditLog({}).append({ tool: 'rotate-token', level, outcome: mcpBridge ? 'ok' : 'failed' });
  } catch (e) { /* audit must never break the UI */ }
  return { rotated: !!mcpBridge };
});

ipcMain.handle('batch-urls', async (event, { urls }) => {
  if (!Array.isArray(urls)) throw new Error('urls must be an array');
  // Strings come from the grabber; objects come from the Add dialog and carry
  // shared options (save path, segments, category) for every pasted line.
  const items = urls.filter((u) => typeof u === 'string' ||
    (u && typeof u === 'object' && typeof u.url === 'string'));
  return downloadManager.importDownloads(items);
});

// ── Site grabber (v5.4.0) ────────────────────────────────────────────────────
// Discovery only: crawls a site and returns the file URLs it found. Queueing
// happens in the renderer through `batch-urls`, so every grabbed row still
// passes through DownloadManager.addDownload() — one door, as always.
// Caps live in src/site-grabber.js (pages / depth / files / time / robots).
ipcMain.handle('grab-site', async (event, opts) => {
  const { grabSite } = require('./src/site-grabber');
  const url = opts && typeof opts.url === 'string' ? opts.url.trim() : '';
  if (!url) throw new Error('A site URL is required');
  return grabSite(url, {
    maxDepth: opts && opts.maxDepth,
    maxPages: opts && opts.maxPages,
    extensions: opts && opts.extensions,
    respectRobots: !opts || opts.respectRobots !== false,
    onProgress: (p) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('grab-progress', p);
      }
    },
  });
});

// ── Natural-language queue commands ──────────────────────────────────────────

ipcMain.handle('nl-command', async (event, { text }) => {
  const { parseNlCommand } = require('./src/nl-command');
  const cmd = parseNlCommand(text);
  if (cmd.action === 'download' && cmd.urls && cmd.urls.length) {
    const res = downloadManager.importDownloads(cmd.urls);
    return { ...cmd, result: res };
  }
  if (cmd.action === 'speed') {
    const s = downloadManager.getSettings();
    // saveSettings applies the limit to the engine internally.
    downloadManager.saveSettings({ ...s, speedLimit: cmd.speedBps || 0 });
    return { ...cmd, applied: true };
  }
  if (cmd.action === 'pause-all') {
    for (const d of downloadManager.downloads.values()) {
      if (d.status === 'downloading' || d.status === 'queued' || d.status === 'connecting') {
        downloadManager.pauseDownload(d.id);
      }
    }
    return { ...cmd, applied: true };
  }
  if (cmd.action === 'resume-all') {
    for (const d of [...downloadManager.downloads.values()]) {
      if (d.status === 'paused' || d.status === 'error') {
        try { downloadManager.resumeDownload(d.id); } catch (e) {}
      }
    }
    return { ...cmd, applied: true };
  }
  if (cmd.action === 'schedule') {
    // Scheduler entries require `time: "HH:MM"` (and a `date` for one-shot
    // runs) — the old {hour, minute} shape failed validateSchedule and the
    // schedule silently never fired.
    const when = /^\d{1,2}:\d{2}$/.test(String(cmd.when || '')) ? String(cmd.when) : '22:00';
    const type = ['once', 'daily', 'weekly'].includes(cmd.repeat) ? cmd.repeat : 'daily';
    let date = null;
    if (type === 'once') {
      const d = new Date();
      const [hh, mm] = when.split(':').map(Number);
      d.setHours(hh, mm, 0, 0);
      if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
      date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    const entry = {
      id: 'nl-' + Date.now().toString(36),
      name: `NL ${type} @ ${when}`,
      enabled: true,
      type,
      time: when,
      date,
      days: type === 'weekly' ? [new Date().getDay()] : null,
      stopAfterMinutes: null,
      retryFailed: false,
      speedLimitKBs: null,
      onComplete: 'none',
    };
    const v = validateSchedule(entry);
    if (!v.ok) return { ...cmd, applied: false, error: v.error };
    const schedules = (downloadManager.getSettings().schedules || []).slice();
    schedules.push(entry);
    downloadManager.saveSettings({ schedules });
    if (scheduler) scheduler.configure(downloadManager.getSettings());
    return { ...cmd, applied: true, schedules };
  }
  return { ...cmd, applied: false };
});

// ── App Lifecycle ─────────────────────────────────────────────────────────────

/**
 * Sleep inhibition (v5.4.0). Windows suspends an idle machine on its own
 * timer, which silently kills long overnight transfers. Hold a suspension
 * blocker exactly while bytes are moving (or a scheduler session is running),
 * and drop it the moment nothing is transferring — the app must not keep a
 * laptop awake because a download is merely queued or paused.
 *
 * Idempotent, so it can be called from every download event without cost.
 */
const keepAwake = new KeepAwake(powerSaveBlocker);
function refreshKeepAwake() {
  try {
    if (!downloadManager) return;
    const enabled = downloadManager.getSettings().preventSleep !== false;
    keepAwake.update({
      enabled,
      activeTransfers: countActiveTransfers(downloadManager.downloads.values()),
      scheduleRunning: !!schedulerSession,
    });
  } catch (e) { /* never let this break a transfer */ }
}

// Single instance: a second launch (e.g. Start Menu /Run-AiDM) just focuses
// the already-running app instead of starting a duplicate server.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    showWindow();
    // A second launch carries its own arguments — `AiDM.exe <url>` against a
    // running instance must QUEUE that URL, not just raise the window. The
    // argv here includes the executable at index 0, so drop it before parsing.
    try {
      const intake = cli.parseArgs((Array.isArray(argv) ? argv : []).slice(1), {
        existsSync: (p) => { try { return fs.existsSync(p); } catch (e) { return false; } },
        readFileSync: (p, enc) => fs.readFileSync(p, enc),
      });
      if (intake.urls.length) queueLaunchUrls(intake.urls, { reveal: false });
    } catch (e) {
      console.warn('[AiDM] second-instance args ignored:', e && e.message);
    }
  });
  app.whenReady().then(() => {
    createWindow();
    // The MCP bridge (when the user turned it on) listens on the loopback
    // interface only. It never delays the window.
    syncMcpBridge();
    // Cold start with URLs: the window and manager now exist, so the resolver
    // routing is available. Deliberately not awaited — the window must paint
    // even if a resolver is slow.
    if (LAUNCH_INTAKE.urls.length) {
      queueLaunchUrls(LAUNCH_INTAKE.urls, { reveal: !START_HIDDEN });
    }
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  // Release the suspension blocker before the process goes away — a leaked
  // blocker id would keep the machine awake after AiDM has quit.
  keepAwake.release();
  // Never leave a topmost window or a temporary owner behind on exit.
  locationDialog.teardown();
  // Stop the app-aware bandwidth sampler — a live typeperf child must not
  // outlive the app (it would keep sampling to nowhere).
  try { downloadManager.bandwidthWatch.stop(); } catch (e) { /* not started */ }
  // Persist any pending server-performance samples before sockets and timers
  // are discarded, then release the pooled keep-alive connections.
  try { downloadManager.engine.serverProfiles.close(); } catch (e) { /* not started */ }
  // Pooled keep-alive sockets hold the event loop open — release them so the
  // process exits promptly (engine connection reuse, see src/engine/agents.js).
  destroyAgents();
  // Drop queued/retrying webhook deliveries (AUD-013) so no timer or socket
  // outlives the app.
  try { downloadManager.engine.webhooks.close(); } catch (e) { /* not started */ }
  // Close the MCP bridge and remove its connection file, so a stale file
  // never points a client at a dead app.
  try { if (mcpBridge) { const bridge = mcpBridge; mcpBridge = null; bridge.stop(); } } catch (e) { /* not started */ }
});

app.on('window-all-closed', () => {
  if (clipboardMonitor) clipboardMonitor.stop();
  if (ipcServer) ipcServer.stop();
  app.quit();
});

app.on('activate', () => {
  // createWindow() registers ~40 ipcMain.handle channels and constructs the
  // manager/server — re-running it on macOS reactivation throws on duplicate
  // handlers and starts a second engine. Just re-show the existing window.
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
  else showWindow();
});
