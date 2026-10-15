// Backup of THIS device's training history to the person's own Google Drive.
//
// One-way on purpose: this device writes one JSON file and never reads it
// back. That is all a reader of the file needs (Taylor's training desk reads
// it to see his strength work), and it sidesteps the two ways a two-way sync
// loses data — deleted sets coming back, and an older copy overwriting a newer
// edit (ROADMAP "Agreed next" #2). IndexedDB stays the live store: logging a
// set never waits on the network, and nothing here can change a logged set.
//
// The file is exportAll()'s format plus `deviceId`, written to one fixed name,
// overwritten in place each time, so a reader always finds it at one path.
//
// How sign-in works, and its one real limit: the app has no server, so it uses
// Google's browser token flow. A token lasts about an hour and a new one can
// only be requested from a tap (browsers block the Google window otherwise).
// So: after "Connect", backups run on their own while the token is live; when
// it has lapsed, changes wait, and the next "Start workout" tap fetches a new
// token (Google's window opens and closes by itself once he has agreed before)
// and saves what was waiting. Nothing about this is silent: the History tab
// says what is waiting, and Today says so when something is actually wrong.
//
// Access is the narrowest Drive scope there is (drive.file): the app can see
// and change only files it created. It cannot read anything else in Drive.
// The client ID below is public by design (it identifies the app, not a
// person). The token lives in memory only and is never stored or committed.

import { exportAll, onDataChange } from './db.js';
import { APP_VERSION } from './version.js';

// Google OAuth client ID (Google Auth Platform → Clients, "Exercise App web").
// Empty means the feature is not set up, and the app shows nothing about it.
export const CLIENT_ID = '';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FILE_NAME = 'exercise_app_backup.json';
const GIS_SRC = 'https://accounts.google.com/gsi/client';
const API = 'https://www.googleapis.com';
const DEBOUNCE_MS = 3000;
// Changes waiting longer than this are no longer "will save soon": Today starts
// saying so. A dead backup must never look like a quiet week.
export const PENDING_ALERT_MS = 2 * 24 * 60 * 60 * 1000;

