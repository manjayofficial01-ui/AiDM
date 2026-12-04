/**
 * AiDM v5.0.0 - UI Controller
 * Features: Video quality picker, per-category paths, ask-every-time, auto-detection
 */

let downloads = [];
let settings = {};
let activeCategory = 'all';
let selectedIds = new Set();
let contextTarget = null;
let contextMenuOpener = null; // the element that opened the menu (focus is restored to it)
let marqueeEndTime = 0; // timestamp of last marquee drag — suppresses stray clicks
// Race guard: a getDownloads() fetch must not clobber mutations that IPC
// events applied while the fetch was in flight. Every mutation of `downloads`
// (and every fetch start) bumps this; the fetch only assigns when unchanged.
let downloadsGeneration = 0;

/**
 * Bulk actions must only touch rows the user can currently see. Changing a
 * category/search filter used to leave `selectedIds` pointing at hidden rows,
 * so "Delete from disk" could remove files for downloads that were no longer
 * on screen. Prune on every filter change and re-check at action time.
 */
function visibleSelectedIds() {
  const visible = new Set(filterDownloads(downloads).map((d) => d.id));
  return [...selectedIds].filter((id) => visible.has(id));
}
function pruneSelectionToVisible() {
  const visible = new Set(filterDownloads(downloads).map((d) => d.id));
  let changed = false;
  for (const id of [...selectedIds]) {
    if (!visible.has(id)) { selectedIds.delete(id); changed = true; }
  }
  return changed;
}

const downloadList = document.getElementById('download-list');
const emptyState = document.getElementById('empty-state');
const totalSpeed = document.getElementById('total-speed');
const activeCount = document.getElementById('active-count');
const searchInput = document.getElementById('search-input');

// ── Init ──────────────────────────────────────────────────────────────────────

let bootState = 'loading';

/**
 * Subscribe to an IPC event, but only when the preload provides it.
 *
 * The renderer used to call `window.aidm.onSomething(cb)` directly. A preload
 * that does not expose one of those channels made the call throw, and because
 * the subscription list runs inside the DOMContentLoaded handler, the throw
 * ABORTED the rest of the start-up — the library never loaded and the window
 * sat on the loading spinner forever, with no error and no Retry button.
 *
 * A missing channel is now a no-op instead of a crash.
 *
 * @param {string} name the preload method
 * @param {Function} cb the listener
 * @returns {boolean} whether the channel existed and was subscribed
 */
function onIpc(name, cb) {
  try {
    const fn = window.aidm && window.aidm[name];
    if (typeof fn === 'function') { fn(cb); return true; }
  } catch (e) { /* a broken preload must never wedge the UI */ }
  return false;
}

/** The IPC bridge, or an empty object when the preload is missing. */
function ipc() {
  return window.aidm || {};
}

/**
 * Explicit startup states (APP-007): loading / ready / error.
 *
 * The old init awaited IPC before wiring anything, so a slow or failed call
 * left a dead shell with the "No downloads yet" copy already on screen —
 * indistinguishable from a genuinely empty library. The shell now wires
 * itself first and owns its boot state; the empty state is only shown after
 * a successful load proved the list empty.
 */
function setBootState(state, message) {
  bootState = state;
  const boot = document.getElementById('boot-state');
  const text = document.getElementById('boot-text');
  const retry = document.getElementById('btn-boot-retry');
  const table = document.getElementById('download-table');
  if (boot) {
    boot.style.display = state === 'ready' ? 'none' : 'flex';
    boot.dataset.state = state;
  }
  if (text) {
    text.textContent = message ||
      (state === 'error' ? 'Could not load your downloads.' : 'Loading your library…');
  }
  if (retry) retry.style.display = state === 'error' ? '' : 'none';
  if (table) {
    table.style.display = state === 'ready' ? '' : 'none';
    // The column budget can only be measured once the table is on screen:
    // a hidden table reports every column as 0px wide.
    if (state === 'ready') applyColumnLayout();
  }
  if (emptyState) emptyState.style.display = 'none';
}

async function bootstrapLibrary() {
  setBootState('loading');
  // A boot that never finishes is a dead window. If the IPC round-trip has
  // not settled in 10 s the shell flips to the error state, so Retry is
  // reachable instead of the spinner spinning forever.
  let timedOut = false;
  const watchdog = setTimeout(() => {
    if (bootState === 'loading') {
      timedOut = true;
      setBootState('error', 'The app did not answer in time.');
    }
  }, 10000);
  try {
    // Capture the generation BEFORE the await. An onDownloadAdded/Progress/
    // Removed event that lands while getDownloads() is in flight bumps it;
    // the snapshot is then stale and must not overwrite live state.
    const gen = ++downloadsGeneration;
    // One round of IPC; each call is guarded so a settings failure does not
    // discard a perfectly good download list.
    const [rows, loadedSettings] = await Promise.all([
      ipc().getDownloads ? ipc().getDownloads() : Promise.resolve([]),
      (ipc().getSettings ? ipc().getSettings() : Promise.resolve({})).catch(() => ({})),
    ]);
    if (timedOut) return;
    settings = loadedSettings || {};
    if (gen === downloadsGeneration) downloads = Array.isArray(rows) ? rows : [];
    setBootState('ready');
    renderDownloads();
    updateStats();
  } catch (e) {
    if (timedOut) return;
    const detail = e && e.message ? e.message : '';
    setBootState('error', 'Could not load your downloads.' + (detail ? ' ' + detail : ''));
    // Keep the shell usable: Add URL / Settings still work with defaults.
    settings = settings || {};
    renderDownloads();
    updateStats();
  } finally {
    clearTimeout(watchdog);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  setBootState('loading');
  // Each start-up step is independent: one throwing must not stop the rest,
  // or the window can end up half-wired (or dead on the loading spinner).
  try { setupEventListeners(); } catch (e) { console.warn('[AiDM] event listeners failed:', e && e.message); }
  try { setupIPCListeners(); } catch (e) { console.warn('[AiDM] IPC listeners failed:', e && e.message); }
  try { updateStats(); } catch (e) { /* the shell still works */ }
  try { updateExtensionStatus(); } catch (e) { /* the status bar stays unknown */ }
  try { loadAppVersion(); } catch (e) { /* the version chip stays empty */ }
  // Poll extension connectivity every 30s so the status bar stays honest
  setInterval(() => { try { updateExtensionStatus(); } catch (e) {} }, 30000);
  bootstrapLibrary();
});

/** Show the app version in the title bar (e.g. "v3.0.0"). */
async function loadAppVersion() {
  try {
    const v = await window.aidm.getAppVersion();
    // Newer builds return { version, apiPort }; older ones a bare string.
    const ver = (v && typeof v === 'object') ? v.version : v;
    const el = document.getElementById('app-version');
    if (el && ver) el.textContent = 'v' + ver;
    const aboutEl = document.getElementById('about-version');
    if (aboutEl && ver) aboutEl.textContent = 'v' + ver;
    if (v && typeof v === 'object' && v.apiPort) aidmApiPort = v.apiPort;
  } catch (e) { /* older preload — hide the badge */ }
}

// About-panel links open in the user's browser, never navigate the app window.
// The main process allowlists only the project's own GitHub pages.
document.addEventListener('click', (e) => {
  const link = e.target && e.target.closest && e.target.closest('a[data-external]');
  if (!link) return;
  e.preventDefault();
  const url = link.getAttribute('data-external');
  if (url && window.aidm && window.aidm.openExternal) window.aidm.openExternal(url);
});

let aidmApiPort = 18765;

