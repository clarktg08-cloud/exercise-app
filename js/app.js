import {
  initDb, listExercises, addExercise, updateExercise,
  todayKey, trainingDayKey, getWorkoutByDate, getActiveWorkout, workoutsForDay,
  startWorkout, updateWorkout, listWorkouts,
  logSet, updateSet, deleteSet, deleteWorkout, setsForWorkout, lastSetForExercise,
  lastSessionForExercise,
  recentExerciseIds, listSets, exportAll, importAll,
  listBackups, restoreBackup,
  addExerciseImage, imagesForExercise, deleteExerciseImage, imageStorageBytes,
  requestPersistence, storageStatus,
} from './db.js';
import { MUSCLE_GROUPS } from './exercises.js';
import { APP_VERSION } from './version.js';
import { downscaleImage } from './images.js';
import { weekStart, weeklySetsPerMuscle, e1rmHistory } from './insights.js';
import * as drive from './drive-backup.js';

const view = document.getElementById('view');
const headerTitle = document.getElementById('header-title');
const headerDate = document.getElementById('header-date');

const state = {
  tab: 'today',            // 'today' | 'insights' | 'history'
  screen: 'today',         // 'today' | 'picker' | 'log' | 'create' | 'insights'
                           //   | 'history' | 'day-detail' | 'workout-detail'
                           //   | 'edit-set'
  workout: null,           // today's workout, if started
  exercise: null,          // exercise being logged
  detailWorkout: null,     // workout opened from history
  detailDate: null,        // training day opened from the calendar
  detailReturn: 'history', // screen to go back to from a workout detail
  calMonth: null,          // 'YYYY-MM' shown in the calendar, null = this month
  reps: 10,
  weight: null,
  rpe: null,
  durationSec: 30,
  side: null,              // null | 'both' | 'left' | 'right' (see db.js)
  search: '',
  createName: '',          // prefill for the new-exercise form
  createLoad: 'weighted',
  createMuscles: new Set(),
  createPerSide: false,
  filterLoad: null,        // picker filter: null | 'weighted' | 'unloaded' | 'hold'
  filterMuscle: null,      // picker filter: null | a MUSCLE_GROUPS entry
  editSet: null,           // set being edited
  editReturn: 'today',     // screen to go back to after editing
};

function fmtDate(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined,
    { weekday: 'short', month: 'short', day: 'numeric' });
}

// What a set's `side` value adds to its description. null/undefined means the
// exercise isn't done one side at a time, so nothing is added.
const SIDE_NOTE = {
  both: ' per side',
  left: ' (left only)',
  right: ' (right only)',
};