// Per-device settings. Nothing secret lives here.
const K = {
  enabled: 'driveBackup.enabled',
  fileId: 'driveBackup.fileId',
  deviceId: 'driveBackup.deviceId',
  account: 'driveBackup.account',
  lastOkAt: 'driveBackup.lastOkAt',
  lastError: 'driveBackup.lastError',
  pendingSince: 'driveBackup.pendingSince',
  foreign: 'driveBackup.foreignDevice',
  createdParent: 'driveBackup.createdParent',
  parents: 'driveBackup.parents',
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
  let parents = [];
  try { parents = JSON.parse(store.get(K.parents) || '[]'); } catch { /* ignore */ }
  const created = store.get(K.createdParent);
  return {
    available: isAvailable(),
    enabled: isEnabled(),
    signedIn: !!validToken(),
    lastOkAt: Number(store.get(K.lastOkAt)) || null,
    lastError,                                       // { message, at } or null
    pendingSince: Number(store.get(K.pendingSince)) || null,
    foreignDevice: store.get(K.foreign),             // label of the other device, or null
    // Still in the folder it was created in (My Drive): worth telling the
    // person once that the file can be moved and the app will follow it.
    stillWhereCreated: !!created && parents.includes(created),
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

// Background saves that fail for lack of signal are waiting, not failing, so
// they don't raise an alarm. A tap that fails always says why.
function recordError(e, fromTap = false) {
  if (!fromTap && e?.kind === 'offline') return;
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
  const config = {
    client_id: CLIENT_ID,
    scope: SCOPE,
    callback: (resp) => {
      const p = pendingToken;
      pendingToken = null;
      if (!resp || resp.error || !resp.access_token) {
        p?.reject(new DriveError(resp?.error_description || resp?.error || 'Google did not grant access', 'auth'));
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
      p?.reject(new DriveError(msg, 'auth'));
    },
  };
  const account = store.get(K.account);
  if (account) config.login_hint = account;   // skips the account chooser next time
  tokenClient = window.google.accounts.oauth2.initTokenClient(config);
  return tokenClient;
}

// MUST run synchronously inside a click handler, before any await: the
// browser only lets the Google window open as the direct result of a tap.
function requestToken() {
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
  pendingToken = { resolve, reject, promise };
  ensureClient().requestAccessToken({ prompt: '' });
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

function multipart(meta, content) {
  const boundary = `exercise-app-${crypto.randomUUID()}`;
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${content}\r\n` +
    `--${boundary}--`;
  return { body, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` } };
}

const FILE_FIELDS = 'id,parents,trashed,appProperties';

async function findExisting() {
  const fileId = store.get(K.fileId);
  if (fileId) {
    try {
      const f = await api(`/drive/v3/files/${encodeURIComponent(fileId)}?fields=${FILE_FIELDS}&supportsAllDrives=true`);
      if (f && !f.trashed) return f;
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  // Not known on this device yet (or deleted): look for one this app made,
  // e.g. from another device. drive.file only ever lists the app's own files.
  // Search shared drives too, in case the file was moved into one; fall back
  // to the plain search if this account or scope won't allow that.
  const q = encodeURIComponent(`name = '${FILE_NAME}' and trashed = false`);
  const base = `/drive/v3/files?q=${q}&fields=files(${FILE_FIELDS})&spaces=drive`;
  let found;
  try {
    found = await api(`${base}&corpora=allDrives&includeItemsFromAllDrives=true&supportsAllDrives=true`);
  } catch (e) {
    if (e.status !== 400 && e.status !== 403) throw e;
    found = await api(base);
  }
  return found?.files?.[0] ?? null;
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
      const existing = await findExisting();
      const theirs = existing?.appProperties?.deviceId;
      if (existing && theirs && theirs !== deviceId() && !force) {
        // Another device wrote the file last. Overwriting it silently would
        // swap one device's history for another's, so this device stops and
        // asks. (Phone and desktop each keep their own history until real
        // sync exists.)
        store.set(K.fileId, existing.id);
        store.set(K.foreign, existing.appProperties.deviceLabel || 'another device');
        notify();
        return false;
      }

      const { exercises, workouts, sets, ...meta } = await exportAll();
      const content = JSON.stringify(
        { ...meta, deviceId: deviceId(), exercises, workouts, sets }, null, 2);
      const props = { appProperties: { deviceId: deviceId(), deviceLabel: deviceLabel(), appVersion: APP_VERSION } };
      let saved;
      if (existing) {
        const { body, headers } = multipart(props, content);
        saved = await api(`/upload/drive/v3/files/${encodeURIComponent(existing.id)}` +
          '?uploadType=multipart&supportsAllDrives=true&fields=id,parents', { method: 'PATCH', headers, body });
      } else {
        const { body, headers } = multipart({ name: FILE_NAME, mimeType: 'application/json', ...props }, content);
        saved = await api('/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,parents',
          { method: 'POST', headers, body });
        store.set(K.createdParent, saved?.parents?.[0] || '');
      }

      store.set(K.fileId, saved.id);
      store.set(K.parents, JSON.stringify(saved.parents || []));
      store.set(K.lastOkAt, String(Date.now()));
      store.del(K.lastError);
      store.del(K.foreign);
      // Only clear "waiting" if nothing changed while this save was running.
      if (changeSeq === seqAtStart) store.del(K.pendingSince);
      else rerun = true;
      return true;
    } catch (e) {
      if (e.kind === 'token') { /* waits for the next tap */ } else recordError(e);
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
  schedule();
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
// backup on and no live token, this opens Google's window, then saves
// whatever was waiting. Never throws, and never holds up the click's own work.
export function onWorkoutTap() {
  if (!isEnabled() || validToken()) return;
  requestToken()
    .then(() => { if (store.get(K.pendingSince)) schedule(); else notify(); })
    .catch((e) => { recordError(e); notify(); });
}

// "Turn off on this device". Forgets the token and stops backing up here.
// Does not delete the Drive file and does not revoke Google access for other
// devices; the file id is kept so turning it back on reuses the same file.
export function disconnect() {
  store.del(K.enabled);
  store.del(K.pendingSince);
  store.del(K.lastError);
  store.del(K.foreign);
  token = null;
  clearTimeout(timer);
  notify();
}

// The Google account used, so the next token request can skip the account
// chooser. Best effort; the backup works without it.
async function rememberAccount() {
  try {
    const about = await api('/drive/v3/about?fields=user(emailAddress)');
    const email = about?.user?.emailAddress;
    if (email) { store.set(K.account, email); tokenClient = null; }
  } catch { /* fine without it */ }
}

export function initDriveBackup() {
  if (!isAvailable()) return;
  onDataChange(onChange);
  if (isEnabled()) preload();
  window.addEventListener('online', () => { if (isEnabled()) preload(); });
}