/** Hit the local API server to see if the extension path is alive. */
async function updateExtensionStatus() {
  const el = document.getElementById('status-connection');
  if (!el) return;
  const setState = (label, color) => {
    el.textContent = '🔌 Extension: ';
    const span = document.createElement('span');
    span.style.color = color;
    span.textContent = label;
    el.appendChild(span);
  };
  try {
    // Ask the MAIN process: a file:// page cannot read the local API (its
    // forged-able `Origin: null` is refused by the gate), so the old direct
    // fetch could only report Degraded. Older preloads fall back to it.
    if (window.aidm.getApiStatus) {
      const result = await window.aidm.getApiStatus();
      if (result && result.running) setState('Connected', 'var(--success)');
      else if (result && result.status) setState('Degraded', 'var(--warning)');
      else setState('Disconnected', 'var(--error)');
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    const res = await fetch('http://127.0.0.1:' + aidmApiPort + '/api/status', { signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) setState('Connected', 'var(--success)');
    else setState('Degraded', 'var(--warning)');
  } catch {
    setState('Disconnected', 'var(--error)');
  }
}

// ── Theme (light / dark / auto — auto follows prefers-color-scheme) ──────────

let themeChoice = 'auto';

function systemTheme() {
  try {
    return (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  } catch (e) { return 'dark'; }
}

const darkModeMQ = (typeof window !== 'undefined' && window.matchMedia)
  ? window.matchMedia('(prefers-color-scheme: dark)') : null;
if (darkModeMQ && darkModeMQ.addEventListener) {
  darkModeMQ.addEventListener('change', () => { if (themeChoice === 'auto') applyTheme('auto'); });
}

function initTheme() {
  try {
    const saved = localStorage.getItem('aidm-theme');
    themeChoice = (saved === 'light' || saved === 'dark' || saved === 'auto') ? saved : 'auto';
  } catch (e) { themeChoice = 'auto'; }
  applyTheme(themeChoice);
}

function applyTheme(mode) {
  themeChoice = mode;
  const root = document.documentElement;
  if (!root || !root.setAttribute) return;
  root.setAttribute('data-theme', mode === 'auto' ? systemTheme() : mode);
  try { localStorage.setItem('aidm-theme', mode); } catch (e) {}
}

function toggleTheme() {
  const next = themeChoice === 'dark' ? 'light' : themeChoice === 'light' ? 'auto' : 'dark';
  applyTheme(next);
  showNotification(next === 'auto' ? 'Auto theme (follow system)' : next === 'light' ? 'Light theme' : 'Dark theme', 'info');
}

// ── Render Downloads ──────────────────────────────────────────────────────────

// Progress events arrive up to ~5x/sec per active download (throttled in the
// engine). Rebuilding the whole table for each one froze the UI with several
// active rows — coalesce them into at most one in-place patch every 250ms.
// Events that change row state (added/removed/paused/error/complete) still do
// a full render at once.
let progressRenderPending = false;
const progressDirtyIds = new Set();
function scheduleProgressRender(id) {
  if (id != null) progressDirtyIds.add(id);
  if (progressRenderPending) return;
  progressRenderPending = true;
  setTimeout(() => {
    progressRenderPending = false;
    patchDirtyRows();
    updateSpeedDisplay();
  }, 250);
}

// Live row lookup (id → <tr>) so progress ticks can patch cells in place
// instead of rebuilding the table innerHTML ~4x/sec.
const rowEls = new Map();

/** Percent for a row: dl.percent wins (0 included), else computed; clamped [0,100]. */
function rowPercent(dl) {
  const computed = dl.totalSize > 0 ? (dl.downloaded / dl.totalSize * 100) : 0;
  const n = Number(dl.percent != null ? dl.percent : computed);
  const c = isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
  return Math.round(c * 10) / 10;
}

function rowSizeStr(dl) {
  const estPrefix = dl.sizeEstimated ? '~' : '';
  return dl.totalSize > 0
    ? estPrefix + formatBytes(dl.totalSize)
    : (dl.quality?.size ? formatBytes(dl.quality.size) : 'Unknown');
}

function segmentSignature(segs) {
  if (!Array.isArray(segs) || segs.length <= 1) return '';
  // Snapshots expose `state` (pending/active/done); include the tail flag and a
  // progress fraction so the bar re-renders live as segments complete.
  return segs.map(s => `${s.state || 'pending'}:${s.tail ? 't' : ''}:${s.downloaded || 0}`).join(',');
}

/** Patch one row's live cells (progress/ETA/size/speed/segments) in place. */
function patchRow(tr, dl) {
  if (tr.dataset.status !== (dl.status || '')) { renderDownloads(); return false; }
  const percent = rowPercent(dl);
  const fill = tr.querySelector('.progress-fill');
  if (fill) {
    fill.style.width = percent + '%';
    const isDone = dl.status === 'completed';
    const isActive = dl.status === 'downloading' || dl.status === 'connecting';
    fill.className = 'progress-fill ' + (isDone ? 'is-done' : (isActive ? 'is-active' : ''));
    syncFillWave(fill, dl.status === 'downloading' && motionOk());
  }
  const ptext = tr.querySelector('.progress-text');
  if (ptext) ptext.textContent = percent + '%';

  const speed = tr.querySelector('.speed-cell');
  if (speed) {
    speed.textContent = formatSpeed(dl.speed);
    speed.classList.toggle('zero', !(dl.speed > 0));
  }

  // Live adaptive-connection chip (FluxDown-style worker count: active / target).
  // The chip may also appear mid-download — the first engine tick can arrive
  // after the row was created — so create it in place then.
  const connChip = tr.querySelector('.conn-chip');
  if (connChip) {
    const live = (dl.connections != null) ? dl.connections : '—';
    const target = (dl.targetConnections != null) ? '/' + dl.targetConnections : '';
    const txt = live + target + '×';
    if (connChip.textContent !== txt) connChip.textContent = txt;
  } else if (dl.connections != null || dl.targetConnections != null) {
    const badge = tr.querySelector('.status-badge');
    if (badge) badge.insertAdjacentHTML('afterend', connChipHtml(dl));
  }

  // Live "Combine networks" chip — appears when the spread engages, removed
  // again if the NIC pool drops below two (e.g. Wi-Fi dropped mid-download).
  const netChip = tr.querySelector('.net-chip');
  if (dl.networkSpread && !netChip) {
    const anchor = tr.querySelector('.conn-chip') || tr.querySelector('.status-badge');
    if (anchor) anchor.insertAdjacentHTML('afterend', netChipHtml(dl));
  } else if (!dl.networkSpread && netChip) {
    netChip.remove();
  }

  const sizeCell = tr.querySelector('.col-size');
  if (sizeCell) {
    const divs = sizeCell.querySelectorAll('div');
    const sizeStr = rowSizeStr(dl);
    const downloadedStr = formatBytes(dl.downloaded);
    if (divs[0] && divs[0].textContent !== sizeStr) divs[0].textContent = sizeStr;
    if (divs[1] && divs[1].textContent !== downloadedStr) divs[1].textContent = downloadedStr;
  }

  const cell = tr.querySelector('.col-progress');
  if (cell) {
    const etaStr = formatEta(dl.eta);
    let etaEl = cell.querySelector('.eta-text');
    if (etaStr) {
      if (!etaEl) {
        etaEl = document.createElement('div');
        etaEl.className = 'eta-text';
        const pc = cell.querySelector('.progress-cell');
        pc ? pc.after(etaEl) : cell.appendChild(etaEl);
      }
      const txt = 'ETA ' + etaStr;
      if (etaEl.textContent !== txt) etaEl.textContent = txt;
    } else if (etaEl) {
      etaEl.remove();
    }

    const sig = rowMapSig(dl);
    if (tr.dataset.segSig !== sig) {
      tr.dataset.segSig = sig;
      const old = cell.querySelector('.segments-bar');
      if (old) old.remove();
      const mapHtml = renderRowMap(dl);
      if (mapHtml) {
        const wrap = document.createElement('div');
        wrap.innerHTML = mapHtml;
        if (wrap.firstElementChild) cell.appendChild(wrap.firstElementChild);
      }
    } else if (sig.indexOf('byte:') === 0) {
      // The byte map's kind is stable across ticks — patch its fill in place
      // so the width transition animates instead of snapping on re-create.
      const map = cell.querySelector('.byte-map');
      if (map && window.DownloadViz && window.DownloadViz.byteBlockState) {
        const st = window.DownloadViz.byteBlockState(dl);
        const block = map.querySelector('.block');
        const fill = map.querySelector('.block-fill');
        if (st && block && fill) {
          const wantCls = 'block ' + st.state;
          if (block.className !== wantCls) block.className = wantCls;
          if (fill.style.width !== st.pct + '%') fill.style.width = st.pct + '%';
          if (map.title !== st.tip) map.title = st.tip;
        }
      }
    }
  }

  // Live torrent swarm count without a full row re-render.
  const peerCount = tr.querySelector('.torrent-badge .peer-count');
  if (peerCount) peerCount.textContent = String(Number(dl.peers) || 0);
  return true;
}

function patchDirtyRows() {
  const ids = [...progressDirtyIds];
  progressDirtyIds.clear();
  for (const id of ids) {
    const dl = downloads.find(d => d.id === id);
    const tr = rowEls.get(id);
    if (!dl || !tr) { renderDownloads(); return; }
    if (!patchRow(tr, dl)) return; // status changed — patchRow did a full render
  }
}

/** Toggle .selected + checkbox on existing rows without rebuilding the table. */
function refreshSelectionClasses() {
  downloadList.querySelectorAll('tr[data-id]').forEach(row => {
    const sel = selectedIds.has(row.dataset.id);
    row.classList.toggle('selected', sel);
    // The selection is otherwise invisible to a screen reader: the row is
    // "selected" only as a class, so the state was never announced.
    row.setAttribute('aria-selected', sel ? 'true' : 'false');
    const cb = row.querySelector('input[type="checkbox"]');
    if (cb) cb.checked = sel;
  });
  updateSelectionBar();
}

/** ArrowUp/ArrowDown keyboard navigation over the visible (filtered+sorted) rows. */
function moveSelection(dir) {
  const visible = sortDownloads(filterDownloads(downloads));
  if (!visible.length) return;
  let idx = -1;
  if (selectedIds.size === 1) {
    const cur = [...selectedIds][0];
    idx = visible.findIndex(d => d.id === cur);
  }
  let next = idx === -1 ? (dir > 0 ? 0 : visible.length - 1) : idx + dir;
  next = Math.max(0, Math.min(visible.length - 1, next));
  selectedIds.clear();
  selectedIds.add(visible[next].id);
  refreshSelectionClasses();
  const tr = rowEls.get(visible[next].id);
  if (tr && tr.scrollIntoView) tr.scrollIntoView({ block: 'nearest' });
}

// ── Sortable columns (name / size / progress / speed / status) ────────────────

let sortState = { col: null, dir: 1 }; // dir: 1 = ascending, -1 = descending

const SORT_ACCESSORS = {
  name: (d) => String(d.filename || '').toLowerCase(),
  size: (d) => Number(d.totalSize) || 0,
  progress: (d) => Number(d.percent) || 0,
  speed: (d) => Number(d.speed) || 0,
  status: (d) => String(d.status || ''),
};

function sortDownloads(list) {
  const col = sortState.col;
  if (!col || !SORT_ACCESSORS[col]) return list;
  const get = SORT_ACCESSORS[col];
  const dir = sortState.dir;
  return [...list].sort((a, b) => {
    const va = get(a), vb = get(b);
    if (va < vb) return -dir;
    if (va > vb) return dir;
    return 0;
  });
}

function updateSortHeaders() {
  document.querySelectorAll('#download-table th[data-col]').forEach((th) => {
    const ind = th.querySelector('[data-sort-ind]');
    const active = sortState.col && th.dataset.col === sortState.col;
    th.classList.toggle('sort-active', !!active);
    if (ind) ind.textContent = active ? (sortState.dir === 1 ? '▲' : '▼') : '';
    if (th.dataset.sortable === '1') {
      // Announced by assistive tech; kept on the th itself so the column
      // header semantics survive (a role="button" would erase them).
      th.setAttribute('aria-sort', active ? (sortState.dir === 1 ? 'ascending' : 'descending') : 'none');
    }
  });
}

function toggleSort(col) {
  if (!SORT_ACCESSORS[col]) return;
  if (sortState.col === col) {
    if (sortState.dir === 1) sortState.dir = -1;
    else sortState = { col: null, dir: 1 };
  } else {
    sortState = { col, dir: 1 };
  }
  updateSortHeaders();
  renderDownloads();
}

/**
 * Empty canvas states (APP-012 / AUD-014): "the library is empty" and "your
 * filter matched nothing" are different situations and used to share the same
 * "No downloads yet" copy — telling a user with 500 downloads that they have
 * none because they typed a search term.
 */
function categoryLabel(category) {
  const el = document.querySelector(`.sidebar-item[data-category="${category}"] .cat-label`);
  return (el && el.textContent || category || '').trim();
}

function hasActiveFilters() {
  return activeCategory !== 'all' || !!(searchInput.value || '').trim();
}

function renderEmptyState() {
  const title = document.getElementById('empty-title');
  const hint = document.getElementById('empty-hint');
  const addBtn = document.getElementById('btn-empty-add');
  const clearBtn = document.getElementById('btn-empty-clear');
  const kbd = document.getElementById('empty-kbd-hint');
  if (!title || !hint) return;
  const term = (searchInput.value || '').trim();
  const filtered = hasActiveFilters();
  if (filtered) {
    title.textContent = term ? 'No downloads match your search' : 'Nothing in this category';
    hint.textContent = term
      ? `Nothing matches “${term}”. Try a shorter term, or clear the filter.`
      : `There are no ${categoryLabel(activeCategory).toLowerCase()} downloads right now. Pick another category, or clear the filter.`;
  } else {
    title.textContent = 'No downloads yet';
    hint.textContent = 'Add a URL, paste a link, or browse the web — AiDM intercepts downloads automatically.';
  }
  if (addBtn) addBtn.style.display = filtered ? 'none' : '';
  if (clearBtn) clearBtn.style.display = filtered ? '' : 'none';
  if (kbd) kbd.style.display = filtered ? 'none' : '';
}

function activateCategory(category) {
  activeCategory = category;
  document.querySelectorAll('.sidebar-item').forEach(i => {
    const on = i.dataset.category === category;
    i.classList.toggle('active', on);
    i.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  pruneSelectionToVisible();
  renderDownloads();
}

function clearFilters() {
  searchInput.value = '';
  const clear = document.getElementById('search-clear');
  if (clear) clear.style.display = 'none';
  activateCategory('all');
}

function renderDownloads() {
  const filtered = sortDownloads(filterDownloads(downloads));
  downloadList.innerHTML = '';
  rowEls.clear();

  if (filtered.length === 0) {
    // While loading or after a failed load, "No downloads yet" is a lie — the
    // boot state owns this area until a successful load proves the list empty
    // (APP-007). Rows arriving through IPC also prove the library is live.
    if (bootState === 'ready') renderEmptyState();
    emptyState.style.display = bootState === 'ready' ? 'flex' : 'none';
    updateSelectionBar();
    return;
  }
  if (bootState !== 'ready') setBootState('ready');
  emptyState.style.display = 'none';

  filtered.forEach(dl => {
    try {
      renderDownloadRow(dl);
    } catch (err) {
      console.error('Failed to render download row, skipping:', dl && dl.id, err);
    }
  });
  updateSelectionBar();
}

function updateSelectionBar() {
  const bar = document.getElementById('selection-bar');
  if (!bar) return;
  const n = selectedIds.size;
  bar.style.display = n > 0 ? 'flex' : 'none';
  const label = document.getElementById('selection-count');
  if (label) label.textContent = n + ' selected';
  const selectAll = document.getElementById('select-all');
  if (selectAll) {
    const visible = filterDownloads(downloads);
    selectAll.checked = visible.length > 0 && visible.every(d => selectedIds.has(d.id));
  }
}

// ── True media geometry on a row (v4.5) ──────────────────────────────────────
//
// `dl.media` holds the REAL width/height read out of the finished file by
// src/media-probe.js. It is filled asynchronously (after a download completes,
// and lazily after a restart), so a row can legitimately have no geometry yet.
// Rules: proven geometry wins; `quality.resolution` is shown but flagged as not
// verified; and a resolution is NEVER derived from `quality.label` (assuming
// 16:9 turned a 360p file into "2160p" — the bug this fixes).

const QUALITY_TIER_ORDER = { '2160p': 5, '1440p': 4, '1080p': 3, '720p': 2, '480p': 1, '360p': 0 };

/**
 * Dimensions for a row.
 * @returns {{text:string, proven:boolean}|null} null when nothing is known.
 */
function dimensionInfo(dl) {
  const m = dl && dl.media;
  if (m && Number(m.width) > 0 && Number(m.height) > 0) {
    return { text: `${Math.round(Number(m.width))}×${Math.round(Number(m.height))}`, proven: true };
  }
  const q = dl && dl.quality;
  const res = (q && typeof q === 'object') ? q.resolution : null;
  if (typeof res === 'string' && res.trim()) {
    const pair = /^\s*(\d{2,5})\s*[x×]\s*(\d{2,5})\s*$/i.exec(res);
    return pair ? { text: `${pair[1]}×${pair[2]}`, proven: false } : { text: res.trim(), proven: false };
  }
  return null;
}

/** Compact human duration: "0:45", "12:03", "1:02:03". */
function formatDuration(sec) {
  const s = Number(sec);
  if (!isFinite(s) || s <= 0) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = Math.floor(s % 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}

/** Tooltip for a proven row: duration, video codec, audio codec, container. */
function mediaTooltip(media) {
  const m = media || {};
  const bits = [];
  const dur = formatDuration(m.durationSec);
  if (dur) bits.push('Duration ' + dur);
  bits.push('video ' + (m.vcodec || 'unknown'));
  bits.push(m.acodec ? 'audio ' + m.acodec : 'no audio track');
  if (m.container) bits.push(String(m.container).toUpperCase());
  return bits.join(' · ');
}

/** escapeHtml() plus quotes — safe inside title="…" and title='…' attributes. */
function escapeAttr(str) { return escapeHtml(str).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

/**
 * Class-list sanitizer for values that ride inside class="…". Statuses and
 * segment states are engine words — anything outside that alphabet (imported
 * JSON, a future engine string) collapses to a harmless token instead of
 * breaking out of the attribute.
 */
function sanitizeStateClass(v) {
  const s = String(v == null ? '' : v);
  return /^[a-z0-9_-]{1,32}$/i.test(s) ? s : 'unknown';
}

/**
 * HTML for the row's media cell: the dimension readout plus the "no audio
 * track" badge. Returns '' when there is nothing true to say — an empty cell
 * beats a fabricated resolution.
 */
function formatRowMeta(dl) {
  const out = [];
  // Torrent rows: live swarm peer count (🧲 magnet badge).
  if (dl && dl.isTorrent) {
    const peers = Number(dl.peers) || 0;
    out.push(`<span class="file-quality-badge torrent-badge" title="BitTorrent download">🧲 <span class="peer-count">${peers}</span> peer${peers === 1 ? '' : 's'}</span>`);
  }
  const info = dimensionInfo(dl);
  if (info) {
    const tip = info.proven
      ? mediaTooltip(dl.media)
      : 'Not verified yet — AiDM measures the finished file after the download.';
    out.push(`<span class="dim-readout ${info.proven ? 'proven' : 'guessed'}" title="${escapeAttr(tip)}">${escapeHtml(info.text)}</span>`);
  }
  // The download itself succeeded — this is a heads-up, not an error state.
  if (dl && dl.audioMissing === true) {
    out.push('<span class="audio-missing-badge" title="This video has no audio track">🔇</span>');
  }
  return out.join(' ');
}

/** Quality badge beside the file name. Label only — never a guessed geometry. */
function qualityBadgeHtml(dl) {
  const q = dl && dl.quality;
  if (!q) return '';
  if (typeof q === 'string') return q !== 'unknown' ? `<span class="file-quality-badge">${escapeHtml(q)}</span>` : '';
  return q.label ? `<span class="file-quality-badge">${escapeHtml(q.label)}</span>` : '';
}

/** Real height of a quality-picker variant, or null when unknown. */
function qualityHeight(video) {
  const v = video || {};
  const h = Number(v.height);
  if (isFinite(h) && h > 0) return h;
  const pair = /(\d{2,5})\s*[x×]\s*(\d{2,5})/i.exec(String(v.resolution || ''));
  if (pair) { const hh = Number(pair[2]); if (isFinite(hh) && hh > 0) return hh; }
  return null;
}

/** Picker sort: real height first (highest first), then the quality-tier map. */
function qualityVideoCompare(a, b, tierOrder) {
  const tiers = tierOrder || QUALITY_TIER_ORDER;
  const ha = qualityHeight(a), hb = qualityHeight(b);
  if (ha !== null && hb !== null && ha !== hb) return hb - ha;
  if (ha !== null && hb === null) return -1;
  if (ha === null && hb !== null) return 1;
  return (tiers[b.quality] || -1) - (tiers[a.quality] || -1);
}

/** Resolution line for a picker variant: proven geometry vs a site claim. */
function pickerResolutionInfo(video) {
  const v = video || {};
  if (Number(v.width) > 0 && Number(v.height) > 0) {
    return { text: `${Math.round(Number(v.width))}×${Math.round(Number(v.height))}`, proven: true };
  }
  if (v.resolution) return { text: String(v.resolution), proven: false };
  if (v.quality) return { text: String(v.quality), proven: false };
  return { text: 'Unknown quality', proven: false };
}

function renderDownloadRow(dl) {
    const tr = document.createElement('tr');
    tr.dataset.id = dl.id;
    tr.dataset.status = dl.status || '';
    tr.className = (dl.status || '') + (selectedIds.has(dl.id) ? ' selected' : '');

    const percent = rowPercent(dl);
    const icon = getFileIcon(dl.filename);
    const speedStr = formatSpeed(dl.speed);
    const sizeStr = rowSizeStr(dl);
    const downloadedStr = formatBytes(dl.downloaded);
    const etaStr = formatEta(dl.eta);
    tr.dataset.segSig = rowMapSig(dl);

    // Quality badge (from video detection) — label only, never a resolution
    const qualityBadge = qualityBadgeHtml(dl);
    // True dimensions + silent-audio badge (see dimensionInfo/formatRowMeta)
    const mediaMeta = formatRowMeta(dl);
    const isActive = dl.status === 'downloading' || dl.status === 'connecting';
    const isDone = dl.status === 'completed';
    const fillClass = isDone ? 'is-done' : (isActive ? 'is-active' : '');

    tr.innerHTML = `
      <td class="col-check"><input type="checkbox" aria-label="Select ${escapeAttr(dl.filename)}" ${selectedIds.has(dl.id) ? 'checked' : ''} /></td>
      <td class="col-name">
        <div class="file-info">
          <div class="file-icon">${icon}</div>
          <div class="file-details">
            <span class="file-name" title="${escapeAttr(dl.filename)}">${escapeHtml(dl.filename)}${qualityBadge}</span>
            <span class="file-url" title="${escapeAttr(dl.url)}">${escapeHtml(truncateUrl(dl.url))}</span>
          </div>
        </div>
      </td>
      <td class="col-size">
        <div>${sizeStr}</div>
        <div style="font-size:10px;color:var(--text-muted)">${downloadedStr}</div>
      </td>
      <td class="col-dims">${mediaMeta}</td>
      <td class="col-progress">
        <div class="progress-cell">
          <div class="progress-bar">
            <div class="progress-fill ${fillClass}" style="width:${percent}%">${dl.status === 'downloading' && motionOk() ? fillWaveHtml() : ''}</div>
          </div>
          <span class="progress-text">${percent}%</span>
        </div>
        ${etaStr ? `<div class="eta-text">ETA ${etaStr}</div>` : ''}
        ${renderRowMap(dl)}
      </td>
      <td class="col-speed">
        <span class="speed-cell ${dl.speed > 0 ? '' : 'zero'}">${speedStr}</span>
      </td>
      <td class="col-status">
        <span class="status-badge ${sanitizeStateClass(dl.status)}">${formatStatus(dl.status)}</span>
        ${priorityChipHtml(dl)}${limitChipHtml(dl)}
        ${(dl.connections != null || dl.targetConnections != null) ? connChipHtml(dl) : ''}
        ${dl.networkSpread ? netChipHtml(dl) : ''}
      </td>
      <td class="col-actions">
        <div class="action-btns">
          ${dl.status === 'downloading' ? `<button class="action-btn" data-action="pause" title="Pause"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><use href="#i-pause"></use></svg></button>` : ''}
          ${dl.status === 'paused' || dl.status === 'error' ? `<button class="action-btn" data-action="resume" title="Resume"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><use href="#i-play"></use></svg></button>` : ''}
          ${dl.status === 'pending-approval' ? `<button class="action-btn" data-action="approve" title="Choose folder"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><use href="#i-folder"></use></svg></button>` : ''}
          ${dl.status === 'completed' ? `<button class="action-btn" data-action="open-file" title="Open"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><use href="#i-external"></use></svg></button>` : ''}
          ${dl.status === 'completed' ? `<button class="action-btn" data-action="open-folder" title="Open Folder"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><use href="#i-folder"></use></svg></button>` : ''}
          ${dl.status === 'completed' && dl.extractDir ? `<button class="action-btn" data-action="open-extract" title="${escapeAttr(dl.extractNote || 'Open extracted folder')}"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><use href="#i-archive"></use></svg></button>` : ''}
          ${dl.status === 'error' && dl.aiHint ? `<button class="action-btn" data-action="ai-hint" title="${escapeAttr(dl.aiHint)}"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><use href="#i-sparkles"></use></svg></button>` : ''}
          ${dl.status === 'error' && dl.ytLogPath ? `<button class="action-btn" data-action="open-log" title="Open error log"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><use href="#i-clipboard"></use></svg></button>` : ''}
          <button class="action-btn" data-action="health" title="Transfer health &amp; diagnostics" aria-label="Transfer health for ${escapeAttr(dl.filename)}"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><use href="#i-clock"></use></svg></button>
          ${dl.status !== 'completed' ? `<button class="action-btn" data-action="options" title="Download options" aria-label="Download options for ${escapeAttr(dl.filename)}"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><use href="#i-gear"></use></svg></button>` : ''}
          <button class="action-btn danger" data-action="remove" title="Remove from list (file stays on disk)"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><use href="#i-list-x"></use></svg></button>
        </div>
      </td>
    `;

    tr.addEventListener('click', (e) => {
      if (Date.now() - marqueeEndTime < 350) return; // marquee drag just ended — ignore the trailing click
      if (e.target.type === 'checkbox' || e.target.closest('.action-btn')) return;
      if (e.ctrlKey || e.metaKey) {
        selectedIds.has(dl.id) ? selectedIds.delete(dl.id) : selectedIds.add(dl.id);
      } else {
        selectedIds.clear();
        selectedIds.add(dl.id);
      }
      refreshSelectionClasses();
    });

    tr.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      contextTarget = dl.id;
      showContextMenu(e.clientX, e.clientY, dl);
    });

    tr.querySelector('input[type="checkbox"]').addEventListener('change', (e) => {
      if (Date.now() - marqueeEndTime < 350) { e.target.checked = !e.target.checked; return; }
      e.target.checked ? selectedIds.add(dl.id) : selectedIds.delete(dl.id);
      updateSelectionBar();
    });

    tr.querySelectorAll('.action-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleAction(btn.dataset.action, dl.id);
      });
    });

    rowEls.set(dl.id, tr);
    downloadList.appendChild(tr);
}

/** True unless the OS asks for reduced motion (single gate for all effects). */
function motionOk() {
  return !(window.DownloadViz && window.DownloadViz.prefersReducedMotion());
}

/**
 * v5.7.1 "one motion": the downloading row shows exactly ONE animation —
 * the liquid wave floating on the main progress fill. Everything else on an
 * active row (icon, badges, segment grid) stays static; the information
 * (percent, size, speed, segment states) is carried by content, not motion.
 */
function fillWaveHtml() {
  return (window.DownloadViz && window.DownloadViz.liquidHtml) ? window.DownloadViz.liquidHtml() : '';
}

/** Add/remove the wave on the main fill as the row starts/stops. */
function syncFillWave(fill, want) {
  if (!fill) return;
  const has = !!fill.querySelector('.liquid');
  if (want && !has && motionOk() && window.DownloadViz) {
    fill.insertAdjacentHTML('beforeend', fillWaveHtml());
  } else if (!want && has) {
    fill.querySelectorAll('.liquid').forEach((w) => w.remove());
  }
}

/**
 * One-shot completion flourish on a row that just finished: a drawn
 * success tick around the file icon (SVG stroke-dashoffset draw). It
 * self-cleans on a timer, fires at most once per completion, and is
 * skipped entirely under reduced
 * motion (the static is-done state carries the information).
 */
const completionFxIds = new Set();
function fireCompletionFx(tr, dl) {
  if (!tr || !window.DownloadViz || !tr.dataset.id) return;
  if (completionFxIds.has(tr.dataset.id)) return;
  completionFxIds.add(tr.dataset.id);
  if (!motionOk()) return;

  const icon = tr.querySelector('.file-icon');
  if (icon) {
    const ring = document.createElement('div');
    ring.className = 'done-ring';
    // r=15.5 → circumference ≈ 97.4 (dasharray 98); the tick path is ≈ 20.5
    // long (dasharray 22). Values are drawn by CSS from full offset → 0.
    ring.innerHTML = '<svg viewBox="0 0 36 36" aria-hidden="true">' +
      '<circle class="ring" cx="18" cy="18" r="15.5" fill="none"></circle>' +
      '<path class="tick" d="M11 18.5l5 5 9-10" fill="none"></path></svg>';
    icon.appendChild(ring);
    ring.addEventListener('animationend', (e) => {
      if (e.animationName === 'tick-draw') {
        ring.classList.add('leaving');
        setTimeout(() => { if (ring.isConnected) ring.remove(); }, 350);
      }
    });
    setTimeout(() => { if (ring.isConnected) ring.remove(); }, 2500);
  }
}

function renderSegments(segments) {
  // Fresh downloads carry a plain segment COUNT (number) until the engine
  // emits progress; only render the bar for a real per-segment array.
  if (!Array.isArray(segments) || segments.length <= 1) return '';
  // Plexo BlockGrid: byte-space cells (a wide chunk is a wide block), each
  // filled by its own progress. Falls through to the equal-width bar when
  // the viz module is unavailable. Static by design (v5.7.1 one-motion).
  if (window.DownloadViz && typeof window.DownloadViz.blockGridHtml === 'function') {
    const grid = window.DownloadViz.blockGridHtml(segments, escapeAttr);
    if (grid) return grid;
  }
  return `<div class="segments-bar">
    ${segments.map((s, i) => {
      // Segment states come from the engine OR from imported JSON rows —
      // the string never reaches an HTML attribute unvalidated.
      const rawState = String((s && s.state) || 'pending');
      const state = /^[a-z0-9_-]{1,24}$/i.test(rawState) ? rawState : 'pending';
      const len = (s.end != null && s.end >= 0 && s.start != null) ? (s.end - s.start + 1) : 0;
      const frac = len > 0 ? Math.min(100, Math.round((s.downloaded || 0) / len * 100)) : (state === 'done' ? 100 : 0);
      const cls = ['segment', state, s.tail ? 'tail' : ''].filter(Boolean).join(' ');
      const tip = `Segment ${i + 1}: ${state}${s.tail ? ' (tail micro-split)' : ''}${len > 0 ? ' — ' + frac + '%' : ''}`;
      return `<div class="${cls}" title="${escapeAttr(tip)}">
        <div class="segment-fill" style="width:${frac}%"></div>
      </div>`;
    }).join('')}
  </div>`;
}

/**
 * The row's download map — the one visual language for every row, whatever
 * its transport. Picks the most honest representation available:
 *   1. segments >= 2 → the byte-space BlockGrid (multi-connection HTTP).
 *   2. byte truth (totalSize, or the engine's fragment percent) → the
 *      single-chunk byte map: one wide block filled to the real percent.
 *      Covers yt-dlp rows, torrents and plain single-connection HTTP.
 *   3. in flight with no truth yet (connecting / hidden Content-Length) →
 *      the indeterminate flow band: alive, but never a fake percent.
 * Nothing (queued / paused / unknown) leaves the plain progress bar alone.
 */
function renderRowMap(dl) {
  const segs = dl.segmentDetails || dl.segments;
  if (Array.isArray(segs) && segs.length > 1) return renderSegments(segs);
  if (!window.DownloadViz) return '';
  const DV = window.DownloadViz;
  if (DV.byteBlockState && DV.byteBlockState(dl)) {
    return DV.byteBlockHtml(dl, escapeAttr);
  }
  const status = dl.status || '';
  const inFlight = status === 'downloading' || status === 'connecting';
  if (inFlight && typeof DV.flowBandHtml === 'function') return DV.flowBandHtml(escapeAttr);
  return '';
}

/**
 * Signature of the row's map KIND (not its live fill — that is patched in
 * place so the width transition stays smooth). Re-renders the map only when
 * the kind changes: segments ↔ byte map ↔ flow band ↔ none.
 */
function rowMapSig(dl) {
  const segs = dl.segmentDetails || dl.segments;
  if (Array.isArray(segs) && segs.length > 1) return 'seg:' + segmentSignature(segs);
  if (window.DownloadViz && window.DownloadViz.byteBlockState && window.DownloadViz.byteBlockState(dl)) {
    return 'byte:' + (dl.status || '') + ':' + ((Number(dl.totalSize) || 0) > 0 ? 'b' : 'f');
  }
  const status = dl.status || '';
  if (status === 'downloading' || status === 'connecting') return 'flow';
  return '';
}

/** Live adaptive-connection chip: active workers / target (FluxDown-style). */
function connChipHtml(dl) {
  // Coerced to a number before it reaches the markup: these values cross the
  // IPC boundary, and the chip is built with a template literal.
  const live = Number(dl.connections);
  const target = Number(dl.targetConnections);
  const liveText = Number.isFinite(live) ? String(live) : '—';
  const targetText = Number.isFinite(target) && target > 0 ? '/' + target : '';
  return `<span class="conn-chip" title="Adaptive connections (live / target)">${liveText}${targetText}×</span>`;
}

/**
 * "Combine networks" chip (Plexo multi-network): shows how many physical
 * NICs this download is spreading its connections across. The names live in
 * the tooltip so the row stays compact.
 */
function netChipHtml(dl) {
  const names = Array.isArray(dl.networkNames) ? dl.networkNames : [];
  const n = dl.networkCount || names.length || 2;
  const label = names.length ? names.join(' + ') : `${n} networks`;
  return `<span class="net-chip" title="Combining ${escapeAttr(label)} — connections spread across ${n} networks">NET ${n}×</span>`;
}

function priorityChipHtml(dl) {
  if (dl.priority === 'high') return '<span class="priority-chip high" title="High queue priority">HIGH</span>';
  if (dl.priority === 'low') return '<span class="priority-chip low" title="Low queue priority">LOW</span>';
  return '';
}

function limitChipHtml(dl) {
  const bytes = Number(dl.speedLimit) || 0;
  if (!bytes) return '';
  return `<span class="limit-chip" title="This download has its own speed cap">CAP ${escapeHtml(formatSpeed(bytes))}</span>`;
}

function formatStatus(status) {
  const labels = {
    'downloading': 'Downloading',
    'completed': 'Completed',
    'paused': 'Paused',
    'error': 'Error',
    'queued': 'Queued',
    'queued-paused': 'Queued',
    'connecting': 'Connecting',
    'pending-approval': 'Pending',
  };
  // Unknown status: escape before it touches innerHTML — the label list
  // above only covers today's engine words.
  return labels[status] || escapeHtml(String(status || ''));
}

function matchCategory(d, category) {
  switch (category) {
    case 'all': return true;
    case 'downloading': return d.status === 'downloading' || d.status === 'connecting';
    case 'completed': return d.status === 'completed';
    case 'queued': return d.status === 'queued' || d.status === 'queued-paused';
    case 'pending': return d.status === 'pending-approval';
    case 'error': return d.status === 'error';
    case 'video': return d.category === 'video' || /\.(mp4|mkv|avi|mov|wmv|webm|flv|m4v)/i.test(d.filename || '');
    case 'audio': return d.category === 'audio' || /\.(mp3|wav|flac|aac|ogg|wma|m4a)/i.test(d.filename || '');
    case 'document': return d.category === 'document' || /\.(doc|docx|xls|xlsx|ppt|pptx|txt|csv)/i.test(d.filename || '');
    case 'pdf': return d.category === 'pdf' || /\.pdf$/i.test(d.filename || '');
    case 'archive': return d.category === 'archive' || /\.(zip|rar|7z|tar|gz|bz2)/i.test(d.filename || '');
    case 'software': return d.category === 'software' || /\.(exe|msi|dmg|deb|rpm|apk)/i.test(d.filename || '');
    case 'image': return d.category === 'image' || /\.(jpg|jpeg|png|gif|bmp|svg|webp|psd|ico)/i.test(d.filename || '');
    case 'other': return (d.category || 'other') === 'other';
    default: return true;
  }
}

function filterDownloads(list) {
  let filtered = list.filter(d => matchCategory(d, activeCategory));
  const query = searchInput.value.toLowerCase().trim();
  if (query) filtered = filtered.filter(d => (d.filename || '').toLowerCase().includes(query) || (d.url || '').toLowerCase().includes(query));
  return filtered;
}

// ── Actions ───────────────────────────────────────────────────────────────────

async function handleAction(action, id) {
  switch (action) {
    case 'pause': await window.aidm.pauseDownload(id); break;
    case 'resume': await window.aidm.resumeDownload(id); break;
    case 'cancel': await window.aidm.cancelDownload(id); break;
    case 'health': showHealthModal(id); break;
    case 'options': {
      const dl = downloads.find((d) => d.id === id);
      if (dl) showOptionsModal(dl);
      break;
    }
    case 'priority-high':
    case 'priority-normal':
    case 'priority-low': {
      const priority = action.slice(9);
      const ok = await window.aidm.setDownloadPriority(id, priority);
      if (ok) applyLocalPriority(id, priority);
      break;
    }
    case 'approve': {
      const dl = downloads.find(d => d.id === id);
      if (dl) showApprovalModal(dl);
      break;
    }
    case 'remove':
      // List-only removal (IDM "Remove"). File stays on disk.
      await window.aidm.removeDownload(id);
      downloads = downloads.filter(d => d.id !== id);
      selectedIds.delete(id);
      renderDownloads();
      updateStats();
      break;
    case 'delete-file':
      // Opens the confirm dialog with the "delete from disk" checkbox.
      showDeleteModal([id]);
      break;
    case 'open-file': {
      const dl = downloads.find(d => d.id === id);
      if (dl) window.aidm.openFile(dl.filepath);
      break;
    }
    case 'open-folder': {
      const dl = downloads.find(d => d.id === id);
      if (dl) window.aidm.openFolder(dl.savePath);
      break;
    }
    case 'open-extract': {
      // Archive auto-extract landed this row a folder next to the file; open
      // the folder itself, not its parent, so the result is one click away.
      const dl = downloads.find(d => d.id === id);
      if (dl && dl.extractDir) window.aidm.openFolder(dl.extractDir);
      break;
    }
    case 'ai-hint': {
      const dl = downloads.find(d => d.id === id);
      if (!dl) break;
      showNotification(dl.aiHint || 'No AI hint', 'info');
      return;
    }
    case 'open-log': {
      // Redacted yt-dlp log for a failed YouTube download.
      window.aidm.openDownloadLog(id).then((ok) => {
        if (ok === false) showNotification('The error log is no longer available.');
      });
      break;
    }
    case 'copy-url': {
      const dl = downloads.find(d => d.id === id);
      if (dl) navigator.clipboard.writeText(dl.url);
      break;
    }
    case 'copy-hash': {
      const dl = downloads.find(d => d.id === id);
      if (dl && dl.sha256) {
        navigator.clipboard.writeText(dl.sha256);
        showNotification('SHA-256 copied to clipboard');
      } else {
        showNotification('Hash not ready yet (or file incomplete)', 'warn');
      }
      break;
    }
  }
}

// ── Delete modal (IDM-style Remove vs Delete File) ────────────────────────────
// "Remove from list" just drops the row. "Delete file…" opens this dialog with
// a checkbox that also unlinks the file from disk (restricted to AiDM save
// paths by the main process).

let deleteTargetIds = [];

function showDeleteModal(ids) {
  deleteTargetIds = ids.filter(id => downloads.some(d => d.id === id));
  if (deleteTargetIds.length === 0) return;

  const names = deleteTargetIds.map(id => downloads.find(d => d.id === id)?.filename).filter(Boolean);
  const msg = document.getElementById('delete-msg');
  const checkbox = document.getElementById('delete-from-disk');

  if (deleteTargetIds.length === 1) {
    msg.textContent = `Delete "${names[0]}"?`;
  } else {
    msg.textContent = `Delete ${deleteTargetIds.length} selected downloads?`;
  }

  // Only completed/paused downloads have a file on disk worth offering to delete
  const hasFiles = deleteTargetIds.some(id => {
    const dl = downloads.find(d => d.id === id);
    return dl && (dl.status === 'completed' || dl.status === 'paused') && dl.filepath;
  });
  checkbox.checked = hasFiles;
  checkbox.disabled = !hasFiles;
  document.getElementById('delete-hint').textContent = hasFiles
    ? 'Uncheck to remove only from the AiDM list — files stay on disk.'
    : 'No completed file on disk — the list entry will be removed.';

  openOverlay('delete-overlay');
}

function hideDeleteModal() {
  closeOverlay('delete-overlay');
  deleteTargetIds = [];
}

let optionsTargetId = null;
let optionsTorrentFiles = [];

function applyLocalPriority(id, priority) {
  const dl = downloads.find((d) => d.id === id);
  if (!dl) return;
  dl.priority = priority;
  renderDownloads();
}

function formatBytesForOptions(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

async function showOptionsModal(dl) {
  optionsTargetId = dl.id;
  optionsTorrentFiles = [];
  document.getElementById('options-file-name').textContent = dl.filename || dl.url || 'Download';
  const priority = dl.priority || 'normal';
  document.querySelectorAll('input[name="option-priority"]').forEach((input) => {
    input.checked = input.value === priority;
  });
  const speed = Math.round((Number(dl.speedLimit) || 0) / 1024);
  document.getElementById('option-speed-limit').value = String(speed);
  const rateSupported = !dl.isTorrent && dl.provider !== 'youtube' && !dl.isHls && !dl.isDash;
  const speedInput = document.getElementById('option-speed-limit');
  const speedHint = document.getElementById('option-speed-hint');
  speedInput.disabled = !rateSupported;
  speedHint.textContent = rateSupported
    ? 'Applies to HTTP, HTTPS and Metalink transfers; 0 follows the global limit.'
    : 'This transfer type uses its own engine-wide limit. The global and schedule limits still apply.';
  const filesGroup = document.getElementById('option-files-group');
  const fileList = document.getElementById('option-files-list');
  const seedGroup = document.getElementById('option-seed-group');
  fileList.replaceChildren();
  filesGroup.hidden = true;
  seedGroup.hidden = !dl.isTorrent;
  document.getElementById('option-seed-policy').value = dl.seedPolicy === 'stop' ? 'stop' : 'unlimited';

  if (dl.isTorrent) {
    let info = null;
    try { info = await window.aidm.getTorrentInfo(dl.id); } catch (e) { info = null; }
    optionsTorrentFiles = Array.isArray(info && info.files) ? info.files
      : Array.isArray(dl.torrentFiles) ? dl.torrentFiles : [];
    if (optionsTorrentFiles.length > 1) {
      filesGroup.hidden = false;
      const selectedByIndex = new Map(optionsTorrentFiles.map((file) => [file.index, file.selected !== false]));
      (Array.isArray(dl.fileSelection) ? dl.fileSelection : []).forEach((selected, index) => {
        if (selectedByIndex.has(index)) selectedByIndex.set(index, selected !== false);
      });
      optionsTorrentFiles.forEach((file) => {
        const label = document.createElement('label');
        label.className = 'option-file-row';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = selectedByIndex.get(file.index) !== false;
        input.dataset.index = String(file.index);
        const name = document.createElement('span');
        name.className = 'option-file-name';
        name.textContent = file.path || file.name || `File ${file.index + 1}`;
        const size = document.createElement('span');
        size.className = 'option-file-size';
        size.textContent = formatBytesForOptions(file.length);
        label.append(input, name, size);
        fileList.appendChild(label);
      });
    }
  }
  openOverlay('options-overlay');
}

function hideOptionsModal() {
  closeOverlay('options-overlay');
  optionsTargetId = null;
  optionsTorrentFiles = [];
}

async function applyOptionsModal() {
  const id = optionsTargetId;
  const dl = downloads.find((d) => d.id === id);
  if (!dl) { hideOptionsModal(); return; }
  const priority = (document.querySelector('input[name="option-priority"]:checked') || {}).value || 'normal';
  const speedKbps = Math.max(0, Math.floor(Number(document.getElementById('option-speed-limit').value) || 0));
  const speedLimit = speedKbps * 1024;
  const seedPolicy = document.getElementById('option-seed-policy').value;
  const selection = [...document.querySelectorAll('#option-files-list input[type="checkbox"]')]
    .map((input) => input.checked);

  try {
    if (priority !== (dl.priority || 'normal')) {
      if (await window.aidm.setDownloadPriority(id, priority)) dl.priority = priority;
    }
    if (dl.provider !== 'youtube' && !dl.isHls && !dl.isDash && speedLimit !== (dl.speedLimit || 0)) {
      const applied = await window.aidm.setDownloadSpeedLimit(id, speedLimit);
      if (applied) dl.speedLimit = speedLimit;
    }
    if (dl.isTorrent) {
      if (selection.length > 1 && await window.aidm.setTorrentSelection(id, selection)) {
        dl.fileSelection = selection;
        optionsTorrentFiles.forEach((file, index) => { file.selected = selection[index] !== false; });
      }
      if (seedPolicy !== dl.seedPolicy && await window.aidm.setTorrentSeedPolicy(id, seedPolicy)) {
        dl.seedPolicy = seedPolicy;
      }
    }
    renderDownloads();
    showNotification('Download options updated', 'success');
  } catch (err) {
    showNotification(`Could not update download options: ${err.message || err}`, 'error');
  }
  hideOptionsModal();
}

/** True when any modal overlay is visible (so Delete key doesn't fight with inputs). */
function isAnyModalOpen() {
  return ['modal-overlay', 'quality-overlay', 'settings-overlay', 'scheduler-overlay', 'ai-overlay', 'delete-overlay', 'options-overlay', 'grab-overlay', 'health-overlay']
    .some(id => {
      const el = document.getElementById(id);
      return el && el.style.display !== 'none' && el.style.display !== '';
    });
}

// ── Shared overlay plumbing (backdrop close, focus trap, focus restore) ──────

const OVERLAY_IDS = ['modal-overlay', 'quality-overlay', 'settings-overlay', 'scheduler-overlay', 'ai-overlay', 'delete-overlay', 'options-overlay', 'grab-overlay', 'health-overlay'];
const OVERLAY_HIDE = {
  'modal-overlay': hideAddModal,
  'quality-overlay': hideQualityPicker,
  'settings-overlay': hideSettingsModal,
  'scheduler-overlay': hideSchedulerModal,
  'ai-overlay': hideAiModal,
  'delete-overlay': hideDeleteModal,
  'options-overlay': hideOptionsModal,
  'grab-overlay': hideGrabModal,
  'health-overlay': hideHealthModal,
};
const overlayReturnFocus = new Map();

function openOverlay(id) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.style.display !== 'flex') {
    try { overlayReturnFocus.set(id, document.activeElement); } catch (e) {}
  }
  el.style.display = 'flex';
  // Move initial focus into the dialog (APP-006): a keyboard user lands in
  // the form, not on the page behind the overlay. The dialog box itself takes
  // focus when it has no focusable child.
  try {
    // Preferred targets first: the chosen quality, the URL field, the active
    // settings pane — then any field, then any button (never the close X
    // before a real control exists).
    const target = el.querySelector('.quality-option[aria-checked="true"]') ||
      el.querySelector('#input-url, .settings-pane.active input, .settings-pane.active select') ||
      el.querySelector('input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])') ||
      el.querySelector('button:not([disabled])');
    if (target && typeof target.focus === 'function') {
      target.focus();
    } else {
      const dialog = el.querySelector('[role="dialog"]');
      if (dialog) { dialog.setAttribute('tabindex', '-1'); dialog.focus(); }
    }
  } catch (e) { /* focus is best-effort; the overlay is already usable */ }
}

function closeOverlay(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.display = 'none';
  const prev = overlayReturnFocus.get(id);
  overlayReturnFocus.delete(id);
  try { if (prev && prev.focus && prev.isConnected !== false) prev.focus(); } catch (e) {}
}

function setupOverlayPlumbing() {
  // Click on the backdrop (the overlay itself, outside the .modal box) closes.
  document.addEventListener('mousedown', (e) => {
    const t = e.target;
    if (t && t.classList && t.classList.contains('modal-overlay')) {
      const hide = OVERLAY_HIDE[t.id];
      if (hide) hide();
    }
  });
  // Trap Tab inside the topmost open overlay; restore happens in closeOverlay.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    let overlay = null;
    for (const id of OVERLAY_IDS) {
      const el = document.getElementById(id);
      if (el && el.style.display === 'flex') overlay = el;
    }
    if (!overlay) return;
    const nodes = overlay.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    const list = Array.prototype.filter.call(nodes, (el) => !el.disabled);
    if (!list.length) return;
    const first = list[0], last = list[list.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !overlay.contains(active))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || !overlay.contains(active))) { e.preventDefault(); first.focus(); }
  });
}

