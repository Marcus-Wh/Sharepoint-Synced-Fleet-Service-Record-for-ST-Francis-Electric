'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { spawn } = require('child_process');
const path   = require('path');
const fs     = require('fs');
const os     = require('os');
const crypto = require('crypto');

let win;
const CONFIG_PATH = path.join(app.getPath('userData'), 'sf-service-record.json');
const EQUIP_PATH  = path.join(app.getPath('userData'), 'sf-equipment.json');
// Placeholder admin PIN. Override per deployment by editing the
// adminPin field in the userData config file (sf-service-record.json),
// or via the set-pin IPC handler. Do not ship the default to production.
const DEFAULT_PIN = '0000';
const ICON_PATH   = path.join(__dirname, 'assets', 'icon.png');

// ── Logging ──────────────────────────────────────────────────────────────────
// Rolling file log in %APPDATA%/sf-service-record/logs/. console.error in a
// packaged Electron app has nowhere visible to go on Windows; this gives techs
// a file they can attach to an email when something breaks.
const LOG_DIR       = path.join(app.getPath('userData'), 'logs');
const LOG_FILE      = path.join(LOG_DIR, 'main.log');
const LOG_MAX_BYTES = 1024 * 1024;
const LOG_KEEP      = 3;

try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (_) {}

function rotateLogIfNeeded() {
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    if (fs.statSync(LOG_FILE).size < LOG_MAX_BYTES) return;
    for (let i = LOG_KEEP - 1; i >= 1; i--) {
      const src = path.join(LOG_DIR, 'main.' + i + '.log');
      const dst = path.join(LOG_DIR, 'main.' + (i + 1) + '.log');
      if (fs.existsSync(src)) fs.renameSync(src, dst);
    }
    fs.renameSync(LOG_FILE, path.join(LOG_DIR, 'main.1.log'));
  } catch (_) { /* logging must never throw */ }
}

function logLine(level, where, msg) {
  const line = new Date().toISOString() + ' [' + level + '] [' + where + '] ' + msg + '\n';
  try { rotateLogIfNeeded(); fs.appendFileSync(LOG_FILE, line); } catch (_) {}
  if (level === 'ERROR') { try { console.error(line.trim()); } catch (_) {} }
}

function logError(where, err) {
  const detail = err && err.message ? err.message + (err.stack ? '\n' + err.stack : '') : String(err);
  logLine('ERROR', where, detail);
}
function logInfo(where, msg) { logLine('INFO', where, String(msg)); }

// ── Result helpers — every operation handler returns one of these shapes ────
const ok  = (extra) => Object.assign({ ok: true }, extra || {});
const err = (e)     => ({ ok: false, error: e && e.message ? e.message : String(e || 'unknown error') });
const cancelled = () => ({ ok: false, cancelled: true });

// ── Record identity ──────────────────────────────────────────────────────────
// Every shared-data write is stamped here in main, never in the renderer, so
// the value can't be typed, blanked, or forged from the form. The existing
// technician / reportedBy fields are what a tech chose to write down; this is
// which Windows account on which machine actually produced the record. That
// distinction is what makes the log defensible in a CHP terminal audit or a
// dispute over who signed off on a repair.
const IDENTITY = (() => {
  let user = '', pc = '';
  try { user = String(os.userInfo().username || '').trim(); } catch (_) {}
  try { pc   = String(os.hostname() || '').trim(); } catch (_) {}
  return { savedBy: user || 'unknown', savedPc: pc || 'unknown' };
})();
// Last-writer stamp. Returns a copy — the caller's object is never mutated.
function stampSave(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  return Object.assign({}, obj, IDENTITY, { savedAt: new Date().toISOString() });
}
// For entries that get edited after creation (defects, trackers): keep the
// original author alongside the last writer, so resolving a defect doesn't
// erase who reported it.
function stampUpsert(entry, prev) {
  const e = stampSave(entry);
  e.createdBy = (prev && prev.createdBy) || e.savedBy;
  e.createdAt = (prev && prev.createdAt) || e.savedAt;
  return e;
}

