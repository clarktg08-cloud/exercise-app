// End-to-end checks for the Google Drive backup (js/drive-backup.js).
//
// Google is replaced by fakes, so this runs without anyone's account: a fake
// sign-in script stands in for accounts.google.com/gsi/client, and a fake
// Drive answers www.googleapis.com from memory. The app under test is the
// real one; only its client ID is swapped for a test value on the way in, so
// the feature switches on.
//
//   npx serve -l 8123 .          # in one terminal
//   npm i --no-save playwright && node tests/drive-backup.e2e.mjs
//
// Same rules as tests/e2e.mjs: visibility is asserted with computed style,
// not text, and the logged data is read back from IndexedDB.

import { chromium } from 'playwright';

const BASE = process.env.BASE_URL ?? 'http://localhost:8123/';
const EXECUTABLE = process.env.CHROME_PATH || undefined;

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) console.log(`  ok   ${name}`);
  else { failures++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  check(name, Object.is(actual, expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const isVisible = (locator) => locator.evaluate((node) => {
  const s = getComputedStyle(node);
  const r = node.getBoundingClientRect();
  return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' &&
    r.width > 0 && r.height > 0;
});

async function waitFor(pred, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

// ---------- fake Google ----------

const FAKE_GIS = `
  window.__gis = { requests: [], grant: true };
  window.google = { accounts: { oauth2: { initTokenClient(cfg) {
    return { requestAccessToken(opts = {}) {
      window.__gis.requests.push({ prompt: opts.prompt, hint: opts.hint || opts.login_hint || null });
      const n = window.__gis.requests.length;
      setTimeout(() => {
        if (window.__gis.grant) cfg.callback({ access_token: 'tok-' + n, expires_in: 3600, scope: cfg.scope });
        else cfg.error_callback({ type: 'popup_closed' });
      }, 20);
    } };
  } } } };`;

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const drive = {
  files: new Map(),     // id -> { id, name, mimeType, parents, appProperties, content, trashed }
  log: [],              // { method, path, auth }
  failNext: 0,          // HTTP status to fail the next upload with
  nextId: 1,
};
const uploads = () => drive.log.filter((r) => r.path.startsWith('/upload/'));
const byName = (name) => [...drive.files.values()].find((f) => f.name === name && !f.trashed);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
};

function parseMultipart(req) {
  const type = req.headers()['content-type'] || '';
  const boundary = /boundary=(.+)$/.exec(type)?.[1];
  const parts = (req.postData() || '').split(`--${boundary}`)
    .map((p) => p.replace(/^\r\n/, '')).filter((p) => p.trim() && p.trim() !== '--');
  const bodyOf = (p) => p.slice(p.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
  return { meta: JSON.parse(bodyOf(parts[0])), content: bodyOf(parts[1]) };
}

const metaOf = (f) => ({ id: f.id, parents: f.parents, trashed: f.trashed, appProperties: f.appProperties });

async function fakeDrive(route) {
  const req = route.request();
  const url = new URL(req.url());
  const method = req.method();
  if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  drive.log.push({ method, path: url.pathname, auth: req.headers().authorization });
  const json = (status, body) => route.fulfill({
    status, headers: { ...CORS, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  if (url.pathname === '/drive/v3/about') return json(200, { user: { emailAddress: 'taylor@business.test' } });

  const one = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
  if (one && method === 'GET') {
    const f = drive.files.get(decodeURIComponent(one[1]));
    return f ? json(200, metaOf(f)) : json(404, { error: { message: 'File not found' } });
  }
  if (url.pathname === '/drive/v3/files' && method === 'GET') {
    const q = url.searchParams.get('q') || '';
    const name = /name = '([^']+)'/.exec(q)?.[1];
    const mime = /mimeType = '([^']+)'/.exec(q)?.[1];
    const files = [...drive.files.values()]
      .filter((f) => !f.trashed && f.name === name && (!mime || f.mimeType === mime));
    return json(200, { files: files.map(metaOf) });
  }
  if (url.pathname === '/drive/v3/files' && method === 'POST') {          // folder
    const meta = JSON.parse(req.postData() || '{}');
    const id = `id-${drive.nextId++}`;
    drive.files.set(id, { id, name: meta.name, mimeType: meta.mimeType, parents: ['my-drive-root'],
      appProperties: meta.appProperties, content: null, trashed: false });
    return json(200, { id, parents: ['my-drive-root'] });
  }
  if (url.pathname.startsWith('/upload/drive/v3/files')) {
    if (drive.failNext) {
      const status = drive.failNext;
      drive.failNext = 0;
      return json(status, { error: { message: 'Backend Error' } });
    }
    const { meta, content } = parseMultipart(req);
    if (method === 'POST') {
      const id = `id-${drive.nextId++}`;
      const parents = meta.parents ?? ['my-drive-root'];
      drive.files.set(id, { id, name: meta.name, mimeType: meta.mimeType, parents,
        appProperties: meta.appProperties, content, trashed: false });
      return json(200, { id, parents });
    }
    const id = decodeURIComponent(url.pathname.split('/').pop());
    const f = drive.files.get(id);
    if (!f) return json(404, { error: { message: 'File not found' } });
    f.appProperties = { ...f.appProperties, ...meta.appProperties };
    f.content = content;
    return json(200, { id, parents: f.parents });
  }
  return json(400, { error: { message: `fake drive: unhandled ${method} ${url.pathname}` } });
}

const jsonFile = () => JSON.parse(byName('exercise_app_backup.json').content);
const csvRows = () => byName('exercise_app_sets.csv').content.trim().split('\n').map((l) => l.split(','));

// ---------- run ----------

const run = async () => {
  const browser = await chromium.launch(EXECUTABLE ? { executablePath: EXECUTABLE } : {});
  const ctx = await browser.newContext();
  await ctx.route('https://accounts.google.com/gsi/client', (r) =>
    r.fulfill({ status: 200, contentType: 'text/javascript', body: FAKE_GIS }));
  await ctx.route('https://www.googleapis.com/**', fakeDrive);
  // Switch the feature on with a test client ID, whatever the real one is.
  await ctx.route('**/js/drive-backup.js', async (r) => {
    const res = await r.fetch();
    const body = (await res.text())
      .replace(/export const CLIENT_ID = '[^']*';/, "export const CLIENT_ID = 'test-client.apps.googleusercontent.com';");
    await r.fulfill({ response: res, body });
  });

  const page = await ctx.newPage();
  page.on('pageerror', (e) => { failures++; console.log(`  FAIL page error — ${e.message}`); });
  page.on('dialog', (d) => d.accept());
  const db = (fn, arg) => page.evaluate(fn, arg);
  const setCount = () => db(async () => (await (await import('./js/db.js')).listSets()).length);

  await page.goto(BASE);
  await page.locator('#start-workout').waitFor();

  // One finished band set from five hours ago: real history (weight null, not
  // 0), but nothing live, so Today offers "Start workout" later on.
  await db(async () => {
    const m = await import('./js/db.js');
    const ex = (await m.listExercises()).find((e) => e.name === 'Band Pull-Apart');
    const at = Date.now() - 5 * 3600 * 1000;
    const w = { id: 'old-session', date: m.trainingDayKey(at), startedAt: at, endedAt: null, notes: '', plannedExerciseIds: [] };
    const raw = await new Promise((res) => { const r = indexedDB.open('exercise-app'); r.onsuccess = () => res(r.result); });
    await new Promise((res) => {
      const t = raw.transaction(['workouts', 'sets'], 'readwrite');
      t.objectStore('workouts').put(w);
      t.objectStore('sets').put({ id: 'old-set', workoutId: w.id, exerciseId: ex.id, reps: 15, weight: null,
        rpe: 7, durationSec: null, side: null, loggedAt: at });
      t.oncomplete = res;
    });
  });

  console.log('\nconnecting creates a folder holding the JSON and the CSV');
  await page.locator('.tab[data-tab="history"]').click();
  const card = page.locator('.drive-backup');
  await card.waitFor();
  check('backup card visible on History', await isVisible(card));
  const connectBtn = card.locator('button', { hasText: 'Connect Google Drive' });
  check('connect button visible', await isVisible(connectBtn));
  await connectBtn.click();
  check('both files written', await waitFor(() => byName('exercise_app_backup.json') && byName('exercise_app_sets.csv')));
  const folder = byName('Exercise App');
  check('an "Exercise App" folder was made', folder && folder.mimeType === FOLDER_MIME);
  eq('JSON is inside the folder', byName('exercise_app_backup.json').parents[0], folder?.id);
  eq('CSV is inside the folder', byName('exercise_app_sets.csv').parents[0], folder?.id);
  eq('JSON saved as JSON', byName('exercise_app_backup.json').mimeType, 'application/json');
  eq('CSV saved as CSV', byName('exercise_app_sets.csv').mimeType, 'text/csv');
  check('every Drive call carried the token', drive.log.every((r) => /^Bearer tok-\d+$/.test(r.auth || '')),
    JSON.stringify(drive.log.map((r) => r.auth)));
  const appVersion = await db(async () => (await import('./js/version.js')).APP_VERSION);
  let body = jsonFile();
  eq('JSON says which app version wrote it', body.appVersion, appVersion);
  check('JSON has a timestamp', !Number.isNaN(Date.parse(body.exportedAt)));
  check('JSON names the device', typeof body.deviceId === 'string' && body.deviceId.length > 10);
  eq('JSON holds the logged set', body.sets.length, 1);
  check('JSON keeps muscle tags', body.exercises.every((e) => Array.isArray(e.muscles)));
  check('JSON flags empty sessions', Array.isArray(body.emptyWorkoutIds));
  eq('Drive metadata names the same device', byName('exercise_app_backup.json').appProperties.deviceId, body.deviceId);
  let rows = csvRows();
  eq('CSV header', rows[0].join(','),
    'training_day,time,session_id,exercise,muscles,type,reps,weight_lb,rpe,hold_sec,side,logged_at_utc');
  eq('CSV has one row per set', rows.length - 1, 1);
  eq('CSV spells out the exercise', rows[1][3], 'Band Pull-Apart');
  eq('CSV: no load measured is blank, not 0', rows[1][7], '');
  eq('CSV keeps the RPE that was given', rows[1][8], '7');
  await page.waitForTimeout(200);
  check('card says it was saved', /Last saved to Drive just now/.test(await card.innerText()));
  check('card says the folder can be moved', /is in My Drive/.test(await card.innerText()));
  eq('account remembered for next time', await db(() => localStorage.getItem('driveBackup.account')),
    'taylor@business.test');

  console.log('\na change saves itself while signed in; moving the folder is followed');
  folder.parents = ['training-data-folder'];               // Taylor drags the folder into Training Data
  const before = uploads().length;
  await db(async () => {
    const m = await import('./js/db.js');
    const ex = (await m.listExercises()).find((e) => e.name === 'Squat');
    const w = await m.startWorkout(m.trainingDayKey());
    await m.logSet({ workoutId: w.id, exerciseId: ex.id, reps: 3, weight: 0 });
  });
  check('saved without a tap', await waitFor(() => uploads().length >= before + 2), `${uploads().length - before}`);
  eq('still just the folder and two files', drive.files.size, 3);
  eq('the new set is in the JSON', jsonFile().sets.length, 2);
  rows = csvRows();
  eq('the new set is in the CSV', rows.length - 1, 2);
  eq('CSV: weight 0 stays 0', rows.find((r) => r[3] === 'Squat')?.[7], '0');
  eq('CSV: an unrated set has a blank RPE', rows.find((r) => r[3] === 'Squat')?.[8], '');
  await page.locator('.tab[data-tab="today"]').click();
  await page.locator('.tab[data-tab="history"]').click();
  await card.waitFor();
  check('move hint gone once the folder was moved', !/is in My Drive/.test(await card.innerText()));

  console.log('\na failed save is loud, and logging is untouched');
  drive.failNext = 500;
  const sets0 = await setCount();
  await db(async () => {
    const m = await import('./js/db.js');
    const w = await m.getActiveWorkout();
    const ex = (await m.listExercises()).find((e) => e.name === 'Squat');
    await m.logSet({ workoutId: w.id, exerciseId: ex.id, reps: 3, weight: 0 });
  });
  await waitFor(async () => /failed/.test(await card.innerText()));
  const errLine = card.locator('.drive-line.warn').first();
  check('failure line visible on History', await isVisible(errLine));
  check('failure line is red', await errLine.evaluate((n) => getComputedStyle(n).color === 'rgb(220, 38, 38)'),
    await errLine.evaluate((n) => getComputedStyle(n).color));
  eq('the set was still logged', await setCount(), sets0 + 1);
  await page.locator('.tab[data-tab="today"]').click();
  const alert = page.locator('.drive-alert');
  check('Today shows the backup alert', await alert.count() === 1 && await isVisible(alert));
  await alert.click();
  await card.waitFor();
  await card.locator('button', { hasText: 'Back up now' }).click();
  check('Back up now recovers', await waitFor(async () => !/failed/.test(await card.innerText())));
  eq('JSON caught up', jsonFile().sets.length, 3);
  eq('CSV caught up', csvRows().length - 1, 3);
  await page.locator('.tab[data-tab="today"]').click();
  eq('Today alert gone after recovery', await page.locator('.drive-alert').count(), 0);

  console.log("\nanother device's file is never overwritten silently");
  byName('exercise_app_backup.json').appProperties = { deviceId: 'other-device', deviceLabel: 'an Android phone' };
  const beforeForeign = uploads().length;
  await db(async () => {
    const m = await import('./js/db.js');
    const ex = (await m.listExercises()).find((e) => e.name === 'Squat');
    await m.updateExercise({ ...ex, notes: 'changed while the file belongs to another device' });
  });
  await page.waitForTimeout(4000);
  eq('no upload over the other device', uploads().length, beforeForeign);
  await page.locator('.tab[data-tab="history"]').click();
  await card.waitFor();
  check('card names the other device', /last saved from an Android phone/.test(await card.innerText()));
  const takeOver = card.locator('button', { hasText: "Save this device's history instead" });
  check('take-over button visible', await isVisible(takeOver));
  await takeOver.click();
  check('take-over uploads', await waitFor(() => uploads().length > beforeForeign));
  eq('file is this device again', byName('exercise_app_backup.json').appProperties.deviceId, jsonFile().deviceId);
  check('card no longer warns', await waitFor(async () => !/another device|Android phone/.test(await card.innerText())));

  console.log('\nafter the token lapses, logging a set renews it quietly');
  await page.reload();                                     // the token lived in memory only
  await page.locator('.repeat-set').first().waitFor();
  const asked = (await db(() => window.__gis.requests.length));
  const beforeQuiet = uploads().length;
  await page.locator('.repeat-set').first().click();       // "+ Same": a real tap that logs a set
  check('the tap renewed sign-in', await waitFor(async () => (await db(() => window.__gis.requests.length)) > asked));
  const quiet = await db(() => window.__gis.requests.at(-1));
  eq('quietly: no Google window to answer', quiet.prompt, 'none');
  eq('for the remembered account', quiet.hint, 'taylor@business.test');
  check('the new set saved', await waitFor(() => uploads().length > beforeQuiet));
  eq('JSON matches the device', jsonFile().sets.length, await setCount());

  console.log('\nwithout a tap, changes wait for the next Start workout');
  await page.reload();
  await page.locator('.tab').first().waitFor();
  const gisBefore = await db(() => window.__gis?.requests.length ?? 0);
  const beforeLapse = uploads().length;
  // Playwright's evaluate() counts as a tap in Chrome's eyes, so the change is
  // made from a timer that fires after that "tap" has worn off (about 5 s).
  // It ends the live session, so Today offers Start workout afterwards.
  // Nothing may touch the page while waiting: every evaluate() is a fresh "tap".
  const deletedId = await db(async () => {
    const m = await import('./js/db.js');
    const w = await m.getActiveWorkout();
    setTimeout(() => {
      window.__tapLiveAtChange = navigator.userActivation.isActive;
      m.deleteWorkout(w.id);
    }, 6500);
    return w.id;
  });
  await page.waitForTimeout(6500 + 4500);
  eq('the change was made without a live tap', await db(() => window.__tapLiveAtChange), false);
  eq('nothing uploads without a token', uploads().length, beforeLapse);
  eq('and nothing asked Google without a tap', await db(() => window.__gis.requests.length), gisBefore);
  await page.locator('.tab[data-tab="history"]').click();
  await card.waitFor();
  check('card says changes are waiting', /are waiting/.test(await card.innerText()), await card.innerText());
  await page.locator('.tab[data-tab="today"]').click();
  const start = page.locator('#start-workout');
  check('Start workout visible', await isVisible(start));
  await start.click();
  check('Start workout still opens the exercise picker', await waitFor(async () => await page.locator('.search-input').count() > 0));
  check('the tap asked Google for a token', await waitFor(async () => (await db(() => window.__gis.requests.length)) > gisBefore));
  eq('the request used the remembered account', await db(() => window.__gis.requests.at(-1).hint), 'taylor@business.test');
  check('waiting changes saved after the tap', await waitFor(() => uploads().length > beforeLapse));
  check('deleted session is gone from the JSON', !jsonFile().workouts.some((w) => w.id === deletedId));
  check('and from the CSV', !csvRows().some((r) => r[2] === deletedId));
  eq('JSON matches the device again', jsonFile().sets.length, await setCount());

  console.log('\nturning it off on this device');
  await page.locator('.back-link').first().click();        // out of the picker
  await page.locator('.tab[data-tab="history"]').click();
  await card.waitFor();
  await card.locator('button', { hasText: 'Turn off on this device' }).click();
  check('back to the connect button', await waitFor(async () =>
    await card.locator('button', { hasText: 'Connect Google Drive' }).count() === 1));
  eq('nothing in Drive was deleted', drive.files.size, 3);

  await browser.close();
  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
};

run().catch((e) => { console.error(e); process.exit(1); });