async function confirmDeleteModal() {
  const fromDisk = document.getElementById('delete-from-disk').checked;
  const ids = [...deleteTargetIds];
  hideDeleteModal();

  let deletedFiles = 0;
  for (const id of ids) {
    const dl = downloads.find(d => d.id === id);
    if (!dl) continue;
    if (fromDisk && dl.filepath) {
      try {
        const ok = await window.aidm.deleteFileFromDisk(dl.filepath);
        if (ok) deletedFiles++;
      } catch (e) { /* keep going */ }
    }
    try { await window.aidm.removeDownload(id); } catch (e) {}
  }

  downloads = downloads.filter(d => !ids.includes(d.id));
  ids.forEach(id => selectedIds.delete(id));
  renderDownloads();
  updateStats();

  if (fromDisk && deletedFiles > 0) {
    showNotification(`Removed ${ids.length} item(s), deleted ${deletedFiles} file(s) from disk`);
  } else {
    showNotification(`Removed ${ids.length} item(s) from list`);
  }
}

// ── Context Menu ──────────────────────────────────────────────────────────────

function showContextMenu(x, y, dl, opener) {
  const menu = document.getElementById('context-menu');
  menu.style.display = 'block';
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - 200))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - 380))}px`;
  menu.querySelectorAll('.ctx-item').forEach(item => {
    const a = item.dataset.action;
    item.style.display = '';
    if (a === 'pause' && dl.status !== 'downloading') item.style.display = 'none';
    if (a === 'resume' && dl.status !== 'paused' && dl.status !== 'error') item.style.display = 'none';
    if (['priority-high', 'priority-normal', 'priority-low', 'options'].includes(a) && dl.status === 'completed') item.style.display = 'none';
    if (a === 'priority-high' && dl.priority === 'high') item.style.display = 'none';
    if (a === 'priority-normal' && (!dl.priority || dl.priority === 'normal')) item.style.display = 'none';
    if (a === 'priority-low' && dl.priority === 'low') item.style.display = 'none';
    if (a === 'open-file' && dl.status !== 'completed') item.style.display = 'none';
    if (a === 'open-folder' && dl.status !== 'completed') item.style.display = 'none';
    if (a === 'copy-hash' && !dl.sha256) item.style.display = 'none';
    // "Delete file…" only makes sense when there is a file on disk
    if (a === 'delete-file' && dl.status !== 'completed' && dl.status !== 'paused') item.style.display = 'none';
    // Cancel = remove for a finished/failed row — duplicate action, hide it
    // so a completed row doesn't offer Cancel + Remove + Delete.
    if (a === 'cancel' && !['downloading', 'connecting', 'queued', 'paused'].includes(dl.status)) {
      item.style.display = 'none';
    }
  });
  // Keyboard entry point: the menu opens with the FIRST item focused, so a
  // keyboard user can arrow through it (WCAG 2.1.1 — every action reachable).
  contextMenuOpener = opener || null;
  const visible = contextMenuItems();
  if (visible.length) { try { visible[0].focus(); } catch (e) { /* not focusable yet */ } }
}

/** Visible (not hidden) items of the context menu, in order. */
function contextMenuItems() {
  const menu = document.getElementById('context-menu');
  if (!menu) return [];
  return Array.from(menu.querySelectorAll('.ctx-item'))
    .filter(item => item.style.display !== 'none' && item.offsetParent !== null);
}

function hideContextMenu() {
  const menu = document.getElementById('context-menu');
  if (menu) menu.style.display = 'none';
  // Give the focus back to whatever opened the menu.
  if (contextMenuOpener && typeof contextMenuOpener.focus === 'function') {
    try { contextMenuOpener.focus(); } catch (e) { /* the row is gone */ }
  }
  contextMenuOpener = null;
}

/**
 * Open the context menu for a row from the keyboard (Shift+F10 or the Menu
 * key) — the standard "open the menu for this item" shortcut.
 */
function openContextMenuForRow(tr, dl) {
  if (!tr || !dl) return;
  const rect = tr.getBoundingClientRect();
  contextTarget = dl.id;
  showContextMenu(rect.left + 24, rect.top + 8, dl, tr);
}

/**
 * Arrow-key navigation inside the row context menu.
 *
 * A menu that opens with a right-click and cannot be moved through with the
 * keyboard is unusable without a mouse. Arrow keys move between the visible
 * items, Home/End jump to the ends, Escape closes and returns the focus to
 * the row that opened it.
 */
function setupContextMenuKeyboard() {
  const menu = document.getElementById('context-menu');
  if (!menu) return;
  menu.addEventListener('keydown', (e) => {
    const items = contextMenuItems();
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(idx + 1) % items.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hideContextMenu();
    } else if (e.key === 'Tab') {
      // A menu is a transient popup: Tab closes it instead of walking into
      // the page behind it.
      hideContextMenu();
    }
  });
}

// ── Marquee (rubber-band) selection ───────────────────────────────────────────
// Press left button on empty space (or a row) and drag: a blue rectangle
// follows the pointer and every row it touches becomes selected — like the
// Photoshop marquee tool. Plain clicks keep their normal behavior.
// Hold Ctrl to ADD to the existing selection instead of replacing it.

function setupMarquee() {
  const container = document.querySelector('.download-table-container');
  if (!container) return;

  container.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return; // left button only
    if (e.target.closest('.action-btn') || e.target.closest('.col-resizer') || e.target.type === 'checkbox' || e.target.closest('a')) return;

    const startX = e.clientX, startY = e.clientY;
    const addMode = e.ctrlKey || e.metaKey;
    let rectEl = null, active = false, rect = null;

    const onMove = (ev) => {
      if (!active && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      if (!active) {
        active = true;
        rectEl = document.createElement('div');
        rectEl.className = 'marquee-rect';
        container.appendChild(rectEl);
      }
      // Rectangle in client coords (for hit-testing rows)…
      const cx1 = Math.min(startX, ev.clientX), cy1 = Math.min(startY, ev.clientY);
      const cx2 = Math.max(startX, ev.clientX), cy2 = Math.max(startY, ev.clientY);
      rect = { left: cx1, top: cy1, right: cx2, bottom: cy2 };
      // …but positioned in container coords (accounts for scrolling)
      const c = container.getBoundingClientRect();
      rectEl.style.left = (cx1 - c.left + container.scrollLeft) + 'px';
      rectEl.style.top = (cy1 - c.top + container.scrollTop) + 'px';
      rectEl.style.width = (cx2 - cx1) + 'px';
      rectEl.style.height = (cy2 - cy1) + 'px';
      // Auto-scroll when dragging near the top/bottom edge
      const edge = 28, speed = 14;
      if (ev.clientY > c.bottom - edge) container.scrollTop += speed;
      else if (ev.clientY < c.top + edge) container.scrollTop -= speed;
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (active && rect) {
        marqueeEndTime = Date.now();
        applyMarqueeSelection(rect, addMode);
        if (rectEl) rectEl.remove();
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

function applyMarqueeSelection(rect, addMode) {
  if (!addMode) selectedIds.clear();
  downloadList.querySelectorAll('tr[data-id]').forEach(tr => {
    const r = tr.getBoundingClientRect();
    if (r.left < rect.right && r.right > rect.left && r.top < rect.bottom && r.bottom > rect.top) {
      selectedIds.add(tr.dataset.id);
    }
  });
  renderDownloads();
}

// ── Resizable table columns ───────────────────────────────────────────────────
// Drag a header's right-edge handle to expand/shrink the column.
// Widths persist in localStorage; double-click a handle to reset it.
//
// The column budget (see ui/styles.css): the file-name column is ELASTIC —
// it absorbs whatever width is left — while every other column keeps the
// width the user chose. `table-layout: fixed` ignores a cell's `min-width`
// and hands the leftover to the auto column, which is exactly why the old
// min-width-only layout collapsed the file name to 78px and pushed the
// Actions column out of the table area at the app's 900px minimum width.
//
// The Actions column holds Pause / Resume / Remove, so it is never allowed
// out of the visible table area: if the chosen widths no longer fit, the
// least important columns give way first and Actions gives way last.
const COL_MIN_WIDTH = { name: 140, size: 64, dims: 70, progress: 96, speed: 60, status: 84, actions: 76 };
const COL_DEFAULT_WIDTH = { size: 70, dims: 78, progress: 108, speed: 66, status: 90, actions: 84 };
// The select-all checkbox column is fixed by the stylesheet and is not
// resizable, so its width is a constant rather than a measured value (a
// hidden table measures every column as 0px). It is 36px so the 16px
// checkbox keeps its WCAG 2.2 target spacing (test/ui-focus.js).
const COL_CHECK_WIDTH = 36;
// Give-way order when the widths do not fit: Dimensions (a video-only
// nicety) first, Actions last.
const COL_SHRINK_ORDER = ['dims', 'speed', 'size', 'progress', 'status', 'actions'];
// Persisted widths for the fixed columns. The file name is elastic and is
// therefore not stored.
let colWidths = Object.assign({}, COL_DEFAULT_WIDTH);

function colTh(key) {
  return document.querySelector(`#download-table th[data-col="${key}"]`);
}

// The width the table area offers to its columns.
function columnSpace() {
  const container = document.querySelector('.download-table-container');
  if (!container) return 0;
  return container.clientWidth - COL_CHECK_WIDTH;
}

// Give the columns their final widths: the fixed ones keep the user's
// choice, the file name takes the rest, and if that does not fit, the
// give-way order absorbs the difference so Actions always stays on screen.
function applyColumnLayout() {
  const space = columnSpace();
  if (!space) return;
  const widths = {};
  for (const key of Object.keys(COL_MIN_WIDTH)) {
    if (key === 'name') continue;
    widths[key] = Math.max(COL_MIN_WIDTH[key], colWidths[key] || COL_DEFAULT_WIDTH[key]);
  }
  const total = () => Object.keys(widths).reduce((sum, k) => sum + widths[k], 0);
  const nameFloor = COL_MIN_WIDTH.name;
  // Make room for the file name's floor.
  let excess = total() + nameFloor - space;
  if (excess > 0) {
    for (const key of COL_SHRINK_ORDER) {
      if (excess <= 0) break;
      const cut = Math.min(widths[key] - COL_MIN_WIDTH[key], excess);
      if (cut > 0) { widths[key] -= cut; excess -= cut; }
    }
  }
  const nameWidth = Math.max(nameFloor, space - total());
  for (const key of Object.keys(widths)) {
    const th = colTh(key);
    if (th) th.style.width = widths[key] + 'px';
  }
  const nameTh = colTh('name');
  if (nameTh) nameTh.style.width = nameWidth + 'px';
}

function loadColWidths() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('aidm-col-widths') || '{}'); } catch (e) {}
  for (const key of Object.keys(COL_DEFAULT_WIDTH)) {
    const w = saved[key];
    if (w && w >= COL_MIN_WIDTH[key]) colWidths[key] = w;
  }
  applyColumnLayout();
}

function saveColWidths() {
  const out = {};
  for (const key of Object.keys(COL_DEFAULT_WIDTH)) {
    const th = colTh(key);
    out[key] = th ? Math.round(th.getBoundingClientRect().width) : colWidths[key];
  }
  try { localStorage.setItem('aidm-col-widths', JSON.stringify(out)); } catch (e) {}
}

// Resize a fixed column. The file name gives way (or takes the difference),
// and if the table still does not fit, the give-way order absorbs it.
function resizeFixedColumn(key, desired) {
  const floor = COL_MIN_WIDTH[key] || 60;
  colWidths[key] = Math.max(floor, Math.round(desired));
  applyColumnLayout();
}

// Resize the elastic file-name column: the difference is shared out among
// the fixed columns so the divider behaves like every other table.
function resizeNameColumn(desired) {
  const nameTh = colTh('name');
  const current = nameTh ? Math.round(nameTh.getBoundingClientRect().width) : 0;
  const delta = Math.round(desired) - current;
  if (!delta) return;
  // Growing the file name takes the width from the fixed columns; shrinking
  // it hands the width back.
  shiftFixedColumns(-delta);
  applyColumnLayout();
}

