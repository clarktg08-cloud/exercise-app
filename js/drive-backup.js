// Backup of THIS device's training history to the person's own Google Drive.
//
// One-way on purpose: this device writes and never reads back. That is all a
// reader needs (Taylor's training desk reads these files to see his strength
// work), and it sidesteps the two ways a two-way sync loses data — deleted
// sets coming back, and an older copy overwriting a newer edit (ROADMAP
// "Agreed next" #2). IndexedDB stays the live store: logging a set never waits
// on the network, and nothing here can change a logged set.
//
// What lands in Drive, in a folder the app creates ("Exercise App"), both
// files overwritten in place on every save so readers always find one path:
//   exercise_app_backup.json — exportAll()'s format plus `deviceId`. Complete,
//                              restorable, for programs.
//   exercise_app_sets.csv    — one row per set with names spelled out, for
//                              people and AI to read at a glance (the same idea
//                              as the Sessions App's CSV mirror and the Garmin
//                              CSVs his training desk already reads).
// The folder is created in My Drive; the person can move it anywhere and the
// app keeps writing into it by id.
//
// Sign-in, and its limit: no server, so this uses Google's browser token flow.
// A token lasts about an hour, and a new one can only be requested right after
// a tap (browsers block Google's window otherwise). Like the Sessions App, a
// change made by a tap (logging a set) renews it quietly — prompt 'none' with
// the remembered account, no window to answer. If Google insists on showing
// something, the change waits, the next "Start workout" tap asks normally, and
// History says what is waiting. Today speaks up when something is actually
// wrong. Never silent: a backup that quietly stopped must not look like a
// quiet week (the Sessions App lost two days of data exactly that way).
//
// Access is the narrowest Drive scope there is (drive.file): the app can see
// and change only what it created. The client ID below is public by design (it
// identifies the app, not a person). The token lives in memory only.

import { exportAll, onDataChange } from './db.js';
import { APP_VERSION } from './version.js';

// Google OAuth client ID (Google Auth Platform → Clients, "Exercise App web").
// Empty means the feature is not set up, and the app shows nothing about it.
export const CLIENT_ID = '';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = 'Exercise App';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const JSON_NAME = 'exercise_app_backup.json';
const CSV_NAME = 'exercise_app_sets.csv';
const GIS_SRC = 'https://accounts.google.com/gsi/client';
const API = 'https://www.googleapis.com';
const DEBOUNCE_MS = 3000;
// Changes waiting longer than this are no longer "will save soon": Today starts
// saying so.
export const PENDING_ALERT_MS = 2 * 24 * 60 * 60 * 1000;

// Per-device settings. Nothing secret lives here.
const K = {
  enabled: 'driveBackup.enabled',
  fileId: 'driveBackup.fileId',
  csvId: 'driveBackup.csvId',
  folderId: 'driveBackup.folderId',
  deviceId: 'driveBackup.deviceId',
  account: 'driveBackup.account',
  lastOkAt: 'driveBackup.lastOkAt',
  lastError: 'driveBackup.lastError',
  pendingSince: 'driveBackup.pendingSince',
  foreign: 'driveBackup.foreignDevice',
  createdParent: 'driveBackup.createdParent',
  folderParents: 'driveBackup.folderParents',
};

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

class DriveError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

// ---------- status ----------

const statusListeners = new Set();
export function onStatusChange(fn) {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}
function notify() {
  for (const fn of statusListeners) {
    try { fn(); } catch (e) { console.error(e); }
  }
}

export function isAvailable() { return CLIENT_ID !== ''; }
export function isEnabled() { return isAvailable() && store.get(K.enabled) === '1'; }

export function status() {
  let lastError = null;
  try { lastError = JSON.parse(store.get(K.lastError) || 'null'); } catch { /* ignore */ }
  let folderParents = [];
  try { folderParents = JSON.parse(store.get(K.folderParents) || '[]'); } catch { /* ignore */ }
  const created = store.get(K.createdParent);
  return {
    available: isAvailable(),
    enabled: isEnabled(),
    signedIn: !!validToken(),
    lastOkAt: Number(store.get(K.lastOkAt)) || null,
    lastError,                                       // { message, at } or null
    pendingSince: Number(store.get(K.pendingSince)) || null,
    foreignDevice: store.get(K.foreign),             // label of the other device, or null
    // The folder is still where the app made it (My Drive): worth telling the
    // person once that it can be moved and the app will follow it.
    stillWhereCreated: !!created && folderParents.includes(created),
  };
}