function sideNote(side) {
  return SIDE_NOTE[side] ?? '';
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

// A session that started after midnight belongs to the previous training day,
// so its clock time alone reads as though it came first. Naming the clock day
// removes the ambiguity: "12:49 AM Thu" under a Wednesday heading.
function sessionTime(w) {
  const t = fmtTime(w.startedAt);
  if (todayKey(new Date(w.startedAt)) === w.date) return t;
  return `${t} ${new Date(w.startedAt).toLocaleDateString(undefined, { weekday: 'short' })}`;
}

function setDesc(s) {
  const rpe = s.rpe === null || s.rpe === undefined ? '' : ` @ RPE ${s.rpe}`;
  const side = sideNote(s.side);
  if (s.durationSec !== null && s.durationSec !== undefined) {
    return `${s.durationSec}s hold${side}${rpe}`;
  }
  const w = s.weight === null ? '—' : `${s.weight} lb`;
  return `${s.reps} reps × ${w}${side}${rpe}`;
}

// One past session's sets, condensed for the "Last time" line. Same-weight
// sessions collapse to "135 lb × 10, 8, 6"; varied ones stay explicit.
// weight null (bands, bodyweight) shows reps only — never "0 lb".
function sessionDesc(sets) {
  const isHold = (s) => s.durationSec !== null && s.durationSec !== undefined;
  const reps = (list) => `${list.join(', ')} rep${list.length === 1 && list[0] === 1 ? '' : 's'}`;
  let body;
  if (sets.every(isHold)) {
    body = sets.map((s) => `${s.durationSec}s`).join(', ');
  } else if (sets.every((s) => !isHold(s))) {
    const w = sets[0].weight;
    if (sets.every((s) => s.weight === w)) {
      const list = sets.map((s) => s.reps);
      body = w === null ? reps(list) : `${w} lb × ${list.join(', ')}`;
    } else {
      body = sets.map((s) => s.weight === null
        ? reps([s.reps]) : `${s.weight} lb × ${s.reps}`).join(', ');
    }
  } else {
    body = sets.map(setDesc).join('; ');
  }
  // Side, when the whole session agrees. Mixed sides are called out rather
  // than silently dropped, since that changes what the reps mean.
  const sides = new Set(sets.map((s) => s.side ?? null));
  if (sides.size === 1) {
    body += sideNote([...sides][0]);
  } else {
    body += ' (sides vary)';
  }

  // RPE only when every set has one — a partial range would overstate it.
  const rpes = sets.map((s) => s.rpe).filter((r) => r !== null && r !== undefined);
  if (rpes.length > 0 && rpes.length === sets.length) {
    const lo = Math.min(...rpes);
    const hi = Math.max(...rpes);
    body += lo === hi ? ` · RPE ${lo}` : ` · RPE ${lo}–${hi}`;
  }
  return body;
}

function el(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

// ---------- Today ----------

// Another set exactly like the last one of this exercise in this session.
// RPE is deliberately NOT carried over: it is a judgement about the set you
// just finished, so copying it forward would store a number nobody assessed.
// CLAUDE.md: null means "not recorded", never a guessed value. Everything
// measurable — reps, weight (including a real 0, and null for no load),
// duration, side — is copied exactly.
async function repeatLastSet(ex, lastSet) {
  return logSet({
    workoutId: state.workout.id,
    exerciseId: ex.id,
    reps: lastSet.reps,
    weight: lastSet.weight,
    rpe: null,
    durationSec: lastSet.durationSec,
    side: lastSet.side,
  });
}

async function renderToday() {
  const dayKey = trainingDayKey();
  headerTitle.textContent = 'Today';
  headerDate.textContent = fmtDate(dayKey);
  view.innerHTML = '';
  appendDriveAlert();

  // The live session, if one is still running. Sessions end by walking away:
  // after SESSION_GAP_MS the next set starts a new one.
  state.workout = await getActiveWorkout();
  const dayWorkouts = await workoutsForDay(dayKey);
  const earlier = dayWorkouts.filter((w) => w.id !== state.workout?.id);

  if (!state.workout) {
    view.append(el(`
      <div class="empty">
        <p>${earlier.length ? 'No session running right now.' : 'No workout yet today.'}</p>
        <button class="btn" id="start-workout">Start workout</button>
      </div>`));
    document.getElementById('start-workout').onclick = async () => {
      drive.onWorkoutTap();   // first, while the tap still counts (see drive-backup.js)
      state.workout = await startWorkout(trainingDayKey());
      state.screen = 'picker';
      render();
    };
    await appendEarlierSessions(earlier);
    return;
  }

  const sets = await setsForWorkout(state.workout.id);
  const exercises = await listExercises();
  const byId = Object.fromEntries(exercises.map((e) => [e.id, e]));

  const grouped = [];
  for (const s of sets) {
    let g = grouped.find((x) => x.exerciseId === s.exerciseId);
    if (!g) { g = { exerciseId: s.exerciseId, sets: [] }; grouped.push(g); }
    g.sets.push(s);
  }

  const addBtn = el(`<button class="btn" id="add-exercise">+ Add exercise</button>`);
  addBtn.onclick = () => { state.screen = 'picker'; state.search = ''; render(); };
  view.append(addBtn);

  const plannedIds = (state.workout.plannedExerciseIds ?? [])
    .filter((id) => byId[id] && !grouped.some((g) => g.exerciseId === id));

  if (grouped.length === 0 && plannedIds.length === 0) {
    view.append(el(`<div class="empty"><p>Workout started — add your first exercise.</p></div>`));
  }

  for (const g of grouped) {
    const ex = byId[g.exerciseId];
    const card = el(`
      <div class="card workout-ex" data-exercise-id="${g.exerciseId}">
        <div class="ex-head">
          <div class="name"></div>
        </div>
        <div class="sets"></div>
      </div>`);
    card.querySelector('.name').textContent = ex ? ex.name : '(deleted exercise)';
    const setsLine = card.querySelector('.sets');
    setsLine.textContent = g.sets.map((s) => setDesc(s)).join('  ·  ');
    card.style.cursor = 'pointer';
    card.onclick = () => { if (ex) openLog(ex); };

    // Straight sets are the common case, and repeating one currently costs
    // three taps (card → Log set → Back). This makes it one, without leaving
    // the screen. Only the sets line is rewritten afterwards: a full re-render
    // would throw away the scroll position mid-workout.
    if (ex) {
      const again = el(`<button class="repeat-set" aria-label="log another identical set">+ Same</button>`);
      again.onclick = async (e) => {
        e.stopPropagation();
        again.disabled = true;
        const added = await repeatLastSet(ex, g.sets[g.sets.length - 1]);
        g.sets.push(added);
        setsLine.textContent = g.sets.map((x) => setDesc(x)).join('  ·  ');
        again.disabled = false;
      };
      card.querySelector('.ex-head').append(again);
    }
    view.append(card);
  }

  if (plannedIds.length > 0) {
    view.append(el(`<div class="section-label">Planned — tap to log</div>`));
    for (const id of plannedIds) {
      const ex = byId[id];
      const card = el(`
        <div class="card workout-ex planned">
          <div class="name"></div>
          <div class="sets">No sets yet</div>
        </div>`);
      card.querySelector('.name').textContent = ex.name;
      card.onclick = () => openLog(ex);
      view.append(card);
    }
  }

  await appendEarlierSessions(earlier);
}

// Sessions already finished on this training day, shown as a summary rather
// than merged into the live one — two sessions are two sessions, even when
// they land on the same date.
async function appendEarlierSessions(earlier) {
  if (earlier.length === 0) return;
  const exercises = await listExercises();
  const byId = Object.fromEntries(exercises.map((e) => [e.id, e]));

  view.append(el(`<div class="section-label">Earlier today</div>`));
  for (const w of earlier) {
    const sets = await setsForWorkout(w.id);
    const names = [];
    for (const s of sets) {
      const n = byId[s.exerciseId]?.name;
      if (n && !names.includes(n)) names.push(n);
    }
    const card = el(`
      <div class="card workout-ex session-past">
        <div class="name"></div>
        <div class="sets"></div>
      </div>`);
    card.querySelector('.name').textContent = sessionTime(w);
    card.querySelector('.sets').textContent = names.length
      ? `${sets.length} set${sets.length === 1 ? '' : 's'} — ${names.join(', ')}`
      : 'No sets logged';
    card.onclick = () => {
      state.detailWorkout = w;
      state.detailReturn = 'today';
      state.screen = 'workout-detail';
      render();
    };
    view.append(card);
  }
}

async function renderPicker() {
  headerTitle.textContent = 'Add exercise';
  headerDate.textContent = '';
  view.innerHTML = '';

  const back = el(`<button class="back-link">‹ Back to workout</button>`);
  back.onclick = () => { state.screen = 'today'; render(); };
  view.append(back);

  const search = el(`<input class="search-input" type="search" placeholder="Search exercises…" autocomplete="off">`);
  search.value = state.search;
  search.oninput = () => { state.search = search.value; renderPickerList(listEl, search.value); };
  view.append(search);

  const listEl = el(`<div id="picker-list"></div>`);
  view.append(pickerFilters(listEl));
  view.append(listEl);

  await renderPickerList(listEl, state.search);
  search.focus();
}

// Filter chips above the picker list: one row for how the exercise is loaded,
// one for muscle group. Both are single-select with an "All" escape, and they
// combine with the search box rather than replacing it.
function pickerFilters(listEl) {
  const wrap = el(`<div class="picker-filters"></div>`);

  const chipRow = (options, current, onPick) => {
    const rowEl = el(`<div class="chip-grid"></div>`);
    for (const o of options) {
      const chip = el(`<button class="pick-chip small"></button>`);
      chip.textContent = o.label;
      if (current === o.key) chip.classList.add('selected');
      chip.onclick = () => {
        onPick(o.key);
        for (const c of rowEl.children) c.classList.remove('selected');
        chip.classList.add('selected');
        renderPickerList(listEl, state.search);
      };
      rowEl.append(chip);
    }
    return rowEl;
  };

  wrap.append(chipRow(
    [{ key: null, label: 'All types' }, ...LOAD_TYPES],
    state.filterLoad,
    (k) => { state.filterLoad = k; }));

  wrap.append(chipRow(
    [{ key: null, label: 'All muscles' }, ...MUSCLE_GROUPS.map((m) => ({ key: m, label: m }))],
    state.filterMuscle,
    (k) => { state.filterMuscle = k; }));

  return wrap;
}

async function renderPickerList(listEl, query) {
  const [exercises, recents] = await Promise.all([listExercises(), recentExerciseIds()]);
  const byId = Object.fromEntries(exercises.map((e) => [e.id, e]));
  const q = query.trim().toLowerCase();
  listEl.innerHTML = '';

  const row = (ex) => {
    const r = el(`
      <button class="ex-row">
        <span class="ex-name"></span>
        <span class="muscles"></span>
      </button>`);
    r.querySelector('.ex-name').textContent = ex.name;
    r.querySelector('.muscles').textContent = ex.muscles.join(', ');
    r.onclick = () => openLog(ex);
    return r;
  };

  const filtered = state.filterLoad !== null || state.filterMuscle !== null;

  // Recents are only useful as a shortcut on the unfiltered list; showing
  // them alongside a filter would contradict the filter.
  if (!q && !filtered && recents.length) {
    listEl.append(el(`<div class="section-label">Recent</div>`));
    for (const id of recents) if (byId[id]) listEl.append(row(byId[id]));
  }

  const matches = exercises.filter((e) => {
    if (state.filterLoad !== null && e.load !== state.filterLoad) return false;
    if (state.filterMuscle !== null && !e.muscles.includes(state.filterMuscle)) return false;
    return !q || e.name.toLowerCase().includes(q) || e.muscles.some((m) => m.includes(q));
  });

  listEl.append(el(`<div class="section-label">${q || filtered ? 'Results' : 'All exercises'}</div>`));
  if (matches.length === 0) {
    listEl.append(el(`<div style="color:var(--text-dim);padding:6px 4px">Nothing matches those filters.</div>`));
  }
  for (const ex of matches) listEl.append(row(ex));

  const create = el(`<button class="btn secondary" style="margin-top:12px"></button>`);
  create.textContent = q && matches.length === 0
    ? `+ Create “${query.trim()}”`
    : '+ New exercise';
  create.onclick = () => {
    state.createName = query.trim();
    state.createLoad = 'weighted';
    state.createMuscles = new Set();
    state.screen = 'create';
    render();
  };
  listEl.append(create);
}

// ---------- New exercise form ----------

const LOAD_TYPES = [
  { key: 'weighted', label: 'Weights' },
  { key: 'unloaded', label: 'Band / bodyweight' },
  { key: 'hold', label: 'Stretch / hold' },
];

function renderCreate() {
  headerTitle.textContent = 'New exercise';
  headerDate.textContent = '';
  view.innerHTML = '';

  const back = el(`<button class="back-link">‹ Back</button>`);
  back.onclick = () => { state.screen = 'picker'; render(); };
  view.append(back);

  const card = el(`<div class="card"></div>`);

  const name = el(`<input class="search-input" type="text" placeholder="Exercise name" autocomplete="off">`);
  name.value = state.createName;
  name.oninput = () => { state.createName = name.value; };
  card.append(name);

  card.append(el(`<div class="section-label">Type</div>`));
  const typeRow = el(`<div class="chip-grid"></div>`);
  for (const t of LOAD_TYPES) {
    const chip = el(`<button class="pick-chip"></button>`);
    chip.textContent = t.label;
    if (state.createLoad === t.key) chip.classList.add('selected');
    chip.onclick = () => {
      state.createLoad = t.key;
      for (const c of typeRow.children) c.classList.remove('selected');
      chip.classList.add('selected');
    };
    typeRow.append(chip);
  }
  card.append(typeRow);

  card.append(el(`<div class="section-label">Muscle groups (tap all that apply)</div>`));
  const muscleRow = el(`<div class="chip-grid"></div>`);
  for (const m of MUSCLE_GROUPS) {
    const chip = el(`<button class="pick-chip"></button>`);
    chip.textContent = m;
    if (state.createMuscles.has(m)) chip.classList.add('selected');
    chip.onclick = () => {
      if (state.createMuscles.has(m)) {
        state.createMuscles.delete(m);
        chip.classList.remove('selected');
      } else {
        state.createMuscles.add(m);
        chip.classList.add('selected');
      }
    };
    muscleRow.append(chip);
  }
  card.append(muscleRow);

  card.append(el(`<div class="section-label">Trained one side at a time?</div>`));
  const perSideRow = el(`<div class="chip-grid"></div>`);
  const perSideChip = el(`<button class="pick-chip">Yes — reps are per side</button>`);
  if (state.createPerSide) perSideChip.classList.add('selected');
  perSideChip.onclick = () => {
    state.createPerSide = !state.createPerSide;
    perSideChip.classList.toggle('selected', state.createPerSide);
  };
  perSideRow.append(perSideChip);
  card.append(perSideRow);

  const saveBtn = el(`<button class="btn" style="margin-top:14px">Create exercise</button>`);
  saveBtn.onclick = async () => {
    const trimmed = state.createName.trim();
    if (!trimmed) { name.focus(); return; }
    const ex = await addExercise({
      name: trimmed,
      muscles: [...state.createMuscles],
      load: state.createLoad,
      perSide: state.createPerSide,
    });
    openLog(ex);
  };
  card.append(saveBtn);

  view.append(card);
  if (!state.createName) name.focus();
}

// ---------- Logging ----------

async function openLog(exercise) {
  state.exercise = exercise;
  const last = await lastSetForExercise(exercise.id);
  state.reps = last?.reps ?? 10;
  state.weight = last ? last.weight : (exercise.load === 'weighted' ? 0 : null);
  state.durationSec = last?.durationSec ?? 30;
  state.rpe = null;
  // Both sides is the assumed default; only a deliberate tap says otherwise.
  state.side = exercise.perSide ? 'both' : null;
  state.screen = 'log';
  render();
}

async function renderLog() {
  const ex = state.exercise;
  headerTitle.textContent = ex.name;
  headerDate.textContent = '';
  view.innerHTML = '';

  const back = el(`<button class="back-link">‹ Back to workout</button>`);
  back.onclick = () => { state.screen = 'today'; render(); };
  view.append(back);

  // "Last time" = the last session that included this exercise, today's
  // in-progress workout excluded, so the line stays put while you log.
  const prev = await lastSessionForExercise(ex.id, state.workout.id);
  const lastLine = el(`<div class="log-last"></div>`);
  if (prev) {
    const when = prev.workout ? ` (${fmtDate(prev.workout.date)})` : '';
    lastLine.textContent = `Last time${when}: ${sessionDesc(prev.sets)}`;
  } else {
    lastLine.textContent = 'First time logging this exercise.';
  }
  view.append(lastLine);

  // Optional form notes on the exercise (e.g. "wrap strap under arms, rotate away")
  const notesWrap = el(`<div class="ex-notes"></div>`);
  view.append(notesWrap);
  renderExerciseNotes(notesWrap, ex);

  // Muscle tags and the per-side flag, editable in place. Before this there
  // was no way to fix a mis-tagged exercise from inside the app, and the tags
  // are what the weekly sets-per-muscle count is built on — a wrong tag
  // silently skewed the one metric the Insights tab leans on hardest.
  const tagsWrap = el(`<div class="ex-tags"></div>`);
  view.append(tagsWrap);
  renderExerciseTags(tagsWrap, ex);

  // Form photos: same job as the note, in the medium that reads faster
  // mid-set. Not awaited — reading blobs must never hold up the log screen.
  const photosWrap = el(`<div class="ex-photos"></div>`);
  view.append(photosWrap);
  renderExercisePhotos(photosWrap, ex);

  // Rest timer: time since the last set logged anywhere in today's workout
  const restEl = el(`<div class="rest-timer" hidden></div>`);
  view.append(restEl);
  await updateRestTimer(restEl);

  const card = el(`<div class="card"></div>`);
  const isHold = ex.load === 'hold';
  // Spell out what the number counts, so "10" is never ambiguous.
  const per = ex.perSide ? ' (per side)' : '';

  if (ex.perSide) card.append(sideChipRow());

  if (isHold) {
    // Stretches / planks: duration instead of reps × weight
    card.append(stepperRow(`Hold${per}`, () => `${state.durationSec}<small> sec</small>`, (dir) => {
      state.durationSec = Math.max(5, state.durationSec + dir * 15);
    }, durationDirect()));
  } else {
    // Reps stepper
    card.append(stepperRow(`Reps${per}`, () => String(state.reps), (dir) => {
      state.reps = Math.max(1, state.reps + dir);
    }, repsDirect()));

    // Weight stepper (null = no load, shown as "—")
    const inc = ex.increment ?? 2.5;
    card.append(stepperRow('Weight', () => {
      return state.weight === null ? '—' : `${state.weight}<small> lb</small>`;
    }, (dir) => {
      if (state.weight === null) {
        state.weight = dir > 0 ? inc : null;
      } else {
        const next = state.weight + dir * inc;
        state.weight = next < 0 ? null : next;
      }
    }, weightDirect()));
  }

  card.append(rpeChipRow());

  const logBtn = el(`<button class="btn" id="log-set">Log set</button>`);
  logBtn.onclick = async () => {
    await logSet({
      workoutId: state.workout.id,
      exerciseId: ex.id,
      reps: isHold ? null : state.reps,
      weight: isHold ? null : state.weight,
      rpe: state.rpe,
      durationSec: isHold ? state.durationSec : null,
      side: state.side,
    });
    await renderLoggedSets(setList);
    await updateRestTimer(restEl);
  };
  card.append(logBtn);
  view.append(card);

  const setList = el(`<div class="set-list card"></div>`);
  view.append(setList);
  await renderLoggedSets(setList);
}

// Rest target suggested from the reps just performed. This is a coaching rule
// of thumb, not a measurement — assuming working sets, reps track load, and
// heavier work needs longer to recover. Ranges behind these numbers: roughly
// 3–5 min for heavy low-rep work, 2–3 min for moderate. Shorter rest is only
// appropriate when local endurance is the actual goal; it does not help
// hypertrophy, which is where the old 30–90 s advice went wrong.
// Any value the user sets on an exercise wins over this.
function suggestedRestSec(ex, lastSet) {
  if (ex?.load === 'hold') return 30;
  const reps = lastSet?.reps;
  if (!reps) return 150;
  if (reps <= 5) return 180;
  if (reps <= 12) return 150;
  return 120;
}

function restTargetSec(ex, lastSet) {
  return ex?.restSec ?? suggestedRestSec(ex, lastSet);
}

function mmss(total) {
  const m = Math.floor(Math.abs(total) / 60);
  const s = String(Math.abs(total) % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function agoLabel(secs) {
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `Last set ${mins} min ago`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return `Last set ${h}h${rem ? ` ${rem}m` : ''} ago`;
}

// Past this gap you are not resting, you have just come back — so the clock
// stops being a rest clock and becomes a plain "when did I last lift" note.
// A presentation rule only; nothing about the logged data changes. Scales
// with the target so a long deliberate rest is never cut off early.
function restIsStale(secs, target) {
  return secs > Math.max(600, target * 3);
}

// Counts UP, the way a rest clock normally reads, with the suggested target
// shown beside it. Reaching the target changes how it looks rather than
// interrupting anything; the optional alert is a vibration, never a sound,
// because a phone beeping in a gym is its own problem.
const alarmOn = () => localStorage.getItem('restAlarm') === '1';

let restTicker = null;

async function updateRestTimer(restEl) {
  clearInterval(restTicker);
  const sets = await setsForWorkout(state.workout.id);
  if (sets.length === 0) { restEl.hidden = true; return; }
  const last = sets.reduce((a, b) => (b.loggedAt > a.loggedAt ? b : a));
  const ex = state.exercise;

  restEl.innerHTML = '';
  const main = el(`<div class="rest-main"></div>`);
  const time = el(`<span class="rest-time"></span>`);
  main.append(el(`<span class="rest-label">Rest</span>`), time);

  const ctl = el(`<div class="rest-target-ctl"></div>`);
  const alarm = el(`<button class="rest-alarm" aria-label="toggle rest alert"></button>`);
  const down = el(`<button class="rest-adj" aria-label="shorter rest">−</button>`);
  const targetLabel = el(`<button class="rest-target" aria-label="reset rest target to suggested"></button>`);
  const up = el(`<button class="rest-adj" aria-label="longer rest">+</button>`);
  const stale = el(`<span class="rest-stale"></span>`);
  ctl.append(alarm, down, targetLabel, up);
  restEl.append(main, ctl, stale);

  const paintAlarm = () => {
    alarm.textContent = alarmOn() ? '🔔' : '🔕';
    alarm.classList.toggle('on', alarmOn());
  };
  alarm.onclick = () => {
    localStorage.setItem('restAlarm', alarmOn() ? '0' : '1');
    paintAlarm();
  };
  paintAlarm();

  const adjust = async (delta) => {
    const next = Math.min(600, Math.max(15, restTargetSec(ex, last) + delta));
    const updated = await updateExercise({ ...ex, restSec: next });
    state.exercise = updated;
    await updateRestTimer(restEl);
  };
  down.onclick = () => adjust(-15);
  up.onclick = () => adjust(15);
  // Tapping the target clears your override and returns to the suggestion,
  // so a mis-tap on an exercise isn't permanent.
  targetLabel.onclick = async () => {
    if (state.exercise?.restSec === undefined) return;
    const { restSec, ...rest } = state.exercise;
    state.exercise = await updateExercise(rest);
    await updateRestTimer(restEl);
  };

  let alerted = false;
  const tick = () => {
    const target = restTargetSec(state.exercise, last);
    const secs = Math.max(0, Math.floor((Date.now() - last.loggedAt) / 1000));

    if (restIsStale(secs, target)) {
      restEl.classList.add('stale');
      restEl.classList.remove('ready');
      stale.textContent = agoLabel(secs);
      return;
    }
    restEl.classList.remove('stale');

    time.textContent = mmss(secs);
    const ready = secs >= target;
    restEl.classList.toggle('ready', ready);
    targetLabel.textContent = ready ? `${mmss(target)} · ready` : `target ${mmss(target)}`;
    if (ready && !alerted) {
      alerted = true;
      // Vibration only fires while the page is actually in front — if the
      // screen is off or the app is backgrounded, the OS drops it.
      if (alarmOn() && navigator.vibrate) navigator.vibrate([180, 110, 180]);
    }
  };
  tick();
  restEl.hidden = false;
  restTicker = setInterval(tick, 1000);
}

// Notes block on the log screen: view / edit / add.
function renderExerciseNotes(wrap, ex) {
  wrap.innerHTML = '';
  const notes = ex.notes ?? '';

  const startEditing = () => {
    wrap.innerHTML = '';
    const ta = el(`<textarea class="notes-input" rows="3" placeholder="Form cues, setup, how it should feel…"></textarea>`);
    ta.value = notes;
    const save = el(`<button class="btn small">Save note</button>`);
    save.onclick = async () => {
      const updated = await updateExercise({ ...ex, notes: ta.value.trim() });
      state.exercise = updated;
      renderExerciseNotes(wrap, updated);
    };
    const cancel = el(`<button class="btn small secondary" style="margin-left:6px">Cancel</button>`);
    cancel.onclick = () => renderExerciseNotes(wrap, ex);
    wrap.append(ta, save, cancel);
    ta.focus();
  };

  if (notes) {
    const noteEl = el(`<button class="note-text"></button>`);
    noteEl.textContent = `📝 ${notes}`;
    noteEl.title = 'Tap to edit note';
    noteEl.onclick = startEditing;
    wrap.append(noteEl);
  } else {
    const addBtn = el(`<button class="note-add">+ Add form note</button>`);
    addBtn.onclick = startEditing;
    wrap.append(addBtn);
  }
}

function renderExerciseTags(wrap, ex) {
  wrap.innerHTML = '';
  const muscles = ex.muscles ?? [];

  const startEditing = () => {
    wrap.innerHTML = '';
    const chosen = new Set(muscles);
    let perSide = ex.perSide === true;

    const grid = el(`<div class="chip-grid"></div>`);
    for (const m of MUSCLE_GROUPS) {
      const chip = el(`<button class="pick-chip"></button>`);
      chip.textContent = m;
      chip.classList.toggle('selected', chosen.has(m));
      chip.onclick = () => {
        if (chosen.has(m)) chosen.delete(m); else chosen.add(m);
        chip.classList.toggle('selected', chosen.has(m));
      };
      grid.append(chip);
    }

    const sideRow = el(`<div class="chip-grid"></div>`);
    const sideChip = el(`<button class="pick-chip">Trained one side at a time</button>`);
    sideChip.classList.toggle('selected', perSide);
    sideChip.onclick = () => {
      perSide = !perSide;
      sideChip.classList.toggle('selected', perSide);
    };
    sideRow.append(sideChip);

    const save = el(`<button class="btn small">Save tags</button>`);
    save.onclick = async () => {
      // tagsEdited stops initDb's seed-sync putting the original tags back on
      // the next load — without it, correcting a seeded exercise would undo
      // itself silently. Past sets are untouched: `side` is stored per set, so
      // flipping perSide never rewrites what an old set meant.
      const updated = await updateExercise({
        ...ex, muscles: [...chosen], perSide, tagsEdited: true,
      });
      state.exercise = updated;
      // Full re-render: perSide decides whether the log screen shows the
      // side chips at all, so the card above has to be rebuilt.
      render();
    };
    const cancel = el(`<button class="btn small secondary" style="margin-left:6px">Cancel</button>`);
    cancel.onclick = () => renderExerciseTags(wrap, ex);

    wrap.append(el(`<div class="section-label">Muscle groups (tap all that apply)</div>`),
      grid, sideRow, save, cancel);
  };

  const line = el(`<button class="tag-line"></button>`);
  const shown = muscles.length ? muscles.join(' · ') : 'no muscle groups tagged';
  line.textContent = `🏷 ${shown}${ex.perSide ? ' · per side' : ''}  ✎`;
  line.title = 'Tap to edit muscle tags';
  line.onclick = startEditing;
  wrap.append(line);
}

// ---------- Exercise photos ----------
// downscaleImage lives in images.js so tests/orientation.html can import it
// without booting the app.

// Every object URL pins its blob in memory until revoked, so they are tracked
// and released on each re-render. The viewer reuses the strip's URLs rather
// than minting its own, which is why the viewer is always closed before the
// strip re-renders.
let photoUrls = [];
function releasePhotoUrls() {
  for (const u of photoUrls) URL.revokeObjectURL(u);
  photoUrls = [];
}
function photoUrl(blob) {
  const u = URL.createObjectURL(blob);
  photoUrls.push(u);
  return u;
}

async function renderExercisePhotos(wrap, ex) {
  releasePhotoUrls();
  wrap.innerHTML = '';
  const images = await imagesForExercise(ex.id);
  const urls = images.map((img) => photoUrl(img.blob));

  const strip = el(`<div class="photo-strip"></div>`);
  images.forEach((img, i) => {
    const btn = el(`<button class="photo-thumb"></button>`);
    const im = el(`<img>`);
    im.src = urls[i];
    // Set as a property, never interpolated into HTML: exercise names can
    // contain apostrophes and quotes.
    im.alt = `${ex.name} photo ${i + 1} of ${images.length}`;
    im.loading = 'lazy';
    btn.append(im);
    btn.onclick = () => openPhotoViewer(images, urls, i, ex, wrap);
    strip.append(btn);
  });

  const label = images.length ? '+ Photo' : '+ Add form photo';
  const add = el(`<label class="photo-add">${label}<input type="file" accept="image/*" multiple hidden></label>`);
  const input = add.querySelector('input');
  input.onchange = async () => {
    const files = [...input.files];
    if (!files.length) return;
    add.textContent = files.length > 1 ? `Saving ${files.length} photos…` : 'Saving photo…';
    add.classList.add('busy');
    let failed = 0;
    for (const f of files) {
      try {
        const { blob, width, height } = await downscaleImage(f);
        await addExerciseImage(ex.id, blob, width, height);
      } catch (err) {
        // One unreadable file must not discard the rest of the batch.
        console.error('photo failed', f.name, err);
        failed++;
      }
    }
    await renderExercisePhotos(wrap, ex);
    if (failed) {
      const warn = el(`<div class="photo-error"></div>`);
      warn.textContent = `${failed} photo${failed > 1 ? 's' : ''} could not be read.`;
      wrap.append(warn);
    }
  };
  strip.append(add);
  wrap.append(strip);
}

// Full-screen viewer. Horizontal scroll-snap gives native swiping on the
// phone and drag/scroll on desktop without a gesture library.
function openPhotoViewer(images, urls, startIndex, ex, wrap) {
  const overlay = el(`<div class="photo-viewer"></div>`);
  const track = el(`<div class="photo-track"></div>`);
  images.forEach((img, i) => {
    const slide = el(`<div class="photo-slide"></div>`);
    const im = el(`<img>`);
    im.src = urls[i];
    im.alt = `${ex.name} photo ${i + 1} of ${images.length}`;
    slide.append(im);
    track.append(slide);
  });

  const bar = el(`<div class="photo-bar"></div>`);
  const count = el(`<span class="photo-count"></span>`);
  count.textContent = `${startIndex + 1} / ${images.length}`;
  const del = el(`<button class="btn small danger">Delete</button>`);
  const close = el(`<button class="btn small secondary" data-back>Close</button>`);
  bar.append(count, del, close);

  let current = startIndex;
  track.onscroll = () => {
    const i = Math.round(track.scrollLeft / track.clientWidth);
    if (i !== current && images[i]) {
      current = i;
      count.textContent = `${current + 1} / ${images.length}`;
    }
  };

  const dismiss = () => {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  };
  const onKey = (e) => { if (e.key === 'Escape') dismiss(); };
  document.addEventListener('keydown', onKey);

  close.onclick = dismiss;
  overlay.onclick = (e) => { if (e.target === overlay) dismiss(); };
  del.onclick = async () => {
    if (!confirm('Delete this photo? This cannot be undone.')) return;
    await deleteExerciseImage(images[current].id);
    // Closed before the re-render, which revokes the URLs these slides use.
    dismiss();
    await renderExercisePhotos(wrap, ex);
  };

  overlay.append(track, bar);
  document.body.append(overlay);
  // Jump to the tapped photo without animating past the others.
  track.scrollLeft = startIndex * track.clientWidth;
}

// Tap-to-type handlers for the three stepper kinds. Invalid input keeps the
// old value; an empty weight means "no load" (null), never 0.
function repsDirect() {
  return {
    get: () => state.reps,
    set: (v) => {
      if (v !== null && Number.isFinite(v) && v >= 1) state.reps = Math.round(v);
    },
  };
}

function weightDirect() {
  return {
    get: () => state.weight,
    set: (v) => {
      if (v === null) { state.weight = null; return; }
      if (Number.isFinite(v) && v >= 0) state.weight = v;
    },
  };
}

function durationDirect() {
  return {
    get: () => state.durationSec,
    set: (v) => {
      if (v !== null && Number.isFinite(v) && v >= 5) state.durationSec = Math.round(v);
    },
  };
}

// Side chips, shown only for one-side-at-a-time exercises. Defaults to Both,
// so the normal case costs no extra taps; picking Left/Right records that
// only that side was trained.
const SIDES = [
  { key: 'both', label: 'Both' },
  { key: 'left', label: 'Left only' },
  { key: 'right', label: 'Right only' },
];

function sideChipRow() {
  const row = el(`
    <div class="rpe-row">
      <span class="label" style="color:var(--text-dim)">Sides trained</span>
      <div class="rpe-chips"></div>
    </div>`);
  const chips = row.querySelector('.rpe-chips');
  for (const s of SIDES) {
    const chip = el(`<button class="rpe-chip wide"></button>`);
    chip.textContent = s.label;
    if (state.side === s.key) chip.classList.add('selected');
    chip.onclick = () => {
      state.side = s.key;
      for (const c of chips.children) c.classList.remove('selected');
      chip.classList.add('selected');
    };
    chips.append(chip);
  }
  return row;
}

// RPE chips (optional) — full 1–10 scale, toggling state.rpe
function rpeChipRow() {
  const rpeRow = el(`
    <div class="rpe-row">
      <span class="label" style="color:var(--text-dim)">Effort (RPE, optional)</span>
      <div class="rpe-chips"></div>
    </div>`);
  const chips = rpeRow.querySelector('.rpe-chips');
  for (const val of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    const chip = el(`<button class="rpe-chip">${val}</button>`);
    if (state.rpe === val) chip.classList.add('selected');
    chip.onclick = () => {
      state.rpe = state.rpe === val ? null : val;
      for (const c of chips.children) c.classList.remove('selected');
      if (state.rpe === val) chip.classList.add('selected');
    };
    chips.append(chip);
  }
  return rpeRow;
}

// direct (optional): { get: () => number|null, set: (number|null) => void }
// makes the value tappable — tap, type the number, Enter/blur to commit.
// An empty input commits null (meaningful for weight: "no load").
function stepperRow(label, valueHtml, onStep, direct) {
  const row = el(`
    <div class="stepper-row">
      <span class="label">${label}</span>
      <div class="stepper">
        <button class="minus" aria-label="decrease">−</button>
        <span class="value"></span>
        <button class="plus" aria-label="increase">+</button>
      </div>
    </div>`);
  const value = row.querySelector('.value');
  const update = () => { value.innerHTML = valueHtml(); };
  row.querySelector('.minus').onclick = () => { onStep(-1); update(); };
  row.querySelector('.plus').onclick = () => { onStep(1); update(); };
  if (direct) {
    value.classList.add('typable');
    value.title = 'Tap to type';
    value.onclick = () => {
      if (value.querySelector('input')) return;
      const input = el(`<input class="value-input" type="number" inputmode="decimal" step="any">`);
      const cur = direct.get();
      input.value = cur === null || cur === undefined ? '' : cur;
      value.replaceChildren(input);
      let done = false;
      const finish = (commit) => {
        if (done) return;
        done = true;
        if (commit) {
          const raw = input.value.trim();
          direct.set(raw === '' ? null : Number(raw));
        }
        update();
      };
      input.onblur = () => finish(true);
      input.onkeydown = (e) => {
        if (e.key === 'Enter') finish(true);
        if (e.key === 'Escape') finish(false);
      };
      input.focus();
      input.select();
    };
  }
  update();
  return row;
}

async function renderLoggedSets(container) {
  const sets = (await setsForWorkout(state.workout.id))
    .filter((s) => s.exerciseId === state.exercise.id);
  container.innerHTML = '';
  if (sets.length === 0) {
    container.append(el(`<div style="color:var(--text-dim);padding:4px">No sets yet today.</div>`));
    return;
  }
  sets.forEach((s, i) => {
    const item = el(`
      <div class="set-item">
        <button class="desc editable" aria-label="edit set"></button>
        <button class="del" aria-label="delete set">✕</button>
      </div>`);
    item.querySelector('.desc').textContent = `Set ${i + 1} — ${setDesc(s)}`;
    item.querySelector('.desc').onclick = () => openEditSet(s, 'log');
    item.querySelector('.del').onclick = async () => {
      await deleteSet(s.id);
      await renderLoggedSets(container);
    };
    container.append(item);
  });
}

// ---------- Edit a logged set (from today or from history) ----------

function openEditSet(set, returnTo) {
  state.editSet = set;
  state.editReturn = returnTo;
  state.reps = set.reps ?? 10;
  state.weight = set.weight;
  state.durationSec = set.durationSec ?? 30;
  state.rpe = set.rpe;
  state.side = set.side ?? null;
  state.screen = 'edit-set';
  render();
}

async function renderEditSet() {
  const s = state.editSet;
  const exercises = await listExercises();
  const ex = exercises.find((e) => e.id === s.exerciseId);
  headerTitle.textContent = ex ? ex.name : 'Edit set';
  headerDate.textContent = 'editing';
  view.innerHTML = '';

  const goBack = () => { state.screen = state.editReturn; render(); };

  const back = el(`<button class="back-link">‹ Cancel</button>`);
  back.onclick = goBack;
  view.append(back);

  const card = el(`<div class="card"></div>`);
  const isHold = s.durationSec !== null && s.durationSec !== undefined;
  // Editable when the set already records a side, or the exercise is per-side
  // (so a set logged before the flag existed can be corrected).
  const showSides = state.side !== null || ex?.perSide === true;
  const per = showSides ? ' (per side)' : '';
  if (showSides) {
    if (state.side === null) state.side = 'both';
    card.append(sideChipRow());
  }

  if (isHold) {
    card.append(stepperRow(`Hold${per}`, () => `${state.durationSec}<small> sec</small>`, (dir) => {
      state.durationSec = Math.max(5, state.durationSec + dir * 15);
    }, durationDirect()));
  } else {
    card.append(stepperRow(`Reps${per}`, () => String(state.reps), (dir) => {
      state.reps = Math.max(1, state.reps + dir);
    }, repsDirect()));
    const inc = ex?.increment ?? 2.5;
    card.append(stepperRow('Weight', () => {
      return state.weight === null ? '—' : `${state.weight}<small> lb</small>`;
    }, (dir) => {
      if (state.weight === null) {
        state.weight = dir > 0 ? inc : null;
      } else {
        const next = state.weight + dir * inc;
        state.weight = next < 0 ? null : next;
      }
    }, weightDirect()));
  }

  card.append(rpeChipRow());

  const saveBtn = el(`<button class="btn" id="save-set">Save changes</button>`);
  saveBtn.onclick = async () => {
    await updateSet({
      ...s,
      reps: isHold ? null : state.reps,
      weight: isHold ? null : state.weight,
      rpe: state.rpe,
      durationSec: isHold ? state.durationSec : null,
      side: state.side,
    });
    goBack();
  };
  card.append(saveBtn);

  const delBtn = el(`<button class="btn danger" id="delete-set">Delete this set</button>`);
  delBtn.onclick = async () => {
    if (!confirm('Delete this set? This cannot be undone.')) return;
    await deleteSet(s.id);
    goBack();
  };
  card.append(delBtn);

  view.append(card);
}

// ---------- Insights (the science layer's UI) ----------

async function renderInsights() {
  headerTitle.textContent = 'Insights';
  headerDate.textContent = '';
  view.innerHTML = '';

  const [sets, workouts, exercises] = await Promise.all([
    listSets(), listWorkouts(), listExercises(),
  ]);
  const workoutsById = Object.fromEntries(workouts.map((w) => [w.id, w]));
  const exercisesById = Object.fromEntries(exercises.map((e) => [e.id, e]));

  if (sets.length === 0) {
    view.append(el(`<div class="empty"><p>Log some workouts and the numbers show up here.</p></div>`));
    return;
  }

  // --- This week ---
  const monday = weekStart();
  const prevMonday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() - 7);
  const weekCounts = weeklySetsPerMuscle(sets, workoutsById, exercisesById, monday);
  // Your own previous week is the one comparison that needs no threshold
  // invented for it — it is measured data either side. It also answers the
  // question the raw count cannot: is this week actually different?
  const prevCounts = weeklySetsPerMuscle(sets, workoutsById, exercisesById, prevMonday);
  const weekLabel = monday.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

  const weekCard = el(`
    <div class="card">
      <div class="insight-title">Training sets per muscle group this week</div>
      <div class="insight-sub">Week of ${weekLabel}. Every logged set counts once toward each
        muscle its exercise is tagged with. Stretches and timed holds are excluded — the
        research below is about resistance-training sets.</div>
      <div class="insight-rows"></div>
      <div class="insight-note">Research on muscle growth most consistently supports
        ~10–20 <strong>hard</strong> sets per muscle per week — sets taken close to failure.
        This count includes every set logged, warm-ups included, so read it as an upper
        bound rather than a like-for-like comparison. Strength can progress on less.</div>
    </div>`);
  const rows = weekCard.querySelector('.insight-rows');
  // Muscles trained in EITHER week, so one that has dropped to zero this week
  // still shows up — a disappearance is the more useful signal, and listing
  // only what was trained hides it completely.
  const muscleKeys = [...new Set([...Object.keys(weekCounts), ...Object.keys(prevCounts)])];
  const entries = muscleKeys
    .map((m) => [m, weekCounts[m] ?? 0, prevCounts[m] ?? 0])
    .sort((a, b) => b[1] - a[1] || b[2] - a[2] || a[0].localeCompare(b[0]));

  if (entries.length === 0) {
    rows.append(el(`<div class="insight-empty">No sets logged this week yet.</div>`));
  } else {
    for (const [muscle, count, prev] of entries) {
      const row = el(`
        <div class="insight-row">
          <span class="k"></span><span class="v"></span>
        </div>`);
      row.querySelector('.k').textContent = muscle;
      const diff = count - prev;
      const cmp = prev === 0 && count === 0 ? ''
        : diff === 0 ? `  (same as last week)`
        : `  (${diff > 0 ? '▲ +' : '▼ '}${diff} vs ${prev} last week)`;
      row.querySelector('.v').textContent =
        `${count} ${count === 1 ? 'set' : 'sets'}${cmp}`;
      row.classList.toggle('dim', count === 0);
      rows.append(row);
    }
  }
  view.append(weekCard);

  // --- Strength trends (est. 1RM) ---
  const history = e1rmHistory(sets, workoutsById);
  const trendCard = el(`
    <div class="card">
      <div class="insight-title">Strength trend (estimated 1RM)</div>
      <div class="insight-sub">Best set per workout, Epley formula: weight × (1 + reps/30).
        Only computed for loaded sets of 1–10 reps — bands and holds are tracked by RPE and time instead.</div>
      <div class="insight-rows"></div>
    </div>`);
  const trendRows = trendCard.querySelector('.insight-rows');
  const trendEntries = Object.entries(history)
    .map(([exerciseId, points]) => ({ ex: exercisesById[exerciseId], points }))
    .filter((t) => t.ex)
    .sort((a, b) => b.points[b.points.length - 1].e1rm - a.points[a.points.length - 1].e1rm);

  if (trendEntries.length === 0) {
    trendRows.append(el(`<div class="insight-empty">No loaded sets of 1–10 reps yet — log some weighted work to see strength estimates.</div>`));
  } else {
    for (const { ex, points } of trendEntries) {
      const latest = points[points.length - 1];
      const prev = points.length > 1 ? points[points.length - 2] : null;
      const row = el(`
        <div class="insight-row">
          <span class="k"></span><span class="v"></span>
        </div>`);
      row.querySelector('.k').textContent = ex.name;
      let delta = '';
      if (prev) {
        const diff = latest.e1rm - prev.e1rm;
        delta = diff === 0 ? '  (no change)' :
          diff > 0 ? `  (▲ +${diff})` : `  (▼ ${diff})`;
      }
      row.querySelector('.v').textContent = `~${latest.e1rm} lb${delta}`;
      trendRows.append(row);

      // The whole series was already being computed and thrown away. Drawn as
      // one line per exercise: every point is a real session's best estimate,
      // spaced evenly by session rather than by date — this shows the shape of
      // the progression, not a rate of change, and the range below says so.
      if (points.length >= 2) {
        trendRows.append(sparkline(points));
        const span = el(`<div class="spark-span"></div>`);
        const first = points[0];
        const total = latest.e1rm - first.e1rm;
        span.textContent =
          `${fmtDate(first.date)} ~${first.e1rm} lb → ${fmtDate(latest.date)} ~${latest.e1rm} lb` +
          `  (${total > 0 ? '+' : ''}${total} lb over ${plural(points.length, 'session')})`;
        trendRows.append(span);
      }
    }
  }
  view.append(trendCard);

  // --- Totals ---
  // A workout counts once it holds a set; an empty "Start workout" tap is not
  // one (same rule as the History calendar and the export's emptyWorkoutIds).
  const withSets = new Set(sets.map((s) => s.workoutId));
  const trainedWorkouts = workouts.filter((w) => withSets.has(w.id)).length;
  const totalCard = el(`
    <div class="card">
      <div class="insight-title">All time</div>
      <div class="insight-rows">
        <div class="insight-row"><span class="k">Workouts</span><span class="v">${trainedWorkouts}</span></div>
        <div class="insight-row"><span class="k">Sets logged</span><span class="v">${sets.length}</span></div>
      </div>
    </div>`);
  view.append(totalCard);
}

// A minimal line chart for an est-1RM series: no library, no axes, no
// interpolation between sessions. Points are evenly spaced because the x axis
// is "sessions in order", not time — pretending otherwise would imply a rate
// the data does not support. A flat series still draws a flat line rather
// than dividing by zero.
function sparkline(points) {
  const W = 260, H = 44, PAD = 4;
  const vals = points.map((p) => p.e1rm);
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min;
  const x = (i) => PAD + (points.length === 1 ? 0
    : (i * (W - PAD * 2)) / (points.length - 1));
  const y = (v) => span === 0 ? H / 2
    : H - PAD - ((v - min) * (H - PAD * 2)) / span;
  const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.e1rm).toFixed(1)}`).join(' ');
  const dots = points.map((p, i) =>
    `<circle cx="${x(i).toFixed(1)}" cy="${y(p.e1rm).toFixed(1)}" r="2"></circle>`).join('');
  return el(`<svg class="spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"
      role="img" aria-label="estimated 1RM across ${points.length} sessions, ${min} to ${max} lb">
      <path d="${d}" fill="none"></path>${dots}</svg>`);
}

// ---------- History ----------

// History has two shapes: a chronological list and a month grid. Which one you
// last used sticks per device — it is a viewing preference, not app state, so
// it lives in localStorage and never touches the training data.
function historyView() {
  return localStorage.getItem('historyView') === 'list' ? 'list' : 'calendar';
}

function monthKeyOf(dateKey) {
  return dateKey.slice(0, 7);
}

function shiftMonth(monthKey, delta) {
  const [y, m] = monthKey.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function fmtMonth(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  return new Date(y, m - 1, 1)
    .toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// Safety snapshots taken before a migration rewrote anything. Only rendered
// when one exists - most of the time there is nothing to offer and nothing to say.
async function appendBackupRow() {
  const backups = await listBackups();
  if (backups.length === 0) return;
  const b = backups[0];

  const row = el('<div class="backup-row"></div>');
  const label = el('<span class="backup-note"></span>');
  label.textContent =
    'Safety backup from ' + fmtDate(trainingDayKey(b.createdAt)) + ' ' + fmtTime(b.createdAt) +
    ' — ' + plural(b.workouts, 'session') + ', ' + plural(b.sets, 'set');
  const btn = el('<button class="btn small secondary">Restore</button>');
  btn.onclick = async () => {
    const ok = confirm(
      'Restore the saved snapshot? It puts back ' +
      plural(b.workouts, 'session') + ' and ' + plural(b.sets, 'set') +
      ' as they were before the last data migration. Nothing is deleted: ' +
      'matching records are overwritten, and anything logged since is kept.');
    if (!ok) return;
    const res = await restoreBackup(b.id);
    alert(res
      ? 'Restored ' + plural(res.workouts, 'session') + ' and ' + plural(res.sets, 'set') + '.'
      : 'That snapshot is no longer available.');
    render();
  };
  row.append(label, btn);
  view.append(row);
}

// How the data on THIS device is protected right now. Two independent facts,
// both otherwise invisible: whether the browser has agreed to keep the
// database (without durable storage it can be evicted under storage pressure,
// and Safari drops it after about a week away), and when this device last
// produced an export. Neither is a judgement about training — they are the
// state of the only two safety nets that exist before sync.
const EXPORT_STALE_DAYS = 14;

async function appendDataSafety() {
  // Gate on SETS, not workouts. An empty session — started and walked away
  // from — is a workout with nothing in it, and warning that it is unbacked-up
  // is a false alarm on a device that has never logged anything. A warning
  // that cries wolf on day one is a warning nobody reads on day two.
  const sets = await listSets();
  if (sets.length === 0) return;

  const row = el(`<div class="storage-note data-safety"></div>`);
  const lines = [];

  // A working Drive backup does what a recent export does: the history also
  // exists outside this browser. Either one being fresh is enough.
  const ds = drive.status();
  const driveFresh = ds.enabled && !!ds.lastOkAt &&
    Date.now() - ds.lastOkAt < EXPORT_STALE_DAYS * 86400000;
  const last = Number(localStorage.getItem('lastExportAt')) || 0;
  const days = last ? Math.floor((Date.now() - last) / 86400000) : null;
  let stale = false;
  if (!last) {
    lines.push('Never exported from this device.');
    stale = !driveFresh;
  } else {
    const ago = days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
    lines.push(`Last export from this device: ${ago}.`);
    stale = !driveFresh && days >= EXPORT_STALE_DAYS;
  }

  const st = await storageStatus();
  if (st?.persisted === true) {
    lines.push('Storage is marked durable, so the browser will not evict it to reclaim space.');
  } else if (st?.persisted === false) {
    lines.push('Storage is NOT marked durable — the browser may clear it to reclaim space. ' +
      'Installing the app to the home screen usually earns durable storage.');
    stale = true;
  }
  if (st?.usage) {
    lines.push(`Using ${(st.usage / 1048576).toFixed(1)} MB of this browser's quota.`);
  }

  row.textContent = lines.join(' ');
  row.classList.toggle('warn', stale);
  view.append(row);
}