// Move `delta` pixels between the fixed columns. Negative takes width away
// (the widest column with room gives it up first), positive shares the width
// out in proportion to what each column already has.
function shiftFixedColumns(delta) {
  const keys = Object.keys(COL_DEFAULT_WIDTH);
  if (delta < 0) {
    let need = -delta;
    for (let pass = 0; pass < 8 && need > 0; pass++) {
      const eligible = keys.filter(k => colWidths[k] > COL_MIN_WIDTH[k]);
      if (!eligible.length) return;
      const room = eligible.reduce((s, k) => s + (colWidths[k] - COL_MIN_WIDTH[k]), 0);
      if (room <= 0) return;
      let taken = 0;
      for (const k of eligible) {
        const share = Math.max(1, Math.floor(need * (colWidths[k] - COL_MIN_WIDTH[k]) / room));
        const cut = Math.min(share, colWidths[k] - COL_MIN_WIDTH[k], need - taken);
        if (cut > 0) { colWidths[k] -= cut; taken += cut; }
        if (taken >= need) break;
      }
      need -= taken;
      if (taken === 0) return;
    }
    return;
  }
  if (delta > 0) {
    const base = keys.reduce((s, k) => s + colWidths[k], 0) || 1;
    let given = 0;
    for (const k of keys) {
      const share = Math.max(1, Math.round(delta * colWidths[k] / base));
      colWidths[k] += share;
      given += share;
    }
    // Correct the rounding drift so the columns keep their exact share.
    const drift = delta - given;
    const first = keys[0];
    colWidths[first] = Math.max(COL_MIN_WIDTH[first], colWidths[first] + drift);
  }
}

function setupColResize() {
  document.querySelectorAll('#download-table .col-resizer').forEach(handle => {
    const th = handle.parentElement;
    handle.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = th.offsetWidth;
      const key = th.dataset.col;
      const minW = COL_MIN_WIDTH[key] || 60;
      handle.classList.add('dragging');
      const onMove = (ev) => {
        const wanted = startW + ev.clientX - startX;
        if (key === 'name') resizeNameColumn(Math.max(minW, wanted));
        else resizeFixedColumn(key, Math.max(minW, wanted));
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        handle.classList.remove('dragging');
        applyColumnLayout();
        saveColWidths();
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
    // Double-click resets the column to its default width
    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const key = th.dataset.col;
      if (key === 'name') {
        // The file name is elastic: reset it by giving the fixed columns
        // their default share again.
        colWidths = Object.assign({}, COL_DEFAULT_WIDTH);
      } else {
        colWidths[key] = COL_DEFAULT_WIDTH[key] || COL_MIN_WIDTH[key];
      }
      applyColumnLayout();
      saveColWidths();
    });
    // Keyboard equivalent (AUD-015): the handle is a real button, so column
    // sizing is not pointer-only. Home restores the default width.
    handle.addEventListener('keydown', (e) => {
      const minW = COL_MIN_WIDTH[th.dataset.col] || 60;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        const step = (e.shiftKey ? 48 : 16) * (e.key === 'ArrowLeft' ? -1 : 1);
        const current = th.getBoundingClientRect().width;
        if (th.dataset.col === 'name') resizeNameColumn(Math.max(minW, current + step));
        else resizeFixedColumn(th.dataset.col, Math.max(minW, current + step));
        saveColWidths();
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        const key = th.dataset.col;
        if (key === 'name') colWidths = Object.assign({}, COL_DEFAULT_WIDTH);
        else colWidths[key] = COL_DEFAULT_WIDTH[key] || COL_MIN_WIDTH[key];
        applyColumnLayout();
        saveColWidths();
      }
    });
  });
}

// ── Sidebar collapse (v4.3.4) ───────────────────────────────────────────────

function toggleSidebar() {
  const collapsed = document.body.classList.toggle('sidebar-collapsed');
  const btn = document.getElementById('btn-sidebar-collapse');
  if (btn) {
    btn.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
    btn.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
    const svg = btn.querySelector('svg');
    if (svg) svg.style.transform = collapsed ? 'rotate(0deg)' : 'rotate(180deg)';
  }
}

// ── IPC Listeners ─────────────────────────────────────────────────────────────

function setupIPCListeners() {
  onIpc('onDownloadAdded', (data) => {
    downloadsGeneration++;
    if (!downloads.find(d => d.id === data.id)) downloads.push(data);
    renderDownloads();
    updateStats();
  });

  onIpc('onDownloadProgress', (data) => {
    downloadsGeneration++;
    const dl = downloads.find(d => d.id === data.id);
    if (dl) {
      dl.downloaded = data.downloaded; dl.totalSize = data.totalSize;
      dl.speed = data.speed; dl.percent = data.percent;
      // `segments` is the count; the live per-segment array is `segmentDetails`
      if (Array.isArray(data.segments)) dl.segmentDetails = data.segments;
      // Engine enrichment: live/target worker counts, the engine's own ETA and
      // the "Combine networks" (multi-NIC) spread state.
      if (data.connections != null) dl.connections = data.connections;
      if (data.targetConnections != null) dl.targetConnections = data.targetConnections;
      if (typeof data.etaSeconds === 'number') dl.eta = data.etaSeconds;
      dl.networkSpread = data.networkSpread === true;
      if (Array.isArray(data.networkNames)) dl.networkNames = data.networkNames;
      if (typeof data.networkCount === 'number') dl.networkCount = data.networkCount;
      // Same overridable-status guard as the manager: a stale 500ms tick from
      // the old run must not flip a row the user just paused back to
      // "Downloading".
      const ACTIVE_OVERRIDABLE = new Set(['connecting', 'downloading', 'queued', 'pending-approval']);
      if (ACTIVE_OVERRIDABLE.has(dl.status)) dl.status = 'downloading';
      if (typeof data.eta === 'number' || data.eta === null) dl.eta = data.eta;
    }
    scheduleProgressRender(data.id);
  });

  onIpc('onDownloadComplete', (data) => {
    downloadsGeneration++;
    const dl = downloads.find(d => d.id === data.id);
    if (dl) {
      dl.status = 'completed';
      dl.completedAt = Date.now();
      // Zero the speed and snap downloaded to the real total — otherwise the
      // last progress tick's rate stayed baked into the row forever and the
      // aggregate "network speed" figure never returned to zero.
      dl.speed = 0;
      if (typeof data.totalSize === 'number' && data.totalSize > 0) {
        dl.totalSize = data.totalSize;
        dl.downloaded = data.totalSize;
        dl.percent = 100;
      } else if (dl.totalSize > 0) {
        dl.downloaded = dl.totalSize;
        dl.percent = 100;
      }
      if (data.filepath) dl.filepath = data.filepath;
      if (Array.isArray(data.segments)) dl.segmentDetails = data.segments;
    }
    renderDownloads();
    updateStats();
    // One-shot completion flourish on the row that just finished.
    fireCompletionFx(rowEls.get(data.id), dl);
    showNotification(`Download complete: ${dl?.filename || 'File'}`);
  });

  onIpc('onDownloadError', (data) => {
    downloadsGeneration++;
    const dl = downloads.find(d => d.id === data.id);
    if (dl) { dl.status = 'error'; dl.error = data.error; dl.speed = 0; }
    renderDownloads();
    updateStats();
    showNotification(`Download failed: ${data.error || 'unknown error'}`, 'error');
  });

  onIpc('onDownloadPaused', (data) => {
    downloadsGeneration++;
    const dl = downloads.find(d => d.id === data.id);
    if (dl) { dl.status = 'paused'; dl.speed = 0; }
    renderDownloads();
    updateStats();
  });

  onIpc('onDownloadResumed', (data) => {
    downloadsGeneration++;
    const dl = downloads.find(d => d.id === data.id);
    if (dl) dl.status = 'downloading';
    // A resumed row may complete again later — let the flourish fire anew.
    completionFxIds.delete(data.id);
    renderDownloads();
    updateStats();
  });

  onIpc('onDownloadRemoved', (data) => {
    downloadsGeneration++;
    downloads = downloads.filter(d => d.id !== data.id);
    // The flourish marker outlived the row otherwise: completionFxIds only
    // shrank on a resume, so every finished download left an entry behind.
    completionFxIds.delete(data.id);
    renderDownloads();
    updateStats();
  });

  // Persistence health (APP-009): a persistent status-bar warning instead of
  // a toast — a disk that cannot be written is a standing condition, not an
  // event the user should miss after 4 seconds.
  if (window.aidm.onPersistError) {
    onIpc('onPersistError', (data) => setPersistStatus(data && data.message, true));
  }
  if (window.aidm.onPersistRecovered) {
    onIpc('onPersistRecovered', () => setPersistStatus(null, false));
  }

  // File name/path refined (e.g. learned from the server before download):
  // refresh the matching row so the title and any pending badge stay right.
  onIpc('onDownloadUpdated', (data) => {
    downloadsGeneration++;
    const dl = downloads.find(d => d.id === data.id);
    if (dl) {
      // Status first: the approval flow flips Pending -> Queued/Downloading
      // and the row must leave the Pending category the moment it starts
      // (otherwise the toolbar speed sums to 0 for the whole transfer).
      if (typeof data.status === 'string' && data.status) dl.status = data.status;
      dl.filename = data.filename || dl.filename;
      dl.category = data.category || dl.category;
      dl.savePath = data.savePath || dl.savePath;
      dl.filepath = data.filepath || dl.filepath;
      // Size resolved during the pre-download probe (direct Content-Length or
      // HLS playlist total) so the row stops showing "Unknown".
      if (typeof data.totalSize === 'number' && data.totalSize > 0) dl.totalSize = data.totalSize;
      if (typeof data.sizeEstimated === 'boolean') dl.sizeEstimated = data.sizeEstimated;
      // The post-download probe lands asynchronously: merge the proven
      // geometry and the missing-audio flag so the row repaints with the truth
      // (quality.label/resolution are rewritten by the probe too).
      if (data.media !== undefined) dl.media = data.media;
      if (typeof data.audioMissing === 'boolean') dl.audioMissing = data.audioMissing;
      if (data.quality && typeof data.quality === 'object') dl.quality = { ...(dl.quality || {}), ...data.quality };
      if (typeof data.priority === 'string') dl.priority = data.priority;
      if (typeof data.speedLimit === 'number') dl.speedLimit = data.speedLimit;
      if (Array.isArray(data.torrentFiles)) dl.torrentFiles = data.torrentFiles;
      if (Array.isArray(data.fileSelection)) dl.fileSelection = data.fileSelection;
      if (typeof data.seedPolicy === 'string') dl.seedPolicy = data.seedPolicy;
      if (typeof data.uploaded === 'number') dl.uploaded = data.uploaded;
      if (typeof data.ratio === 'number') dl.ratio = data.ratio;
    }
    renderDownloads();
    updateStats();
  });

  onIpc('onClipboardLink', (url) => {
    document.getElementById('input-url').value = url;
    showAddModal();
  });

  // ── New: Ask-every-time approval ──────────────────────────────────────────
  onIpc('onDownloadAskLocation', async (data) => {
    // The topmost location dialog is opened by the main process. The list only
    // needs to catch up so the row shows "Pending" while it is being answered.
    try {
      const gen = ++downloadsGeneration;
      const rows = await window.aidm.getDownloads();
      if (gen !== downloadsGeneration) return; // mutated while fetching — keep live state
      downloads = rows;
      renderDownloads();
      updateStats();
    } catch (e) { /* no-op */ }
  });

  // ── New: Video quality detected ──────────────────────────────────────────
  onIpc('onVideoDetected', (data) => {
    showQualityPicker(data);
  });

  // ── New: scheduler events (v4.3.0) ───────────────────────────────────────
  if (window.aidm.onSchedulerEvent) {
    onIpc('onSchedulerEvent', (data) => {
      if (data && data.message) showNotification(data.message);
      try {
        if (document.getElementById('scheduler-overlay').style.display !== 'none') {
          loadSchedules();
        }
      } catch (e) { /* modal closed — nothing to refresh */ }
    });
  }

  // SHA-256 arrives asynchronously after completion — refresh the row so the
  // hash is available via the context menu / file title tooltip.
  if (window.aidm.onDownloadHash) {
    onIpc('onDownloadHash', (data) => {
      const dl = downloads.find(d => d.id === data.id);
      if (dl) {
        downloadsGeneration++;
        dl.sha256 = data.sha256;
        renderDownloads();
      }
    });
  }
}

// ── Event Listeners ───────────────────────────────────────────────────────────

function setupEventListeners() {
  // Window controls
  document.getElementById('btn-minimize').addEventListener('click', () => window.aidm.minimize());
  document.getElementById('btn-maximize').addEventListener('click', () => window.aidm.maximize());
  document.getElementById('btn-close').addEventListener('click', () => window.aidm.close());
  const themeBtn = document.getElementById('btn-theme');
  if (themeBtn) themeBtn.addEventListener('click', toggleTheme);
  const bootRetry = document.getElementById('btn-boot-retry');
  if (bootRetry) bootRetry.addEventListener('click', () => bootstrapLibrary());

  // Toolbar
  document.getElementById('btn-add-url').addEventListener('click', showAddModal);
  document.getElementById('btn-pause-all').addEventListener('click', pauseAll);
  document.getElementById('btn-resume-all').addEventListener('click', resumeAll);
  document.getElementById('btn-delete').addEventListener('click', removeSelectedFromList);
  document.getElementById('btn-delete-all').addEventListener('click', deleteSelectedOrAll);
  document.getElementById('btn-refresh').addEventListener('click', refreshList);
  const clearCompletedBtn = document.getElementById('btn-clear-completed');
  if (clearCompletedBtn) clearCompletedBtn.addEventListener('click', clearCompleted);
  document.getElementById('btn-settings').addEventListener('click', showSettingsModal);
  document.getElementById('btn-scheduler').addEventListener('click', showSchedulerModal);
  // The pending chip used to carry an inline onclick, which the renderer's
  // Content-Security-Policy (script-src 'self') forbids. Bind it here.
  const pendingChip = document.getElementById('pending-chip');
  if (pendingChip) {
    pendingChip.addEventListener('click', () => {
      const item = document.querySelector('.sidebar-item[data-category=pending]');
      if (item) item.click();
    });
  }
  const grabBtn = document.getElementById('btn-grab-site');
  if (grabBtn) grabBtn.addEventListener('click', showGrabModal);
  // Site-grabber overlay controls.
  const grabScan = document.getElementById('btn-grab-scan');
  const grabAdd = document.getElementById('btn-grab-add');
  if (grabScan) grabScan.addEventListener('click', runGrabScan);
  if (grabAdd) grabAdd.addEventListener('click', addGrabbedFiles);
  const grabClose = document.getElementById('grab-close');
  const grabClose2 = document.getElementById('btn-grab-close2');
  if (grabClose) grabClose.addEventListener('click', hideGrabModal);
  if (grabClose2) grabClose2.addEventListener('click', hideGrabModal);
  const grabResults = document.getElementById('grab-results');
  if (grabResults) grabResults.addEventListener('change', renderGrabResults);
  document.getElementById('btn-sidebar-collapse').addEventListener('click', toggleSidebar);
  document.getElementById('btn-ai-assistant').addEventListener('click', showAiModal);

  // Empty-state CTA
  const emptyAdd = document.getElementById('btn-empty-add');
  if (emptyAdd) emptyAdd.addEventListener('click', showAddModal);

  // Selection action bar
  const bindSel = (id, fn) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', fn);
  };
  bindSel('btn-sel-pause', async () => {
    for (const id of visibleSelectedIds()) await window.aidm.pauseDownload(id);
  });
  bindSel('btn-sel-resume', async () => {
    for (const id of visibleSelectedIds()) await window.aidm.resumeDownload(id);
  });
  bindSel('btn-sel-remove', removeSelectedFromList);
  bindSel('btn-sel-delete', () => {
    const ids = visibleSelectedIds();
    if (ids.length > 0) showDeleteModal(ids);
  });
  bindSel('btn-sel-clear', () => {
    selectedIds.clear();
    renderDownloads();
  });

  // Sidebar — real buttons: click, Enter and Space all arrive as 'click'.
  document.querySelectorAll('.sidebar-item').forEach(item => {
    item.addEventListener('click', () => activateCategory(item.dataset.category));
  });
  const emptyClear = document.getElementById('btn-empty-clear');
  if (emptyClear) emptyClear.addEventListener('click', clearFilters);

  const searchClear = document.getElementById('search-clear');
  const syncSearchClear = () => { if (searchClear) searchClear.style.display = searchInput.value ? 'flex' : 'none'; };
  searchInput.addEventListener('input', () => { syncSearchClear(); pruneSelectionToVisible(); renderDownloads(); });
  if (searchClear) searchClear.addEventListener('click', () => {
    searchInput.value = '';
    syncSearchClear();
    pruneSelectionToVisible();
    renderDownloads();
    searchInput.focus();
  });

  document.getElementById('select-all').addEventListener('change', (e) => {
    if (e.target.checked) filterDownloads(downloads).forEach(d => selectedIds.add(d.id));
    else selectedIds.clear();
    renderDownloads();
  });

  // Sortable column headers (skip resize handles) — pointer AND keyboard:
  // the th is focusable (tabindex in markup) and Enter/Space sort it.
  document.querySelectorAll('#download-table th[data-sortable="1"]').forEach(th => {
    th.addEventListener('click', (e) => {
      if (e.target.closest('.col-resizer')) return;
      toggleSort(th.dataset.col);
    });
    th.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
      e.preventDefault();
      toggleSort(th.dataset.col);
    });
  });

  // Context menu
  document.querySelectorAll('.ctx-item').forEach(item => {
    item.addEventListener('click', () => {
      if (contextTarget) handleAction(item.dataset.action, contextTarget);
      hideContextMenu();
    });
  });
  document.addEventListener('click', hideContextMenu);

  // Photoshop-style marquee selection on the download list
  setupMarquee();

  // Arrow-key navigation inside the row context menu
  setupContextMenuKeyboard();

  // Shared overlay behavior: backdrop close, focus trap, focus restore
  setupOverlayPlumbing();

  // Resizable columns (widths restored from previous session)
  loadColWidths();
  setupColResize();

  // The column budget depends on the space the table actually has, so it is
  // re-fitted whenever that space changes: the window is resized, the
  // sidebar is collapsed/expanded, or the table gains a scrollbar.
  let refitTimer = null;
  const scheduleColumnRefit = () => {
    if (refitTimer) clearTimeout(refitTimer);
    refitTimer = setTimeout(() => { refitTimer = null; applyColumnLayout(); }, 80);
  };
  window.addEventListener('resize', scheduleColumnRefit);
  const sidebarToggle = document.getElementById('btn-sidebar-collapse');
  if (sidebarToggle) sidebarToggle.addEventListener('click', scheduleColumnRefit);

  // Add URL modal
  document.getElementById('modal-close').addEventListener('click', hideAddModal);
  document.getElementById('btn-cancel-add').addEventListener('click', hideAddModal);
  document.getElementById('btn-start-download').addEventListener('click', startNewDownload);
  const urlInput = document.getElementById('input-url');
  if (urlInput) {
    // Typing dismisses the inline error immediately — an error that outlives
    // the mistake reads as a second failure.
    urlInput.addEventListener('input', () => setUrlError(null));
    // Textarea keeps pasted line breaks: Ctrl/Cmd+Enter submits a batch,
    // a single link still submits on Enter, Shift+Enter adds a line.
    const urlIsMultiline = () => (urlInput.value || '').includes('\n');
    urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || (!e.shiftKey && !urlIsMultiline()))) {
        e.preventDefault();
        startNewDownload();
      }
    });
  }
  document.getElementById('btn-ai-filename').addEventListener('click', suggestAiFilename);
  document.getElementById('btn-browse').addEventListener('click', async () => {
    const f = await window.aidm.selectFolder();
    if (f) document.getElementById('input-savepath').value = f;
  });

  // Quality picker modal
  document.getElementById('quality-close').addEventListener('click', hideQualityPicker);
  document.getElementById('btn-cancel-quality').addEventListener('click', hideQualityPicker);
  document.getElementById('btn-download-quality').addEventListener('click', downloadSelectedQuality);

  // Settings modal
  document.getElementById('settings-close').addEventListener('click', hideSettingsModal);
  document.getElementById('btn-cancel-settings').addEventListener('click', hideSettingsModal);
  document.getElementById('scheduler-close').addEventListener('click', hideSchedulerModal);
  document.getElementById('btn-sched-cancel').addEventListener('click', hideSchedulerModal);
  document.getElementById('btn-sched-save').addEventListener('click', saveSchedulerForm);
  document.getElementById('btn-sched-clear').addEventListener('click', clearSchedulerForm);
  document.getElementById('sched-type').addEventListener('change', updateSchedulerFormVisibility);
  document.getElementById('btn-save-settings').addEventListener('click', saveSettings);
  const expBtn = document.getElementById('btn-export-downloads');
  if (expBtn) expBtn.addEventListener('click', exportDownloadsJson);
  const impBtn = document.getElementById('btn-import-downloads');
  if (impBtn) impBtn.addEventListener('click', importDownloadsJson);
  document.getElementById('btn-ai-test').addEventListener('click', testAiConnection);
  const resetStatsBtn = document.getElementById('btn-reset-api-stats');
  if (resetStatsBtn) resetStatsBtn.addEventListener('click', async () => {
    try {
      await window.aidm.resetApiStats();
      showNotification('Trust counters reset — access decisions are unchanged');
      refreshTrustOverview();
    } catch (e) { showNotification(`Could not reset counters: ${(e && e.message) || e}`, 'error'); }
  });
  const revokeRemoteBtn = document.getElementById('btn-revoke-remote');
  if (revokeRemoteBtn) revokeRemoteBtn.addEventListener('click', async () => {
    try {
      const n = await window.aidm.revokeRemoteTokens();
      showNotification(n ? `Revoked ${n} remote token(s)` : 'No remote tokens to revoke', n ? 'success' : 'info');
      refreshTrustOverview();
    } catch (e) { showNotification(`Could not revoke remote tokens: ${(e && e.message) || e}`, 'error'); }
  });
  const rotateTokenBtn = document.getElementById('btn-rotate-mcp-token');
  if (rotateTokenBtn) rotateTokenBtn.addEventListener('click', async () => {
    if (!window.confirm('Rotate the AI bridge token? Every connected assistant will be disconnected and must reconnect.')) return;
    rotateTokenBtn.disabled = true;
    try {
      const res = await window.aidm.rotateMcpToken();
      showNotification(res && res.rotated
        ? 'New AI bridge token issued — assistants must reconnect'
        : `Token not rotated: ${(res && res.reason) || 'bridge unavailable'}`, res && res.rotated ? 'success' : 'warn');
      refreshMcpStatus();
      refreshTrustOverview();
    } catch (e) { showNotification(`Could not rotate token: ${(e && e.message) || e}`, 'error'); }
    finally { rotateTokenBtn.disabled = false; }
  });
  document.getElementById('btn-browse-settings').addEventListener('click', async () => {
    const f = await window.aidm.selectFolder();
    if (f) document.getElementById('setting-savepath').value = f;
  });

  // Settings left-nav tabs (role=tab in markup; aria-selected kept in sync)
  document.querySelectorAll('[data-settings-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.settingsTab;
      document.querySelectorAll('[data-settings-tab]').forEach(b => {
        const on = b === btn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      document.querySelectorAll('[data-settings-pane]').forEach(p => {
        p.classList.toggle('active', p.dataset.settingsPane === id);
      });
      // The YouTube pane shows the LIVE yt-dlp version — refresh it every
      // time the tab opens (the user may have updated it elsewhere).
      if (id === 'youtube') { refreshYtDlpStatus(); refreshGalleryDlStatus(); }
      if (id === 'trust') refreshTrustOverview();
    });
  });

  // Category path browse buttons
  document.querySelectorAll('.btn-browse-cat').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cat = btn.dataset.cat;
      const f = await window.aidm.selectFolder();
      if (f) document.getElementById(`cat-path-${cat}`).value = f;
    });
  });

  // YouTube: cookies.txt picker + the one-click yt-dlp updater
  const btnYtCookiesBrowse = document.getElementById('btn-yt-cookies-browse');
  if (btnYtCookiesBrowse) btnYtCookiesBrowse.addEventListener('click', async () => {
    const f = await window.aidm.selectCookieFile();
    if (f) document.getElementById('setting-yt-cookies-file').value = f;
  });
  const btnYtdlpUpdate = document.getElementById('btn-ytdlp-update');
  if (btnYtdlpUpdate) btnYtdlpUpdate.addEventListener('click', updateYtDlp);
  // Re-detect the JavaScript runtime after the user installs one (Settings ›
  // YouTube). detectJsRuntime(true) forces a fresh probe and drops the cache.
  const btnYtJsRescan = document.getElementById('btn-yt-js-rescan');
  if (btnYtJsRescan) btnYtJsRescan.addEventListener('click', async () => {
    const jsInput = document.getElementById('yt-js-runtime');
    if (jsInput) jsInput.value = 'Detecting…';
    await refreshYtDlpStatus();
  });
  // Live progress of the in-app yt-dlp update ("Downloading yt-dlp.exe…").
  if (window.aidm.onYtDlpUpdateStatus) {
    onIpc('onYtDlpUpdateStatus', ({ stage, message }) => {
      if (!ytdlpUpdateInFlight) return;
      const hint = document.getElementById('ytdlp-update-hint');
      if (hint && message) hint.textContent = message;
    });
  }
  // gallery-dl engine (v5.9.0): version display + one-click install/update.
  const btnGalleryDlUpdate = document.getElementById('btn-gallerydl-update');
  if (btnGalleryDlUpdate) btnGalleryDlUpdate.addEventListener('click', updateGalleryDl);
  if (window.aidm.onGalleryDlUpdateStatus) {
    onIpc('onGalleryDlUpdateStatus', ({ message }) => {
      if (!galleryDlUpdateInFlight) return;
      const hint = document.getElementById('gallerydl-update-hint');
      if (hint && message) hint.textContent = message;
    });
  }

  // AI Assistant modal
  document.getElementById('ai-close').addEventListener('click', hideAiModal);
  document.getElementById('btn-ai-close2').addEventListener('click', hideAiModal);
  document.getElementById('btn-ai-send').addEventListener('click', sendAiMessage);
  document.getElementById('ai-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendAiMessage();
  });

  // Delete modal (IDM-style Remove / Delete File)
  document.getElementById('delete-close').addEventListener('click', hideDeleteModal);
  document.getElementById('btn-cancel-delete').addEventListener('click', hideDeleteModal);
  document.getElementById('btn-confirm-delete').addEventListener('click', confirmDeleteModal);

  // Per-download priority/rate/torrent options (cycle 5).
  document.getElementById('options-close').addEventListener('click', hideOptionsModal);
  document.getElementById('btn-cancel-options').addEventListener('click', hideOptionsModal);
  document.getElementById('btn-apply-options').addEventListener('click', applyOptionsModal);
  document.getElementById('health-close').addEventListener('click', hideHealthModal);
  document.getElementById('btn-health-close').addEventListener('click', hideHealthModal);

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.key === 'n') { e.preventDefault(); showAddModal(); }
    if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); searchInput.focus(); }
    if (e.key === 'F5') { e.preventDefault(); refreshList(); }
    if (e.key === 'Escape') { hideAddModal(); hideSettingsModal(); hideQualityPicker(); hideContextMenu(); hideAiModal(); hideDeleteModal(); hideOptionsModal(); hideSchedulerModal(); hideGrabModal(); hideHealthModal(); }
    const typing = !!(e.target.matches && e.target.matches('input, textarea, select'));
    if (!typing && !isAnyModalOpen()) {
      // Delete key opens the delete dialog (with disk checkbox) for the selection
      if (e.key === 'Delete') {
        const ids = visibleSelectedIds();
        if (ids.length > 0) showDeleteModal(ids);
      }
      // Table navigation only when focus isn't on a control (so Enter on a
      // focused button still activates the button, not open-file).
      const onControl = !!(e.target.closest && e.target.closest('button, a, input, textarea, select'));
      if (!onControl) {
        // The context menu used to be reachable by RIGHT-CLICK only, so every
        // row action (pause, priority, open folder, copy URL, delete…) was
        // keyboard-unreachable. Shift+F10 and the Menu key are the standard
        // "open the menu for this item" shortcuts (WCAG 2.1.1).
        if ((e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu') {
          const focused = e.target.closest && e.target.closest('tr[data-id]');
          const visibleIds = visibleSelectedIds();
          const id = focused ? focused.dataset.id : visibleIds[0];
          const dl = downloads.find(d => d.id === id);
          const tr = dl && rowEls.get(dl.id);
          if (dl && tr) {
            e.preventDefault();
            openContextMenuForRow(tr, dl);
            return;
          }
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          moveSelection(e.key === 'ArrowDown' ? 1 : -1);
        } else if (e.key === 'Enter' && visibleSelectedIds().length === 1) {
          const id = visibleSelectedIds()[0];
          const dl = downloads.find(d => d.id === id);
          if (dl && dl.status === 'completed') handleAction('open-file', id);
        }
      }
    }
  });

  // ── Drag-and-drop URLs onto the window ─────────────────────────────────────
  // Drop a URL (or a .url/.txt file containing one) anywhere on the app to
  // open the Add Download modal pre-filled. Prevents the browser default
  // "open file" behaviour.
  document.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    const dt = e.dataTransfer;
    // 1) Plain-text URL dropped directly
    const text = (dt.getData('text/uri-list') || dt.getData('text/plain') || '').trim();
    if (text && /^https?:\/\//i.test(text)) {
      document.getElementById('input-url').value = text.split('\n')[0].trim();
      showAddModal();
      return;
    }
    // 2) A dropped file — try to read its first line as a URL
    const file = dt.files && dt.files[0];
    if (file && /\.(txt|url|desktop)$/i.test(file.name)) {
      try {
        const content = await file.text();
        const line = content.split(/\r?\n/).find(l => /^https?:\/\//i.test(l.trim()));
        if (line) {
          document.getElementById('input-url').value = line.trim();
          showAddModal();
          return;
        }
      } catch (err) { /* ignore unreadable files */ }
    }
    showNotification('Drop a URL (text) or a .txt/.url file containing one', 'warn');
  });
}

