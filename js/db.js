// IndexedDB layer. All training data lives here until cloud sync exists —
// see CLAUDE.md before changing stores or DB_VERSION.
//
// Stores:
//   exercises: { id, name, muscles[], load ('weighted'|'unloaded'|'hold'),
//                increment, isCustom, createdAt, notes?, perSide?, restSec? }
//   restSec: the user's own rest target for this exercise, in seconds. Absent
//            means "use the suggested default from the reps just logged".
//   tagsEdited: the user corrected this exercise's muscle tags by hand, so the
//            seed-sync in initDb must leave `muscles` alone from then on.
//   workouts:  { id, date 'YYYY-MM-DD', startedAt, endedAt|null, notes,
//                plannedExerciseIds? (from "repeat workout"; logged sets are
//                the source of truth — planned is just a to-do list) }
//   sets:      { id, workoutId, exerciseId, reps|null, weight|null, rpe|null,
//                durationSec|null, side|null, loggedAt }
// weight null = no load / not measured (bands, bodyweight). Not the same as 0.
// Hold-type sets (stretches, planks) use durationSec with reps/weight null.
//   exerciseImages: { id, exerciseId, blob, width, height, addedAt }
//     Form photos for an exercise. Kept in their own store because
//     listExercises() runs on every picker render and must not drag image
//     blobs through memory to show a list of names.
// side: null   = not a one-side-at-a-time exercise (reps are the whole set)
//       'both' = per-side exercise, both sides trained (the normal case)
//       'left' | 'right' = only that side was trained
// Side lives on the SET, not derived from the exercise, so a past set keeps
// its meaning even if the exercise's perSide flag changes later. Sets logged
// before this field existed have side undefined and read as null.

import { SEED_EXERCISES } from './exercises.js';
import { APP_VERSION } from './version.js';

const DB_NAME = 'exercise-app';
const DB_VERSION = 3;

// --- change notifications ---
// Writes a person makes (a set, a session, an exercise, an import or a
// restore) tell listeners once they have committed. The Drive backup uses
// this to save soon after a change. Startup's seed sync and session
// migration deliberately do NOT notify: they run on every launch, and
// would make every launch look like new data waiting to be backed up.
const changeListeners = new Set();
export function onDataChange(fn) {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}
function changed() {
  for (const fn of changeListeners) {
    try { fn(); } catch (e) { console.error(e); }
  }
}

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // Every creation is guarded. Unguarded createObjectStore throws
      // ConstraintError on an existing database, which makes openDb() reject
      // and locks the user out of their own training history. That would have
      // fired on the FIRST version bump anyone ever shipped.
      const store = (name, opts) =>
        db.objectStoreNames.contains(name) ? null : db.createObjectStore(name, opts);

      const ex = store('exercises', { keyPath: 'id' });
      if (ex) ex.createIndex('name', 'name', { unique: false });
      const wo = store('workouts', { keyPath: 'id' });
      if (wo) wo.createIndex('date', 'date', { unique: false });
      const sets = store('sets', { keyPath: 'id' });
      if (sets) {
        sets.createIndex('workoutId', 'workoutId', { unique: false });
        sets.createIndex('exerciseId', 'exerciseId', { unique: false });
      }
      // v2: safety snapshots, written before a migration rewrites anything.
      store('backups', { keyPath: 'id' });
      // v3: form photos, indexed by exercise so one lookup gets an
      // exercise's whole set without scanning every image in the database.
      const imgs = store('exerciseImages', { keyPath: 'id' });
      if (imgs) imgs.createIndex('exerciseId', 'exerciseId', { unique: false });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const result = fn(t.objectStore(store));
    t.oncomplete = () => resolve(result.result !== undefined ? result.result : result);
    t.onerror = () => reject(t.error);
  });
}

function getAll(store) {
  return openDb().then((db) =>
    new Promise((resolve, reject) => {
      const req = db.transaction(store).objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    })
  );
}