// ---------- Google Drive backup ----------
// The card on History and the alert on Today. All the logic is in
// drive-backup.js; this only shows its state and passes taps through. Every
// button calls straight into drive-backup.js with no await first, because a
// tap only earns the right to open Google's window if the call is immediate.

function sinceLabel(ts) {
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h} h ago`;
  return `on ${fmtDate(trainingDayKey(ts))}`;
}

function appendDriveBackup() {
  const s = drive.status();
  if (!s.available) return;
  drive.preload();

  const card = el(`
    <div class="card drive-backup">
      <div class="insight-title">Google Drive backup</div>
      <div class="drive-lines"></div>
      <div class="drive-actions"></div>
    </div>`);
  const lines = card.querySelector('.drive-lines');
  const actions = card.querySelector('.drive-actions');
  const line = (text, warn = false) => {
    const p = el('<p class="drive-line"></p>');
    p.textContent = text;
    p.classList.toggle('warn', warn);
    lines.append(p);
  };
  const button = (label, onTap, primary = false) => {
    const b = el(`<button class="btn small${primary ? '' : ' secondary'}"></button>`);
    b.textContent = label;
    b.onclick = onTap;
    actions.append(b);
  };

  if (!s.enabled) {
    line("Saves this device's training history to your own Google Drive after you log: " +
      'a complete backup and a simple one-row-per-set sheet, so it survives a lost phone ' +
      'and tools you choose can read it. The app can only see the files it creates.');
    if (s.lastError) line(`Couldn't connect: ${s.lastError.message}.`, true);
    button('Connect Google Drive', () => { drive.connect(); }, true);
    view.append(card);
    return;
  }

  if (s.foreignDevice) {
    line(`The backup file in Drive was last saved from ${s.foreignDevice}. This device won't ` +
      'overwrite it on its own, because each device keeps its own history.', true);
  } else if (s.lastError) {
    line(`Last backup failed ${sinceLabel(s.lastError.at)}: ${s.lastError.message}.`, true);
  }
  line(s.lastOkAt ? `Last saved to Drive ${sinceLabel(s.lastOkAt)}.` : 'Not saved to Drive yet.');
  if (s.pendingSince) {
    if (s.signedIn && !s.foreignDevice) {
      line('Saving your latest changes…');
    } else {
      const old = Date.now() - s.pendingSince > drive.PENDING_ALERT_MS;
      line(`Changes since ${fmtDate(trainingDayKey(s.pendingSince))} ${fmtTime(s.pendingSince)} ` +
        'are waiting. They save the next time you tap Start workout, or tap Back up now.', old);
    }
  }
  if (s.stillWhereCreated) {
    line('The folder "Exercise App" is in My Drive, holding the backup (JSON) and a ' +
      'one-row-per-set copy (CSV). You can move the folder anywhere in Google Drive; ' +
      'the app keeps updating it there.');
  }

  if (s.foreignDevice) {
    button("Save this device's history instead", () => {
      const ok = confirm("Replace the Drive backup with this device's history? The copy in " +
        "Drive from the other device is overwritten. That device's own history is untouched.");
      if (ok) drive.backupFromTap({ force: true });
    }, true);
  } else {
    button('Back up now', () => { drive.backupFromTap(); }, true);
  }
  button('Turn off on this device', () => {
    if (confirm('Stop backing up from this device? The file in Drive stays where it is.')) {
      drive.disconnect();
    }
  });
  view.append(card);
}