// ── Add Download Modal ────────────────────────────────────────────────────────

function showAddModal() { openOverlay('modal-overlay'); document.getElementById('input-url').focus(); }
function hideAddModal() {
  closeOverlay('modal-overlay');
  document.getElementById('input-url').value = '';
  document.getElementById('input-filename').value = '';
  document.getElementById('input-savepath').value = '';
  document.getElementById('input-category').value = 'auto';
  setUrlError(null);
}

/**
 * Field-level validation for the URL input (APP-012 / AUD-014). The old
 * submit returned silently on an empty field and passed arbitrary text to the
 * manager otherwise; the error is now visible, announced, and cleared on edit.
 */
function setUrlError(message) {
  const group = document.getElementById('group-url');
  const input = document.getElementById('input-url');
  const err = document.getElementById('input-url-error');
  if (!group || !input || !err) return;
  if (message) {
    group.classList.add('has-error', 'field-reject');
    input.setAttribute('aria-invalid', 'true');
    err.textContent = message;
    err.classList.add('visible');
    try { input.focus(); } catch (e) {}
  } else {
    group.classList.remove('has-error', 'field-reject');
    input.removeAttribute('aria-invalid');
    err.textContent = '';
    err.classList.remove('visible');
  }
}

async function startNewDownload() {
  const raw = document.getElementById('input-url').value.trim();
  if (!raw) {
    setUrlError('Enter a download URL first.');
    return;
  }
  const lines = raw.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
  const badLine = lines.find((s) => !/^(https?:\/\/|magnet:\?)/i.test(s));
  if (badLine) {
    const shown = badLine.length > 64 ? badLine.slice(0, 61) + '…' : badLine;
    setUrlError(lines.length > 1
      ? `Line “${shown}” is not a link. Use http(s):// or magnet:? addresses, one per line.`
      : 'That doesn’t look like a link. Use an http(s):// or magnet:? address.');
    return;
  }
  setUrlError(null);

  const filename = document.getElementById('input-filename').value.trim() || undefined;
  const savePath = document.getElementById('input-savepath').value.trim() || undefined;
  const segments = parseInt(document.getElementById('input-segments').value) || 8;
  const category = document.getElementById('input-category').value;

  // Multi-line paste (including magnets) is a real batch now: every line
  // goes through importDownloads with the dialog's shared settings instead
  // of HTTP lines being kept and magnet lines silently discarded.
  if (lines.length > 1) {
    const common = { savePath, segments };
    if (category && category !== 'auto') common.category = category;
    const items = lines.map((url) => ({ url, ...common }));
    try {
      const res = await window.aidm.batchUrls(items);
      const skipped = res.skipped || 0;
      showNotification(`Queued ${res.added} link(s)${skipped ? `, skipped ${skipped} (duplicate or unsupported)` : ''}`, skipped ? 'info' : 'success');
      if (res.errors && res.errors.length) showNotification(res.errors[0], 'error');
      hideAddModal();
    } catch (e) {
      showNotification(`Batch add failed: ${(e && e.message) || e}`, 'error');
    }
    return;
  }

  const url = lines[0];
  // Pass explicit category so the manager can override auto-detect when the
  // user picked one (it only affects save-path routing, not detection).
  const opts = { url, filename, savePath, segments };
  if (category && category !== 'auto') opts.category = category;

  let result;
  try {
    result = await window.aidm.addDownload(opts);
  } catch (error) {
    showNotification(`Download failed: ${error.message || error}`, 'error');
    return;
  }
  // A page URL whose resolver failed (embed changed, page unreachable…)
  // reports back instead of saving the page HTML as a file: keep the dialog
  // open and show the reason so the user can retry or pick another quality.
  if (result && result.resolveFailed) {
    showNotification(`Could not resolve video: ${result.error || 'unknown error'}`, 'error');
    return;
  }
  hideAddModal();
}