// ── Atomic JSON I/O ──────────────────────────────────────────────────────────
// Writes to <file>.tmp then renames over the target. Prevents corrupted
// JSON if the process is killed mid-write (important on OneDrive).
function readJSONSafe(p) {
  try {
    if (!fs.existsSync(p)) return null;
    const raw = fs.readFileSync(p, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch (e) { logError('readJSONSafe ' + p, e); return null; }
}

function writeJSONSafe(p, data) {
  const tmp = p + '.tmp';
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, p);
    return true;
  } catch (e) {
    logError('writeJSONSafe ' + p, e);
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
}

// ── Admin PIN hashing ────────────────────────────────────────────────────────
// The PIN used to sit in plaintext in %APPDATA%\sf-service-record.json, where
// any tech could open it in Notepad — and get-config handed it to the renderer,
// where DevTools showed it. Now only a salted scrypt hash is stored, and the
// hash never crosses the context bridge. A 4-digit PIN is still guessable by
// brute force; this closes the "just read it off disk" path, which is the one
// that actually happens in a shop.
function hashPin(pin, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  return 'scrypt$' + salt + '$' + crypto.scryptSync(String(pin), salt, 32).toString('hex');
}
function pinMatches(pin, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const a = Buffer.from(hashPin(pin, parts[1]).split('$')[2], 'hex');
    const b = Buffer.from(parts[2], 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { logError('pinMatches', e); return false; }
}

// ── Config cache ─────────────────────────────────────────────────────────────
// Load once per process; invalidate on writes. Saves ~500 disk reads per
// renderer session (every ipc handler previously re-read the config file).
let _configCache = null;
function loadConfig() {
  if (_configCache) return _configCache;
  const loaded = readJSONSafe(CONFIG_PATH) || {};
  // Pre-1.5 configs stored adminPin in plaintext — hash it on first load and
  // drop the plaintext field. Nothing for the deployer to do.
  const hash = loaded.adminPinHash || hashPin(loaded.adminPin || DEFAULT_PIN);
  _configCache = {
    sharepointPath: loaded.sharepointPath || '',
    adminPinHash: hash,
    pinIsDefault: pinMatches(DEFAULT_PIN, hash)
  };
  if (!loaded.adminPinHash) {
    logInfo('config', 'migrated admin PIN to a salted hash');
    saveConfig(_configCache);
  }
  return _configCache;
}
function saveConfig(cfg) {
  // Persist only the real fields — pinIsDefault is derived, never stored.
  const persisted = {
    sharepointPath: (cfg.sharepointPath || '').trim(),
    adminPinHash: cfg.adminPinHash || hashPin(DEFAULT_PIN)
  };
  const wrote = writeJSONSafe(CONFIG_PATH, persisted);
  _configCache = Object.assign({}, persisted, { pinIsDefault: pinMatches(DEFAULT_PIN, persisted.adminPinHash) });
  return wrote;
}

// ── SharePoint-aware paths ───────────────────────────────────────────────────
function sharepointBase() {
  const cfg = loadConfig();
  const p = (cfg.sharepointPath || '').trim();
  return p || app.getPath('userData');
}
function equipmentFilePath() {
  const cfg = loadConfig();
  const p = (cfg.sharepointPath || '').trim();
  return p ? path.join(p, 'sf-equipment.json') : EQUIP_PATH;
}

// ── Sharded shared stores ────────────────────────────────────────────────────
// The shared JSONs live in a OneDrive-synced folder, and OneDrive syncs whole
// files — it does not merge them. Any read-modify-write of one shared file
// means two techs saving inside the same sync window either produce a
// "-DESKTOP-XYZ" conflict copy or silently drop one of the two records. The
// records that go missing are exactly the ones nobody notices are gone.
//
// So each machine only ever writes its OWN file — sf-history.<machine>.json —
// and reads merge every shard plus the pre-1.5 single file. Two machines never
// write the same path, so OneDrive has nothing to reconcile. Edits and deletes
// of id-keyed entries resolve per entry by savedAt (newest wins, tombstones
// for deletes) rather than per file.
//
// The legacy sf-<name>.json files are read forever and never written again, so
// there is no migration step and an older client on the share keeps working —
// it just can't see the newer clients' shards. Equipment and parts stay
// unsharded: both are whole-list editors behind deliberate user action rather
// than per-record writes, and equipment is PIN-gated and rarely touched.
const MACHINE = String(IDENTITY.savedPc).replace(/[^A-Za-z0-9_-]/g, '') || 'unknown';

// The "pc-" marker is load-bearing: the shared folder already accumulates
// hand-made files like sf-parts.backup-before-merge.json, and without it a
// well-meaning "sf-history.backup-2026.json" would be merged in as if it were
// another machine, silently duplicating every record in it.
function shardPath(name)  { return path.join(sharepointBase(), 'sf-' + name + '.pc-' + MACHINE + '.json'); }
function legacyPath(name) { return path.join(sharepointBase(), 'sf-' + name + '.json'); }
function shardFiles(name) {
  // Requires the pc- segment, so neither the legacy sf-<name>.json nor a
  // hand-made backup copy is ever mistaken for a shard.
  const re = new RegExp('^sf-' + name + '\\.pc-[A-Za-z0-9_-]+\\.json$', 'i');
  try { return fs.readdirSync(sharepointBase()).filter(f => re.test(f)).map(f => path.join(sharepointBase(), f)); }
  catch (_) { return []; }
}
// Legacy first so that when timestamps tie (pre-1.5 entries have no savedAt)
// the shard copy is the one that wins.
function eachStore(name, fn) {
  fn(readJSONSafe(legacyPath(name)));
  shardFiles(name).forEach(p => fn(readJSONSafe(p)));
}
const byDateThenSaved = (a, b) =>
  String(a && a.date || '').localeCompare(String(b && b.date || '')) ||
  String(a && a.savedAt || '').localeCompare(String(b && b.savedAt || ''));

// Append-only array store (history). Shards are disjoint, so a plain
// concatenation is safe; sort so the renderer's "newest last" assumption holds
// once two machines' entries are interleaved.
function readShardedArray(name) {
  const out = [];
  eachStore(name, data => { if (Array.isArray(data)) out.push(...data); });
  return out;
}
function appendShard(name, entry) {
  const p = shardPath(name);
  const arr = readJSONSafe(p) || [];
  const stamped = stampSave(entry);
  arr.push(stamped);
  return writeJSONSafe(p, arr) ? stamped : null;
}

// Id-keyed array store (defects, trackers) — newest savedAt wins per entry
function mergeById(list) {
  const best = new Map();
  list.forEach(e => {
    if (!e || !e.id) return;
    const prev = best.get(e.id);
    if (!prev || String(e.savedAt || '') >= String(prev.savedAt || '')) best.set(e.id, e);
  });
  return [...best.values()].filter(e => !e.deleted);
}
function readShardedById(name) { return mergeById(readShardedArray(name)); }
function upsertShard(name, entry) {
  const p = shardPath(name);
  const arr = readJSONSafe(p) || [];
  const i = arr.findIndex(x => x && x.id === entry.id);
  // The entry may have been created on another machine, so when it isn't in
  // our own shard yet, look it up in the merged view to keep its author.
  const prev = i >= 0 ? arr[i] : readShardedById(name).find(x => x.id === entry.id);
  const stamped = stampUpsert(entry, prev);
  if (i >= 0) arr[i] = stamped; else arr.push(stamped);
  return writeJSONSafe(p, arr);
}
function deleteShard(name, id) {
  const p = shardPath(name);
  const arr = readJSONSafe(p) || [];
  const i = arr.findIndex(x => x && x.id === id);
  // Tombstone rather than removal: the entry may live in another machine's
  // shard or in the legacy file, neither of which we are allowed to write.
  const tomb = stampSave({ id, deleted: true });
  if (i >= 0) arr[i] = tomb; else arr.push(tomb);
  return writeJSONSafe(p, arr);
}

// Map-of-arrays store (mileage), keyed by unit code
function readShardedMap(name) {
  const out = {};
  eachStore(name, data => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    Object.keys(data).forEach(k => {
      if (!Array.isArray(data[k])) return;
      (out[k] = out[k] || []).push(...data[k]);
    });
  });
  Object.keys(out).forEach(k => out[k].sort(byDateThenSaved));
  return out;
}
function appendShardMap(name, code, entry) {
  const p = shardPath(name);
  const db = readJSONSafe(p) || {};
  (db[code] = db[code] || []).push(stampSave(entry));
  return writeJSONSafe(p, db);
}

// Keyed-record store (BIT year-logs) — newest savedAt wins per key
function readShardedKeyed(name) {
  const out = {};
  eachStore(name, data => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    Object.keys(data).forEach(k => {
      const v = data[k];
      if (!v || typeof v !== 'object') return;
      const prev = out[k];
      if (!prev || String(v.savedAt || '') >= String(prev.savedAt || '')) out[k] = v;
    });
  });
  return out;
}
function saveShardedKeyed(name, key, record) {
  const p = shardPath(name);
  const db = readJSONSafe(p) || {};
  db[key] = stampSave(record);
  return writeJSONSafe(p, db);
}