// --- durable storage ---
//
// By default IndexedDB is "best effort": the browser may evict it under
// storage pressure, and Safari discards it after roughly seven days without a
// visit. Everything Taylor has ever logged lives in there with no server copy,
// so ask for durable storage on every start. The answer can change over time
// (installing the PWA can flip a silent denial into a grant), the call is a
// cheap no-op once granted, and a refusal is not an error — it just means the
// export in History is the only safety net.
export async function requestPersistence() {
  if (!navigator.storage?.persist) return null;
  try {
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return null;
  }
}

// { usage, quota, persisted } or null where the browser doesn't report it.
export async function storageStatus() {
  if (!navigator.storage?.estimate) return null;
  try {
    const est = await navigator.storage.estimate();
    const persisted = navigator.storage.persisted
      ? await navigator.storage.persisted() : null;
    return { usage: est.usage ?? null, quota: est.quota ?? null, persisted };
  } catch {
    return null;
  }
}

// Names compared the way a person would: case, spaces, hyphens and a plural
// "s" don't make a different exercise ("single leg calf raises").
const nameKey = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/s$/, '');

// The person's own version of a seed that is only now arriving, if any. An
// exact name wins over a near one.
function customVersionOf(seed, existing) {
  if (!seed.adoptsCustom) return null;
  const mine = existing.filter((e) => e.isCustom && nameKey(e.name) === nameKey(seed.name));
  return mine.find((e) => e.name === seed.name) ?? mine[0] ?? null;
}

export async function initDb() {
  const db = await openDb();
  const existing = await getAll('exercises');
  const byName = new Map(existing.map((e) => [e.name, e]));
  const now = Date.now();
  // Seed-sync: insert seed exercises that are missing, and update non-custom
  // ones whose definition changed (e.g. Plank became a timed hold). Custom
  // exercises are never touched, with one exception: a seed marked
  // adoptsCustom takes over the person's own version of it on arrival.
  await tx(db, 'exercises', 'readwrite', (store) => {
    for (const e of SEED_EXERCISES) {
      const cur = byName.get(e.name);
      const seeded = existing.some((x) => !x.isCustom && x.name === e.name);
      const custom = seeded ? null : customVersionOf(e, existing);
      if (custom) {
        // Same record, same id: every logged set, photo and note stays
        // attached, and no set is rewritten. Only the definition changes.
        // Muscle tags the person corrected by hand are kept, as below.
        store.put({
          ...custom,
          name: e.name,
          muscles: custom.tagsEdited ? custom.muscles : e.muscles,
          load: e.load,
          increment: e.increment ?? 2.5,
          perSide: e.perSide === true,
          isCustom: false,
        });
      } else if (!cur) {
        store.put({
          id: crypto.randomUUID(),
          name: e.name,
          muscles: e.muscles,
          load: e.load,
          increment: e.increment ?? 2.5,
          perSide: e.perSide === true,
          isCustom: false,
          createdAt: now,
        });
      } else if (cur.perSide === undefined) {
        // One-time backfill for exercises stored before perSide existed.
        // Deliberately separate from the sync below: it fires only when the
        // field is absent, so a later edit to perSide is never clobbered.
        store.put({ ...cur, perSide: e.perSide === true });
      } else if (!cur.isCustom) {
        // A user's own correction to the muscle tags has to survive this sync,
        // or fixing a mis-tagged seed exercise would silently undo itself on
        // the next load. `tagsEdited` marks that; load and increment still
        // follow the seed definition either way.
        const muscles = cur.tagsEdited ? cur.muscles : e.muscles;
        const increment = e.increment ?? 2.5;
        if (cur.load !== e.load ||
            cur.muscles.join() !== muscles.join() ||
            cur.increment !== increment) {
          store.put({ ...cur, load: e.load, muscles, increment });
        }
      }
    }
    return store.count();
  });
  await migrateSessions();
}