async function exportDownloadsJson() {
  try {
    const rows = await window.aidm.exportDownloads();
    const blob = new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `aidm-downloads-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    showNotification(`Exported ${rows.length} download(s)`, 'success');
  } catch (e) {
    showNotification(`Export failed: ${(e && e.message) || e}`, 'error');
  }
}

async function importDownloadsJson() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,.txt,application/json,text/plain';
  input.onchange = async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      let items = JSON.parse(text);
      if (!Array.isArray(items)) {
        // Plain URL list file
        items = text.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
      }
      const res = await window.aidm.importDownloads(items);
      showNotification(`Imported ${res.added} · skipped ${res.skipped}`, res.errors && res.errors.length ? 'warn' : 'success');
    } catch (e) {
      showNotification(`Import failed: ${(e && e.message) || e}`, 'error');
    }
  };
  input.click();
}

// ── Quality Picker Modal ──────────────────────────────────────────────────────

let qualityVideos = [];
let qualitySelectedIdx = -1;
let qualityContext = null; // { pageUrl, pageTitle, cookies } from video-detected
// Once we show the picker for a given pageUrl, do NOT re-open for that same
// pageUrl — even after the user already picked and the picker was hidden.
// A delayed video-detected emit (googlevideo reroute + auto-resolve race,
// plus any re-fetch on tab focus) used to flip the overlay back open behind
// the location dialog, which read as the "quality picker re-appears even
// though I just picked" complaint. A genuinely NEW video (different
// pageUrl) clears this and re-renders normally.
let qualityShownForPageUrl = null;

function showQualityPicker(data) {
  const incomingPageUrl = data.pageUrl || data.url || '';
  // Same-video dedupe, post-pick too: once shown for this pageUrl, every
  // further event is a duplicate — rebuilding would either snap the
  // mid-pick selection back to the first row, or re-open the popup behind
  // the location dialog after the user already kicked the download off.
  if (qualityShownForPageUrl === incomingPageUrl) return;
  // Fast path for the brief window between showQualityPicker and the next
  // render tick: if the overlay is visibly open for the same video, do not
  // rebuild the list (the original "duplicate emit during picking" bug).
  const overlayVisible = document.getElementById('quality-overlay').style.display === 'flex';
  if (overlayVisible && qualityContext && qualityContext.pageUrl === incomingPageUrl) return;
  qualityShownForPageUrl = incomingPageUrl;
  qualityVideos = (Array.isArray(data.videos) ? data.videos : [])
    .filter(video => video && typeof video === 'object')
    .map(video => ({
      ...video,
      quality: video.quality == null ? null : String(video.quality),
      format: video.format == null ? null : String(video.format),
    }));
  qualitySelectedIdx = -1;
  qualityContext = {
    pageUrl: incomingPageUrl,
    pageTitle: data.pageTitle || '',
    cookies: data.cookies || null,
  };

  if (qualityVideos.length === 0) {
    qualityContext = null;
    qualityShownForPageUrl = null;
    return;
  }

  document.getElementById('quality-page-title').textContent = data.pageTitle || 'Video detected';
  document.getElementById('quality-page-url').textContent = data.pageUrl || '';

  // A blocked metadata probe (bot check / rate limit) yields ONE retryable
  // "Best" row instead of a real quality list. Say so — otherwise the picker
  // just looks broken ("where are my 1080p options?").
  const noteEl = document.getElementById('quality-page-note');
  if (noteEl) {
    const note = String(data.probeError || '').trim();
    if (note) {
      noteEl.textContent = 'Could not read the full quality list: ' + note + ' You can still try “Best available”.';
      noteEl.hidden = false;
    } else {
      noteEl.textContent = '';
      noteEl.hidden = true;
    }
  }

  const list = document.getElementById('quality-list');
  list.innerHTML = '';
  // Keyboard-operable radio group (APP-006): options are reachable by Tab,
  // selected with Enter/Space, and moved with the arrow keys.
  list.setAttribute('role', 'radiogroup');
  list.setAttribute('aria-label', 'Available qualities');
  const selectOption = (target) => {
    list.querySelectorAll('.quality-option').forEach(o => {
      o.classList.remove('selected');
      o.setAttribute('aria-checked', 'false');
      o.tabIndex = -1;
    });
    target.classList.add('selected');
    target.setAttribute('aria-checked', 'true');
    target.tabIndex = 0;
    qualitySelectedIdx = Number(target.dataset.idx);
    document.getElementById('btn-download-quality').disabled = false;
  };

  // Sort by REAL height when the resolver measured the variant, otherwise by
  // quality tier (highest first). A lying "2160p" label can no longer outrank
  // a variant that is actually taller.
  qualityVideos.sort((a, b) => {
    // Prefer progressive / audio-bearing rows first (Facebook DASH video-only
    // downloads are silent; playable_url progressive usually has sound).
    const aSound = (a.audioUrl || a.progressive) ? 1 : 0;
    const bSound = (b.audioUrl || b.progressive) ? 1 : 0;
    if (aSound !== bSound) return bSound - aSound;
    return qualityVideoCompare(a, b, QUALITY_TIER_ORDER);
  });

  // Token-normalized dedup: one file, one row — rotated CDN signatures and
  // repeated segment-style URLs previously stacked as false "qualities".
  const _seenQ = new Set();
  qualityVideos = qualityVideos.filter(v => {
    if (!v || !v.url) return false;
    if (/\.m4s($|\?|#|;)/i.test(v.url)) return false;
    if (/\.ts($|\?|#|;)/i.test(v.url) && /seg|chunk|frag|part|range|hls|dash|playlist|media|sq_|index|seq/i.test(v.url)) return false;
    if (/seg-?\d+|chunklist|fragment|frag-?\d+|\/range\//i.test(v.url)) return false;
    let n = null;
    try {
      const x = new URL(String(v.url));
      x.hash = '';
      n = x.toString();
    } catch (e) { n = v.url; }
    if (_seenQ.has(n)) return false;
    _seenQ.add(n);
    return true;
  });

  // Facebook quality picker: playing / page video only. Watch pages embed
  // every related video's progressive URLs — listing them all downloads the
  // wrong clip. Scope to the page's own video id or one path family.
  try {
    const FB_HOST = /fbcdn\.net|scontent\.|facebook\.com|fb\.com|instagram\.com|cdninstagram\.com/i;
    const pageUrl = qualityContext?.pageUrl || data.pageUrl || data.url || '';
    const isFb = FB_HOST.test(pageUrl) || qualityVideos.some(v => v && FB_HOST.test(String(v.url || '')));
    if (isFb && qualityVideos.length) {
      const pageId = (() => {
        try {
          const u = new URL(pageUrl);
          const host = u.hostname.toLowerCase();
          if (/facebook\.com$/i.test(host) && /^\/watch\/?$/i.test(u.pathname)) {
            return u.searchParams.get('v') || null;
          }
          if (/facebook\.com$/i.test(host)) {
            const m = /\/videos\/(?:[^/]+\/)?(\d{5,25})\//.exec(u.pathname) ||
                      /\/reel\/([A-Za-z0-9_-]{3,64})\//.exec(u.pathname) ||
                      /\/share\/v\/([A-Za-z0-9_-]{3,64})\//.exec(u.pathname) ||
                      /\/(?:video|story)\.php/.test(u.pathname) && (u.searchParams.get('v') || u.searchParams.get('video_id'));
            return m ? (m[1] || m) : null;
          }
          if (/instagram\.com$/i.test(host)) {
            const m = /\/(?:reel|p|tv)\/([A-Za-z0-9_-]{3,64})\//.exec(u.pathname);
            return m ? m[1] : null;
          }
        } catch (e) {}
        return null;
      })();
      const pathOf = (u) => {
        try {
          const x = new URL(String(u));
          if (!FB_HOST.test(x.hostname)) return null;
          return x.hostname.replace(/^(www\.|m\.|web\.)/, '') + x.pathname;
        } catch (e) { return null; }
      };
      const idOf = (u) => {
        try {
          const x = new URL(String(u));
          const efg = x.searchParams.get('efg');
          if (efg) {
            let s = String(efg).replace(/-/g, '+').replace(/_/g, '/');
            while (s.length % 4) s += '=';
            try {
              const obj = JSON.parse(atob(s));
              if (obj && obj.video_id != null) return String(obj.video_id);
            } catch (e) {}
          }
          const m = /\/(\d{6,25})[_/.]/.exec(x.pathname || '');
          return m ? m[1] : null;
        } catch (e) { return null; }
      };
      const playing = qualityVideos.filter(v => v && v.playing);
      let scoped = qualityVideos;
      if (playing.length) {
        const keys = new Set();
        playing.forEach(v => { const p = pathOf(v.url); if (p) keys.add(p); const i = idOf(v.url); if (i) keys.add('vid:' + i); });
        scoped = qualityVideos.filter(v => {
          const p = pathOf(v.url); const i = idOf(v.url);
          return (p && keys.has(p)) || (i && keys.has('vid:' + i)) || !!v.playing || !p;
        });
      } else if (pageId) {
        scoped = qualityVideos.filter(v => {
          const i = idOf(v.url);
          if (i) return String(i) === String(pageId);
          const p = pathOf(v.url) || '';
          if (p.includes('/' + pageId + '_') || p.includes('/' + pageId + '/')) return true;
          return false;
        });
        if (!scoped.length) scoped = qualityVideos;
      } else {
        const fams = new Map();
        qualityVideos.forEach(v => { const p = pathOf(v.url); if (!p) return; fams.set(p, (fams.get(p) || 0) + 1); });
        if (fams.size > 1) {
          const best = [...fams.entries()].sort((a, b) => b[1] - a[1])[0][0];
          scoped = qualityVideos.filter(v => { const p = pathOf(v.url); return !p || p === best; });
        }
      }
      if (scoped.length) qualityVideos = scoped;
    }
  } catch (e) {}

  qualityVideos.forEach((video, i) => {
    const opt = document.createElement('div');
    opt.className = 'quality-option';
    opt.dataset.idx = i;
    opt.setAttribute('role', 'radio');
    opt.setAttribute('aria-checked', 'false');
    opt.tabIndex = -1;

    const sizeText = video.size ? formatBytes(video.size) : '';
    const formatText = video.format ? escapeHtml(String(video.format).toUpperCase()) : '';
    // Proven geometry (width/height) reads solid; anything the site merely
    // claims is dimmed and tagged, and a label-only variant shows just "720p"
    // instead of a fabricated "1280x720".
    const resInfo = pickerResolutionInfo(video);
    // Real filename next to resolution/size — without it every quality row
    // looks identical and users download the wrong video. Hostname-derived
    // ("mydaddy.cc [1080p].mp4") and rendition-only ("1080.mp4") names are
    // rejected; per-video titles win over the page title. (Pure logic mirrors
    // aidm/src/titles.js — keep in sync.)
    const _looksHost = (s) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(String(s || '').trim());
    const _isRealTitle = (t) => {
      const s = String(t == null ? '' : t).trim().replace(/\s+/g, ' ');
      if (!s || s.length < 2 || _looksHost(s)) return false;
      if (/^(video|watch|play|player|home|index|untitled|download|downloads|media|clip|embed|empty|blank|no\s*title)$/i.test(s)) return false;
      // A bare domain with an affix ("mydaddy.cc - Home") is still not a title.
      const core = s
        .replace(/\s*[-|–—:|]\s*[\w.-]+\.(cc|com|net|org|io|tv|xxx|porn|sex|video)\s*$/i, '')
        .replace(/^[\w.-]+\.(cc|com|net|org|io|tv|xxx|porn|sex|video)\s*[-|–—:|]\s*/i, '')
        .trim();
      if (!core || _looksHost(core)) return false;
      if (/^(video|watch|play|player|home|index|untitled|download|downloads|media|clip|embed|empty|blank|no\s*title)$/i.test(core)) return false;
      return true;
    };
    const _isGeneric = (name, url) => {
      const s = String(name || '').trim();
      if (!s) return true;
      let host = '';
      try { host = new URL(String(url || '')).hostname.toLowerCase().replace(/\.$/, ''); } catch (e) {}
      const stem = s.replace(/\.[A-Za-z0-9]{1,8}$/, '').replace(/\s*\[[^\]]*\]\s*$/, '').trim();
      if (!stem) return true;
      const low = stem.toLowerCase();
      if (host && (low === host || low === host.replace(/^www\./, ''))) return true;
      if (_looksHost(stem) || /^\d{3,4}p?$/i.test(stem) || /^download_\d+$/.test(stem)) return true;
      if (/^(videoplayback|watch|video|play|index|download|media|get_file|dwnl|file|stream|content|player|embed)$/i.test(stem)) return true;
      if (stem.length >= 12 && /^[0-9a-f]+$/i.test(stem)) return true;
      return false;
    };
    const _realTitle = (() => {
      const cand = (video.title && _isRealTitle(video.title)) ? video.title
        : ((qualityContext?.pageTitle && _isRealTitle(qualityContext.pageTitle)) ? qualityContext.pageTitle
        : ((data.pageTitle && _isRealTitle(data.pageTitle)) ? data.pageTitle : null));
      return cand ? String(cand).trim().replace(/\s+/g, ' ').slice(0, 80) : null;
    })();
    const fileName = (!_isGeneric(video.filename, video.url) && video.filename) ||
      (() => {
        try {
          const base = decodeURIComponent(new URL(video.url).pathname.split('/').filter(Boolean).pop() || '');
          if (base && /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]{0,7}$/i.test(base) && !_isGeneric(base, video.url)) return base;
        } catch (e) {}
        return null;
      })() ||
      `${_realTitle || 'video'} [${video.quality || 'auto'}].${(video.format || 'mp4').toLowerCase()}`;

    // Ranked card: #1 is best (proven geometry ranks above claimed labels).
    const rank = i + 1;
    opt.innerHTML = `
      <div class="quality-icon">#${rank}</div>
      <div class="quality-info">
        <div class="quality-label">${escapeHtml(String(video.quality || 'Unknown').toUpperCase())}</div>
        <div class="quality-filename" title="${escapeAttr(video.url)}">${escapeHtml(fileName)}</div>
        <div class="quality-resolution ${resInfo.proven ? 'proven' : 'guessed'}" title="${escapeAttr(resInfo.proven ? 'Measured from the file' : 'Claimed by the site — not measured')}">${escapeHtml(resInfo.text)}${resInfo.proven ? ' · proven' : ' <span class="quality-res-flag">unverified · site-claimed</span>'}</div>
        <div class="quality-meta">
          ${sizeText ? `<span class="quality-size">${sizeText}</span>` : ''}
          ${formatText ? `<span class="quality-format">${formatText}</span>` : ''}
        </div>
      </div>
      <div class="quality-radio"></div>
    `;

    opt.addEventListener('click', () => selectOption(opt));
    opt.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault();
        selectOption(opt);
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const opts = [...list.querySelectorAll('.quality-option')];
        const pos = opts.indexOf(opt);
        const next = opts[pos + (e.key === 'ArrowDown' ? 1 : -1)];
        if (next) { selectOption(next); next.focus(); }
      }
    });

    list.appendChild(opt);
  });

  // Auto-select highest quality
  if (qualityVideos.length > 0) {
    list.querySelector('.quality-option')?.click();
  }

  openOverlay('quality-overlay');
}

function hideQualityPicker() {
  closeOverlay('quality-overlay');
  qualityVideos = [];
  qualitySelectedIdx = -1;
  // Drop the transient session as soon as the picker closes; it is needed only
  // to resolve/start this one choice and must not linger in renderer memory.
  qualityContext = null;
  // A cancelled/closed picker must not permanently suppress the same pageUrl —
  // the sticky dedupe guard only matters while one pick session is alive.
  qualityShownForPageUrl = null;
}

async function downloadSelectedQuality() {
  if (qualitySelectedIdx < 0 || qualitySelectedIdx >= qualityVideos.length) return;
  const video = qualityVideos[qualitySelectedIdx];

  // KVS /get_file/ and many CDNs reject requests without a matching Referer
  // and session cookies. The extension attached both to the video-detected
  // payload — replay them here so the quality-picker path works like the
  // capsule "Download" button.
  const headers = {};
  const pageUrl = qualityContext?.pageUrl || video.pageUrl || '';
  if (pageUrl) headers.Referer = pageUrl;
  // Facebook CDN rate-limits browser UAs — pin the same UA yt-dlp uses.
  const isFbCdn = /fbcdn\.net|scontent\.|cdninstagram\.com|facebook\.com|fb\.watch|instagram\.com/i
    .test(String(video.url || '') + String(pageUrl || ''));
  headers['User-Agent'] = isFbCdn
    ? 'facebookexternalhit/1.1'
    : navigator.userAgent;

  let result;
  try {
    result = await window.aidm.addDownload({
      url: video.url,
      // Twitter's own filenames are opaque hashes; the resolver suggests a
      // readable one (twitter_<author>_<id>_<720p>.mp4) when it has one.
      filename: video.filename || undefined,
      quality: {
        label: video.quality?.toUpperCase() || 'Unknown',
        resolution: video.resolution,
        size: video.size,
        format: video.format,
      },
      meta: { ...video, pageUrl, pageTitle: qualityContext?.pageTitle || '' },
      headers,
      cookies: qualityContext?.cookies || null,
      // Facebook split-AV: paired audio-only track for post-download mux.
      audioUrl: video.audioUrl || video.meta?.audioUrl || undefined,
    });
  } catch (e) {
    // The IPC itself threw — nothing was queued. Say so instead of claiming
    // success; the picker stays open so another quality can be tried.
    showNotification(`Download failed: ${(e && e.message) || 'unknown error'}`, 'error');
    return;
  }

  // The manager reports failure in-band. Honour it: an unconditional
  // "Video download started" toast on a resolveFailed response is exactly the
  // "it says started but nothing downloads" complaint — the user waits forever
  // for a row that was never created.
  if (result && result.resolveFailed) {
    let msg = result.error || 'Could not resolve this video';
    if (result.requiresCredentials) msg = 'Add this hoster’s account in Settings › File hosts — ' + msg;
    else if (result.waitSeconds) msg += ` (hoster asks you to wait ${result.waitSeconds}s)`;
    showNotification(msg, 'error');
    return;                       // keep the picker open so another quality can be tried
  }
  if (result && result.success === false) {
    showNotification(result.error || 'Download could not be started', 'error');
    return;
  }

  hideQualityPicker();
  if (result && result.duplicate) {
    // Not a new row — the same URL+quality is already listed. Saying "started"
    // here is what makes the list look like it silently ignored the click.
    showNotification('Already in the download list', 'warn');
  } else {
    showNotification('Video download started');
  }
}

// ── Download-location dialog (Ask Every Time) ─────────────────────────────────
//
// The prompt is a dedicated, topmost window owned by the main process (see
// main.js → showLocationDialog). It is NOT an in-page overlay any more, so it
// can be raised above other applications while AiDM itself stays a normal
// window. The renderer only asks the main process to open it.

function showApprovalModal(dl) {
  if (!dl || !dl.id) return;
  try { window.aidm.requestLocation(dl.id); } catch (e) { /* no-op */ }
}

// ── Settings Modal ────────────────────────────────────────────────────────────

/** One read-only Trust row. All values are textContent — never markup. */
function trustRow(name, value) {
  const row = document.createElement('div');
  row.className = 'trust-row';
  row.setAttribute('role', 'listitem');
  const label = document.createElement('span');
  label.className = 'trust-name';
  label.textContent = String(name);
  const val = document.createElement('span');
  val.className = 'trust-value';
  val.textContent = String(value);
  row.appendChild(label);
  row.appendChild(val);
  return row;
}

/**
 * Settings › Trust. Reads one snapshot from the main process: local API gate
 * counters, paired/blocked extensions, MCP bridge state and the audit tail.
 * A failure is shown in place — trust UI must never silently look healthy.
 */
async function refreshTrustOverview() {
  const apiStatus = document.getElementById('trust-api-status');
  if (!apiStatus || !window.aidm || typeof window.aidm.getTrustStatus !== 'function') return;
  apiStatus.textContent = 'Checking…';
  try {
    const snap = await window.aidm.getTrustStatus();
    const api = snap.api || null;
    const counters = document.getElementById('trust-api-counters');
    const limiters = document.getElementById('trust-limiters');
    const mcpStatus = document.getElementById('trust-mcp-status');
    const audit = document.getElementById('trust-audit');
    const denied = document.getElementById('trust-denied');
    const remoteStatus = document.getElementById('trust-remote-status');

    apiStatus.textContent = api && api.running
      ? `Listening on 127.0.0.1:${api.port}. State changes require a paired extension or a native caller.`
      : 'Local API is not listening — the browser extension cannot reach AiDM.';

    if (counters) {
      counters.textContent = '';
      const a = api ? api.activity : { requests: 0, rejectedHost: 0, rejectedOrigin: 0, rejectedExtension: 0 };
      const paired = api && Array.isArray(api.pairedOrigins) ? api.pairedOrigins.length : 0;
      [['Requests', a.requests], ['Bad Host', a.rejectedHost], ['Bad Origin', a.rejectedOrigin],
        ['Unpaired ext', a.rejectedExtension], ['Paired', paired]].forEach(([label, value]) => {
        const box = document.createElement('div');
        box.className = 'trust-metric';
        const l = document.createElement('span');
        l.className = 'trust-metric-label';
        l.textContent = label;
        const v = document.createElement('span');
        v.className = 'trust-metric-value';
        v.textContent = String(value);
        box.appendChild(l);
        box.appendChild(v);
        counters.appendChild(box);
      });
    }

    if (limiters) {
      limiters.textContent = '';
      const rows = (api && Array.isArray(api.limiters) ? api.limiters : [])
        .filter((l) => l.inWindow || l.allowed || l.rejected);
      if (!rows.length) {
        const empty = document.createElement('div');
        empty.className = 'trust-empty';
        empty.textContent = 'No rate-limit activity this session.';
        limiters.appendChild(empty);
      } else {
        rows.forEach((l) => limiters.appendChild(trustRow(
          l.endpoint,
          `${l.inWindow}/${l.max} now · ${l.rejected} blocked`,
        )));
      }
    }

    if (mcpStatus) {
      const mcp = snap.mcp || {};
      mcpStatus.textContent = mcp.running
        ? `AI bridge listening at ${mcp.level} access. Connection file: ${mcp.file}`
        : mcp.enabled ? 'AI bridge is enabled but not listening yet.' : 'AI bridge is off — nothing can drive AiDM through MCP.';
    }

    if (audit) {
      audit.textContent = '';
      const entries = Array.isArray(snap.audit) ? snap.audit : [];
      if (!entries.length) {
        const empty = document.createElement('div');
        empty.className = 'trust-empty';
        empty.textContent = 'No AI-assistant calls recorded yet.';
        audit.appendChild(empty);
      } else {
        entries.forEach((e) => {
          const ts = e.ts && !Number.isNaN(new Date(e.ts).getTime())
            ? new Date(e.ts).toLocaleTimeString() : 'time unknown';
          audit.appendChild(trustRow(`${e.outcome || 'event'} · ${e.tool || 'tool'}`, ts));
        });
      }
    }

    if (remoteStatus) {
      const r = snap.remote || {};
      remoteStatus.textContent = r.enabled === false
        ? 'Remote pairing is unavailable.'
        : `${r.activeTokens || 0} active token(s) · ${r.pendingCodes || 0} awaiting approval · scope: ${r.scope || 'queue'}`;
    }

    if (denied) {
      const list = Array.isArray(snap.deniedThisSession) ? snap.deniedThisSession : [];
      denied.textContent = list.length
        ? `Blocked this session: ${list.join(', ')}`
        : 'Blocked this session: none.';
    }
  } catch (e) {
    apiStatus.textContent = `Trust status unavailable: ${(e && e.message) || e}`;
  }
}

// ── Transfer Health ────────────────────────────────────────────────────────
// An honest read-only view of engine metrics that ALREADY exist. No new
// network calls, no hashing, no claims a download manager cannot keep.

let healthTargetId = null;

function fmtMs(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  return v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`;
}

function showHealthModal(id) {
  const dl = downloads.find((d) => d.id === id);
  healthTargetId = id;
  document.getElementById('health-file-name').textContent = dl ? dl.filename : id;
  document.getElementById('health-verdict').textContent = 'Reading engine diagnostics…';
  openOverlay('health-overlay');
  refreshHealth();
}

function hideHealthModal() {
  closeOverlay('health-overlay');
  healthTargetId = null;
}

async function refreshHealth() {
  const id = healthTargetId;
  if (!id || !window.aidm || typeof window.aidm.getTransferHealth !== 'function') return;
  const verdict = document.getElementById('health-verdict');
  try {
    const h = await window.aidm.getTransferHealth(id);
    if (id !== healthTargetId) return; // the dialog was closed while awaiting
    if (!h) {
      verdict.textContent = 'No diagnostics are available for this row.';
      return;
    }
    const p = h.progress || {};
    const t = h.telemetry || {};
    const dl = downloads.find((d) => d.id === id);

    const speed = Number(p.smoothedSpeed || p.speed || (dl && dl.speed) || 0);
    verdict.textContent = h.live
      ? `Live engine task · ${formatSpeed(speed)} · ${p.connections || 0}/${p.targetConnections || 0} connections`
      : `No live engine task attached (${h.savedState || h.state || 'inactive'}). Showing only saved-state diagnostics.`;

    const metrics = document.getElementById('health-metrics');
    metrics.textContent = '';
    const put = (label, value) => {
      const box = document.createElement('div');
      box.className = 'trust-metric';
      const l = document.createElement('span');
      l.className = 'trust-metric-label';
      l.textContent = label;
      const v = document.createElement('span');
      v.className = 'trust-metric-value';
      v.textContent = String(value);
      box.appendChild(l);
      box.appendChild(v);
      metrics.appendChild(box);
    };
    put('Speed', formatSpeed(speed));
    put('ETA', p.etaSeconds != null ? formatEta(p.etaSeconds) : '—');
    put('Connections', `${p.connections || 0}/${p.targetConnections || 0}`);
    put('Retries', t.retries || 0);
    put('Repairs', t.pieceRepairs || 0);
    put('Engine', h.live ? 'Segmented' : (dl && dl.isTorrent ? 'WebTorrent' : 'External'));

    const reasons = document.getElementById('health-reasons');
    reasons.textContent = '';
    const reason = (text) => reasons.appendChild(trustRow('·', text));
    if (!h.live) reason('No segmented-engine task is attached. Queued, torrent, yt-dlp and completed rows are tracked by their own engines.');
    if (h.remote && (h.remote.rangesBlocked || !h.remote.acceptRanges)) {
      reason('The server blocks byte ranges, so parallel segments cannot speed this transfer up.');
    } else if (p.resumable === false && h.live) {
      reason('This transfer is not resumable — the engine is using a single connection.');
    }
    if (p.connections != null && p.targetConnections != null && p.connections < p.targetConnections) {
      reason(`Only ${p.connections} of ${p.targetConnections} target connections are active — the per-host or global connection budget may be limiting this host.`);
    }
    if (dl && Number(dl.speedLimit) > 0) reason(`A per-download cap of ${formatSpeed(Number(dl.speedLimit))} is active.`);
    if (h.engine && h.engine.globalSpeedLimit > 0) reason(`A global cap of ${formatSpeed(h.engine.globalSpeedLimit)} is active.`);
    if (t.retries || t.backoffs) reason(`${t.retries || 0} retries and ${t.backoffs || 0} backoffs were needed — the connection has been unstable.`);
    if (t.slowDrops || t.rampCollapses || t.rampShrinks) {
      reason(`Adaptive tuning shrank the connection count ${(t.rampCollapses || 0) + (t.rampShrinks || 0)} time(s) after slowdowns.`);
    }
    const mirrors = t.mirrors || [];
    const banned = mirrors.filter((m) => m.banned).length;
    const failures = mirrors.reduce((sum, m) => sum + (Number(m.failures) || 0), 0);
    if (banned || failures) reason(`${banned} mirror(s) banned, ${failures} failure(s) recorded during failover.`);
    if (h.serverProfile) {
      const sp = h.serverProfile;
      const ema = Number(sp.speedEma) || 0;
      reason(`Learned server profile: ${formatSpeed(ema)} EMA from ${sp.samples || 0} sample(s), ${sp.failures || 0} failure(s), score ${Math.round(sp.score || 0)}.`);
      if (Number(sp.quarantineUntil) > Date.now()) reason('This origin is temporarily quarantined after repeated failures.');
    }
    if (h.checksum) reason(`Checksum verification (${h.checksum.mode}${h.checksum.pieces ? `, ${h.checksum.pieces} pieces` : ''}) runs after completion — it is not consuming bandwidth now.`);
    reason('AiDM cannot beat server-side throttling: throughput is bounded by the origin, your link and disk.');

    const segs = document.getElementById('health-segments');
    segs.textContent = '';
    const list = p.segments || [];
    if (list.length) {
      const done = list.filter((s) => s.state === 'done' || s.status === 'done').length;
      const active = list.filter((s) => s.state === 'active').length;
      segs.appendChild(trustRow('Summary', `${done} done · ${active} active · ${list.length - done - active} pending`));
      list.filter((s) => s.state === 'active').slice(0, 8).forEach((s) => {
        const total = Math.max(0, (Number(s.end) || 0) - (Number(s.start) || 0) + 1);
        segs.appendChild(trustRow(`Segment ${s.id}`, `${formatBytes(s.downloaded || 0)} / ${formatBytes(total)}`));
      });
    } else {
      segs.appendChild(trustRow('Segments', 'No segmented-engine detail available'));
    }
    mirrors.slice(0, 8).forEach((m) => segs.appendChild(trustRow(
      m.host,
      `${m.banned ? 'banned' : m.active ? 'active' : 'idle'}${m.failures ? ` · ${m.failures} failures` : ''}`,
    )));

    const timeline = document.getElementById('health-timeline');
    timeline.textContent = '';
    const w = t.writer || {};
    [['First byte', fmtMs(t.timeToFirstByteMs)],
      ['95% reached', fmtMs(t.tail5Ms)],
      ['99% reached', fmtMs(t.tail1Ms)],
      ['Elapsed', fmtMs(t.elapsedMs)],
      ['Connection launches', t.connectionLaunches || 0],
      ['Peak connections', t.peakConnections || 0],
      ['Restarts', t.restarts || 0],
      ['Bytes written', w.bytesWritten ? formatBytes(w.bytesWritten) : '—'],
      ['Disk sync time', w.syncTotalMs ? fmtMs(w.syncTotalMs) : '—'],
      ['Bad pieces', t.badPieceCount || 0]].forEach(([label, value]) => timeline.appendChild(trustRow(label, value)));
  } catch (e) {
    verdict.textContent = `Health unavailable: ${(e && e.message) || e}`;
  }
}

/**
 * Trusted extensions (AUD-012): the exact origins the user allowed to drive
 * the local API. Rendering is textContent-only — an origin is data, never
 * markup — and removal applies immediately (a cancelled settings dialog must
 * not leave a revoked extension still trusted).
 */
function renderTrustedExtensions() {
  const host = document.getElementById('trusted-extensions');
  if (!host) return;
  host.textContent = '';
  const list = Array.isArray(settings.trustedExtensionOrigins) ? settings.trustedExtensionOrigins : [];
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'trusted-extension-empty';
    empty.textContent = 'No extensions are trusted yet. The AiDM extension asks the first time it connects.';
    host.appendChild(empty);
    return;
  }
  list.forEach((origin) => {
    const row = document.createElement('div');
    row.className = 'trusted-extension-row';
    row.setAttribute('role', 'listitem');
    const label = document.createElement('span');
    label.className = 'trusted-extension-origin';
    label.textContent = origin;
    label.title = origin;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tool-btn small danger-ghost';
    btn.textContent = 'Remove';
    btn.setAttribute('aria-label', 'Remove trust for ' + origin);
    btn.addEventListener('click', async () => {
      const next = list.filter((entry) => entry !== origin);
      try {
        const saved = await window.aidm.saveSettings({ trustedExtensionOrigins: next });
        if (saved && typeof saved === 'object') settings = saved;
        else settings.trustedExtensionOrigins = next;
        renderTrustedExtensions();
        refreshTrustOverview();
        showNotification('Extension access revoked', 'success');
      } catch (e) {
        showNotification(`Could not update trusted extensions: ${(e && e.message) || e}`, 'error');
      }
    });
    row.appendChild(label);
    row.appendChild(btn);
    host.appendChild(row);
  });
}

async function showSettingsModal() {
  settings = await window.aidm.getSettings();
  renderTrustedExtensions();
  refreshTrustOverview();
  document.getElementById('setting-concurrent').value = settings.maxConcurrentDownloads;
  document.getElementById('setting-segments').value = settings.defaultSegments;
  document.getElementById('setting-proxy-url').value = settings.proxyUrl || '';
  document.getElementById('setting-proxy-hint').textContent = settings.hasProxyCredentials
    ? 'Saved credentials are hidden. Leave the address unchanged to keep them; clear it to use a direct connection.'
    : 'Empty uses a direct connection. Enter a new URL to replace the saved proxy.';
  document.getElementById('setting-engine-max-connections').value = settings.engineMaxConnections || 8;
  document.getElementById('setting-engine-min-split-kb').value = settings.engineMinSplitKB || 1024;
  document.getElementById('setting-preallocation').value = settings.preallocation === 'full' ? 'full' : 'sparse';
  document.getElementById('setting-per-host-connections').value =
    Number.isFinite(settings.perHostMaxConnections) ? settings.perHostMaxConnections : 16;
  document.getElementById('setting-global-connection-budget').value =
    Number.isFinite(settings.globalConnectionBudget) ? settings.globalConnectionBudget : 24;
  // "Combine networks" (Plexo multi-NIC): opt-in; the hint shows whether this
  // machine actually has two or more eligible networks right now.
  document.getElementById('setting-combine-networks').checked = settings.combineNetworks === true;
  refreshCombineHint();
  document.getElementById('setting-savepath').value = settings.defaultSavePath;
  document.getElementById('setting-speed-limit').value = Math.round((settings.speedLimit || 0) / 1024);
  document.getElementById('setting-speed-rules').value = settings.speedRules || '';
  document.getElementById('setting-intercept-all').checked = settings.interceptAll !== false;
  document.getElementById('setting-intercept-types').value = (settings.interceptFileTypes || []).join(', ');
  document.getElementById('setting-excluded-sites').value = (settings.excludedSites || []).join(', ');
  document.getElementById('setting-force-key').value = settings.forceTakeoverKey || 'Shift';
  document.getElementById('setting-clipboard').checked = settings.clipboardMonitor;
  document.getElementById('setting-jev-assist').checked = settings.jevAssist !== false;
  document.getElementById('setting-browser').checked = settings.browserIntegration;
  document.getElementById('setting-notifications').checked = settings.notifications;
  document.getElementById('setting-ask-location').checked = settings.askLocationEveryTime || false;
  document.getElementById('setting-launch-startup').checked = settings.launchAtStartup !== false;
  document.getElementById('setting-minimize-tray').checked = settings.minimizeToTray !== false;
  document.getElementById('setting-autoresume').checked = settings.autoResume !== false;
  document.getElementById('setting-prevent-sleep').checked = settings.preventSleep !== false;
  document.getElementById('setting-autopurge-days').value = Math.max(0, parseInt(settings.autoPurgeDays, 10) || 0);
  document.getElementById('setting-adaptive-bandwidth').checked = settings.adaptiveBandwidth === true;
  // The status-bar clipboard dot must reflect the real toggle, not stay
  // statically "active" forever.
  const clipDot = document.getElementById('clipboard-dot');
  if (clipDot) clipDot.classList.toggle('active', !!settings.clipboardMonitor);
  document.getElementById('setting-post-download-cmd').value = settings.postDownloadCmd || '';
  document.getElementById('setting-auto-extract').checked = settings.autoExtract === true;
  document.getElementById('setting-auto-extract-delete').checked = settings.autoExtractDelete === true;
  // AI (TokenHarbor) — never display existing key back in full; show placeholder only
  document.getElementById('setting-ai-enabled').checked = settings.aiEnabled !== false;
  document.getElementById('setting-ai-baseurl').value = settings.aiBaseURL || 'https://tokenharbor.ai/v1';
  document.getElementById('setting-ai-key').value = '';
  document.getElementById('setting-ai-key').placeholder = settings.hasAiApiKey ? '•••••• (saved — leave empty to keep)' : 'thk_live_… or set TOKENHARBOR_API_KEY env var';
  document.getElementById('setting-ai-primary').value = settings.aiPrimaryModel || 'mimo-v2.5:free';
  document.getElementById('setting-ai-fallback').value = settings.aiFallbackModel || 'deepseek-v4-flash:free';
  document.getElementById('ai-status-hint').textContent = 'Key is stored locally only. Env var takes precedence when set.';
  // AI assistants (MCP) — the local bridge an assistant drives the app through.
  const mcpEnabled = document.getElementById('setting-mcp-enabled');
  if (mcpEnabled) mcpEnabled.checked = settings.mcpEnabled === true;
  const mcpLevel = document.getElementById('setting-mcp-level');
  if (mcpLevel) mcpLevel.value = settings.mcpAccessLevel || 'standard';
  refreshMcpStatus();

  // File hosts (v4.5.0) — never echo a saved password back; placeholder only.
  const rg = settings.fileHosts?.rapidgator || {};
  document.getElementById('setting-rg-user').value = rg.user || '';
  document.getElementById('setting-rg-pass').value = '';
  document.getElementById('setting-rg-pass').placeholder = rg.hasPassword ? '•••••• (saved — leave empty to keep)' : 'stored only in the local settings file';
  document.getElementById('setting-rg-cookie').value = '';
  document.getElementById('setting-rg-cookie').placeholder = rg.hasCookie ? '•••••• (saved — leave empty to keep)' : 'PHPSESSID=… ; user__=…';
  document.getElementById('rg-status-hint').textContent = (rg.user || rg.hasCookie)
    ? 'Saved — Rapidgator links will use this account.'
    : 'Leave both empty to use the free flow (wait required).';

  // YouTube signed-in access (v4.5.0) — opt-in browser cookie store.
  const ytBrowserSelect = document.getElementById('setting-yt-cookies-browser');
  if (ytBrowserSelect) ytBrowserSelect.value = String(settings.youtubeCookiesFromBrowser || '');
  // YouTube signed-in access (v5.3.1) — exported cookies.txt + engine status.
  const ytCookieFile = document.getElementById('setting-yt-cookies-file');
  if (ytCookieFile) ytCookieFile.value = String(settings.youtubeCookiesFile || '');
  // Advanced extractor args (v5.3.2). Empty = none.
  const ytExtractorArgs = document.getElementById('setting-yt-extractor-args');
  if (ytExtractorArgs) ytExtractorArgs.value = String(settings.youtubeExtractorArgs || '');
  refreshYtDlpStatus();
  // gallery-dl engine (v5.9.0) — version + opt-in browser cookies.
  const galleryBrowserSelect = document.getElementById('setting-gallery-cookies-browser');
  if (galleryBrowserSelect) galleryBrowserSelect.value = String(settings.galleryCookiesFromBrowser || '');
  refreshGalleryDlStatus();

  // Category paths
  const cats = ['video', 'audio', 'document', 'pdf', 'archive', 'software', 'image'];
  cats.forEach(cat => {
    const el = document.getElementById(`cat-path-${cat}`);
    if (el) el.value = settings.categoryPaths?.[cat] || '';
  });

  openOverlay('settings-overlay');
}