function loadEquipment() {
  const shared = equipmentFilePath();
  let data = readJSONSafe(shared);
  if (data) return data;
  // Fallback to local cache if the shared file is missing/unreadable
  if (shared !== EQUIP_PATH) {
    data = readJSONSafe(EQUIP_PATH);
    if (data) return data;
  }
  return null;
}
function saveEquipment(list) {
  const shared = equipmentFilePath();
  const ok = writeJSONSafe(shared, list);
  // Always mirror to local cache for offline access
  if (shared !== EQUIP_PATH) writeJSONSafe(EQUIP_PATH, list);
  return ok;
}

// ── Filename sanitizer (shared with scan uploader) ───────────────────────────
function sanitizeFileFragment(s, fallback) {
  const cleaned = String(s || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned || fallback;
}
function sanitizeDate(d) {
  return String(d || new Date().toISOString().slice(0, 10))
    .replace(/[^0-9\-]/g, '').slice(0, 10);
}

// ── Focus restore ────────────────────────────────────────────────────────────
// Windows steals focus from the Electron renderer in three cases:
//   1. shell.showItemInFolder() pops Explorer (after Save & Print / Upload Scan)
//   2. The native confirm() dialog from the renderer (+ New Record)
//   3. Any time another window briefly activates over us
// A single win.focus() call doesn't reliably restore typing because:
//   - It only focuses the BrowserWindow shell, not the inner webContents
//   - Explorer can grab focus AFTER our restore call returns
// Solution: focus both the window and webContents, and retry at staggered
// intervals so at least one call lands after the focus thief is done.
function restoreFocus() {
  const stamps = [120, 320, 700];
  stamps.forEach(ms => {
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.focus();
      win.webContents.focus();
    }, ms);
  });
}