// --- safety snapshots ---
//
// Deploying code cannot touch stored data, but a MIGRATION can: it rewrites
// records on startup, on every device, with no server copy to fall back on.
// So before a migration changes anything, the previous state is snapshotted
// here. A bad migration becomes recoverable instead of fatal.
const MAX_BACKUPS = 3;

async function saveBackup(reason, workouts, sets) {
  const db = await openDb();
  const entry = { id: crypto.randomUUID(), createdAt: Date.now(), reason, workouts, sets };
  await tx(db, 'backups', 'readwrite', (s) => s.put(entry));
  // Bounded: keep the newest few, drop the rest, so this cannot grow forever.
  const all = await getAll('backups');
  const stale = all.sort((a, b) => b.createdAt - a.createdAt).slice(MAX_BACKUPS);
  if (stale.length) {
    await tx(db, 'backups', 'readwrite', (s) => {
      for (const b of stale) s.delete(b.id);
      return s.count();
    });
  }
  return entry.id;
}

// Newest first, without dragging the full payload around.
export async function listBackups() {
  const all = await getAll('backups');
  return all
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((b) => ({ id: b.id, createdAt: b.createdAt, reason: b.reason,
                   workouts: b.workouts.length, sets: b.sets.length }));
}

// Merge semantics, deliberately the same as importAll: snapshot records are
// written back over matching ids and NOTHING is deleted. A restore can never
// itself destroy data — worst case it leaves an empty session behind from a
// split that got undone.
export async function restoreBackup(id) {
  const db = await openDb();
  const entry = await new Promise((resolve, reject) => {
    const r = db.transaction('backups').objectStore('backups').get(id);
    r.onsuccess = () => resolve(r.result ?? null);
    r.onerror = () => reject(r.error);
  });
  if (!entry) return null;
  await tx(db, 'workouts', 'readwrite', (s) => {
    for (const w of entry.workouts) s.put(w);
    return s.count();
  });
  await tx(db, 'sets', 'readwrite', (s) => {
    for (const x of entry.sets) s.put(x);
    return s.count();
  });
  changed();
  return { workouts: entry.workouts.length, sets: entry.sets.length };
}

// Bring stored workouts in line with the session model:
//   1. re-date each workout from its real start time using the 4am boundary
//   2. split any workout whose sets contain a gap longer than SESSION_GAP_MS
//      into separate sessions (a set logged, then sleep, then more sets)
// Runs on every startup by design: it is idempotent, because once a workout
// has been split it contains no oversized gaps and its date already matches.
// Nothing is deleted and no timestamp is altered — sets only ever change which
// session they point at.
async function migrateSessions() {
  const db = await openDb();
  const [workouts, sets] = await Promise.all([getAll('workouts'), getAll('sets')]);
  const byWorkout = {};
  for (const s of sets) (byWorkout[s.workoutId] ??= []).push(s);

  const changed = [];
  const created = [];
  const moved = [];

  for (const w of workouts) {
    const list = (byWorkout[w.id] ?? []).sort((a, b) => a.loggedAt - b.loggedAt);

    if (list.length === 0) {
      const date = trainingDayKey(w.startedAt);
      if (w.date !== date) changed.push({ ...w, date });
      continue;
    }

    const runs = [[list[0]]];
    for (let i = 1; i < list.length; i++) {
      if (list[i].loggedAt - list[i - 1].loggedAt > SESSION_GAP_MS) runs.push([list[i]]);
      else runs[runs.length - 1].push(list[i]);
    }

    // The original record keeps the first run, so its id and any notes survive.
    const firstDate = trainingDayKey(w.startedAt);
    if (w.date !== firstDate) changed.push({ ...w, date: firstDate });

    for (let i = 1; i < runs.length; i++) {
      const run = runs[i];
      const startedAt = run[0].loggedAt;
      const session = {
        id: crypto.randomUUID(),
        date: trainingDayKey(startedAt),
        startedAt,
        endedAt: run[run.length - 1].loggedAt,
        notes: '',
        plannedExerciseIds: [],
      };
      created.push(session);
      for (const s of run) moved.push({ ...s, workoutId: session.id });
    }
  }

  // Snapshot BEFORE the first write, and only when this run would change
  // something — otherwise every startup would write a pointless backup.
  if (changed.length || created.length || moved.length) {
    await saveBackup('migrateSessions', workouts, sets);
  }

  if (changed.length || created.length) {
    await tx(db, 'workouts', 'readwrite', (store) => {
      for (const w of [...changed, ...created]) store.put(w);
      return store.count();
    });
  }
  if (moved.length) {
    await tx(db, 'sets', 'readwrite', (store) => {
      for (const s of moved) store.put(s);
      return store.count();
    });
  }
  return { redated: changed.length, split: created.length, setsMoved: moved.length };
}