function hideSettingsModal() {
  closeOverlay('settings-overlay');
  for (const id of ['setting-ai-key', 'setting-rg-pass', 'setting-rg-cookie', 'setting-proxy-url']) {
    document.getElementById(id).value = '';
  }
}

/**
 * Show the yt-dlp build AiDM detected (Settings › YouTube › yt-dlp engine).
 * A stale build is the usual cause of YouTube bot-wall failures, so the
 * version is on screen next to the one-click updater.
 *
 * `ytdlpUpdateNote` carries the last update result across a status refresh —
 * without it the refresh in updateYtDlp's finally would overwrite the
 * "Installed …" message with the default blurb.
 */
let ytdlpUpdateInFlight = false;
let ytdlpUpdateNote = '';
async function refreshYtDlpStatus() {
  const input = document.getElementById('ytdlp-version');
  const hint = document.getElementById('ytdlp-update-hint');
  const jsInput = document.getElementById('yt-js-runtime');
  const jsHint = document.getElementById('yt-js-runtime-hint');
  if (!input || !window.aidm || !window.aidm.getYtDlpStatus) return;
  input.value = 'Checking…';
  if (jsInput) jsInput.value = 'Detecting…';
  try {
    const st = await window.aidm.getYtDlpStatus();
    if (st && st.found) {
      input.value = `${st.version}  (${st.source})`;
      if (hint && ytdlpUpdateNote) hint.textContent = ytdlpUpdateNote;
    } else {
      input.value = 'not installed';
      if (hint) hint.textContent = 'yt-dlp is not installed yet — YouTube links cannot be extracted. Click “Update yt-dlp” to install the official build into this user\'s folder (no admin rights needed).';
    }
    // The JS runtime is a SEPARATE requirement from yt-dlp itself: without one
    // YouTube extraction silently degrades, so report it next to the version.
    const js = st && st.jsRuntime;
    if (jsInput) {
      jsInput.value = js && js.found
        ? `${js.name} ${js.version}`
        : 'not found';
      jsInput.title = (js && js.describe) || '';
    }
    if (jsHint) {
      if (js && js.found) {
        jsHint.textContent = `Using ${js.describe}. YouTube's JavaScript challenge and PO-token step run through this runtime, so full quality lists are available.`;
      } else {
        jsHint.textContent = 'No JavaScript runtime found. yt-dlp can still extract, but YouTube warns that this is deprecated and “some formats may be missing”. Install Deno, Bun, Node.js or QuickJS (Node.js is the usual choice), then click “Re-detect”.';
      }
    }
  } catch (e) {
    input.value = 'unknown';
    if (jsInput) jsInput.value = 'unknown';
  }
}

/**
 * One-click yt-dlp update (Settings › YouTube). Downloads the latest nightly
 * build, verifies its checksum, installs it into this user's folder and
 * re-reports the detected version. Reports progress through the shared hint.
 */
async function updateYtDlp() {
  const btn = document.getElementById('btn-ytdlp-update');
  const hint = document.getElementById('ytdlp-update-hint');
  if (!btn || !window.aidm || !window.aidm.updateYtDlp) return;
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Updating…';
  ytdlpUpdateInFlight = true;
  ytdlpUpdateNote = '';
  if (hint) hint.textContent = 'Downloading the latest nightly yt-dlp build…';
  try {
    const res = await window.aidm.updateYtDlp();
    ytdlpUpdateInFlight = false;
    if (res && res.ok) {
      ytdlpUpdateNote = `Installed yt-dlp ${res.version}${res.verified ? ' (checksum verified)' : ''} — new downloads use it immediately.`;
      if (hint) hint.textContent = ytdlpUpdateNote;
      showNotification('yt-dlp updated to ' + res.version);
    } else {
      ytdlpUpdateNote = 'Update failed: ' + ((res && res.error) || 'unknown error') + ' — you can retry, or install yt-dlp manually into this user\'s bin folder.';
      if (hint) hint.textContent = ytdlpUpdateNote;
    }
  } catch (e) {
    ytdlpUpdateInFlight = false;
    ytdlpUpdateNote = 'Update failed: ' + (e && e.message || e);
    if (hint) hint.textContent = ytdlpUpdateNote;
  } finally {
    btn.disabled = false;
    btn.textContent = label;
    refreshYtDlpStatus();
  }
}

/**
 * gallery-dl engine status (Settings › YouTube › gallery-dl engine, v5.9.0).
 * Mirror of refreshYtDlpStatus: the version sits next to its one-click
 * installer, so a missing engine is visible with the fix one click away.
 */
let galleryDlUpdateInFlight = false;
let galleryDlUpdateNote = '';
async function refreshGalleryDlStatus() {
  const input = document.getElementById('gallerydl-version');
  const hint = document.getElementById('gallerydl-update-hint');
  if (!input || !window.aidm || !window.aidm.getGalleryDlStatus) return;
  input.value = 'Checking…';
  try {
    const st = await window.aidm.getGalleryDlStatus();
    if (st && st.found) {
      input.value = `${st.version}  (${st.source})`;
      if (hint && galleryDlUpdateNote) hint.textContent = galleryDlUpdateNote;
      const btn = document.getElementById('btn-gallerydl-update');
      if (btn) btn.textContent = 'Update gallery-dl';
    } else {
      input.value = 'not installed';
      if (hint && !galleryDlUpdateNote) {
        hint.textContent = 'gallery-dl is not installed yet — gallery links download without it only by accident (they are pages, not files). Click “Install gallery-dl” to install the official build into this user\'s folder (no admin rights needed).';
      }
    }
  } catch (e) {
    input.value = 'unknown';
  }
}

/** One-click gallery-dl install/update (stable channel via Codeberg). */
async function updateGalleryDl() {
  const btn = document.getElementById('btn-gallerydl-update');
  const hint = document.getElementById('gallerydl-update-hint');
  if (!btn || !window.aidm || !window.aidm.updateGalleryDl) return;
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Installing…';
  galleryDlUpdateInFlight = true;
  galleryDlUpdateNote = '';
  if (hint) hint.textContent = 'Downloading the latest gallery-dl release…';
  try {
    const res = await window.aidm.updateGalleryDl();
    galleryDlUpdateInFlight = false;
    if (res && res.ok) {
      galleryDlUpdateNote = `Installed gallery-dl ${res.version} — new gallery downloads use it immediately.`;
      if (hint) hint.textContent = galleryDlUpdateNote;
      showNotification('gallery-dl ' + res.version + ' installed');
    } else {
      galleryDlUpdateNote = 'Install failed: ' + ((res && res.error) || 'unknown error') + ' — you can retry.';
      if (hint) hint.textContent = galleryDlUpdateNote;
    }
  } catch (e) {
    galleryDlUpdateInFlight = false;
    galleryDlUpdateNote = 'Install failed: ' + (e && e.message || e);
    if (hint) hint.textContent = galleryDlUpdateNote;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Update gallery-dl';
    refreshGalleryDlStatus();
  }
}

/**
 * Tell the user whether this machine can actually combine networks: two or
 * more eligible NICs are required, otherwise the toggle stays inert.
 */
async function refreshCombineHint() {  const hint = document.getElementById('combine-net-hint');
  if (!hint) return;
  try {
    const info = await window.aidm.getNetworkInterfaces();
    if (info && info.canCombine) {
      const names = (info.interfaces || []).map(i => i.name).join(' + ');
      hint.textContent = `${info.interfaces.length} networks available: ${names}.`;
    } else {
      hint.textContent = 'Only one usable network detected — combining needs two or more (Wi-Fi + Ethernet, two NICs, a phone tether…).';
    }
  } catch (e) {
    hint.textContent = 'Network detection unavailable.';
  }
}