// ── Window ───────────────────────────────────────────────────────────────────
function createWindow() {
  win = new BrowserWindow({
    width: 1020,
    height: 1100,
    minWidth: 840,
    show: false,
    title: 'St. Francis Electric — Service Record',
    icon: ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.setMenu(null);
  // Open maximized (fills the screen but keeps the title bar / close button).
  // show:false above lets us maximize before first paint to avoid a window-resize flash.
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  // Allow F12 to toggle DevTools and Ctrl+R to reload — needed for debugging
  // since the menu is hidden. before-input-event fires before the renderer
  // sees the keystroke, so we don't interfere with normal typing.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F12') { win.webContents.toggleDevTools(); event.preventDefault(); }
    else if ((input.control || input.meta) && input.key.toLowerCase() === 'r') { win.webContents.reload(); event.preventDefault(); }
  });
}

// ── Daily backup of shared JSON files ────────────────────────────────────────
// The shared JSONs are the app's only "database"; one bad OneDrive sync or a
// crash mid-write could lose fleet history. On the first launch of each day,
// snapshot every sf-*.json in the share to backups/YYYY-MM-DD/ and prune to
// the newest 30 snapshots. Runs a few seconds after launch so it never slows
// the window coming up.
const BACKUP_KEEP = 30;
function backupSharedJSON() {
  try {
    const root = sharepointBase();
    const stamp = new Date().toISOString().slice(0, 10);
    const bakRoot = path.join(root, 'backups');
    const dir = path.join(bakRoot, stamp);
    if (fs.existsSync(dir)) return; // already snapshotted today
    const files = fs.readdirSync(root).filter(f => /^sf-.*\.json$/i.test(f));
    if (!files.length) return;
    fs.mkdirSync(dir, { recursive: true });
    files.forEach(f => {
      try { fs.copyFileSync(path.join(root, f), path.join(dir, f)); }
      catch (e) { logError('backup copy ' + f, e); }
    });
    logInfo('backup', stamp + ' (' + files.length + ' files)');
    // Prune old snapshots — only date-named dirs inside our backups folder
    const snaps = fs.readdirSync(bakRoot).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    while (snaps.length > BACKUP_KEEP) {
      const old = snaps.shift();
      try { fs.rmSync(path.join(bakRoot, old), { recursive: true, force: true }); }
      catch (e) { logError('backup prune ' + old, e); }
    }
  } catch (e) { logError('backupSharedJSON', e); }
}

// ── Live updates ─────────────────────────────────────────────────────────────
// The management dashboard has to reflect what the rest of the shop is doing,
// and OneDrive delivers other techs' work as plain file writes into the shared
// folder. Watch it and nudge the renderer when a shared store changes.
// Debounced hard: one OneDrive sync fires several events per file, and this
// machine's own writes land here too.
let _watcher = null;
let _watchTimer = null;
function stopSharedWatch() {
  if (_watchTimer) { clearTimeout(_watchTimer); _watchTimer = null; }
  if (_watcher) { try { _watcher.close(); } catch (_) {} _watcher = null; }
}
function startSharedWatch() {
  stopSharedWatch();
  const root = sharepointBase();
  try {
    _watcher = fs.watch(root, { persistent: false }, (_evt, filename) => {
      // .tmp files from writeJSONSafe don't match, so we only fire once the
      // rename has landed and the file is actually readable.
      if (!filename || !/^sf-.*\.json$/i.test(String(filename))) return;
      if (_watchTimer) clearTimeout(_watchTimer);
      _watchTimer = setTimeout(() => {
        _watchTimer = null;
        if (win && !win.isDestroyed()) win.webContents.send('shared-data-changed');
      }, 1200);
    });
    _watcher.on('error', e => logError('shared watch', e));
    logInfo('watch', 'watching ' + root);
  } catch (e) { logError('startSharedWatch', e); }
}

app.whenReady().then(() => {
  logInfo('startup', 'v' + currentVersion());
  createWindow();
  setTimeout(backupSharedJSON, 3000);
  setTimeout(startSharedWatch, 3500);
});
app.on('before-quit', stopSharedWatch);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

// ── IPC: config ──────────────────────────────────────────────────────────────
// Deliberately omits adminPinHash — the renderer has no use for it, and
// anything returned here is readable in DevTools.
ipcMain.handle('get-config', () => {
  const cfg = loadConfig();
  return { sharepointPath: cfg.sharepointPath, pinIsDefault: cfg.pinIsDefault };
});