// --- exercises ---

export function listExercises() {
  return getAll('exercises').then((list) =>
    list.sort((a, b) => a.name.localeCompare(b.name)));
}

export async function addExercise({ name, muscles, load, increment, perSide }) {
  const db = await openDb();
  const exercise = {
    id: crypto.randomUUID(),
    name,
    muscles,
    load,
    increment: increment ?? 2.5,
    perSide: perSide === true,
    isCustom: true,
    createdAt: Date.now(),
  };
  await tx(db, 'exercises', 'readwrite', (s) => s.put(exercise));
  changed();
  return exercise;
}

export async function updateExercise(exercise) {
  const db = await openDb();
  await tx(db, 'exercises', 'readwrite', (s) => s.put(exercise));
  changed();
  return exercise;
}

// --- exercise photos ---
//
// Blobs are stored as-is: IndexedDB keeps binary as binary, so nothing is
// base64-inflated on disk. Callers are responsible for downscaling before
// they get here (see downscaleImage in app.js) — a raw phone photo is
// 3-12MB and a few dozen of those would dwarf the training history sharing
// this database.
//
// Deliberately NOT part of exportAll(). That backup exists to protect
// training history, which is irreplaceable; a photo can be re-taken in ten
// seconds. Packing images into it would multiply the file size and force the
// phone to hold the whole thing in memory as one string. importAll() never
// deletes, so restoring a backup leaves existing photos alone.

export async function addExerciseImage(exerciseId, blob, width, height) {
  const db = await openDb();
  const image = {
    id: crypto.randomUUID(),
    exerciseId, blob, width, height,
    addedAt: Date.now(),
  };
  await tx(db, 'exerciseImages', 'readwrite', (s) => s.put(image));
  return image;
}

// Oldest first, so the order stays stable as photos are added.
export async function imagesForExercise(exerciseId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('exerciseImages').objectStore('exerciseImages')
      .index('exerciseId').getAll(exerciseId);
    req.onsuccess = () => resolve(req.result.sort((a, b) => a.addedAt - b.addedAt));
    req.onerror = () => reject(req.error);
  });
}

export async function deleteExerciseImage(id) {
  const db = await openDb();
  await tx(db, 'exerciseImages', 'readwrite', (s) => s.delete(id));
}

// Rough on-disk size of all stored photos, for the storage line in History.
export async function imageStorageBytes() {
  const all = await getAll('exerciseImages');
  return all.reduce((n, i) => n + (i.blob?.size ?? 0), 0);
}

// --- workouts ---

// A training day starts at 4am, not midnight: a session logged at 1:25am
// belongs to the night before, which is how it is trained and remembered.
// loggedAt / startedAt are never rewritten — the day is DERIVED from them,
// so changing this boundary regroups history correctly instead of corrupting it.
export const DAY_START_HOUR = 4;

// A gap longer than this means you left and came back, so the next set starts
// a new session rather than joining the old one. Sleep clears it comfortably.
export const SESSION_GAP_MS = 3 * 60 * 60 * 1000;