// Something worth interrupting Today for: a real failure, another device's
// file in the way, or changes that have waited too long. Not "offline".
export function needsAttention() {
  if (!isEnabled()) return false;
  const s = status();
  if (s.lastError || s.foreignDevice) return true;
  return !!s.pendingSince && Date.now() - s.pendingSince > PENDING_ALERT_MS;
}

// Background saves that fail for lack of signal or sign-in are waiting, not
// failing, so they don't raise an alarm. A tap that fails always says why.
function recordError(e, fromTap = false) {
  if (!fromTap && (e?.kind === 'offline' || e?.kind === 'token')) return;
  store.set(K.lastError, JSON.stringify({ message: e?.message || String(e), at: Date.now() }));
}

function deviceId() {
  let id = store.get(K.deviceId);
  if (!id) { id = crypto.randomUUID(); store.set(K.deviceId, id); }
  return id;
}

function deviceLabel() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'an iPhone';
  if (/iPad/.test(ua)) return 'an iPad';
  if (/Android/.test(ua)) return 'an Android phone';
  if (/Windows/.test(ua)) return 'a Windows computer';
  if (/Macintosh/.test(ua)) return 'a Mac';
  return 'another device';
}

// ---------- Google sign-in (token flow, browser only) ----------

let tokenClient = null;
let token = null;              // { value, expiresAt } — memory only
let pendingToken = null;       // the request in flight, if any

function gisReady() { return !!window.google?.accounts?.oauth2; }

// Load Google's sign-in script ahead of time, so a later tap can open the
// Google window immediately. A tap's permission to open a window runs out if
// the script still has to download first.
export function preload() {
  if (!isAvailable() || gisReady() || document.getElementById('gis-script')) return;
  const s = document.createElement('script');
  s.id = 'gis-script';
  s.src = GIS_SRC;
  s.async = true;
  s.onerror = () => s.remove();          // offline: try again on the next preload
  s.onload = () => notify();
  document.head.append(s);
}

function validToken() {
  return token && token.expiresAt - 60000 > Date.now() ? token.value : null;
}

function ensureClient() {
  if (tokenClient) return tokenClient;
  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID,
    scope: SCOPE,
    callback: (resp) => {
      const p = pendingToken;
      pendingToken = null;
      if (!resp || resp.error || !resp.access_token) {
        p?.reject(new DriveError(resp?.error_description || resp?.error || 'Google did not grant access',
          p?.silent ? 'token' : 'auth'));
        return;
      }
      token = { value: resp.access_token, expiresAt: Date.now() + (Number(resp.expires_in) || 3600) * 1000 };
      p?.resolve(token.value);
    },
    error_callback: (err) => {
      const p = pendingToken;
      pendingToken = null;
      const msg = err?.type === 'popup_closed' ? 'The Google window was closed before finishing'
        : err?.type === 'popup_failed_to_open' ? 'The browser blocked the Google window'
          : (err?.message || 'Google sign-in failed');
      p?.reject(new DriveError(msg, p?.silent ? 'token' : 'auth'));
    },
  });
  return tokenClient;
}

// MUST run synchronously inside a click handler (or straight after one),
// before any slow await: the browser only lets the Google window open as the
// result of a tap. `silent` asks Google not to show anything (prompt 'none'),
// which works once he has agreed before and the account is remembered.
function requestToken({ silent = false } = {}) {
  const have = validToken();
  if (have) return Promise.resolve(have);
  if (!gisReady()) {
    preload();
    return Promise.reject(new DriveError('Google sign-in is still loading. Try again in a moment.', 'offline'));
  }
  if (pendingToken) return pendingToken.promise;
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  pendingToken = { resolve, reject, promise, silent };
  const opts = { prompt: silent ? 'none' : '' };
  const account = store.get(K.account);
  // The remembered account, so Google reissues for the SAME account without an
  // account chooser. Sent under both names Google's library has used.
  if (account) { opts.hint = account; opts.login_hint = account; }
  ensureClient().requestAccessToken(opts);
  return promise;
}

// ---------- Drive calls ----------

async function api(path, { method = 'GET', headers = {}, body } = {}) {
  const value = validToken();
  if (!value) throw new DriveError('Not signed in to Google right now', 'token');
  let res;
  try {
    res = await fetch(API + path, { method, headers: { Authorization: `Bearer ${value}`, ...headers }, body });
  } catch {
    throw new DriveError('No connection', 'offline');
  }
  if (res.status === 401) {
    token = null;
    throw new DriveError('Google sign-in expired', 'token');
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.error?.message || ''; } catch { /* not JSON */ }
    const err = new DriveError(`Google Drive answered ${res.status}${detail ? `: ${detail}` : ''}`, 'http');
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

function multipart(meta, content, type) {
  const boundary = `exercise-app-${crypto.randomUUID()}`;
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\n\r\n${content}\r\n` +
    `--${boundary}--`;
  return { body, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` } };
}