// Today only speaks up when something is actually wrong: a failed backup,
// another device's file in the way, or changes waiting for days. A backup
// that quietly stopped must never look like a quiet week.
function appendDriveAlert() {
  if (!drive.needsAttention()) return;
  const a = el('<button class="data-safety warn drive-alert"></button>');
  a.textContent = 'Google Drive backup needs attention. Tap to see why.';
  a.onclick = () => switchTab('history');
  view.append(a);
}

async function renderHistory() {
  headerTitle.textContent = 'History';
  headerDate.textContent = `v${APP_VERSION}`;
  view.innerHTML = '';

  const dataRow = el(`<div class="top-actions"></div>`);

  const exportBtn = el(`<button class="btn secondary">Export (JSON)</button>`);
  exportBtn.onclick = async () => {
    const data = await exportAll();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `exercise-log-${todayKey()}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    // Per device, like historyView: it records what THIS browser has backed
    // up, which is exactly the scope of the risk while there is no sync.
    localStorage.setItem('lastExportAt', String(Date.now()));
    render();
  };
  dataRow.append(exportBtn);

  const fileInput = el(`<input type="file" accept=".json,application/json" hidden>`);
  const importBtn = el(`<button class="btn secondary">Import (JSON)</button>`);
  importBtn.onclick = () => fileInput.click();
  fileInput.onchange = async () => {
    const file = fileInput.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const n = (k) => (Array.isArray(data[k]) ? data[k].length : 0);
      const total = n('exercises') + n('workouts') + n('sets');
      if (total === 0) { alert('No app data found in that file.'); return; }
      const ok = confirm(
        `Import ${n('exercises')} exercises, ${n('workouts')} workouts, ` +
        `${n('sets')} sets?\n\nExisting records with matching IDs are ` +
        `overwritten; nothing is deleted.`);
      if (!ok) return;
      const counts = await importAll(data);
      alert(`Imported ${counts.exercises} exercises, ${counts.workouts} workouts, ${counts.sets} sets.`);
      render();
    } catch {
      alert('Could not read that file as an export JSON.');
    } finally {
      fileInput.value = '';
    }
  };
  dataRow.append(importBtn, fileInput);
  view.append(dataRow);

  // Photos are the one thing the export above does NOT contain, so say so
  // where the export button is rather than leaving it to be discovered after
  // a restore. Also surfaces how much space they occupy: photos share this
  // database with the training history.
  const photoBytes = await imageStorageBytes();
  if (photoBytes > 0) {
    const note = el(`<div class="storage-note"></div>`);
    note.textContent =
      `Form photos: ${(photoBytes / 1048576).toFixed(1)} MB. ` +
      `Not included in the export — re-take them if you ever restore.`;
    view.append(note);
  }

  await appendBackupRow();
  await appendDataSafety();
  appendDriveBackup();

  const workouts = await listWorkouts();
  if (workouts.length === 0) {
    view.append(el(`<div class="empty"><p>No workouts logged yet.</p></div>`));
    return;
  }

  const exercises = await listExercises();
  const byId = Object.fromEntries(exercises.map((e) => [e.id, e]));

  const toggle = el(`<div class="seg" role="group" aria-label="History view"></div>`);
  for (const [key, label] of [['calendar', 'Calendar'], ['list', 'List']]) {
    const on = historyView() === key;
    const b = el(`<button class="seg-btn">${label}</button>`);
    b.classList.toggle('selected', on);
    b.setAttribute('aria-pressed', String(on));
    b.onclick = () => { localStorage.setItem('historyView', key); render(); };
    toggle.append(b);
  }
  view.append(toggle);

  if (historyView() === 'calendar') await appendCalendar(workouts);
  else await appendHistoryList(workouts, byId);
}

// Chronological list, newest first, grouped by training day so two sessions on
// one day read as two sessions under one date.
async function appendHistoryList(workouts, byId) {
  const byDay = [];
  for (const w of workouts) {
    let d = byDay.find((x) => x.date === w.date);
    if (!d) { d = { date: w.date, sessions: [] }; byDay.push(d); }
    d.sessions.push(w);
  }
  for (const d of byDay) d.sessions.sort((a, b) => a.startedAt - b.startedAt);

  for (const day of byDay) {
    view.append(el(`<div class="section-label">${fmtDate(day.date)}</div>`));
    for (const w of day.sessions) {
      await appendHistoryItem(w, byId, day.sessions.length > 1);
    }
  }
}

// Month grid of training days. A day is marked from the session's DERIVED
// training day (workout.date), not its clock date, so a 1:25am session marks
// the night before — the same day it appears under everywhere else.
// A session with zero sets is not training: "Start workout" writes the record
// before any set exists, so a tap-and-walk-away would otherwise paint a filled
// day. Those sessions are skipped here (and in the dots, the aria-label and the
// month summary). They still appear in the List view as "No sets logged",
// which is where they can be opened and deleted.
async function appendCalendar(workouts) {
  const allSets = await listSets();
  const setCount = {};
  for (const s of allSets) setCount[s.workoutId] = (setCount[s.workoutId] ?? 0) + 1;

  const byDate = {};
  for (const w of workouts) {
    if (!setCount[w.id]) continue;
    const d = (byDate[w.date] ??= { sessions: 0, sets: 0 });
    d.sessions++;
    d.sets += setCount[w.id] ?? 0;
  }

  const today = trainingDayKey();
  const months = workouts.map((w) => monthKeyOf(w.date)).sort();
  const firstMonth = months[0];
  const lastMonth = [months[months.length - 1], monthKeyOf(today)].sort()[1];
  // Clamped every render, so navigating away and back never lands out of range.
  if (!state.calMonth) state.calMonth = monthKeyOf(today);
  if (state.calMonth < firstMonth) state.calMonth = firstMonth;
  if (state.calMonth > lastMonth) state.calMonth = lastMonth;
  const month = state.calMonth;

  const cal = el(`
    <div class="cal">
      <div class="cal-head">
        <button class="cal-nav prev" aria-label="Previous month">‹</button>
        <div class="cal-title"></div>
        <button class="cal-nav next" aria-label="Next month">›</button>
      </div>
      <div class="cal-dow" aria-hidden="true"></div>
      <div class="cal-grid"></div>
      <div class="cal-summary"></div>
    </div>`);
  cal.querySelector('.cal-title').textContent = fmtMonth(month);

  const prev = cal.querySelector('.prev');
  const next = cal.querySelector('.next');
  prev.disabled = month <= firstMonth;
  next.disabled = month >= lastMonth;
  prev.onclick = () => { state.calMonth = shiftMonth(month, -1); render(); };
  next.onclick = () => { state.calMonth = shiftMonth(month, 1); render(); };

  const dow = cal.querySelector('.cal-dow');
  for (const d of ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']) {
    dow.append(el(`<span>${d[0]}</span>`));
  }

  const grid = cal.querySelector('.cal-grid');
  const [y, m] = month.split('-').map(Number);
  const lead = new Date(y, m - 1, 1).getDay();      // 0 = Sunday
  const daysInMonth = new Date(y, m, 0).getDate();  // day 0 of next month
  for (let i = 0; i < lead; i++) grid.append(el(`<div class="cal-day blank"></div>`));

  for (let day = 1; day <= daysInMonth; day++) {
    const key = `${month}-${String(day).padStart(2, '0')}`;
    const info = byDate[key];
    const cell = el(info
      ? `<button class="cal-day trained"><span class="num"></span><span class="dots"></span></button>`
      : `<div class="cal-day"><span class="num"></span><span class="dots"></span></div>`);
    cell.querySelector('.num').textContent = day;
    if (key === today) cell.classList.add('today');
    if (key > today) cell.classList.add('future');
    if (info) {
      // Dots only when a day holds more than one session: a single session
      // needs no marker, the filled cell already says it.
      if (info.sessions > 1) {
        const dots = cell.querySelector('.dots');
        for (let i = 0; i < Math.min(info.sessions, 4); i++) {
          dots.append(el(`<span class="dot"></span>`));
        }
      }
      cell.setAttribute('aria-label',
        `${fmtDate(key)} — ${plural(info.sessions, 'session')}, ${plural(info.sets, 'set')}`);
      cell.onclick = () => openDay(key);
    }
    grid.append(cell);
  }

  const inMonth = Object.entries(byDate).filter(([k]) => monthKeyOf(k) === month);
  const summary = cal.querySelector('.cal-summary');
  if (inMonth.length === 0) {
    summary.textContent = 'No sessions this month';
  } else {
    const sessions = inMonth.reduce((n, [, v]) => n + v.sessions, 0);
    const sets = inMonth.reduce((n, [, v]) => n + v.sets, 0);
    const extra = sessions === inMonth.length ? '' : ` · ${plural(sessions, 'session')}`;
    summary.textContent =
      `${plural(inMonth.length, 'training day')}${extra} · ${plural(sets, 'set')}`;
  }

  view.append(cal);
}

// A tapped day with one session opens that session directly — the day screen
// would otherwise be a single card to tap through.
async function openDay(dateKey) {
  const sessions = await workoutsForDay(dateKey);
  if (sessions.length === 0) return;
  if (sessions.length === 1) {
    state.detailWorkout = sessions[0];
    state.detailReturn = 'history';
    state.screen = 'workout-detail';
  } else {
    state.detailDate = dateKey;
    state.screen = 'day-detail';
  }
  render();
}

async function renderDayDetail() {
  const dateKey = state.detailDate;
  headerTitle.textContent = fmtDate(dateKey);
  headerDate.textContent = '';
  view.innerHTML = '';

  const back = el(`<button class="back-link">‹ ${fmtMonth(monthKeyOf(dateKey))}</button>`);
  back.onclick = () => { state.screen = 'history'; render(); };
  view.append(back);

  const sessions = await workoutsForDay(dateKey);
  const exercises = await listExercises();
  const byId = Object.fromEntries(exercises.map((e) => [e.id, e]));

  if (sessions.length === 0) {
    view.append(el(`<div class="empty"><p>No sessions on this day.</p></div>`));
    return;
  }
  view.append(el(`<div class="section-label">${plural(sessions.length, 'session')}</div>`));
  for (const w of sessions) await appendHistoryItem(w, byId, true, 'day-detail');
}

async function appendHistoryItem(w, byId, showTime, returnTo = 'history') {
    const sets = await setsForWorkout(w.id);
    const names = [...new Set(sets.map((s) => byId[s.exerciseId]?.name).filter(Boolean))];
    const item = el(`
      <div class="card history-item">
        <div class="date"></div>
        <div class="summary"></div>
      </div>`);
    // The clock time is what makes a 1:25am session obviously last night's,
    // so it is always shown when a day holds more than one session.
    item.querySelector('.date').textContent =
      showTime ? sessionTime(w) : `${fmtDate(w.date)} · ${sessionTime(w)}`;
    item.querySelector('.summary').textContent =
      sets.length === 0 ? 'No sets logged'
        : `${sets.length} set${sets.length === 1 ? '' : 's'} — ${names.join(', ')}`;
    item.onclick = () => {
      state.detailWorkout = w;
      state.detailReturn = returnTo;
      state.screen = 'workout-detail';
      render();
    };
    view.append(item);
}

async function renderWorkoutDetail() {
  const w = state.detailWorkout;
  headerTitle.textContent = `${fmtDate(w.date)} · ${sessionTime(w)}`;
  headerDate.textContent = '';
  view.innerHTML = '';

  // Back goes where you came from: the day screen when the day held more than
  // one session, the Today screen when opened from Earlier today, else History.
  const to = ['day-detail', 'today', 'history'].includes(state.detailReturn)
    ? state.detailReturn : 'history';
  const label = { 'day-detail': fmtDate(w.date), today: 'Today', history: 'History' }[to];
  const back = el(`<button class="back-link">‹ ${label}</button>`);
  back.onclick = () => { state.screen = to; render(); };
  view.append(back);

  const sets = await setsForWorkout(w.id);
  const exercises = await listExercises();
  const byId = Object.fromEntries(exercises.map((e) => [e.id, e]));

  if (w.date !== trainingDayKey() && sets.length > 0) {
    const repeatBtn = el(`<button class="btn" style="margin:10px 0">Repeat this workout today</button>`);
    repeatBtn.onclick = async () => {
      drive.onWorkoutTap();   // first, while the tap still counts
      const ids = [...new Set(sets.map((s) => s.exerciseId))].filter((id) => byId[id]);
      // Plan into the live session if one is running, otherwise open a new one.
      let target = await getActiveWorkout();
      if (!target) {
        target = await startWorkout(trainingDayKey(), ids);
      } else {
        target.plannedExerciseIds =
          [...new Set([...(target.plannedExerciseIds ?? []), ...ids])];
        await updateWorkout(target);
      }
      switchTab('today');
    };
    view.append(repeatBtn);
  }

  const grouped = [];
  for (const s of sets) {
    let g = grouped.find((x) => x.exerciseId === s.exerciseId);
    if (!g) { g = { exerciseId: s.exerciseId, sets: [] }; grouped.push(g); }
    g.sets.push(s);
  }

  if (grouped.length === 0) {
    view.append(el(`<div class="empty"><p>No sets in this workout.</p></div>`));
  }

  for (const g of grouped) {
    const card = el(`
      <div class="card workout-ex">
        <div class="name"></div>
        <div class="set-list"></div>
      </div>`);
    card.querySelector('.name').textContent = byId[g.exerciseId]?.name ?? '(deleted exercise)';
    const list = card.querySelector('.set-list');
    g.sets.forEach((s, i) => {
      const item = el(`
        <div class="set-item">
          <button class="desc editable" aria-label="edit set"></button>
          <span class="edit-hint">✎</span>
        </div>`);
      item.querySelector('.desc').textContent = `Set ${i + 1} — ${setDesc(s)}`;
      item.querySelector('.desc').onclick = () => openEditSet(s, 'workout-detail');
      list.append(item);
    });
    view.append(card);
  }

  // Until now a session could only be added, never removed, so a mis-started
  // or wrongly-imported one stayed in the weekly set counts and the est-1RM
  // trend forever. Deliberately at the BOTTOM of the screen, behind a confirm
  // that names exactly what goes, and it is the only bulk delete in the app.
  const del = el(`<button class="btn danger" style="margin-top:18px">Delete this session</button>`);
  del.onclick = async () => {
    const what = sets.length === 0
      ? 'this empty session'
      : `this session and all ${plural(sets.length, 'set')} in it`;
    if (!confirm(`Delete ${what}?\n\nThis cannot be undone and is not covered by ` +
                 `the safety snapshot. Export first if you are unsure.`)) return;
    await deleteWorkout(w.id);
    state.detailWorkout = null;
    // Back to wherever this screen was opened from; each of those re-reads the
    // database, so a now-empty day or a deleted live session resolves itself.
    state.screen = to;
    render();
  };
  view.append(del);
}

// ---------- Shell ----------

// ---------- Phone back button ----------
// Android's back button (and back gesture) walks the browser's history. A
// one-page app has no history of its own, so back used to close the app from
// any screen. Now: whenever a screen other than Today's home is showing, one
// extra "guard" entry sits on top of the history. Back pops it, and the app
// takes one step back exactly as its own on-screen back control would (it
// presses that control), then puts the guard back if it is still not home.
// On Today's home screen there is no guard, so back closes the app — what
// Android users expect from an app's home screen.
function isHomeScreen() {
  return state.tab === 'today' && state.screen === 'today' && !document.querySelector('.photo-viewer');
}

function stepBack() {
  const viewerClose = document.querySelector('.photo-viewer [data-back]');
  if (viewerClose) { viewerClose.click(); return; }
  const link = view.querySelector('.back-link');
  if (link) { link.click(); return; }
  if (state.tab !== 'today') { switchTab('today'); return; }
  state.screen = 'today';
  render();
}

let backGuarded = false;
let droppingGuard = false;
function syncBackGuard() {
  if (!isHomeScreen() && !backGuarded) {
    history.pushState({ exerciseApp: 'guard' }, '');
    backGuarded = true;
  } else if (isHomeScreen() && backGuarded && !droppingGuard) {
    // Reached home by an on-screen control: drop the now-unneeded guard so the
    // next back press closes the app instead of doing nothing.
    droppingGuard = true;
    history.back();
  }
}

window.addEventListener('popstate', () => {
  backGuarded = false;
  if (droppingGuard) { droppingGuard = false; syncBackGuard(); return; }
  stepBack();
  syncBackGuard();
});

function render() {
  const done = renderScreen();
  syncBackGuard();
  return done;
}

function renderScreen() {
  clearInterval(restTicker);
  if (state.screen === 'edit-set') return renderEditSet();
  if (state.tab === 'today') {
    if (state.screen === 'picker') return renderPicker();
    if (state.screen === 'log') return renderLog();
    if (state.screen === 'create') return renderCreate();
    // An earlier session opened from Today stays in the Today tab; without
    // this the screen was reset below and the card did nothing at all.
    if (state.screen === 'workout-detail') return renderWorkoutDetail();
    state.screen = 'today';
    return renderToday();
  }
  if (state.tab === 'insights') {
    state.screen = 'insights';
    return renderInsights();
  }
  if (state.screen === 'workout-detail') return renderWorkoutDetail();
  if (state.screen === 'day-detail') return renderDayDetail();
  state.screen = 'history';
  return renderHistory();
}

function switchTab(name) {
  state.tab = name;
  state.screen = name === 'today' ? 'today' : name;
  document.querySelectorAll('.tab').forEach((t) =>
    t.classList.toggle('active', t.dataset.tab === name));
  render();
}

document.querySelectorAll('.tab').forEach((tab) => {
  tab.onclick = () => switchTab(tab.dataset.tab);
});

// Ask for durable storage before the first paint's data work, not after: the
// prompt (where a browser shows one) should land on a screen that is already
// about this app's data, and the request is cheap. Never blocks startup — a
// refusal only means the JSON export is the sole safety net, which is what the
// History tab now says out loud.
drive.initDriveBackup();
// History shows the backup's state, so it re-renders when that changes (a
// save finishing, Google's window closing). Today re-renders only when its
// alert should appear or go away, so a background save never moves the page.
let driveAlertShown = drive.needsAttention();
drive.onStatusChange(() => {
  const alert = drive.needsAttention();
  if (state.tab === 'history' && state.screen === 'history') render();
  else if (state.tab === 'today' && state.screen === 'today' && alert !== driveAlertShown) render();
  driveAlertShown = alert;
});

initDb().then(async () => {
  render();
  await requestPersistence();
});