function dateKeyOf(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Which training day a moment belongs to.
export function trainingDayKey(ts = Date.now()) {
  const d = new Date(ts);
  if (d.getHours() < DAY_START_HOUR) d.setDate(d.getDate() - 1);
  return dateKeyOf(d);
}

// Raw calendar date, for things that genuinely mean "today" (export filenames).
export function todayKey(d = new Date()) {
  return dateKeyOf(d);
}

export async function getWorkoutByDate(date) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('workouts').objectStore('workouts')
      .index('date').getAll(date);
    req.onsuccess = () => resolve(req.result[0] ?? null);
    req.onerror = () => reject(req.error);
  });
}

// Every workout on a training day, oldest session first.
export async function workoutsForDay(date) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('workouts').objectStore('workouts')
      .index('date').getAll(date);
    req.onsuccess = () => resolve(req.result.sort((a, b) => a.startedAt - b.startedAt));
    req.onerror = () => reject(req.error);
  });
}

// The session still in progress, or null. A session is live while its most
// recent set (or its start, if empty) is inside SESSION_GAP_MS.
export async function getActiveWorkout(now = Date.now()) {
  const [workouts, sets] = await Promise.all([getAll('workouts'), getAll('sets')]);
  if (workouts.length === 0) return null;
  const lastActivity = {};
  for (const s of sets) {
    lastActivity[s.workoutId] = Math.max(lastActivity[s.workoutId] ?? 0, s.loggedAt);
  }
  const candidates = workouts
    .map((w) => ({ w, at: lastActivity[w.id] ?? w.startedAt }))
    .sort((a, b) => b.at - a.at);
  const newest = candidates[0];
  return now - newest.at <= SESSION_GAP_MS ? newest.w : null;
}

export async function startWorkout(date, plannedExerciseIds = []) {
  const db = await openDb();
  const workout = {
    id: crypto.randomUUID(),
    date,
    startedAt: Date.now(),
    endedAt: null,
    notes: '',
    plannedExerciseIds,
  };
  await tx(db, 'workouts', 'readwrite', (s) => s.put(workout));
  return workout;
}

export async function updateWorkout(workout) {
  const db = await openDb();
  await tx(db, 'workouts', 'readwrite', (s) => s.put(workout));
  changed();
  return workout;
}

export function listWorkouts() {
  return getAll('workouts').then((list) =>
    list.sort((a, b) => b.date.localeCompare(a.date)));
}

// --- sets ---

export async function logSet({ workoutId, exerciseId, reps, weight, rpe, durationSec, side }) {
  const db = await openDb();
  const set = {
    id: crypto.randomUUID(),
    workoutId,
    exerciseId,
    reps: reps ?? null,
    weight: weight ?? null,
    rpe: rpe ?? null,
    durationSec: durationSec ?? null,
    side: side ?? null,
    loggedAt: Date.now(),
  };
  await tx(db, 'sets', 'readwrite', (s) => s.put(set));
  changed();
  return set;
}

export async function updateSet(set) {
  const db = await openDb();
  await tx(db, 'sets', 'readwrite', (s) => s.put(set));
  changed();
  return set;
}

export async function deleteSet(id) {
  const db = await openDb();
  await tx(db, 'sets', 'readwrite', (s) => s.delete(id));
  changed();
}

// Delete a session and every set in it, in ONE transaction. Sets are keyed by
// workoutId, so removing the workout alone would leave orphans that still feed
// weekly volume and est-1RM while being invisible and unreachable in the UI.
// One transaction means it cannot half-happen. Returns how many sets went.
// This is the only destructive operation in the app that is not a single set —
// callers must confirm first, and it is deliberately absent from any bulk path.
export async function deleteWorkout(id) {
  const db = await openDb();
  const sets = await setsForWorkout(id);
  await new Promise((resolve, reject) => {
    const t = db.transaction(['workouts', 'sets'], 'readwrite');
    t.objectStore('workouts').delete(id);
    const setStore = t.objectStore('sets');
    for (const s of sets) setStore.delete(s.id);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
  changed();
  return sets.length;
}

export async function setsForWorkout(workoutId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('sets').objectStore('sets')
      .index('workoutId').getAll(workoutId);
    req.onsuccess = () => resolve(req.result.sort((a, b) => a.loggedAt - b.loggedAt));
    req.onerror = () => reject(req.error);
  });
}

