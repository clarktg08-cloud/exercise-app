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
  window.__gis = { requests: 0, grant: true, hints: [] };
  window.google = { accounts: { oauth2: { initTokenClient(cfg) {
    return { requestAccessToken() {
      window.__gis.requests++;
      window.__gis.hints.push(cfg.login_hint || null);
      const n = window.__gis.requests;
      setTimeout(() => {
        if (window.__gis.grant) cfg.callback({ access_token: 'tok-' + n, expires_in: 3600, scope: cfg.scope });
        else cfg.error_callback({ type: 'popup_closed' });
      }, 20);
    } };
  } } } };`;

const drive = {
  files: new Map(),
  log: [],          // { method, path, auth }
  failNext: 0,      // HTTP status to fail the next upload with
  nextId: 1,
};
const uploads = () => drive.log.filter((r) => r.path.startsWith('/upload/'));

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
};

function parseMultipart(req) {
  const type = req.headers()['content-type'] || '';
  const boundary = /boundary=(.+)$/.exec(type)?.[1];
  const parts = (req.postData() || '').split(`--${boundary}`)
    .map((p) => p.trim()).filter((p) => p && p !== '--');
  const bodyOf = (p) => p.slice(p.indexOf('\r\n\r\n') + 4);
  return { meta: JSON.parse(bodyOf(parts[0])), content: bodyOf(parts[1]) };
}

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
    const f = drive.files.get(one[1]);
    return f ? json(200, { id: f.id, parents: f.parents, trashed: f.trashed, appProperties: f.appProperties })
      : json(404, { error: { message: 'File not found' } });
  }
  if (url.pathname === '/drive/v3/files' && method === 'GET') {
    const files = [...drive.files.values()].filter((f) => !f.trashed && f.name === 'exercise_app_backup.json');
    return json(200, { files: files.map((f) => ({ id: f.id, parents: f.parents, trashed: f.trashed, appProperties: f.appProperties })) });
  }
  if (url.pathname.startsWith('/upload/drive/v3/files')) {
    if (drive.failNext) {
      const status = drive.failNext;
      drive.failNext = 0;
      return json(status, { error: { message: 'Backend Error' } });
    }
    const { meta, content } = parseMultipart(req);
    if (method === 'POST') {
      const id = `file-${drive.nextId++}`;
      drive.files.set(id, { id, name: meta.name, mimeType: meta.mimeType, parents: ['my-drive-root'],
        appProperties: meta.appProperties, content, trashed: false });
      return json(200, { id, parents: ['my-drive-root'] });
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

const theFile = () => [...drive.files.values()][0];
const fileJson = () => JSON.parse(theFile().content);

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

  await page.goto(BASE);
  await page.locator('#start-workout').waitFor();

  // One finished session from five hours ago: real history, but nothing live,
  // so Today offers "Start workout" later in the test.
  await db(async () => {
    const m = await import('./js/db.js');
    const ex = (await m.listExercises()).find((e) => e.name === 'Bench Press');
    const at = Date.now() - 5 * 3600 * 1000;
    const w = { id: 'old-session', date: m.trainingDayKey(at), startedAt: at, endedAt: null, notes: '', plannedExerciseIds: [] };
    const raw = await new Promise((res) => { const r = indexedDB.open('exercise-app'); r.onsuccess = () => res(r.result); });
    await new Promise((res) => {
      const t = raw.transaction(['workouts', 'sets'], 'readwrite');
      t.objectStore('workouts').put(w);
      t.objectStore('sets').put({ id: 'old-set', workoutId: w.id, exerciseId: ex.id, reps: 5, weight: 100,
        rpe: null, durationSec: null, side: null, loggedAt: at });
      t.oncomplete = res;
    });
  });

  console.log('\nconnecting creates one file with the export inside');
  await page.locator('.tab[data-tab="history"]').click();
  const card = page.locator('.drive-backup');
  await card.waitFor();
  check('backup card visible on History', await isVisible(card));
  const connectBtn = card.locator('button', { hasText: 'Connect Google Drive' });
  check('connect button visible', await isVisible(connectBtn));
  await connectBtn.click();
  check('a file was created', await waitFor(() => drive.files.size === 1), `files: ${drive.files.size}`);
  const f = theFile();
  eq('fixed file name', f.name, 'exercise_app_backup.json');
  eq('saved as JSON', f.mimeType, 'application/json');
  check('every Drive call carried the token', drive.log.every((r) => /^Bearer tok-\d+$/.test(r.auth || '')),
    JSON.stringify(drive.log.map((r) => r.auth)));
  const appVersion = await db(async () => (await import('./js/version.js')).APP_VERSION);
  let body = fileJson();
  eq('file says which app version wrote it', body.appVersion, appVersion);
  check('file has a timestamp', !Number.isNaN(Date.parse(body.exportedAt)));
  check('file names the device', typeof body.deviceId === 'string' && body.deviceId.length > 10);
  eq('file holds the logged set', body.sets.length, 1);
  check('file keeps muscle tags', body.exercises.every((e) => Array.isArray(e.muscles)));
  check('file flags empty sessions', Array.isArray(body.emptyWorkoutIds));
  eq('Drive metadata names the same device', f.appProperties.deviceId, body.deviceId);
  await page.waitForTimeout(200);
  check('card says it was saved', /Last saved to Drive just now/.test(await card.innerText()));
  check('card says the file can be moved', /is in My Drive/.test(await card.innerText()));
  eq('account remembered for next time', await db(() => localStorage.getItem('driveBackup.account')),
    'taylor@business.test');

  console.log('\na change saves itself while signed in; moving the file is followed');
  theFile().parents = ['training-data-folder'];            // Taylor drags it into a folder
  const before = uploads().length;
  await db(async () => {
    const m = await import('./js/db.js');
    const ex = (await m.listExercises()).find((e) => e.name === 'Squat');
    const w = await m.startWorkout(m.trainingDayKey());
    await m.logSet({ workoutId: w.id, exerciseId: ex.id, reps: 3, weight: 0 });
  });
  check('saved without a tap', await waitFor(() => uploads().length > before), `${uploads().length}`);
  eq('updated the same file, not a new one', drive.files.size, 1);
  body = fileJson();
  eq('the new set is in the file', body.sets.length, 2);
  check('weight 0 stays 0 in the file', body.sets.some((s) => s.weight === 0));
  await page.locator('.tab[data-tab="today"]').click();
  await page.locator('.tab[data-tab="history"]').click();
  await card.waitFor();
  check('move hint gone once the file was moved', !/is in My Drive/.test(await card.innerText()));

  console.log('\na failed save is loud, and logging is untouched');
  drive.failNext = 500;
  const sets0 = await db(async () => (await (await import('./js/db.js')).listSets()).length);
  await db(async () => {
    const m = await import('./js/db.js');
    const w = await m.getActiveWorkout();
    const ex = (await m.listExercises()).find((e) => e.name === 'Squat');
    await m.logSet({ workoutId: w.id, exerciseId: ex.id, reps: 3, weight: 0 });
  });
  await waitFor(async () => /failed/.test(await card.innerText()));
  const errLine = card.locator('.drive-line.warn').first();
  check('failure line visible on History', await isVisible(errLine));
  check('failure line is red', await errLine.evaluate((n) =>
    getComputedStyle(n).color === getComputedStyle(document.documentElement).getPropertyValue('--danger').trim() ||
    getComputedStyle(n).color.startsWith('rgb(220, 38, 38)')), await errLine.evaluate((n) => getComputedStyle(n).color));
  eq('the set was still logged', await db(async () => (await (await import('./js/db.js')).listSets()).length), sets0 + 1);
  await page.locator('.tab[data-tab="today"]').click();
  const alert = page.locator('.drive-alert');
  check('Today shows the backup alert', await alert.count() === 1 && await isVisible(alert));
  await alert.click();
  await card.waitFor();
  await card.locator('button', { hasText: 'Back up now' }).click();
  check('Back up now recovers', await waitFor(async () => !/failed/.test(await card.innerText())));
  eq('file caught up', fileJson().sets.length, 3);
  await page.locator('.tab[data-tab="today"]').click();
  eq('Today alert gone after recovery', await page.locator('.drive-alert').count(), 0);

  console.log("\nanother device's file is never overwritten silently");
  theFile().appProperties = { deviceId: 'other-device', deviceLabel: 'an Android phone' };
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
  eq('file is this device again', theFile().appProperties.deviceId, fileJson().deviceId);
  check('card no longer warns', await waitFor(async () => !/another device|Android phone/.test(await card.innerText())));

  console.log('\nafter the token lapses, changes wait for the next Start workout tap');
  await page.reload();                                     // the token lived in memory only
  await page.locator('.tab').first().waitFor();
  const gisBefore = await db(() => window.__gis?.requests ?? 0);
  const beforeLapse = uploads().length;
  const deletedId = await db(async () => {                 // ends the live session, so Start shows
    const m = await import('./js/db.js');
    const w = await m.getActiveWorkout();
    await m.deleteWorkout(w.id);
    return w.id;
  });
  await page.waitForTimeout(4000);
  eq('nothing uploads without a token', uploads().length, beforeLapse);
  await page.locator('.tab[data-tab="history"]').click();
  await card.waitFor();
  check('card says changes are waiting', /are waiting/.test(await card.innerText()), await card.innerText());
  await page.locator('.tab[data-tab="today"]').click();
  const start = page.locator('#start-workout');
  check('Start workout visible', await isVisible(start));
  await start.click();
  check('Start workout still opens the exercise picker', await waitFor(async () => await page.locator('.search-input').count() > 0));
  check('the tap asked Google for a token', await waitFor(async () => (await db(() => window.__gis.requests)) > gisBefore));
  eq('the request used the remembered account', await db(() => window.__gis.hints.at(-1)), 'taylor@business.test');
  check('waiting changes saved after the tap', await waitFor(() => uploads().length > beforeLapse));
  check('deleted session is gone from the file', !fileJson().workouts.some((w) => w.id === deletedId));
  eq('file matches the device again', fileJson().sets.length,
    await db(async () => (await (await import('./js/db.js')).listSets()).length));

  console.log('\nturning it off on this device');
  await page.locator('.tab[data-tab="history"]').click();
  await card.waitFor();
  await card.locator('button', { hasText: 'Turn off on this device' }).click();
  check('back to the connect button', await waitFor(async () =>
    await card.locator('button', { hasText: 'Connect Google Drive' }).count() === 1));
  eq('the Drive file is left alone', drive.files.size, 1);

  await browser.close();
  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
};

run().catch((e) => { console.error(e); process.exit(1); });