// ── IPC: equipment DB ────────────────────────────────────────────────────────
ipcMain.handle('get-equipment',  ()           => loadEquipment());
ipcMain.handle('save-equipment', (_evt, list) => {
  if (!Array.isArray(list)) return err('save-equipment: payload must be an array');
  if (!saveEquipment(list)) return err('failed to write equipment file');
  // The equipment DB is a bare array, so there's nowhere to stamp without
  // changing its shape — log who changed it instead. This is the PIN-gated
  // master list; knowing who edited it matters more than most writes here.
  logInfo('equipment', list.length + ' units saved by ' + IDENTITY.savedBy + ' on ' + IDENTITY.savedPc);
  return ok();
});

// ── IPC: service history ─────────────────────────────────────────────────────
ipcMain.handle('get-history', () => readShardedArray('history').sort(byDateThenSaved));
ipcMain.handle('append-history', (_evt, entry) => {
  if (!entry || typeof entry !== 'object') return err('append-history: invalid entry');
  const stamped = appendShard('history', entry);
  if (!stamped) return err('failed to write history file');
  // Independent audit trail: if the shared JSON is ever clobbered by a sync
  // conflict, the local log still shows what this machine wrote and when.
  logInfo('history', (stamped.equipment || '?') + ' ' + (stamped.date || '') + ' by ' + stamped.savedBy);
  return ok();
});

// ── IPC: BIT inspections (CHP 108) ───────────────────────────────────────────
// sf-bit.json is an object keyed by "<unit>|<calendarYear>|<truck|trailer>" →
// one year-log record per unit per form type (matches the official CHP 108,
// where each 90-day inspection fills the next column on the same sheet).
// save-bit re-reads the file and sets only the given key, so two machines
// editing different units through OneDrive don't clobber each other.
ipcMain.handle('get-bit', () => readShardedKeyed('bit'));
ipcMain.handle('save-bit', (_evt, payload) => {
  if (!payload || typeof payload.key !== 'string' || !payload.key ||
      !payload.record || typeof payload.record !== 'object') {
    return err('save-bit: invalid payload');
  }
  // Not logged — BIT autosaves on an 800ms debounce and would flood main.log.
  return saveShardedKeyed('bit', payload.key, payload.record) ? ok() : err('failed to write BIT file');
});

// ── IPC: maintenance trackers ────────────────────────────────────────────────
// sf-trackers.json is an array of fully custom per-unit reminders:
//   { id, unit, name, intervalDays, intervalMiles, lastDate, lastMiles, notes }
// Due status is computed in the renderer from today's date + latest mileage.
ipcMain.handle('get-trackers', () => readShardedById('trackers'));
ipcMain.handle('upsert-tracker', (_evt, entry) => {
  if (!entry || typeof entry !== 'object' || !entry.id) return err('upsert-tracker: invalid entry');
  return upsertShard('trackers', entry) ? ok() : err('failed to write trackers file');
});
ipcMain.handle('delete-tracker', (_evt, id) => {
  if (!id) return err('delete-tracker: missing id');
  return deleteShard('trackers', id) ? ok() : err('failed to write trackers file');
});

// ── IPC: defect tracking ─────────────────────────────────────────────────────
// sf-defects.json is an array:
//   { id, unit, date, source ('BIT'|'Service'|'Manual'), item, desc,
//     reportedBy, status ('open'|'resolved'), resolvedDate, resolvedBy, resolution }
ipcMain.handle('get-defects', () => readShardedById('defects'));
ipcMain.handle('upsert-defect', (_evt, entry) => {
  if (!entry || typeof entry !== 'object' || !entry.id) return err('upsert-defect: invalid entry');
  return upsertShard('defects', entry) ? ok() : err('failed to write defects file');
});

// ── IPC: mileage tracking ────────────────────────────────────────────────────
ipcMain.handle('get-mileage', () => readShardedMap('mileage'));
ipcMain.handle('append-mileage', (_evt, payload) => {
  if (!payload || !payload.code || !payload.entry) return err('append-mileage: invalid payload');
  return appendShardMap('mileage', String(payload.code), payload.entry)
    ? ok() : err('failed to write mileage file');
});

// ── IPC: parts list ──────────────────────────────────────────────────────────
// sf-parts.json is an object keyed by job name → array of parts:
//   { "Brake Job": [ { part, desc, vendor, notes }, ... ], ... }
ipcMain.handle('get-parts', () => readJSONSafe(path.join(sharepointBase(), 'sf-parts.json')) || {});
ipcMain.handle('save-parts', (_evt, data) => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return err('save-parts: payload must be an object');
  const p = path.join(sharepointBase(), 'sf-parts.json');
  return writeJSONSafe(p, data) ? ok() : err('failed to write parts file');
});