export async function lastSetForExercise(exerciseId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('sets').objectStore('sets')
      .index('exerciseId').getAll(exerciseId);
    req.onsuccess = () => {
      const sets = req.result.sort((a, b) => b.loggedAt - a.loggedAt);
      resolve(sets[0] ?? null);
    };
    req.onerror = () => reject(req.error);
  });
}

// The most recent previous session that included this exercise: the workout
// plus every set of this exercise logged in it, oldest first. Pass today's
// workout id as excludeWorkoutId so "last time" means the last session, not
// the set logged a minute ago. Returns null if there is no earlier session.
export async function lastSessionForExercise(exerciseId, excludeWorkoutId = null) {
  const db = await openDb();
  const all = await new Promise((resolve, reject) => {
    const req = db.transaction('sets').objectStore('sets')
      .index('exerciseId').getAll(exerciseId);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const candidates = all.filter((s) => s.workoutId !== excludeWorkoutId);
  if (candidates.length === 0) return null;
  const latest = candidates.reduce((a, b) => (b.loggedAt > a.loggedAt ? b : a));
  const sets = candidates
    .filter((s) => s.workoutId === latest.workoutId)
    .sort((a, b) => a.loggedAt - b.loggedAt);
  const workout = await new Promise((resolve, reject) => {
    const req = db.transaction('workouts').objectStore('workouts').get(latest.workoutId);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
  return { workout, sets };
}

// Most recently used exercises, newest first.
export async function recentExerciseIds(limit = 8) {
  const all = await getAll('sets');
  all.sort((a, b) => b.loggedAt - a.loggedAt);
  const seen = [];
  for (const s of all) {
    if (!seen.includes(s.exerciseId)) seen.push(s.exerciseId);
    if (seen.length >= limit) break;
  }
  return seen;
}

export function listSets() {
  return getAll('sets');
}

// --- export / import ---

// The export is also what other tools read (Taylor's training desk reads it to
// see his strength work), so the top level says what it is before the lists:
//   exportedAt     — when this snapshot was taken (ISO 8601)
//   appVersion     — the APP_VERSION that wrote it, shown in the History tab
//   version        — the IndexedDB schema version (DB_VERSION); kept under its
//                    original name so older exports stay comparable
//   emptyWorkoutIds — sessions with zero sets: "Start workout" tapped and
//                    nothing logged. They are FLAGGED, not dropped: a backup
//                    holds everything, and a restore must not lose a record.
//                    A reader counting training days should skip these.
// Every exercise carries its `muscles` tags. Nothing here is derived into the
// record lists themselves, because importAll() writes those back verbatim.
export async function exportAll() {
  const [exercises, workouts, sets] = await Promise.all([
    getAll('exercises'), getAll('workouts'), getAll('sets'),
  ]);
  const withSets = new Set(sets.map((s) => s.workoutId));
  const emptyWorkoutIds = workouts.filter((w) => !withSets.has(w.id)).map((w) => w.id);
  return {
    exportedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    version: DB_VERSION,
    emptyWorkoutIds,
    exercises, workouts, sets,
  };
}

// Restore from an exportAll() JSON file. Merge semantics: records are matched
// by id; imported records overwrite same-id records, everything else is kept.
// Never deletes anything.
export async function importAll(data) {
  const db = await openDb();
  const counts = { exercises: 0, workouts: 0, sets: 0 };
  for (const store of ['exercises', 'workouts', 'sets']) {
    const items = Array.isArray(data[store]) ? data[store] : [];
    if (items.length === 0) continue;
    await tx(db, store, 'readwrite', (s) => {
      for (const item of items) {
        if (item && typeof item.id === 'string') {
          s.put(item);
          counts[store]++;
        }
      }
      return s.count();
    });
  }
  changed();
  return counts;
}
