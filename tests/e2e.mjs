// End-to-end checks that drive the real app in a real browser.
//
// Dev-only and deliberately outside the app: nothing here is loaded by the
// site, there is still no build step, and no package.json is added. Run it
// with Playwright available in the working tree:
//
//   npx serve -l 8123 .          # in one terminal
//   npm i --no-save playwright && node tests/e2e.mjs
//
// It follows the testing rules in CLAUDE.md: visibility is asserted with
// getComputedStyle/getBoundingClientRect rather than text, and logging is
// exercised in several shapes — a band set with null weight, a set at weight
// 0, a single rep, a timed hold, and a custom exercise name with an apostrophe.

import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const BASE = process.env.BASE_URL ?? 'http://localhost:8123/';
// Set CHROME_PATH when the local Playwright build and the installed browser
// revision disagree (common on a shared machine): any Chromium will do here.
const EXECUTABLE = process.env.CHROME_PATH || undefined;

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
function eq(name, actual, expected) {
  check(name, Object.is(actual, expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// Read straight from IndexedDB: the UI can render a set correctly while the
// stored record is wrong, and the stored record is what history is made of.
const dumpDb = (page) => page.evaluate(async () => {
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open('exercise-app');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const all = (store) => new Promise((res, rej) => {
    const rq = db.transaction(store).objectStore(store).getAll();
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
  return {
    exercises: await all('exercises'),
    workouts: await all('workouts'),
    // getAll() returns key order, and keys are random UUIDs — so sets come
    // back shuffled. Every assertion below is about which set came first.
    sets: (await all('sets')).sort((a, b) => a.loggedAt - b.loggedAt),
  };
});

// "It rendered" is not "it's visible" (CLAUDE.md).
const isVisible = (locator) => locator.evaluate((node) => {
  const s = getComputedStyle(node);
  const r = node.getBoundingClientRect();
  return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' &&
    r.width > 0 && r.height > 0;
});

async function startSession(page) {
  const start = page.locator('#start-workout');
  if (await start.count()) await start.click();
}

// Pick an exercise by name from the picker, creating nothing.
async function addExercise(page, name) {
  await page.locator('#add-exercise, #start-workout').first().click().catch(() => {});
  await page.locator('.search-input').first().fill(name);
  await page.locator('.ex-row', { hasText: name }).first().click();
  await page.locator('#log-set').waitFor();
}

// Drive a stepper to an exact value by tapping. `label` matches the row label.
async function stepTo(page, label, taps, dir) {
  const row = page.locator('.stepper-row', { hasText: label }).first();
  const btn = row.locator(dir > 0 ? '.plus' : '.minus');
  for (let i = 0; i < taps; i++) await btn.click();
}

const run = async () => {
  const browser = await chromium.launch(EXECUTABLE ? { executablePath: EXECUTABLE } : {});
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { failures++; console.log(`  FAIL page error — ${e.message}`); });
  page.on('dialog', (d) => d.accept());

  await page.goto(BASE);
  await page.locator('#start-workout').waitFor();

  console.log('\nrepeat set — weighted, preserves reps and weight, never RPE');
  await startSession(page);
  await addExercise(page, 'Bench Press');
  await stepTo(page, 'Weight', 4, +1);            // null → 2.5 → 10
  await page.locator('.rpe-chip', { hasText: /^8$/ }).first().click();
  await page.locator('#log-set').click();
  await page.locator('.back-link').first().click();

  const again = page.locator('.repeat-set').first();
  check('“+ Same” is actually visible on the card', await isVisible(again));
  await again.click();
  await page.waitForTimeout(150);

  let db = await dumpDb(page);
  let bench = db.exercises.find((e) => e.name === 'Bench Press');
  let benchSets = db.sets.filter((s) => s.exerciseId === bench.id);
  eq('two sets logged', benchSets.length, 2);
  eq('reps copied', benchSets[1].reps, benchSets[0].reps);
  eq('weight copied', benchSets[1].weight, benchSets[0].weight);
  check('RPE was recorded on the original set', benchSets[0].rpe !== null);
  eq('RPE is NOT carried into the repeat', benchSets[1].rpe, null);

  console.log('\nrepeat set — band/bodyweight, null weight stays null (not 0)');
  await addExercise(page, 'Push-Up');
  await page.locator('#log-set').click();
  await page.locator('.back-link').first().click();
  await page.locator('.workout-ex', { hasText: 'Push-Up' }).locator('.repeat-set').click();
  await page.waitForTimeout(150);
  db = await dumpDb(page);
  const push = db.exercises.find((e) => e.name === 'Push-Up');
  const pushSets = db.sets.filter((s) => s.exerciseId === push.id);
  eq('two push-up sets', pushSets.length, 2);
  eq('original weight is null', pushSets[0].weight, null);
  eq('repeated weight is still null, not 0', pushSets[1].weight, null);

  console.log('\nrepeat set — weight 0 is preserved as 0, not turned into null');
  await page.evaluate(async () => {
    // Straight to the store: 0 lb is reachable through the stepper but takes a
    // precise tap sequence, and what matters here is that a stored 0 survives.
    const db = await new Promise((res) => {
      const r = indexedDB.open('exercise-app');
      r.onsuccess = () => res(r.result);
    });
    const exs = await new Promise((res) => {
      const rq = db.transaction('exercises').objectStore('exercises').getAll();
      rq.onsuccess = () => res(rq.result);
    });
    const wos = await new Promise((res) => {
      const rq = db.transaction('workouts').objectStore('workouts').getAll();
      rq.onsuccess = () => res(rq.result);
    });
    const ex = exs.find((e) => e.name === 'Squat');
    const w = wos[wos.length - 1];
    await new Promise((res) => {
      const t = db.transaction('sets', 'readwrite');
      t.objectStore('sets').put({
        id: crypto.randomUUID(), workoutId: w.id, exerciseId: ex.id,
        reps: 1, weight: 0, rpe: null, durationSec: null, side: null,
        loggedAt: Date.now(),
      });
      t.oncomplete = res;
    });
  });
  await page.reload();
  await page.locator('.workout-ex', { hasText: 'Squat' }).waitFor();
  await page.locator('.workout-ex', { hasText: 'Squat' }).locator('.repeat-set').click();
  await page.waitForTimeout(150);
  db = await dumpDb(page);
  const squat = db.exercises.find((e) => e.name === 'Squat');
  const squatSets = db.sets.filter((s) => s.exerciseId === squat.id);
  eq('two squat sets', squatSets.length, 2);
  eq('weight 0 stays 0', squatSets[1].weight, 0);
  eq('single rep preserved', squatSets[1].reps, 1);

  console.log('\nrepeat set — timed hold keeps duration, leaves reps/weight null');
  await addExercise(page, 'Plank');
  await page.locator('#log-set').click();
  await page.locator('.back-link').first().click();
  await page.locator('.workout-ex', { hasText: 'Plank' }).locator('.repeat-set').click();
  await page.waitForTimeout(150);
  db = await dumpDb(page);
  const plank = db.exercises.find((e) => e.name === 'Plank');
  const plankSets = db.sets.filter((s) => s.exerciseId === plank.id);
  eq('two plank sets', plankSets.length, 2);
  eq('duration copied', plankSets[1].durationSec, plankSets[0].durationSec);
  eq('hold has no reps', plankSets[1].reps, null);
  eq('hold has no weight', plankSets[1].weight, null);

  console.log("\ncustom exercise with an apostrophe logs and repeats");
  await page.locator('#add-exercise').click();
  await page.locator('.search-input').first().fill("Farmer's Walk");
  await page.locator('.btn.secondary', { hasText: /New exercise|Create/ }).last().click();
  await page.locator('.pick-chip', { hasText: 'core' }).first().click();
  await page.locator('button', { hasText: 'Create exercise' }).click();
  await page.locator('#log-set').click();
  await page.locator('.back-link').first().click();
  const farmer = page.locator('.workout-ex', { hasText: "Farmer's Walk" });
  check('apostrophe name card is visible', await isVisible(farmer.first()));
  await farmer.locator('.repeat-set').click();
  await page.waitForTimeout(150);
  db = await dumpDb(page);
  const fw = db.exercises.find((e) => e.name === "Farmer's Walk");
  check('apostrophe name stored verbatim', fw?.name === "Farmer's Walk", fw?.name);
  eq('two sets for the custom exercise', db.sets.filter((s) => s.exerciseId === fw.id).length, 2);

  console.log('\nmuscle tags can be corrected, and survive a reload');
  await page.locator('.workout-ex', { hasText: 'Bench Press' }).first().click();
  const tagLine = page.locator('.tag-line');
  check('tag line is visible on the log screen', await isVisible(tagLine));
  await tagLine.click();
  await page.locator('.pick-chip', { hasText: 'calves' }).first().click();
  await page.locator('button', { hasText: 'Save tags' }).click();
  await page.waitForTimeout(200);
  await page.reload();                       // re-runs initDb's seed sync
  await page.waitForTimeout(400);
  db = await dumpDb(page);
  bench = db.exercises.find((e) => e.name === 'Bench Press');
  check('edited tag survived the seed sync', bench.muscles.includes('calves'), bench.muscles.join());
  eq('edit is marked so the sync leaves it alone', bench.tagsEdited, true);

  console.log('\ninsights render the week comparison and the est-1RM series');
  await page.locator('.tab[data-tab="insights"]').click();
  await page.locator('.insight-title').first().waitFor();
  const weekCard = page.locator('.card', { hasText: 'Training sets per muscle group' });
  check('weekly card visible', await isVisible(weekCard));
  const weekText = await weekCard.innerText();
  check('week rows mention last week', /last week/.test(weekText), weekText.slice(0, 200));

  console.log('\nhistory shows the data-safety line and records an export');
  await page.locator('.tab[data-tab="history"]').click();
  const safety = page.locator('.data-safety');
  check('data-safety line visible', await isVisible(safety));
  check('says it has never been exported', /Never exported/.test(await safety.innerText()));
  const dl = page.waitForEvent('download');
  await page.locator('button', { hasText: 'Export (JSON)' }).click();
  const exported = JSON.parse(await readFile(await (await dl).path(), 'utf8'));
  await page.waitForTimeout(200);
  const appVersion = await page.evaluate(async () => (await import('./js/version.js')).APP_VERSION);
  eq('export says which app version wrote it', exported.appVersion, appVersion);
  check('export carries a timestamp', !Number.isNaN(Date.parse(exported.exportedAt)), exported.exportedAt);
  check('export flags empty sessions as a list', Array.isArray(exported.emptyWorkoutIds));
  check('every exported exercise keeps its muscle tags',
    exported.exercises.every((e) => Array.isArray(e.muscles)));
  check('export recorded as today', /Last export from this device: today/.test(
    await page.locator('.data-safety').innerText()));

  console.log('\ndeleting a session removes the workout AND its sets');
  const before = await dumpDb(page);
  const target = before.workouts[before.workouts.length - 1];
  const doomed = before.sets.filter((s) => s.workoutId === target.id).length;
  check('the session under test has sets', doomed > 0, String(doomed));
  await page.locator('.tab[data-tab="today"]').click();
  await page.locator('.workout-ex').first().waitFor();
  // Reach the session detail through an exercise card's session, via History.
  await page.locator('.tab[data-tab="history"]').click();
  await page.locator('.seg-btn', { hasText: 'List' }).click();
  await page.locator('.history-item').first().click();
  const delBtn = page.locator('.btn.danger', { hasText: 'Delete this session' });
  check('delete control visible on the session', await isVisible(delBtn));
  await delBtn.click();
  await page.waitForTimeout(300);
  const after = await dumpDb(page);
  eq('workout is gone', after.workouts.some((w) => w.id === target.id), false);
  eq('its sets went with it — no orphans',
    after.sets.filter((s) => s.workoutId === target.id).length, 0);
  check('other sessions untouched',
    after.sets.length === before.sets.length - doomed,
    `${before.sets.length} → ${after.sets.length}, expected -${doomed}`);

  console.log('\nan empty session is not a training day');
  // "Start workout" writes the workout before any set exists. Plant one with no
  // sets on another day of this month, the way a tap-and-walk-away leaves it,
  // plus one real one-set session today: the delete test above may have left
  // no sets at all, and a calendar with nothing trained proves nothing.
  const planted = await page.evaluate(async () => {
    const { trainingDayKey } = await import('./js/db.js');
    const now = Date.now();
    const today = trainingDayKey(now);                 // the app's own day key (4am start)
    const [y, m, d] = today.split('-').map(Number);
    const day = d === 1 ? 2 : 1;
    const emptyAt = new Date(y, m - 1, day, 12).getTime();
    const emptyKey = trainingDayKey(emptyAt);
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('exercise-app');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const exerciseId = await new Promise((res, rej) => {
      const r = db.transaction('exercises').objectStore('exercises').getAll();
      r.onsuccess = () => res(r.result.find((e) => e.load === 'weighted').id);
      r.onerror = () => rej(r.error);
    });
    await new Promise((res, rej) => {
      const t = db.transaction(['workouts', 'sets'], 'readwrite');
      t.objectStore('workouts').put({ id: 'e2e-empty-session', date: emptyKey, startedAt: emptyAt,
        endedAt: null, notes: '', plannedExerciseIds: [] });
      t.objectStore('workouts').put({ id: 'e2e-real-session', date: today, startedAt: now - 60000,
        endedAt: null, notes: '', plannedExerciseIds: [] });
      t.objectStore('sets').put({ id: 'e2e-real-set', workoutId: 'e2e-real-session', exerciseId,
        reps: 5, weight: 100, rpe: null, durationSec: null, side: null, loggedAt: now - 60000 });
      t.oncomplete = res;
      t.onerror = () => rej(t.error);
    });
    db.close();
    return { day, emptyKey, today };
  });
  await page.reload();
  await page.waitForTimeout(400);
  await page.locator('.tab[data-tab="history"]').click();
  await page.locator('.seg-btn', { hasText: 'Calendar' }).click();
  await page.locator('.cal-grid').waitFor();
  const cells = await page.locator('.cal-day:not(.blank)').evaluateAll((els) => els.map((c) => ({
    num: c.querySelector('.num').textContent,
    tag: c.tagName,
    trained: c.classList.contains('trained'),
    bg: getComputedStyle(c).backgroundColor,
  })));
  const emptyCell = cells.find((c) => c.num === String(planted.day));
  const plainCell = cells.find((c) => !c.trained && c.num !== String(planted.day));
  const trainedCell = cells.find((c) => c.num === String(Number(planted.today.slice(8))));
  check('today, with a real set, is marked trained', trainedCell?.trained, JSON.stringify(trainedCell));
  check('the empty day is not marked trained', emptyCell && !emptyCell.trained, JSON.stringify(emptyCell));
  check('the empty day is not a tappable cell', emptyCell && emptyCell.tag === 'DIV', emptyCell?.tag);
  check('the empty day looks like an untrained day',
    emptyCell && plainCell && emptyCell.bg === plainCell.bg, `${emptyCell?.bg} vs ${plainCell?.bg}`);
  check('a day with real sets still looks trained',
    trainedCell && trainedCell.bg !== plainCell?.bg, `${trainedCell?.bg} vs ${plainCell?.bg}`);
  await page.locator('.seg-btn', { hasText: 'List' }).click();
  check('the empty session is still reachable in the list',
    await isVisible(page.locator('.history-item', { hasText: 'No sets logged' }).first()));
  const exp2 = await page.evaluate(async () => (await import('./js/db.js')).exportAll());
  check('export flags the empty session', exp2.emptyWorkoutIds.includes('e2e-empty-session'),
    JSON.stringify(exp2.emptyWorkoutIds));
  check('export still contains it — flagged, not dropped',
    exp2.workouts.some((w) => w.id === 'e2e-empty-session'));
  check('no session with sets is flagged empty',
    exp2.emptyWorkoutIds.every((id) => !exp2.sets.some((s) => s.workoutId === id)));
  await page.locator('.tab[data-tab="insights"]').click();
  await page.locator('.insight-title', { hasText: 'All time' }).waitFor();
  const shown = Number(await page.locator('.insight-row', { hasText: 'Workouts' }).locator('.v').innerText());
  const withSets = new Set(exp2.sets.map((s) => s.workoutId));
  eq('All-time workouts counts only sessions with sets', shown,
    exp2.workouts.filter((w) => withSets.has(w.id)).length);

  console.log('\nthe phone back button steps back instead of closing the app');
  // Fresh history: [blank page, app]. Back past the app lands on the blank page,
  // which is what "closed the app" looks like from inside a browser.
  await page.goto('about:blank');
  await page.goto(BASE);
  await page.locator('.tab').first().waitFor();
  await page.evaluate(() => { window.__sameLoad = true; });
  const header = () => page.locator('#header-title').innerText();
  const stillLoaded = () => page.evaluate(() => window.__sameLoad === true).catch(() => false);
  eq('starts on Today', await header(), 'Today');

  await page.locator('.tab[data-tab="history"]').click();
  await page.locator('.seg-btn').first().waitFor();
  await page.goBack();
  await page.waitForTimeout(150);
  eq('back from History goes to Today', await header(), 'Today');
  check('…without leaving or reloading the app', await stillLoaded());
  check('Today tab is the active one', await page.locator('.tab[data-tab="today"]').evaluate((t) => t.classList.contains('active')));

  await page.locator('#add-exercise, #start-workout').first().click();
  await page.locator('.search-input').first().waitFor();
  await page.goBack();
  await page.waitForTimeout(150);
  eq('back from the exercise picker goes to Today', await page.locator('.search-input').count(), 0);
  check('…still the same app', await stillLoaded());

  await page.locator('#add-exercise, #start-workout').first().click();
  await page.locator('.search-input').first().fill('Squat');
  await page.locator('.ex-row', { hasText: 'Squat' }).first().click();
  await page.locator('#log-set').waitFor();
  await page.goBack();
  await page.waitForTimeout(150);
  eq('back from the log screen goes where its own back link goes', await page.locator('#log-set').count(), 0);
  eq('…which is Today', await header(), 'Today');

  await page.locator('.tab[data-tab="history"]').click();
  await page.locator('.seg-btn', { hasText: 'List' }).click();
  await page.locator('.history-item').first().click();
  await page.locator('.back-link').first().waitFor();
  await page.goBack();
  await page.waitForTimeout(150);
  check('back from a session goes to the History list',
    await page.locator('.history-item').count() > 0 && (await header()) === 'History');
  await page.goBack();
  await page.waitForTimeout(150);
  eq('then back to Today', await header(), 'Today');
  check('…all without reloading', await stillLoaded());

  await page.locator('.tab[data-tab="history"]').click();
  await page.locator('.tab[data-tab="today"]').click();    // home again by the tab bar
  await page.waitForTimeout(150);
  await page.goBack();
  await page.waitForTimeout(300);
  eq('on Today, back leaves the app in one press', page.url(), 'about:blank');

  console.log('\nnew built-in exercises arrive without duplicating a custom one');
  // The two seeds added in v0.10.1. An "old" app is this one with those two
  // left out of the seed list, so the upgrade below is the real startup path.
  const NEW_SEEDS = ['Single-Leg Balance', 'Single-Leg Calf Raise'];
  const oldSeeds = async (route) => {
    const res = await route.fetch();
    const body = (await res.text()).replace(/\{ name: 'Single-Leg [\s\S]*?\},/g, '');
    // no-store: the reload after the "upgrade" must fetch the real file.
    await route.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'Cache-Control': 'no-store' }, body });
  };
  const upgradeCase = async (label, makeCustoms, verify) => {
    console.log(`  — ${label}`);
    const c = await browser.newContext();
    const p = await c.newPage();
    p.on('pageerror', (e) => { failures++; console.log(`  FAIL page error — ${e.message}`); });
    await p.route('**/js/exercises.js', oldSeeds);
    await p.goto(BASE);
    await p.locator('#start-workout').waitFor();
    eq('old app has neither exercise', (await dumpDb(p)).exercises
      .filter((e) => NEW_SEEDS.includes(e.name)).length, 0);
    await p.evaluate(makeCustoms);
    const old = await dumpDb(p);
    await p.unroute('**/js/exercises.js');
    for (let i = 0; i < 2; i++) {                 // the second load must change nothing more
      await p.reload();
      await p.locator('.tab').first().waitFor();
      await p.waitForTimeout(400);
    }
    await verify(p, old, await dumpDb(p));
    await c.close();
  };
  const like = (list, re) => list.filter((e) => re.test(e.name));

  await upgradeCase('no custom version', async () => {}, async (p, old, now) => {
    const bal = like(now.exercises, /balance/i);
    const calf = like(now.exercises, /single.?leg calf/i);
    eq('one Single-Leg Balance', bal.length, 1);
    eq('it is a per-side hold for calves and shins',
      `${bal[0].load} ${bal[0].perSide} ${bal[0].muscles.join()}`, 'hold true calves,shins');
    eq('one Single-Leg Calf Raise', calf.length, 1);
    eq('it is a per-side weighted calf exercise',
      `${calf[0].load} ${calf[0].perSide} ${calf[0].muscles.join()}`, 'weighted true calves');
    const plain = now.exercises.find((e) => e.name === 'Calf Raise');
    eq('Calf Raise is exactly as it was', JSON.stringify(plain),
      JSON.stringify(old.exercises.find((e) => e.name === 'Calf Raise')));
    await startSession(p);
    await p.locator('.search-input').first().fill('Single-Leg Balance');
    await p.locator('.ex-row', { hasText: 'Single-Leg Balance' }).first().click();
    await p.locator('#log-set').waitFor();
    check('log screen offers a hold time', await isVisible(p.locator('.stepper-row', { hasText: 'Hold (per side)' })));
    const left = p.locator('button', { hasText: "Left only" }).first();
    check('and a left/right choice', await isVisible(left));
    await left.click();
    await p.locator('#log-set').click();
    await p.waitForTimeout(200);
    const s = (await dumpDb(p)).sets.at(-1);
    eq('a left-side hold is stored as logged', `${s.side} ${s.durationSec} ${s.reps} ${s.weight}`, 'left 30 null null');
  });

  await upgradeCase('custom versions with logged sets', async () => {
    const m = await import('./js/db.js');
    const w = await m.startWorkout(m.trainingDayKey());
    const bal = await m.addExercise({ name: 'Single-Leg Balance', muscles: ['core'], load: 'hold', perSide: false });
    await m.updateExercise({ ...bal, notes: "it's a note" });
    await m.logSet({ workoutId: w.id, exerciseId: bal.id, durationSec: 45 });
    // Typed differently, and as bodyweight: null, 0 and a single rep must all survive.
    const calf = await m.addExercise({ name: 'single leg calf raises', muscles: ['calves'], load: 'unloaded', perSide: false });
    await m.logSet({ workoutId: w.id, exerciseId: calf.id, reps: 12, weight: null, rpe: 7 });
    await m.logSet({ workoutId: w.id, exerciseId: calf.id, reps: 1, weight: 0 });
  }, async (p, old, now) => {
    const oldBal = like(old.exercises, /balance/i)[0];
    const oldCalf = like(old.exercises, /single.?leg calf/i)[0];
    const bal = like(now.exercises, /balance/i);
    const calf = like(now.exercises, /single.?leg calf/i);
    eq('still one balance exercise', bal.length, 1);
    eq('still one single-leg calf exercise', calf.length, 1);
    eq('balance is the same record, so its sets stay attached', bal[0].id, oldBal.id);
    eq('calf raise is the same record too', calf[0].id, oldCalf.id);
    eq('its note is kept', bal[0].notes, "it's a note");
    eq('the name is tidied to the built-in one', calf[0].name, 'Single-Leg Calf Raise');
    eq('left and right can now be logged', `${bal[0].perSide} ${calf[0].perSide}`, 'true true');
    eq('calf raise now takes weight', calf[0].load, 'weighted');
    eq('every logged set is byte-for-byte unchanged', JSON.stringify(now.sets), JSON.stringify(old.sets));
    eq('nothing else was added or lost', now.exercises.length, old.exercises.length);
    check('Today still shows both', await isVisible(p.locator('.workout-ex', { hasText: 'Single-Leg Balance' })) &&
      await isVisible(p.locator('.workout-ex', { hasText: 'Single-Leg Calf Raise' })));
  });

  await upgradeCase('hand-corrected tags, and a similar but different exercise', async () => {
    const m = await import('./js/db.js');
    const b = await m.addExercise({ name: 'Single-Leg Balance', muscles: ['core'], load: 'hold', perSide: true });
    await m.updateExercise({ ...b, muscles: ['calves'], tagsEdited: true });
    await m.addExercise({ name: 'Single-Leg Balance (eyes closed)', muscles: ['calves'], load: 'hold', perSide: true });
    await m.addExercise({ name: 'Squats', muscles: ['quads'], load: 'unloaded', perSide: false });
  }, async (p, old, now) => {
    eq('corrected tags are kept', now.exercises.find((e) => e.name === 'Single-Leg Balance').muscles.join(), 'calves');
    check('a different exercise is left alone', now.exercises.some((e) => e.name === 'Single-Leg Balance (eyes closed)' && e.isCustom));
    check('customs resembling older built-ins are left alone', now.exercises.some((e) => e.name === 'Squats' && e.isCustom));
  });

  await browser.close();
  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
};

run().catch((e) => { console.error(e); process.exit(1); });