// ── IPC: scan saved records ──────────────────────────────────────────────────
ipcMain.handle('scan-records', () => {
  const cfg = loadConfig();
  const root = (cfg.sharepointPath || '').trim();
  if (!root) return [];
  const results = [];
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory() && /^\d{4}-\d{2}$/.test(ent.name)) {
        const monthPath = path.join(root, ent.name);
        try {
          const files = fs.readdirSync(monthPath);
          for (const f of files) {
            if (f.toLowerCase().endsWith('.pdf')) {
              results.push({ month: ent.name, file: f, path: path.join(monthPath, f) });
            }
          }
        } catch (e) { logError('scan-records month ' + monthPath, e); }
      }
    }
  } catch (e) { logError('scan-records root', e); }
  return results.sort((a, b) => (b.month + b.file).localeCompare(a.month + a.file));
});

// ── IPC: focus restore (called from renderer after native confirm() dialogs) ─
ipcMain.handle('restore-focus', () => { restoreFocus(); return ok(); });

// ── IPC: open log folder (for support — techs send us their main.log) ───────
ipcMain.handle('open-log-folder', () => {
  try { shell.openPath(LOG_DIR); return ok({ path: LOG_DIR }); }
  catch (e) { logError('open-log-folder', e); return err(e); }
});

// ── IPC: open file / external link ───────────────────────────────────────────
ipcMain.handle('open-file', async (_evt, p) => {
  if (typeof p !== 'string' || !p) return err('open-file: invalid path');
  try { await shell.openPath(p); return ok(); }
  catch (e) { logError('open-file', e); return err(e); }
});
ipcMain.handle('open-external', (_evt, url) => {
  // Only allow http(s) — no file:// or javascript: schemes from the renderer
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return err('open-external: only http(s) URLs allowed');
  try { shell.openExternal(url); return ok(); }
  catch (e) { logError('open-external', e); return err(e); }
});

// ── IPC: admin PIN ───────────────────────────────────────────────────────────
// verify-pin is a yes/no question, not an operation — keep the boolean shape.
ipcMain.handle('verify-pin', (_evt, pin) => pinMatches(pin, loadConfig().adminPinHash));
ipcMain.handle('set-pin', (_evt, pin) => {
  if (typeof pin !== 'string' || !pin.trim()) return err('set-pin: PIN cannot be empty');
  const next = Object.assign({}, loadConfig(), { adminPinHash: hashPin(pin.trim()) });
  if (!saveConfig(next)) return err('failed to save config');
  logInfo('config', 'admin PIN changed by ' + IDENTITY.savedBy);
  return ok();
});