async function saveSettings() {
  const cats = ['video', 'audio', 'document', 'pdf', 'archive', 'software', 'image'];
  const categoryPaths = {};
  cats.forEach(cat => {
    const el = document.getElementById(`cat-path-${cat}`);
    if (el) categoryPaths[cat] = el.value.trim();
  });

  const aiKeyInput = document.getElementById('setting-ai-key').value.trim();
  const intField = (id, min, max, dflt) => {
    const n = parseInt(document.getElementById(id).value, 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
  };
  const splitList = (id) => document.getElementById(id).value.split(/[,;\s]+/)
    .map(t => t.trim().toLowerCase().replace(/^\.+/, ''))
    .filter(t => t.length > 0);
  const proxyUrl = document.getElementById('setting-proxy-url').value.trim();
  const nextSettings = {
    maxConcurrentDownloads: parseInt(document.getElementById('setting-concurrent').value) || 3,
    defaultSegments: parseInt(document.getElementById('setting-segments').value) || 8,
    ...(proxyUrl !== (settings.proxyUrl || '') ? { proxyUrl } : {}),
    engineMaxConnections: intField('setting-engine-max-connections', 1, 32, 8),
    engineMinSplitKB: intField('setting-engine-min-split-kb', 1, 1024 * 1024 * 1024, 1024),
    preallocation: document.getElementById('setting-preallocation').value === 'full' ? 'full' : 'sparse',
    perHostMaxConnections: intField('setting-per-host-connections', 0, 64, 16),
    combineNetworks: document.getElementById('setting-combine-networks').checked,
    defaultSavePath: document.getElementById('setting-savepath').value,
    speedLimit: (parseInt(document.getElementById('setting-speed-limit').value, 10) || 0) * 1024,
    speedRules: document.getElementById('setting-speed-rules').value,
    interceptAll: document.getElementById('setting-intercept-all').checked,
    interceptFileTypes: splitList('setting-intercept-types'),
    excludedSites: splitList('setting-excluded-sites'),
    forceTakeoverKey: document.getElementById('setting-force-key').value.trim().slice(0, 12) || 'Shift',
    clipboardMonitor: document.getElementById('setting-clipboard').checked,
    browserIntegration: document.getElementById('setting-browser').checked,
    notifications: document.getElementById('setting-notifications').checked,
    askLocationEveryTime: document.getElementById('setting-ask-location').checked,
    launchAtStartup: document.getElementById('setting-launch-startup').checked,
    minimizeToTray: document.getElementById('setting-minimize-tray').checked,
    autoResume: document.getElementById('setting-autoresume').checked,
    preventSleep: document.getElementById('setting-prevent-sleep').checked,
    autoPurgeDays: Math.max(0, parseInt(document.getElementById('setting-autopurge-days').value, 10) || 0),
    adaptiveBandwidth: document.getElementById('setting-adaptive-bandwidth').checked,
    categoryPaths,
    jevAssist: document.getElementById('setting-jev-assist').checked,
    // File hosts (v4.5.0): only overwrite a stored secret when the user typed
    // a new one, so opening Settings and saving never wipes the account.
    fileHosts: {
      rapidgator: {
        user: document.getElementById('setting-rg-user').value.trim(),
        ...(document.getElementById('setting-rg-pass').value ? { password: document.getElementById('setting-rg-pass').value } : {}),
        ...(document.getElementById('setting-rg-cookie').value.trim() ? { cookie: document.getElementById('setting-rg-cookie').value.trim() } : {}),
      },
    },
    youtubeCookiesFromBrowser: (document.getElementById('setting-yt-cookies-browser')?.value || '').trim(),
    youtubeCookiesFile: (document.getElementById('setting-yt-cookies-file')?.value || '').trim(),
    youtubeExtractorArgs: (document.getElementById('setting-yt-extractor-args')?.value || '').trim(),
    globalConnectionBudget: intField('setting-global-connection-budget', 0, 64, 24),
    galleryCookiesFromBrowser: (document.getElementById('setting-gallery-cookies-browser')?.value || '').trim(),
    postDownloadCmd: document.getElementById('setting-post-download-cmd').value.trim(),
    autoExtract: document.getElementById('setting-auto-extract').checked,
    // Deleting the archive only makes sense if extraction is on; persisting a
    // dangling "delete" flag would surprise the user later.
    autoExtractDelete: document.getElementById('setting-auto-extract').checked &&
      document.getElementById('setting-auto-extract-delete').checked,
    aiEnabled: document.getElementById('setting-ai-enabled').checked,
    aiBaseURL: document.getElementById('setting-ai-baseurl').value.trim() || 'https://tokenharbor.ai/v1',
    aiPrimaryModel: document.getElementById('setting-ai-primary').value,
    aiFallbackModel: document.getElementById('setting-ai-fallback').value,
    // AI assistants (MCP): the bridge an assistant drives the app through, and
    // the ceiling every connection is held to.
    mcpEnabled: document.getElementById('setting-mcp-enabled').checked,
    mcpAccessLevel: document.getElementById('setting-mcp-level').value,
    // Only overwrite stored key when user typed a new one
    ...(aiKeyInput ? { aiApiKey: aiKeyInput } : {}),
  };
  try {
    settings = await window.aidm.saveSettings(nextSettings);
  } catch (error) {
    showNotification(`Settings not saved: ${error.message || error}`, 'error');
    return;
  }
  const clipDot = document.getElementById('clipboard-dot');
  if (clipDot) clipDot.classList.toggle('active', !!settings.clipboardMonitor);
  hideSettingsModal();
  showNotification('Settings saved');
}

// ── Download Scheduler (v4.3.0) ─────────────────────────────────────────────

let schedules = [];

async function showSchedulerModal() {
  await loadSchedules();
  clearSchedulerForm();
  openOverlay('scheduler-overlay');
}

function hideSchedulerModal() { closeOverlay('scheduler-overlay'); }

// ── Site Grabber (v5.4.0) ───────────────────────────────────────────────────
// Discovers every downloadable file on a site, then queues the selected ones
// through batchUrls — i.e. the same addDownload door as every other entry.
// The crawler itself (caps, robots.txt, same-origin rules) lives in
// src/site-grabber.js; this file only renders and dispatches.
let grabFiles = [];

function showGrabModal() {
  const urlInput = document.getElementById('grab-url');
  // Seed from whatever the user was about to add — the common flow is
  // "I have this page open, grab everything on it".
  if (!urlInput.value) {
    const pending = document.getElementById('input-url');
    if (pending && /^https?:\/\//i.test(pending.value.trim())) urlInput.value = pending.value.trim();
  }
  document.getElementById('grab-status').textContent = 'Idle.';
  renderGrabResults();
  openOverlay('grab-overlay');
  urlInput.focus();
}

function hideGrabModal() { closeOverlay('grab-overlay'); }

function renderGrabResults() {
  const list = document.getElementById('grab-results');
  const addBtn = document.getElementById('btn-grab-add');
  if (!list || !addBtn) return;
  list.textContent = '';
  if (!grabFiles.length) {
    addBtn.disabled = true;
    addBtn.textContent = 'Add selected';
    return;
  }
  for (const [index, file] of grabFiles.entries()) {
    const row = document.createElement('label');
    row.className = 'grab-row';

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = true;
    box.dataset.index = String(index);

    const url = document.createElement('span');
    url.className = 'grab-url';
    url.textContent = file.url;
    url.title = file.url;

    row.appendChild(box);
    row.appendChild(url);
    if (file.crossOrigin) {
      const tag = document.createElement('span');
      tag.className = 'grab-tag offsite';
      tag.textContent = 'off-site';
      row.appendChild(tag);
    }
    list.appendChild(row);
  }
  const selected = list.querySelectorAll('input[type="checkbox"]:checked').length;
  addBtn.disabled = selected === 0;
  addBtn.textContent = `Add ${selected} file${selected === 1 ? '' : 's'}`;
}

async function runGrabScan() {
  const url = document.getElementById('grab-url').value.trim();
  const status = document.getElementById('grab-status');
  const scanBtn = document.getElementById('btn-grab-scan');
  if (!url) { showNotification('Enter a site URL first', 'error'); return; }

  grabFiles = [];
  renderGrabResults();
  scanBtn.disabled = true;
  status.textContent = 'Scanning…';

  try {
    const result = await window.aidm.grabSite({
      url,
      maxDepth: Number(document.getElementById('grab-depth').value) || 0,
      maxPages: Number(document.getElementById('grab-pages').value) || 25,
      extensions: document.getElementById('grab-exts').value.trim() || undefined,
      respectRobots: document.getElementById('grab-robots').checked,
    });

    if (!result || !result.ok) {
      const reasons = {
        'invalid-url': 'That is not a valid http(s) URL.',
        'unsupported-protocol': 'Only http and https pages can be scanned.',
        'no-matching-files': 'No files matching those types were found.',
        'no-pages-fetched': 'Could not load any page — check the URL or your connection.',
      };
      status.textContent = (result && (reasons[result.reason] || result.reason)) || 'Scan failed.';
      return;
    }

    grabFiles = result.files;
    renderGrabResults();
    const skipped = result.skipped ? result.skipped.length : 0;
    status.textContent =
      `Found ${result.files.length} file${result.files.length === 1 ? '' : 's'} across ` +
      `${result.pages.length} page${result.pages.length === 1 ? '' : 's'}` +
      (skipped ? ` · ${skipped} link${skipped === 1 ? '' : 's'} skipped` : '') +
      (result.truncated ? ' · stopped at a limit' : '') +
      ` · ${(result.elapsedMs / 1000).toFixed(1)}s`;
  } catch (e) {
    status.textContent = 'Scan failed: ' + (e && e.message ? e.message : 'unknown error');
  } finally {
    scanBtn.disabled = false;
  }
}

async function addGrabbedFiles() {
  const list = document.getElementById('grab-results');
  const boxes = [...list.querySelectorAll('input[type="checkbox"]:checked')];
  const urls = boxes.map((b) => grabFiles[Number(b.dataset.index)]).filter(Boolean).map((f) => f.url);
  if (!urls.length) return;
  try {
    await window.aidm.batchUrls(urls);
    showNotification(`Queued ${urls.length} file${urls.length === 1 ? '' : 's'}`);
    hideGrabModal();
  } catch (e) {
    showNotification('Could not queue the files: ' + (e && e.message ? e.message : 'unknown error'), 'error');
  }
}

(function wireGrabberProgress() {
  // Progress arrives while the scan runs; the buttons themselves are wired in
  // setupEventListeners() alongside every other toolbar control.
  if (window.aidm && window.aidm.onGrabProgress) {
    onIpc('onGrabProgress', (p) => {
      const status = document.getElementById('grab-status');
      if (status && p) status.textContent = `Scanning… ${p.pages} page(s), ${p.files} file(s)`;
    });
  }
})();


async function loadSchedules() {
  try { schedules = await window.aidm.getSchedules() || []; }
  catch (e) { schedules = []; }
  renderSchedulerList();
  refreshSchedulerNext();
}

async function refreshSchedulerNext() {
  const el = document.getElementById('scheduler-next');
  try {
    const runs = await window.aidm.schedulerNext() || [];
    if (!runs.length) { el.textContent = 'No upcoming runs.'; return; }
    const first = runs[0];
    el.textContent = `Next: ${first.name} — ${new Date(first.at).toLocaleString()}` +
      (runs.length > 1 ? ` (+${runs.length - 1} more)` : '');
  } catch (e) { el.textContent = 'No upcoming runs.'; }
}

function schedSummary(s) {
  const bits = [];
  if (s.type === 'once') bits.push(`Once ${s.date || ''} ${s.time || ''}`.trim());
  else if (s.type === 'daily') bits.push(`Daily at ${s.time || ''}`);
  else if (s.type === 'weekly') {
    const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const days = (s.days || []).map(Number).filter(d => d >= 0 && d <= 6).sort((a, b) => a - b);
    bits.push(`Weekly ${days.length ? days.map(d => names[d]).join(', ') : '—'} at ${s.time || ''}`);
  }
  if (s.stopAfterMinutes) bits.push(`stops after ${s.stopAfterMinutes} min`);
  if (s.speedLimitKBs !== null && s.speedLimitKBs !== undefined && s.speedLimitKBs !== '') {
    bits.push(Number(s.speedLimitKBs) === 0 ? 'unlimited speed' : `${s.speedLimitKBs} KB/s`);
  }
  if (s.retryFailed) bits.push('retries failed');
  if (s.onComplete && s.onComplete !== 'none') bits.push(`then ${s.onComplete}`);
  if (s.enabled === false) bits.push('disabled');
  return bits.join(' · ');
}

function renderSchedulerList() {
  const list = document.getElementById('scheduler-list');
  list.innerHTML = '';
  if (!schedules.length) {
    list.innerHTML = '<div class="sched-empty">No schedules yet — add one below.</div>';
    return;
  }
  schedules.forEach((s) => {
    const opt = document.createElement('div');
    opt.className = 'quality-option' + (s.enabled === false ? '' : ' selected');
    opt.innerHTML = `
      <div class="quality-info sched-info">
        <div class="sched-name">${escapeHtml(s.name || 'Untitled schedule')}</div>
        <div class="sched-detail">${escapeHtml(schedSummary(s))}</div>
      </div>
      <div class="sched-actions">
        <button class="tool-btn small" data-act="toggle" title="${s.enabled === false ? 'Enable' : 'Disable'}"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="${s.enabled === false ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2"><use href="${s.enabled === false ? '#i-play' : '#i-pause'}"></use></svg></button>
        <button class="tool-btn small" data-act="edit" title="Edit"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><use href="#i-edit"></use></svg></button>
        <button class="tool-btn small" data-act="del" title="Delete"><svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><use href="#i-trash"></use></svg></button>
      </div>`;
    opt.querySelector('[data-act="toggle"]').addEventListener('click', async () => {
      s.enabled = s.enabled === false ? true : false;
      await persistSchedules();
    });
    opt.querySelector('[data-act="edit"]').addEventListener('click', () => fillSchedulerForm(s));
    opt.querySelector('[data-act="del"]').addEventListener('click', async () => {
      schedules = schedules.filter(x => x.id !== s.id);
      await persistSchedules();
    });
    list.appendChild(opt);
  });
}

async function persistSchedules() {
  try {
    schedules = await window.aidm.saveSchedules(schedules) || schedules;
    renderSchedulerList();
    refreshSchedulerNext();
    showNotification('Schedules saved');
  } catch (e) {
    showNotification(`Could not save schedules: ${(e && e.message) || e}`, 'error');
    await loadSchedules();
  }
}

function updateSchedulerFormVisibility() {
  const type = document.getElementById('sched-type').value;
  document.getElementById('sched-date-row').style.display = type === 'once' ? '' : 'none';
  document.getElementById('sched-days-row').style.display = type === 'weekly' ? '' : 'none';
}

function clearSchedulerForm() {
  document.getElementById('sched-id').value = '';
  document.getElementById('sched-name').value = '';
  document.getElementById('sched-type').value = 'daily';
  document.getElementById('sched-time').value = '02:00';
  document.getElementById('sched-date').value = '';
  document.querySelectorAll('#sched-days input[type="checkbox"]').forEach(c => { c.checked = true; });
  document.getElementById('sched-stop-after').value = '';
  document.getElementById('sched-speed').value = '';
  document.getElementById('sched-retry').checked = true;
  document.getElementById('sched-action').value = 'none';
  document.getElementById('sched-enabled').checked = true;
  document.getElementById('scheduler-form-title').textContent = 'New schedule';
  updateSchedulerFormVisibility();
}

function fillSchedulerForm(s) {
  document.getElementById('sched-id').value = s.id || '';
  document.getElementById('sched-name').value = s.name || '';
  document.getElementById('sched-type').value = s.type || 'daily';
  document.getElementById('sched-time').value = s.time || '02:00';
  document.getElementById('sched-date').value = s.date || '';
  const days = new Set((s.days || [0, 1, 2, 3, 4, 5, 6]).map(Number));
  document.querySelectorAll('#sched-days input[type="checkbox"]').forEach(c => {
    c.checked = days.has(Number(c.value));
  });
  document.getElementById('sched-stop-after').value = s.stopAfterMinutes != null ? s.stopAfterMinutes : '';
  document.getElementById('sched-speed').value = s.speedLimitKBs != null ? s.speedLimitKBs : '';
  document.getElementById('sched-retry').checked = !!s.retryFailed;
  document.getElementById('sched-action').value = s.onComplete || 'none';
  document.getElementById('sched-enabled').checked = s.enabled !== false;
  document.getElementById('scheduler-form-title').textContent = 'Edit schedule';
  updateSchedulerFormVisibility();
  document.getElementById('sched-name').focus();
}

async function saveSchedulerForm() {
  const days = Array.from(document.querySelectorAll('#sched-days input[type="checkbox"]:checked'))
    .map(c => Number(c.value));
  const entry = {
    id: document.getElementById('sched-id').value || undefined,
    name: document.getElementById('sched-name').value.trim(),
    enabled: document.getElementById('sched-enabled').checked,
    type: document.getElementById('sched-type').value,
    time: document.getElementById('sched-time').value,
    date: document.getElementById('sched-date').value || null,
    days,
    stopAfterMinutes: document.getElementById('sched-stop-after').value === ''
      ? null : Number(document.getElementById('sched-stop-after').value),
    retryFailed: document.getElementById('sched-retry').checked,
    speedLimitKBs: document.getElementById('sched-speed').value === ''
      ? null : Number(document.getElementById('sched-speed').value),
    onComplete: document.getElementById('sched-action').value,
  };
  if (entry.id) {
    const i = schedules.findIndex(x => x.id === entry.id);
    if (i >= 0) schedules[i] = entry; else schedules.push(entry);
  } else {
    schedules.push(entry);
  }
  await persistSchedules();
  clearSchedulerForm();
}

// ── AI Assistant (TokenHarbor) ────────────────────────────────────────────────

let aiHistory = [];

function showAiModal() {
  if (settings && settings.aiEnabled === false) {
    showNotification('AI features are disabled in Settings', 'warn');
    return;
  }
  openOverlay('ai-overlay');
  document.getElementById('ai-input').focus();
}
function hideAiModal() { closeOverlay('ai-overlay'); }

function appendAiMessage(role, text) {
  const box = document.getElementById('ai-history');
  const div = document.createElement('div');
  div.style.cssText = role === 'user'
    // --on-accent, not #fff: the accent fill is bright, and white ink on it
    // measured 1.84:1 (WCAG AA needs 4.5:1). The token is the theme's own
    // answer — near-black ink on the dark theme's green, white on light.
    ? 'align-self:flex-end;background:var(--accent);color:var(--on-accent);padding:8px 12px;border-radius:12px 12px 4px 12px;max-width:85%;font-size:13px;'
    : 'align-self:flex-start;background:var(--bg-elevated);border:1px solid var(--border);color:var(--text-primary);padding:8px 12px;border-radius:12px 12px 12px 4px;max-width:85%;font-size:13px;white-space:pre-wrap;';
  div.textContent = (role === 'user' ? '🧑 ' : '✨ ') + text;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

async function sendAiMessage() {
  const input = document.getElementById('ai-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  appendAiMessage('user', text);
  aiHistory.push({ role: 'user', content: text });
  if (aiHistory.length > 20) aiHistory = aiHistory.slice(-20);
  appendAiMessage('assistant', '…thinking…');
  try {
    // Natural-language queue commands first (download / speed / schedule /
    // pause-all / resume-all) — no model round-trip needed for operators.
    let nl = null;
    try { nl = await window.aidm.nlCommand(text); } catch (e) { nl = null; }
    if (nl && nl.action && nl.action !== 'unknown') {
      const box = document.getElementById('ai-history');
      if (box.lastChild) box.lastChild.remove();
      const msg = nl.note || `Done (${nl.action})`;
      appendAiMessage('assistant', `⚡ ${msg}${nl.result ? ` — added ${nl.result.added}, skipped ${nl.result.skipped}` : ''}`);
      aiHistory.push({ role: 'assistant', content: msg });
      showNotification(msg);
      return;
    }
    const context = [
      { role: 'system', content: 'You are the AiDM download-manager assistant. Help with downloads, filenames, categories, and error troubleshooting. Be concise.' },
      ...aiHistory,
    ];
    const res = await window.aidm.aiChat(context, { max_tokens: 600, temperature: 0.4 });
    const box = document.getElementById('ai-history');
    box.lastChild.remove();
    appendAiMessage('assistant', res.content || '(empty response)');
    aiHistory.push({ role: 'assistant', content: res.content || '' });
    if (res.fallbackUsed) showNotification(`AI fallback used (${res.model})`);
  } catch (err) {
    const box = document.getElementById('ai-history');
    if (box.lastChild) box.lastChild.remove();
    appendAiMessage('assistant', `⚠️ AI error: ${err.message || err}`);
  }
}

const AI_FILENAME_ICON = '<span class="btn-icon"><svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><use href="#i-sparkles"></use></svg></span>';

async function suggestAiFilename() {
  const url = document.getElementById('input-url').value.trim();
  if (!url) { showNotification('Paste a URL first'); return; }
  const btn = document.getElementById('btn-ai-filename');
  btn.disabled = true;
  btn.innerHTML = '<span class="btn-icon">…</span>';
  try {
    const { filename } = await window.aidm.aiSmartFilename(url);
    if (filename) document.getElementById('input-filename').value = filename;
    else showNotification('AI could not suggest a filename');
  } catch (err) {
    showNotification(`AI filename failed: ${err.message || err}`);
  } finally {
    btn.disabled = false;
    btn.innerHTML = AI_FILENAME_ICON;
  }
}

async function testAiConnection() {
  const hint = document.getElementById('ai-status-hint');
  hint.textContent = 'Testing…';
  try {
    // Test the DRAFT in the form. Saving here used to make Cancel a lie: an
    // untested/typed key was written to disk before the user decided.
    const draft = {
      baseURL: document.getElementById('setting-ai-baseurl').value.trim(),
      apiKey: document.getElementById('setting-ai-key').value.trim(),
      primaryModel: document.getElementById('setting-ai-primary').value,
      fallbackModel: document.getElementById('setting-ai-fallback').value,
    };
    const r = await window.aidm.aiHealthDraft(draft);
    hint.textContent = r.ok ? `✅ Connected (${r.model}, ${r.latencyMs}ms${r.fallbackUsed ? ', via fallback' : ''})` : '⚠️ Unexpected reply';
  } catch (err) {
    hint.textContent = `❌ ${err.message || err}`;
  }
}

/**
 * Show what the MCP bridge is doing, so the user can tell "off" from
 * "on but not listening" without reading a log.
 */
async function refreshMcpStatus() {
  const hint = document.getElementById('mcp-status-hint');
  if (!hint || !window.aidm || typeof window.aidm.getMcpStatus !== 'function') return;
  try {
    const status = await window.aidm.getMcpStatus();
    if (!status.enabled) {
      hint.textContent = 'Off. Nothing on this computer can drive AiDM.';
      return;
    }
    if (!status.running) {
      hint.textContent = 'Enabled, but the bridge is not listening yet — it starts with the app.';
      return;
    }
    hint.textContent = `Listening on this computer only. Access level: ${status.level}. Start the assistant with: node "${status.command}"`;
  } catch (err) {
    hint.textContent = `Bridge status unavailable: ${err && err.message ? err.message : err}`;
  }
}

// ── Batch Actions ─────────────────────────────────────────────────────────────

async function pauseAll() {
  // "connecting" is an in-flight phase with live sockets — it must pause too.
  for (const dl of downloads) {
    if (dl.status === 'downloading' || dl.status === 'connecting') await window.aidm.pauseDownload(dl.id);
  }
}
async function resumeAll() {
  for (const dl of downloads) if (dl.status === 'paused' || dl.status === 'error') await window.aidm.resumeDownload(dl.id);
}

// ── Delete / Refresh ──────────────────────────────────────────────────────────
// "Remove" = list only (IDM). "Delete" = confirm dialog with disk checkbox.

/** List-only removal of the current selection (IDM "Remove from list"). */
async function removeSelectedFromList() {
  const ids = visibleSelectedIds();
  if (ids.length === 0) {
    showNotification('Nothing selected — click a row or tick its checkbox first');
    return;
  }
  for (const id of ids) {
    try { await window.aidm.removeDownload(id); } catch (e) {}
  }
  downloads = downloads.filter(d => !ids.includes(d.id));
  ids.forEach(id => selectedIds.delete(id));
  renderDownloads();
  updateStats();
  showNotification(`Removed ${ids.length} item(s) from list`);
}

/**
 * Open the delete dialog for the VISIBLE selection. There is deliberately no
 * "if nothing is selected, delete everything" fallback: one stray click on
 * the trash button used to arm a whole-list, delete-from-disk confirmation
 * whose copy still said "N selected downloads". Select all (Ctrl+A / header
 * checkbox) first when the whole list really is the target.
 */
function deleteSelectedOrAll() {
  const ids = visibleSelectedIds();
  if (ids.length > 0) {
    showDeleteModal(ids);
  } else if (downloads.length === 0) {
    showNotification('List is already empty');
  } else {
    showNotification('Select the downloads to delete first (Ctrl+A selects all visible rows)');
  }
}

async function refreshList() {
  try {
    const gen = ++downloadsGeneration;
    const rows = await window.aidm.getDownloads();
    if (gen !== downloadsGeneration) return; // events mutated the list mid-fetch — keep live state
    downloads = rows;
    // Drop selections that no longer exist
    const alive = new Set(downloads.map(d => d.id));
    [...selectedIds].forEach(id => { if (!alive.has(id)) selectedIds.delete(id); });
    // A manual refresh is also a retry path for a failed boot.
    if (bootState !== 'ready') setBootState('ready');
    renderDownloads();
    updateStats();
    showNotification('List refreshed');
  } catch (err) {
    showNotification(`Refresh failed: ${err.message || err}`, 'error');
  }
}

/** Remove every completed row from the list (files stay on disk). */
async function clearCompleted() {
  const ids = downloads.filter(d => d.status === 'completed').map(d => d.id);
  if (!ids.length) {
    showNotification('No completed downloads to clear', 'info');
    return;
  }
  for (const id of ids) {
    try { await window.aidm.removeDownload(id); } catch (e) {}
  }
  downloads = downloads.filter(d => !ids.includes(d.id));
  ids.forEach(id => selectedIds.delete(id));
  renderDownloads();
  updateStats();
  showNotification(`Cleared ${ids.length} completed item(s) from the list — files stay on disk`);
}

// ── Stats ─────────────────────────────────────────────────────────────────────

function updateStats() {
  const all = downloads.length;
  // Badges must equal what the matching sidebar filter shows — use matchCategory.
  const active = downloads.filter(d => matchCategory(d, 'downloading')).length;
  const completed = downloads.filter(d => matchCategory(d, 'completed')).length;
  const queued = downloads.filter(d => matchCategory(d, 'queued')).length;
  const pending = downloads.filter(d => matchCategory(d, 'pending')).length;
  const errors = downloads.filter(d => matchCategory(d, 'error')).length;

  document.getElementById('count-all').textContent = all;
  document.getElementById('count-active').textContent = active;
  document.getElementById('count-completed').textContent = completed;
  document.getElementById('count-queued').textContent = queued;
  document.getElementById('count-pending').textContent = pending;
  document.getElementById('count-error').textContent = errors;

  // Type-filter counts (video / audio / document / archive / software)
  const typeCount = (cat) => {
    const el = document.getElementById('count-' + cat);
    if (!el) return;
    el.textContent = downloads.filter(d => matchCategory(d, cat)).length;
  };
  ['video', 'audio', 'document', 'pdf', 'archive', 'software'].forEach(typeCount);

  activeCount.textContent = active;
  document.getElementById('status-total').textContent = `Total: ${all} files`;
  document.getElementById('status-downloaded').textContent = `Completed: ${completed}`;
  updateSpeedDisplay();
}

// ── Live speed sparkline (Plexo ThroughputChart, miniaturised) ───────────────

let speedHistory = [];
const SPARK_W = 120, SPARK_H = 28, SPARK_PAD = 2;

function drawSparkline() {
  const svg = document.getElementById('speed-sparkline');
  const line = document.getElementById('spark-line');
  const area = document.getElementById('spark-area');
  const head = document.getElementById('spark-head');
  const shimmer = document.getElementById('spark-shimmer');
  const halo = document.getElementById('spark-halo');
  if (!svg || !line || !area) return;
  if (speedHistory.length < 2 || !window.DownloadViz ||
      typeof window.DownloadViz.areaPath !== 'function') {
    line.setAttribute('d', '');
    area.setAttribute('d', '');
    if (shimmer) shimmer.setAttribute('d', '');
    if (halo) halo.setAttribute('cx', -10); // park off-canvas
    if (head) head.setAttribute('cx', -10); // park off-canvas
    return;
  }
  // One source of truth: the same geometry the Node tests assert on.
  const p = window.DownloadViz.areaPath(speedHistory, SPARK_W, SPARK_H, SPARK_PAD);
  line.setAttribute('d', p.line);
  area.setAttribute('d', p.area);
  // The shimmer rides the same silhouette as the area fill.
  if (shimmer) shimmer.setAttribute('d', p.area);
  // Live head dot at the newest sample (mirrors areaPath's point math).
  const max = Math.max(...speedHistory, 1);
  const v = speedHistory[speedHistory.length - 1];
  const y = SPARK_H - SPARK_PAD - (v / max) * (SPARK_H - SPARK_PAD * 2);
  const live = v > 0;
  if (head) {
    head.setAttribute('cx', SPARK_W);
    head.setAttribute('cy', y.toFixed(1));
    head.style.display = live ? '' : 'none';
  }
  if (halo) {
    halo.setAttribute('cx', SPARK_W);
    halo.setAttribute('cy', y.toFixed(1));
    halo.style.display = live ? '' : 'none';
  }
  svg.classList.toggle('idle', !live);
}

function updateSpeedDisplay() {
  let total = 0;
  let pending = 0;
  downloads.forEach(d => {
    if (d.status === 'downloading') total += d.speed || 0;
    else if (d.status === 'pending-approval') pending++;
  });
  totalSpeed.textContent = formatSpeed(total);
  // The meter is "live" whenever bytes move; the pending chip covers the
  // honest zero case (rows awaiting a folder choice are not downloading).
  const meter = document.getElementById('speed-meter');
  if (meter) {
    meter.classList.toggle('meter-live', total > 0);
    // Speed tier drives the colors; the pulse rate scales with throughput
    // (a crawl breathes, a blast strobes) via one CSS custom property.
    const tier = total > 0 ? (total >= 1024 * 1024 ? 'fast' : 'low') : 'idle';
    meter.dataset.tier = tier;
    const rate = total > 0
      ? Math.max(0.5, Math.min(1.8, 1.8 - Math.log10(total + 1) * 0.22))
      : 1.6;
    meter.style.setProperty('--meter-rate', rate.toFixed(2) + 's');
  }
  const chip = document.getElementById('pending-chip');
  if (chip) {
    chip.style.display = pending > 0 ? '' : 'none';
    chip.textContent = `${pending} awaiting folder`;
  }
  speedHistory.push(total);
  if (speedHistory.length > 48) speedHistory.shift();
  drawSparkline();
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function formatBytes(bytes) {
  if (!bytes || bytes <= 0 || !isFinite(bytes)) return '0 B';
  const k = 1024, sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  // Clamp: a corrupt/huge value must not index past the unit table.
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}
function formatSpeed(bytes) { return !bytes ? '0 B/s' : formatBytes(bytes) + '/s'; }

/** Format ETA seconds into a compact human string: "45s", "3m 12s", "1h 05m". */
function formatEta(sec) {
  if (sec == null || !isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return Math.ceil(sec) + 's';
  if (sec < 3600) return Math.floor(sec / 60) + 'm ' + String(Math.floor(sec % 60)).padStart(2, '0') + 's';
  return Math.floor(sec / 3600) + 'h ' + String(Math.floor((sec % 3600) / 60)).padStart(2, '0') + 'm';
}

function iconUse(id) {
  return `<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><use href="#${id}"></use></svg>`;
}

function getFileIcon(filename) {
  if (/\.(mp4|mkv|avi|mov|wmv|webm|flv|m4v)/i.test(filename)) return iconUse('i-film');
  if (/\.(mp3|wav|flac|aac|ogg|wma|m4a)/i.test(filename)) return iconUse('i-music');
  if (/\.(jpg|jpeg|png|gif|bmp|svg|webp|psd)/i.test(filename)) return iconUse('i-image');
  if (/\.(pdf)/i.test(filename)) return iconUse('i-doc');
  if (/\.(doc|docx|txt|rtf)/i.test(filename)) return iconUse('i-doc');
  if (/\.(xls|xlsx|csv)/i.test(filename)) return iconUse('i-doc');
  if (/\.(zip|rar|7z|tar|gz)/i.test(filename)) return iconUse('i-archive');
  if (/\.(exe|msi)/i.test(filename)) return iconUse('i-disc');
  if (/\.(iso|img|dmg)/i.test(filename)) return iconUse('i-disc');
  return iconUse('i-file');
}

function truncateUrl(url) {
  try { const u = new URL(url); return u.hostname + u.pathname.substring(0, 40) + (u.pathname.length > 40 ? '...' : ''); }
  catch { return url.substring(0, 60); }
}
function escapeHtml(str) { const d = document.createElement('div'); d.textContent = str || ''; return d.innerHTML; }

// ── Test surface ─────────────────────────────────────────────────────────────
// The renderer is sandboxed with no module system, so the pure helpers above
// are published on `window` for test/ui-dimensions.js to assert on.
if (typeof window !== 'undefined') {
  window.__aidmTest = {
    dimensionInfo, formatRowMeta, qualityBadgeHtml, mediaTooltip, formatDuration,
    pickerResolutionInfo, qualityHeight, qualityVideoCompare,
  };
}

/**
 * Persistent persistence-health indicator in the status bar (APP-009).
 * Shows while the main process cannot save the download list; cleared by the
 * first successful write. The toast is only the first-time notice.
 */
let persistWarningShown = false;
function setPersistStatus(message, failing) {
  const el = document.getElementById('persist-status');
  if (el) {
    if (failing) {
      el.textContent = 'State not saved';
      el.title = message || 'Download state could not be saved to disk';
      el.style.display = '';
    } else {
      el.textContent = '';
      el.title = '';
      el.style.display = 'none';
    }
  }
  if (failing && !persistWarningShown) {
    persistWarningShown = true;
    showNotification(message || 'Download state could not be saved to disk', 'warn');
  } else if (!failing) {
    persistWarningShown = false;
  }
}

/**
 * In-app toast stack (top-right). These are UI feedback and are intentionally
 * NOT gated on the "Desktop Notifications" setting — that toggle only controls
 * OS Notification objects created by the main process.
 */
function showNotification(text, type) {
  let stack = document.getElementById('toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'toast-stack';
    stack.className = 'toast-stack';
    document.body.appendChild(stack);
  }
  stack.setAttribute('aria-live', 'polite');
  stack.setAttribute('aria-relevant', 'additions');
  const kind = type === 'error' ? 'error' : type === 'warn' ? 'warn' : type === 'info' ? 'info' : 'success';
  const t = document.createElement('div');
  t.className = 'toast toast-' + kind;
  // Failures are announced assertively; routine confirmations politely.
  t.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  const title = kind === 'error' ? 'Error' : kind === 'warn' ? 'Notice' : kind === 'info' ? 'Info' : 'Done';
  t.innerHTML = `<div class="toast-title">${title}</div><div class="toast-body"></div>`;
  const body = t.querySelector('.toast-body');
  if (body) body.textContent = text;
  else t.textContent = text;

  let timer = null;
  const dismiss = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    t.classList.add('leaving');
    setTimeout(() => { try { t.remove(); } catch (e) {} }, 180);
  };
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(dismiss, 4200);
  };
  t.addEventListener('mouseenter', () => { if (timer) { clearTimeout(timer); timer = null; } });
  t.addEventListener('mouseleave', arm);
  t.addEventListener('click', dismiss);

  stack.appendChild(t);
  arm();
  // Cap stack size so a noisy session cannot cover the UI
  while (stack.children.length > 5) {
    try { stack.removeChild(stack.firstChild); } catch (e) { break; }
  }
}