const FIELDS = 'id,parents,trashed,appProperties';

async function getById(key) {
  const id = store.get(key);
  if (!id) return null;
  try {
    const f = await api(`/drive/v3/files/${encodeURIComponent(id)}?fields=${FIELDS}&supportsAllDrives=true`);
    return f && !f.trashed ? f : null;
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

// drive.file only ever lists what this app made, so a name is unambiguous
// enough. Shared drives are searched too in case it was moved into one; the
// plain search is the fallback if this account or scope won't allow that.
async function findByName(name, mime) {
  const q = encodeURIComponent(`name = '${name}' and trashed = false${mime ? ` and mimeType = '${mime}'` : ''}`);
  const base = `/drive/v3/files?q=${q}&fields=files(${FIELDS})&spaces=drive`;
  let found;
  try {
    found = await api(`${base}&corpora=allDrives&includeItemsFromAllDrives=true&supportsAllDrives=true`);
  } catch (e) {
    if (e.status !== 400 && e.status !== 403) throw e;
    found = await api(base);
  }
  return found?.files?.[0] ?? null;
}

async function ensureFolder() {
  const folder = (await getById(K.folderId)) ?? (await findByName(FOLDER_NAME, FOLDER_MIME));
  if (folder) { store.set(K.folderId, folder.id); return folder.id; }
  const made = await api('/drive/v3/files?supportsAllDrives=true&fields=id,parents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_MIME }),
  });
  store.set(K.folderId, made.id);
  store.set(K.createdParent, made.parents?.[0] || '');
  return made.id;
}

// Write one file: overwrite it in place if it exists, else create it in the
// app's folder. Returns the file as Drive now has it.
async function writeFile(existing, { name, type, content, appProperties }) {
  const props = appProperties ? { appProperties } : {};
  if (existing) {
    const { body, headers } = multipart(props, content, type);
    return api(`/upload/drive/v3/files/${encodeURIComponent(existing.id)}` +
      '?uploadType=multipart&supportsAllDrives=true&fields=id,parents', { method: 'PATCH', headers, body });
  }
  const folderId = await ensureFolder();
  const { body, headers } = multipart({ name, mimeType: type, parents: [folderId], ...props }, content, type);
  return api('/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,parents',
    { method: 'POST', headers, body });
}

// ---------- the CSV ----------

// A cell that starts with = + - @ is run as a formula by Sheets and Excel.
// Exercise names are typed by people, so neutralise those (Sessions App rule).
function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const two = (n) => String(n).padStart(2, '0');

// One row per set, oldest first, names spelled out. Blank means "not
// recorded": a blank weight_lb is a set with no measured load (band,
// bodyweight), which is NOT the same as a 0; a blank rpe was never rated.
// Sessions with no sets have no rows, so a "Start workout" tap with nothing
// logged never looks like training here.
export function setsCsv({ exercises, workouts, sets }) {
  const exById = Object.fromEntries(exercises.map((e) => [e.id, e]));
  const dayById = Object.fromEntries(workouts.map((w) => [w.id, w.date]));
  const rows = [['training_day', 'time', 'session_id', 'exercise', 'muscles', 'type',
    'reps', 'weight_lb', 'rpe', 'hold_sec', 'side', 'logged_at_utc']];
  for (const s of [...sets].sort((a, b) => a.loggedAt - b.loggedAt)) {
    const ex = exById[s.exerciseId];
    const at = new Date(s.loggedAt);
    rows.push([
      dayById[s.workoutId] ?? '', `${two(at.getHours())}:${two(at.getMinutes())}`, s.workoutId,
      ex?.name ?? '(deleted exercise)', (ex?.muscles ?? []).join('; '), ex?.load ?? '',
      s.reps, s.weight, s.rpe, s.durationSec, s.side, at.toISOString(),
    ]);
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

// ---------- backing up ----------

let changeSeq = 0;
let running = null;
let rerun = false;
let timer = null;

export function backupNow({ force = false } = {}) {
  if (running) { rerun = true; return running; }
  running = (async () => {
    const seqAtStart = changeSeq;
    try {
      const json = (await getById(K.fileId)) ?? (await findByName(JSON_NAME));
      const theirs = json?.appProperties?.deviceId;
      if (json && theirs && theirs !== deviceId() && !force) {
        // Another device wrote the backup last. Overwriting it silently would
        // swap one device's history for another's, so this device stops and
        // asks. (Phone and desktop each keep their own history.)
        store.set(K.fileId, json.id);
        store.set(K.foreign, json.appProperties.deviceLabel || 'another device');
        notify();
        return false;
      }
      const csv = (await getById(K.csvId)) ?? (await findByName(CSV_NAME));

      const data = await exportAll();
      const { exercises, workouts, sets, ...meta } = data;
      const appProperties = { deviceId: deviceId(), deviceLabel: deviceLabel(), appVersion: APP_VERSION };
      const savedJson = await writeFile(json, {
        name: JSON_NAME, type: 'application/json', appProperties,
        content: JSON.stringify({ ...meta, deviceId: deviceId(), exercises, workouts, sets }, null, 2),
      });
      store.set(K.fileId, savedJson.id);
      const savedCsv = await writeFile(csv, {
        name: CSV_NAME, type: 'text/csv', appProperties, content: setsCsv(data),
      });
      store.set(K.csvId, savedCsv.id);

      // Where the folder is now, for the "you can move it" note. Best effort.
      try {
        const folderId = store.get(K.folderId) || savedJson.parents?.[0];
        if (folderId) {
          const f = await api(`/drive/v3/files/${encodeURIComponent(folderId)}?fields=parents&supportsAllDrives=true`);
          store.set(K.folderParents, JSON.stringify(f?.parents || []));
        }
      } catch { /* the note is a nicety */ }

      store.set(K.lastOkAt, String(Date.now()));
      store.del(K.lastError);
      store.del(K.foreign);
      // Only clear "waiting" if nothing changed while this save was running.
      if (changeSeq === seqAtStart) store.del(K.pendingSince);
      else rerun = true;
      return true;
    } catch (e) {
      recordError(e);
      return false;
    } finally {
      running = null;
      notify();
      if (rerun) { rerun = false; schedule(); }
    }
  })();
  return running;
}

function schedule() {
  clearTimeout(timer);
  if (!isEnabled() || !validToken()) { notify(); return; }
  timer = setTimeout(() => { backupNow(); }, DEBOUNCE_MS);
}

function onChange() {
  changeSeq++;
  if (!isEnabled()) return;
  if (!store.get(K.pendingSince)) store.set(K.pendingSince, String(Date.now()));
  if (validToken()) { schedule(); return; }
  // A change made by a tap (a set just logged) may renew sign-in quietly.
  // Without a live tap the browser would block Google's window, so don't try.
  if (gisReady() && store.get(K.account) && navigator.userActivation?.isActive) {
    requestToken({ silent: true }).then(() => schedule()).catch(() => notify());
    return;
  }
  notify();
}

// ---------- entry points for the UI ----------

// The "Connect Google Drive" button. Starts synchronously (see requestToken).
export function connect() {
  const p = requestToken();
  return p.then(async () => {
    store.set(K.enabled, '1');
    store.del(K.lastError);
    await rememberAccount();
    return backupNow();
  }).catch((e) => { recordError(e, true); notify(); return false; });
}

// "Back up now", and "Save this device's history instead" (force).
export function backupFromTap({ force = false } = {}) {
  const p = requestToken();
  return p.then(() => backupNow({ force }))
    .catch((e) => { recordError(e, true); notify(); return false; });
}

// Call FIRST in a click the person makes anyway ("Start workout"). With
// backup on and no live token, this asks Google (its window closes by itself
// once he has agreed before), then saves whatever was waiting. Never throws,
// and never holds up the click's own work.
export function onWorkoutTap() {
  if (!isEnabled() || validToken()) return;
  requestToken()
    .then(() => { if (store.get(K.pendingSince)) schedule(); else notify(); })
    .catch((e) => { recordError(e); notify(); });
}

// "Turn off on this device". Forgets the token and stops backing up here.
// Does not delete anything in Drive and does not revoke Google access for
// other devices; the file ids are kept so turning it back on reuses them.
export function disconnect() {
  store.del(K.enabled);
  store.del(K.pendingSince);
  store.del(K.lastError);
  store.del(K.foreign);
  token = null;
  clearTimeout(timer);
  notify();
}

// The Google account used, so later token requests can skip the account
// chooser and renew quietly. Best effort; the backup works without it.
async function rememberAccount() {
  try {
    const about = await api('/drive/v3/about?fields=user(emailAddress)');
    const email = about?.user?.emailAddress;
    if (email) store.set(K.account, email);
  } catch { /* fine without it */ }
}

export function initDriveBackup() {
  if (!isAvailable()) return;
  onDataChange(onChange);
  if (isEnabled()) preload();
  window.addEventListener('online', () => { if (isEnabled()) preload(); });
}