// ── IPC: restore from a daily backup ─────────────────────────────────────────
// backupSharedJSON has been snapshotting the shared JSONs every day, but until
// now recovering one meant talking someone through copying files in Explorer.
// Both handlers re-verify the PIN in main: the renderer gate is a UX
// convenience, not the security boundary.
const STAMP_RE = /^\d{4}-\d{2}-\d{2}$/;
ipcMain.handle('list-backups', (_evt, pin) => {
  if (!pinMatches(pin, loadConfig().adminPinHash)) return err('Incorrect PIN');
  try {
    const bakRoot = path.join(sharepointBase(), 'backups');
    if (!fs.existsSync(bakRoot)) return ok({ snapshots: [] });
    const snapshots = fs.readdirSync(bakRoot)
      .filter(d => STAMP_RE.test(d))
      .sort().reverse()
      .map(stamp => {
        let files = [];
        try { files = fs.readdirSync(path.join(bakRoot, stamp)).filter(f => /^sf-.*\.json$/i.test(f)); }
        catch (_) {}
        return { stamp, count: files.length, files };
      });
    return ok({ snapshots });
  } catch (e) { logError('list-backups', e); return err(e); }
});
ipcMain.handle('restore-backup', (_evt, payload) => {
  const stamp = payload && payload.stamp;
  if (!pinMatches(payload && payload.pin, loadConfig().adminPinHash)) return err('Incorrect PIN');
  if (!STAMP_RE.test(String(stamp || ''))) return err('restore-backup: invalid snapshot');
  try {
    const root = sharepointBase();
    const src = path.join(root, 'backups', stamp);
    if (!fs.existsSync(src)) return err('That snapshot no longer exists');
    const files = fs.readdirSync(src).filter(f => /^sf-.*\.json$/i.test(f));
    if (!files.length) return err('That snapshot has no data files in it');

    // Snapshot what's there now first — a restore is itself a destructive act,
    // and "we restored the wrong day" needs to be recoverable too.
    const safety = path.join(root, 'backups', 'pre-restore-' + new Date().toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(safety, { recursive: true });
    fs.readdirSync(root).filter(f => /^sf-.*\.json$/i.test(f)).forEach(f => {
      try { fs.copyFileSync(path.join(root, f), path.join(safety, f)); }
      catch (e) { logError('restore safety copy ' + f, e); }
    });

    let restored = 0;
    files.forEach(f => {
      try { fs.copyFileSync(path.join(src, f), path.join(root, f)); restored++; }
      catch (e) { logError('restore copy ' + f, e); }
    });
    logInfo('restore-backup', stamp + ' — ' + restored + '/' + files.length +
      ' files by ' + IDENTITY.savedBy + ' (safety copy: ' + path.basename(safety) + ')');
    if (restored !== files.length) return err('Restored ' + restored + ' of ' + files.length + ' files — check the log');
    return ok({ restored, safety: path.basename(safety) });
  } catch (e) { logError('restore-backup', e); return err(e); }
});

// ── Auto-update ──────────────────────────────────────────────────────────────
// Update channel is the same OneDrive folder used for equipment + PDFs.
// Publishing a new build (for NSIS-installed clients):
//   1. Drop the new "SF Service Record Setup <version>.exe" into
//      <SharePoint>/installers/
//   2. Edit <SharePoint>/app-version.json:
//        { "version": "1.2.1",
//          "installer": "installers/SF Service Record Setup 1.2.1.exe",
//          "notes": "...", "mandatory": false }
// On launch the app reads its own package.json version, compares against the
// manifest, and (if newer) prompts via a modal. Install Now copies the
// installer to %TEMP%, spawns updater.bat (which waits for the app to quit,
// then runs the installer), and quits. The NSIS assisted installer upgrades
// in place and relaunches the app (runAfterFinish). User data lives in
// %APPDATA%, so upgrades preserve config/equipment/history.
function currentVersion() {
  try { return require('./package.json').version || '0.0.0'; }
  catch (_) { return '0.0.0'; }
}
function compareVersions(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}
// check-update returns ok() with an `available` field. Reasons like
// 'no-sharepoint' / 'no-manifest' are not errors — they're normal states.
ipcMain.handle('check-update', () => {
  try {
    const cfg = loadConfig();
    const root = (cfg.sharepointPath || '').trim();
    const current = currentVersion();
    if (!root) return ok({ available: false, current, reason: 'no-sharepoint' });
    const manifest = readJSONSafe(path.join(root, 'app-version.json'));
    if (!manifest || !manifest.version || !manifest.installer) {
      return ok({ available: false, current, reason: 'no-manifest' });
    }
    const installerPath = path.join(root, manifest.installer);
    if (!fs.existsSync(installerPath)) {
      return ok({ available: false, current, reason: 'installer-missing' });
    }
    const newer = compareVersions(manifest.version, current) > 0;
    return ok({
      available: newer,
      current,
      latest: manifest.version,
      notes: manifest.notes || '',
      mandatory: !!manifest.mandatory,
      installerPath
    });
  } catch (e) { logError('check-update', e); return err(e); }
});
ipcMain.handle('apply-update', (_evt, installerPath) => {
  try {
    if (typeof installerPath !== 'string' || !installerPath || !fs.existsSync(installerPath)) {
      return err('apply-update: installer missing or invalid');
    }
    // Copy the installer locally first — on the shared folder it may be a
    // cloud-only OneDrive placeholder, and running it from there can stall or
    // fail. copyFileSync forces hydration into %TEMP%.
    const tmpInstaller = path.join(os.tmpdir(), 'sf-service-record-setup.exe');
    fs.copyFileSync(installerPath, tmpInstaller);
    const srcUpdater = path.join(__dirname, 'updater.bat');
    const tmpUpdater = path.join(os.tmpdir(), 'sf-service-record-updater.bat');
    fs.copyFileSync(srcUpdater, tmpUpdater);
    const child = spawn('cmd.exe', ['/c', 'start', '""', '/min', tmpUpdater, tmpInstaller], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
    logInfo('apply-update', 'spawned installer ' + tmpInstaller);
    setTimeout(() => app.quit(), 250);
    return ok();
  } catch (e) { logError('apply-update', e); return err(e); }
});

// ── IPC: pick SharePoint folder ──────────────────────────────────────────────
ipcMain.handle('pick-sharepoint-folder', async () => {
  try {
    const result = await dialog.showOpenDialog(win, {
      title: 'Select your SharePoint / OneDrive Sync Folder for Service Records',
      properties: ['openDirectory', 'createDirectory']
    });
    restoreFocus();
    if (result.canceled || !result.filePaths.length) return cancelled();
    const cfg = loadConfig();
    cfg.sharepointPath = result.filePaths[0];
    if (!saveConfig(cfg)) return err('failed to save config');
    logInfo('pick-sharepoint-folder', result.filePaths[0]);
    startSharedWatch();  // follow the new folder
    return ok({ path: result.filePaths[0] });
  } catch (e) { logError('pick-sharepoint-folder', e); return err(e); }
});

// ── IPC: upload scan ─────────────────────────────────────────────────────────
// Older techs upload a phone photo or scan of a paper service record.
// One dialog (pick the source file), then auto-named + auto-placed in the
// SharePoint YYYY-MM subfolder. No second "where do you want to save?"
// prompt — that confuses non-technical users.
ipcMain.handle('upload-scan', async (_evt, payload) => {
  const { equipment, date } = payload || {};
  const cfg = loadConfig();

  const pick = await dialog.showOpenDialog(win, {
    title: 'Select Picture or PDF of Service Record',
    properties: ['openFile'],
    filters: [
      { name: 'Pictures & PDFs', extensions: ['jpg','jpeg','png','gif','bmp','webp','heic','heif','tiff','pdf'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  restoreFocus();
  if (pick.canceled || !pick.filePaths.length) return cancelled();

  const srcPath  = pick.filePaths[0];
  const ext      = path.extname(srcPath).toLowerCase() || '.jpg';
  const safeDate = sanitizeDate(date);
  const safeEq   = sanitizeFileFragment(equipment, 'scan');
  const baseName = safeDate + '_' + safeEq + '_scan';

  let destPath;

  if (cfg.sharepointPath && cfg.sharepointPath.trim()) {
    // Auto-save into SharePoint monthly folder, no second dialog
    const monthDir = path.join(cfg.sharepointPath.trim(), safeDate.slice(0, 7));
    try {
      fs.mkdirSync(monthDir, { recursive: true });
    } catch (e) {
      logError('upload-scan mkdir', e);
      return err('Cannot create folder:\n' + monthDir + '\n\n' + e.message);
    }
    // Auto-increment if a file with this name already exists this day
    destPath = path.join(monthDir, baseName + ext);
    let n = 2;
    while (fs.existsSync(destPath) && n <= 99) {
      destPath = path.join(monthDir, baseName + '_' + n + ext);
      n++;
    }
  } else {
    // SharePoint not yet configured — fall back to save dialog
    const savePick = await dialog.showSaveDialog(win, {
      title: 'Save Picture (set up SharePoint to skip this step)',
      defaultPath: path.join(os.homedir(), 'Desktop', baseName + ext),
      filters: [
        { name: 'Same type as source', extensions: [ext.replace('.', '')] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });
    restoreFocus();
    if (savePick.canceled) return cancelled();
    destPath = savePick.filePath;
  }

  try {
    fs.copyFileSync(srcPath, destPath);
    // Intentionally do NOT call shell.showItemInFolder — Explorer steals
    // focus from the renderer on Windows, leaving text fields unresponsive.
    // Techs can browse uploaded scans via the Records button in the toolbar.
    logInfo('upload-scan', destPath);
    return ok({ path: destPath });
  } catch (e) {
    logError('upload-scan copy', e);
    return err(e);
  }
});

// ── IPC: save PDF ────────────────────────────────────────────────────────────
ipcMain.handle('save-pdf', async (_evt, payload) => {
  const { equipment, date } = payload || {};
  const cfg = loadConfig();

  const safeDate = sanitizeDate(date);
  const safeEq   = sanitizeFileFragment(equipment, 'service-record');
  const filename = safeDate + '_' + safeEq + '.pdf';

  let destPath;
  if (cfg.sharepointPath && cfg.sharepointPath.trim()) {
    const monthDir = path.join(cfg.sharepointPath.trim(), safeDate.slice(0, 7));
    try {
      fs.mkdirSync(monthDir, { recursive: true });
    } catch (e) {
      logError('save-pdf mkdir', e);
      return err('Cannot create folder:\n' + monthDir + '\n\n' + e.message);
    }
    destPath = path.join(monthDir, filename);
  } else {
    const pick = await dialog.showSaveDialog(win, {
      title: 'Save Service Record PDF',
      defaultPath: path.join(os.homedir(), 'Desktop', filename),
      filters: [{ name: 'PDF Files', extensions: ['pdf'] }]
    });
    restoreFocus();
    if (pick.canceled) return cancelled();
    destPath = pick.filePath.toLowerCase().endsWith('.pdf')
      ? pick.filePath
      : pick.filePath + '.pdf';
  }

  try {
    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'Letter',
      landscape: !!(payload && payload.landscape),
      marginsType: 0,
      headerFooterEnabled: false
    });
    fs.writeFileSync(destPath, pdf);
    // Intentionally do NOT call shell.showItemInFolder — Explorer steals
    // focus from the renderer on Windows, leaving text fields unresponsive.
    // Techs can browse saved PDFs via the Records button in the toolbar.
    logInfo('save-pdf', destPath);
    return ok({ path: destPath });
  } catch (e) {
    logError('save-pdf printToPDF', e);
    return err(e);
  }
});

// Open the native print dialog for the current page. The renderer keeps its
// print view active while this runs so the printout matches the saved PDF.
// success is false if the tech cancels the dialog or has no printer — not an error.
ipcMain.handle('print-page', (_evt, opts) => {
  const landscape = !!(opts && opts.landscape);
  return new Promise(resolve => {
    win.webContents.print({ silent: false, printBackground: true, pageSize: 'Letter', landscape }, (success, failureReason) => {
      restoreFocus();
      if (!success && failureReason && failureReason !== 'cancelled') logError('print-page', failureReason);
      resolve({ ok: success });
    });
  });
});
