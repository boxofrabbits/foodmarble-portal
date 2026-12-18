import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FoodMarbleApi } from './lib/foodmarbleApi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Home Assistant add-on detection uses the FIXED path the supervisor always provides.
const ADDON_OPTIONS_FILE = '/data/options.json';
const IS_ADDON = fs.existsSync(ADDON_OPTIONS_FILE);
const DATA_DIR = process.env.DATA_DIR || (IS_ADDON ? '/data' : path.join(__dirname, 'data'));

function loadOptions() {
  try {
    const file = IS_ADDON ? ADDON_OPTIONS_FILE : path.join(DATA_DIR, 'options.json');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

const options = loadOptions();
const stateFile = path.join(DATA_DIR, 'state.json');
function loadState() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; }
}
function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

const FOODS = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'foods.json'), 'utf8'));
const SYMPTOMS = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'symptoms.json'), 'utf8'));
const FOOD_BY_ID = new Map(FOODS.map((f) => [f.id, f]));

// Decoded from real FOODMAP-screen readbacks in the app, cross-checked against several foods:
// every bifNN FODMAP field is grams PER 100g of the food (not per its default serving, which
// is what broke the very first "points" check). fructose=bif10, lactose=bif11, sorbitol=bif12,
// mannitol=bif13 (inferred by position/plausibility, not independently confirmed), inulin=bif14,
// fos=bif15, gos=bif16. See API_NOTES.md for the confirmed examples.
const FODMAP_KEYS = ['fructose', 'lactose', 'sorbitol', 'mannitol', 'inulin', 'fos', 'gos'];
const FODMAP_LABELS = { fructose: 'Fructose', lactose: 'Lactose', sorbitol: 'Sorbitol', mannitol: 'Mannitol', inulin: 'Inulin', fos: 'FOS', gos: 'GOS' };
const GRAMS_PER_OZ = 28.3495231;

// Converts a logged amount+unitsId to grams for a known food, or null if unsupported --
// 3 (millilitres) and 8 (fluid ounces) need a food-specific density this project doesn't have.
function toGrams(food, amount, unitsId) {
  const u = unitsId || 2;
  if (u === 2) return amount;
  if (u === 7) return amount * GRAMS_PER_OZ;
  if (u === 9 && food.bif07 && food.bif09) return (amount * food.bif07) / food.bif09;
  return null;
}

// items: [{fid, amount, unitsId}]. Custom (non-fid) items and any item in an unsupported unit
// are skipped (counted in skippedItems) rather than silently treated as zero.
function computeFodmapTotals(items) {
  const totals = Object.fromEntries(FODMAP_KEYS.map((k) => [k, 0]));
  let skippedItems = 0;
  let countedItems = 0;
  for (const item of items) {
    const food = item.fid !== undefined ? FOOD_BY_ID.get(item.fid) : null;
    const grams = food ? toGrams(food, item.amount, item.unitsId) : null;
    if (grams == null) { skippedItems++; continue; }
    countedItems++;
    for (const k of FODMAP_KEYS) totals[k] += ((food[k] || 0) * grams) / 100;
  }
  for (const k of FODMAP_KEYS) totals[k] = Math.round(totals[k] * 100) / 100;
  return { totals, countedItems, skippedItems };
}
const SYMPTOM_NAME_BY_ID = new Map(SYMPTOMS.map((s) => [s.id, s.name]));

// Tracks ids (the same "type:timestamp" ids /api/history uses) this add-on itself has
// written, purely so history can tag source: 'portal' vs 'app' -- FoodMarble's own data
// stays the single source of truth for everything else; this file holds no entry content.
const portalIdsFile = path.join(DATA_DIR, 'portal_entries.json');
function loadPortalIds() {
  try { return new Set(JSON.parse(fs.readFileSync(portalIdsFile, 'utf8'))); } catch { return new Set(); }
}
const portalIds = loadPortalIds();
function markPortal(id) {
  portalIds.add(id);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(portalIdsFile, JSON.stringify([...portalIds]));
}
function unmarkPortal(id) {
  portalIds.delete(id);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(portalIdsFile, JSON.stringify([...portalIds]));
}

// One-time migration: entries this add-on logged before v0.4.0 (the real-history rebuild) were
// tracked in a local JSON store (lib/db.js, since removed) instead of portalIds, so they show
// up as source:"app" even though the Portal wrote them. If that legacy file is still on disk,
// backfill the ids it can account for (food/symptom only -- the old schema never stored a
// usable row-id for sleep/stress). Idempotent: safe to run on every boot.
(function migrateLegacyDb() {
  const legacyFile = path.join(DATA_DIR, 'db.json');
  let legacy;
  try { legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8')); } catch { return; }
  const entries = Array.isArray(legacy) ? legacy : Array.isArray(legacy?.entries) ? legacy.entries : null;
  if (!entries) return;
  let added = 0;
  for (const e of entries) {
    let id = null;
    if (e.type === 'food' && e.apiRef?.loggedOn) id = `food:${e.apiRef.loggedOn}`;
    else if (e.type === 'symptom' && e.apiRef?.createdOn) id = `symptom:${e.apiRef.createdOn}`;
    if (id && !portalIds.has(id)) { markPortal(id); added++; }
  }
  if (added) console.log(`[foodmarble-portal] backfilled ${added} pre-v0.4.0 entry id(s) from legacy db.json`);
})();

// Client-supplied idempotency key, e.g. for safely retrying a timed-out call without
// double-logging. Keyed on the caller's own externalId, never FoodMarble's row id.
const externalIdsFile = path.join(DATA_DIR, 'external_ids.json');
function loadExternalIds() {
  try { return JSON.parse(fs.readFileSync(externalIdsFile, 'utf8')); } catch { return {}; }
}
const externalIds = loadExternalIds();
function saveExternalId(key, record) {
  externalIds[key] = record;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(externalIdsFile, JSON.stringify(externalIds, null, 2));
}

// FoodMarble's insert_*.php responses carry real inserted/skipped/failed counts -- surface
// them instead of a bare {ok:true}, so a silent skip (e.g. a reused timestamp) is visible.
function summarizeResult(result) {
  if (!result) return {};
  const { inserted, failed, skipped, message } = result;
  return { inserted, failed, skipped, message };
}

// Europe/London time, computed deterministically (no Intl/ICU dependency -- Alpine's nodejs
// package can ship without full timezone data, so this doesn't rely on it). UK/EU law fixes
// BST as: starts last Sunday in March 01:00 UTC, ends last Sunday in October 01:00 UTC.
function lastSundayUtc(year, monthIndex0) {
  const d = new Date(Date.UTC(year, monthIndex0 + 1, 1) - 86400000); // last day of target month
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d;
}
function isBstAt(utcMs) {
  const year = new Date(utcMs).getUTCFullYear();
  const start = lastSundayUtc(year, 2); start.setUTCHours(1, 0, 0, 0);
  const end = lastSundayUtc(year, 9); end.setUTCHours(1, 0, 0, 0);
  return utcMs >= start.getTime() && utcMs < end.getTime();
}

// ISO 8601 in Europe/London time, e.g. "2026-12-17T08:30:00+00:00" (GMT) or
// "2026-07-15T13:30:00+01:00" (BST) -- always this, regardless of the container's own TZ.
function toLocalIso(ms) {
  const bst = isBstAt(ms);
  const d = new Date(ms + (bst ? 3600000 : 0));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${bst ? '+01:00' : '+00:00'}`;
}

// Converts a London wall-clock date/time to the correct UTC instant, BST-aware.
function londonWallClockToUtcMs(y, mo, d, h, mi, s) {
  const guessUtc = Date.UTC(y, mo - 1, d, h, mi, s || 0);
  return isBstAt(guessUtc) ? guessUtc - 3600000 : guessUtc;
}

// Accepts either an epoch-ms string or anything Date can parse (e.g. an ISO string).
function parseFilterTime(v) {
  if (/^\d+$/.test(v)) return Number(v);
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : null;
}

let api = null;
let accountUserId = options.account_user_id || loadState().accountUserId || null;

async function ensureApi() {
  if (!options.user_email || !options.user_password) {
    throw Object.assign(new Error('Not configured — set your FoodMarble email and password in this add-on\'s Configuration tab.'), { status: 400 });
  }
  if (!api) api = new FoodMarbleApi({ email: options.user_email, password: options.user_password });
  if (!accountUserId) {
    const resp = await api.login();
    if (resp && resp.user_id) {
      accountUserId = resp.user_id;
      saveState({ accountUserId });
    } else {
      throw Object.assign(new Error('Could not determine your account ID automatically. Set "account_user_id" in this add-on\'s Configuration tab (find it by asking FoodMarble support, or from prior capture notes).'), { status: 400 });
    }
  }
  return api;
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/status', async (req, res) => {
  res.json({
    configured: Boolean(options.user_email && options.user_password),
    email: options.user_email || null,
    accountUserId,
  });
});

app.get('/api/foods', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const results = q
    ? FOODS.filter((f) => f.name.toLowerCase().includes(q)).slice(0, 50)
    : FOODS.slice(0, 50);
  res.json(results);
});

app.get('/api/symptoms', (req, res) => {
  res.json(SYMPTOMS);
});

// Hides (default) or re-shows a symptom label -- a soft hide, not a delete: the label and any
// past entries logged against it are untouched, it just stops being offered as an option. Body:
// {hidden?: boolean (default true)}. Looks the label up live first since the real update call
// needs its exact current name/commonSymptom flag, not just its id.
// Manual correction for the source tag: entries written before this add-on existed (e.g. via
// its earlier Home Assistant-dashboard prototype, which kept no id-tracking file at all) can't
// be recovered programmatically -- this lets a caller who knows better fix one by hand.
app.post('/api/history/:id/mark-source', (req, res) => {
  const { source } = req.body;
  if (source === 'portal') markPortal(req.params.id);
  else if (source === 'app') unmarkPortal(req.params.id);
  else return res.status(400).json({ error: 'source must be "portal" or "app".' });
  res.json({ ok: true, id: req.params.id, source });
});

app.post('/api/symptoms/:labelId/hide', async (req, res) => {
  try {
    const labelId = Number(req.params.labelId);
    const hidden = req.body.hidden === undefined ? true : Boolean(req.body.hidden);
    const a = await ensureApi();
    const all = await a.getSymptoms();
    const found = all.find((s) => s.symptom_created_on === labelId);
    if (!found) return res.status(404).json({ error: 'No symptom label with that id.' });
    const result = await a.updateSymptomLabel({
      uid: accountUserId, symptomCreatedOn: labelId, label: found.label, hidden,
      commonSymptom: found.common_symptom,
    });
    res.json({ ok: true, hidden, updated: result['total updates'], message: result.message });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// FoodMarble's medication catalog is global (always uid:0, hidden:true in practice) and
// fetched live — no bundled copy, since there are 150 entries and no indication they're static.
app.get('/api/medications', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const a = await ensureApi();
    const { medications } = await a.getAllMedData();
    const results = (q
      ? medications.filter((m) => m.trade_name.toLowerCase().includes(q))
      : medications
    ).slice(0, 50);
    res.json(results);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Dedicated breath-test endpoint: full fields (f_score, is_practice, duration, etc.), not
// just the H2/CH4 summary string /api/history shows.
app.get('/api/tests', async (req, res) => {
  try {
    const from = req.query.from ? parseFilterTime(req.query.from) : null;
    const to = req.query.to ? parseFilterTime(req.query.to) : null;
    const a = await ensureApi();
    const { tests } = await a.getAllTestData();
    let out = (tests || []).map((t) => ({
      id: `test:${t.test_created_on}`,
      occurredAt: t.test_created_on,
      occurredAtIso: toLocalIso(t.test_created_on),
      f_score: t.f_score,
      f_score_h2: t.f_score_h2 != null ? Number(t.f_score_h2) : null,
      f_score_ch4: t.f_score_ch4 != null ? Number(t.f_score_ch4) : null,
      h2_ppm: t.h2_ppm,
      ch4_ppm: t.ch4_ppm,
      duration: t.duration,
      is_practice: t.is_practice === 't' || t.is_practice === true,
      challengeCreatedOn: t.challenge_created_on,
      title: t.title || null,
      description: t.description || null,
    }));
    out.sort((a2, b2) => b2.occurredAt - a2.occurredAt);
    if (from != null) out = out.filter((t) => t.occurredAt >= from);
    if (to != null) out = out.filter((t) => t.occurredAt <= to);
    res.json(out);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Shared by /api/history and /api/day — fetches every real data source and normalizes into
// one flat, chronologically-sortable list. Not a local shadow copy: a fresh live fetch each
// call. See API_NOTES.md "v4" for how read-back was discovered and confirmed.
async function buildHistoryEntries(a) {
  const [mealData, testData, symptomEntries, sleepScores, stressScores, notes, liveSymptoms, periodLogs, medData] = await Promise.all([
    a.getAllMealData(), a.getAllTestData(), a.getSymptomEntries(),
    a.getSleepScores(), a.getStressScores(), a.getNotes(),
    a.getSymptoms().catch(() => null), // best-effort: falls back to the bundled list below
    a.getPeriodLogs(), a.getAllMedData(),
  ]);

  // Prefer live symptom definitions (includes any custom ones the account has created);
  // fall back to the bundled static list only if that call failed.
  const symptomNameById = liveSymptoms
    ? new Map(liveSymptoms.map((s) => [s.symptom_created_on, s.label]))
    : SYMPTOM_NAME_BY_ID;

  const mealByCreatedOn = new Map((mealData.meals || []).map((m) => [m.meal_created_on, m]));

  // meal_contents is a flat, account-wide list — group it by meal_created_on so each meal's
  // own ingredients can be found (same key meal.meal_created_on uses).
  const contentsByMeal = new Map();
  for (const c of mealData.meal_contents || []) {
    if (!contentsByMeal.has(c.meal_created_on)) contentsByMeal.set(c.meal_created_on, []);
    contentsByMeal.get(c.meal_created_on).push(c);
  }

  const entries = [];

  for (const log of mealData.meal_logs || []) {
    // meal_logs rows have no meal_created_on field at all — the real link is
    // log.created_on === meal.meal_created_on (both set to the same ts on insert).
    const meal = mealByCreatedOn.get(log.created_on);
    const contents = (meal && contentsByMeal.get(meal.meal_created_on)) || [];
    const builtInItems = contents
      .filter((c) => c.type === 'BUILT_IN_FOOD' && c.fid)
      .map((c) => ({ fid: c.fid, amount: c.amount, unitsId: c.units_id }));
    const { totals: fodmap, skippedItems } = computeFodmapTotals(builtInItems);

    // FoodMarble's own points/personalised_points aren't shown here: they're never computed
    // server-side (see the comment near insertMealLog) and this add-on always sends 0, so
    // displaying them would just show "0 points" for every meal logged through here. The
    // decoded FODMAP breakdown is the only real per-meal signal available.
    let detail = null;
    if (builtInItems.length > 0) {
      const nonZero = FODMAP_KEYS.filter((k) => fodmap[k] > 0);
      detail = nonZero.length
        ? nonZero.map((k) => `${FODMAP_LABELS[k]} ${fodmap[k].toFixed(2)}g`).join(' · ')
        : 'FODMAP: none detected';
      if (skippedItems > 0) detail += ` (${skippedItems} item(s) not counted)`;
    }

    entries.push({
      id: `food:${log.logged_on}`,
      type: 'food',
      label: meal ? meal.label : '(meal definition not found)',
      detail,
      fodmap,
      occurredAt: log.consumed_on,
      deletable: true,
    });
  }

  for (const t of testData.tests || []) {
    entries.push({
      id: `test:${t.test_created_on}`,
      type: 'test',
      label: 'Breath test',
      detail: `H2: ${t.h2_ppm != null ? Number(t.h2_ppm).toFixed(1) : '?'} ppm · CH4: ${t.ch4_ppm != null ? Number(t.ch4_ppm).toFixed(1) : '?'} ppm`,
      occurredAt: t.test_created_on,
      deletable: true,
      challengeCreatedOn: t.challenge_created_on,
      title: t.title || null,
      description: t.description || null,
    });
  }

  for (const s of symptomEntries || []) {
    entries.push({
      id: `symptom:${s.created_on}`,
      type: 'symptom',
      label: symptomNameById.get(s.symptom_label_created_on) || 'Unknown symptom',
      symptomLabelId: s.symptom_label_created_on,
      detail: `severity ${s.symptom_score}`,
      occurredAt: s.pertains_to,
      deletable: true,
    });
  }

  for (const s of sleepScores || []) {
    entries.push({
      id: `sleep:${s.created_on}`, type: 'sleep', label: 'Sleep score',
      detail: String(s.sleep_score), occurredAt: s.pertains_to, deletable: false,
    });
  }

  for (const s of stressScores || []) {
    entries.push({
      id: `stress:${s.created_on}`, type: 'stress', label: 'Stress score',
      detail: String(s.stress_score), occurredAt: s.pertains_to, deletable: false,
    });
  }

  for (const n of notes || []) {
    entries.push({
      id: `note:${n.created_on}`, type: 'note', label: n.text,
      detail: null, occurredAt: n.pertains_to, deletable: false,
    });
  }

  for (const p of periodLogs || []) {
    entries.push({
      id: `period:${p.created_on}`, type: 'period', label: 'Period',
      detail: `${p.duration} day(s)`, occurredAt: p.pertains_to, deletable: false,
    });
  }

  const medByCreatedOn = new Map((medData.medications || []).map((m) => [m.med_created_on, m]));
  for (const e of medData.medication_entries || []) {
    const med = medByCreatedOn.get(e.med_created_on);
    entries.push({
      id: `med:${e.med_logged_on}`,
      type: 'med',
      label: med ? med.trade_name : '(medication not found)',
      detail: `dose ${e.dose}`,
      occurredAt: e.med_consumed_on,
      deletable: false,
    });
  }

  entries.sort((a2, b2) => b2.occurredAt - a2.occurredAt);
  return entries.map((e) => ({
    ...e,
    occurredAtIso: toLocalIso(e.occurredAt),
    source: portalIds.has(e.id) ? 'portal' : 'app',
  }));
}

// TEMPORARY diagnostic route -- investigating the nutrition agent's bug report that
// meal_contents isn't being found for two specific real meals. Read-only. Remove once resolved.
app.get('/api/_debug/meal/:createdOn', async (req, res) => {
  try {
    const target = Number(req.params.createdOn);
    const a = await ensureApi();
    const mealData = await a.getAllMealData();
    const meal = (mealData.meals || []).find((m) => m.meal_created_on === target);
    const log = (mealData.meal_logs || []).find((l) => l.created_on === target);
    const contents = (mealData.meal_contents || []).filter((c) => c.meal_created_on === target);
    const customFoods = (mealData.custom_foods || []).filter((cf) =>
      contents.some((c) => c.custom_food_created_on === cf.custom_food_created_on && cf.custom_food_created_on));
    res.json({ target, meal, log, contents, customFoods, totalMealContentsOnAccount: (mealData.meal_contents || []).length });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get('/api/history', async (req, res) => {
  try {
    const days = req.query.days ? Number(req.query.days) : undefined;
    const from = req.query.from ? parseFilterTime(req.query.from) : (days ? Date.now() - days * 86400000 : null);
    const to = req.query.to ? parseFilterTime(req.query.to) : null;
    const typeFilter = req.query.type ? new Set(String(req.query.type).split(',').map((s) => s.trim())) : null;
    const a = await ensureApi();
    let out = await buildHistoryEntries(a);
    if (from != null) out = out.filter((e) => e.occurredAt >= from);
    if (to != null) out = out.filter((e) => e.occurredAt <= to);
    if (typeFilter) out = out.filter((e) => typeFilter.has(e.type));
    res.json(out);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// One day's full diary, Europe/London calendar day (BST-aware), ascending time order --
// replaces separately calling /api/history + /api/tests and lining them up yourself.
app.get('/api/day', async (req, res) => {
  try {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(req.query.date || ''));
    if (!m) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
    const [, y, mo, d] = m.map(Number);
    const dayStart = londonWallClockToUtcMs(y, mo, d, 0, 0, 0);
    const nextDay = new Date(dayStart); nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const dayEnd = londonWallClockToUtcMs(
      nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate(), 0, 0, 0,
    );
    const a = await ensureApi();
    const entries = await buildHistoryEntries(a);
    const out = entries
      .filter((e) => e.occurredAt >= dayStart && e.occurredAt < dayEnd)
      .sort((e1, e2) => e1.occurredAt - e2.occurredAt);
    res.json({ date: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`, entries: out });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// req.body.when, omitted entirely for "now". Two accepted forms:
//  - A bare "YYYY-MM-DDTHH:mm[:ss]" (what a browser datetime-local input sends, no offset) is
//    interpreted as Europe/London wall-clock time, BST-aware (e.g. correct across the March/
//    October clock change).
//  - Anything carrying an explicit offset or "Z" (e.g. "2026-12-17T08:30+00:00") is trusted
//    as-is and parsed normally -- the caller's offset wins, no Europe/London assumption applied.
function parseWhen(req) {
  const raw = req.body.when;
  if (!raw) return undefined;
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(raw)) {
    const ms = new Date(raw).getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s] = m;
  return londonWallClockToUtcMs(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s || 0));
}

// Wraps every log endpoint with optional externalId-based idempotency: if the caller sends
// the same externalId again (e.g. retrying a timed-out call), the original result is replayed
// instead of logging a second time. `fn` must return the plain response object (no res.json).
async function handleLogged(req, res, fn) {
  try {
    const externalId = req.body.externalId;
    if (externalId && externalIds[externalId]) {
      return res.json({ ...externalIds[externalId].response, deduped: true });
    }
    const response = await fn();
    if (externalId) saveExternalId(externalId, { response, ts: Date.now() });
    res.json({ ...response, deduped: false });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
}

app.get('/api/external/:externalId', (req, res) => {
  const rec = externalIds[req.params.externalId];
  if (!rec) return res.status(404).json({ error: 'No call recorded under that externalId.' });
  res.json(rec);
});

// points/personalisedPoints: optional. FoodMarble does not compute these -- whatever is sent
// (or 0, if omitted) is stored permanently, verbatim.
// unitsId: 2=grams (default), 3=millilitres, 7=ounces, 8=fluid ounces, 9=servings -- confirmed
// by logging a known test item under each option in the real app and reading back the result.
app.post('/api/log/food', (req, res) => handleLogged(req, res, async () => {
  const { fid, name, amount, points, personalisedPoints, unitsId } = req.body;
  const occurredAt = parseWhen(req);
  const a = await ensureApi();
  const { ts, result } = await a.insertFoodLog({
    uid: accountUserId, fid: Number(fid), amount: Number(amount), label: name, occurredAt,
    points: points !== undefined ? Number(points) : undefined,
    personalisedPoints: personalisedPoints !== undefined ? Number(personalisedPoints) : undefined,
    unitsId: unitsId !== undefined ? Number(unitsId) : undefined,
  });
  const id = `food:${ts}`;
  markPortal(id);
  const { totals: fodmap } = computeFodmapTotals([{ fid: Number(fid), amount: Number(amount), unitsId: unitsId !== undefined ? Number(unitsId) : undefined }]);
  return { ok: true, id, fodmap, ...summarizeResult(result) };
}));

// Multi-item meal: {name, when?, items: [...]}. Each item is either {fid, amount} (a real
// food-database item, from GET /api/foods) or {customName, amount} (a custom ingredient not in
// the database) -- both can be mixed in the same meal. Confirmed real: FoodMarble defines a
// custom ingredient as its own row first, then references it like a real item.
app.post('/api/log/meal', (req, res) => handleLogged(req, res, async () => {
  const { name, items } = req.body;
  if (!name || !name.trim()) throw Object.assign(new Error('Enter a meal name.'), { status: 400 });
  if (!Array.isArray(items) || !items.length) throw Object.assign(new Error('items must be a non-empty array.'), { status: 400 });
  const normalized = items.map((it) => {
    if (!Number.isFinite(Number(it.amount))) {
      throw Object.assign(new Error('Each item needs a numeric amount.'), { status: 400 });
    }
    const unitsId = it.unitsId !== undefined ? Number(it.unitsId) : undefined;
    if (it.fid !== undefined) return { fid: Number(it.fid), amount: Number(it.amount), unitsId };
    if (it.customName && it.customName.trim()) return { customName: it.customName.trim(), amount: Number(it.amount), unitsId };
    throw Object.assign(new Error('Each item needs either fid (a real food) or customName (a custom ingredient).'), { status: 400 });
  });
  const { points, personalisedPoints } = req.body;
  const occurredAt = parseWhen(req);
  const a = await ensureApi();
  const { ts, result } = await a.insertMealLog({
    uid: accountUserId, label: name.trim(), occurredAt, items: normalized,
    points: points !== undefined ? Number(points) : undefined,
    personalisedPoints: personalisedPoints !== undefined ? Number(personalisedPoints) : undefined,
  });
  const id = `food:${ts}`;
  markPortal(id);
  const { totals: fodmap, skippedItems } = computeFodmapTotals(normalized);
  return {
    ok: true, id, fodmap,
    ...(skippedItems ? { fodmapNote: `${skippedItems} item(s) excluded from fodmap totals (custom ingredient, or logged in millilitres/fluid ounces, which this add-on can't convert to grams).` } : {}),
    ...summarizeResult(result),
  };
}));

// Fallback when the food picker doesn't have the real thing: a label-only entry,
// same as /api/log/food but with no fid/amount/nutrition data.
app.post('/api/log/custom-food', (req, res) => handleLogged(req, res, async () => {
  const { name } = req.body;
  if (!name || !name.trim()) throw Object.assign(new Error('Enter a food name.'), { status: 400 });
  const occurredAt = parseWhen(req);
  const a = await ensureApi();
  const { ts, result } = await a.insertCustomFoodLog({ uid: accountUserId, label: name.trim(), occurredAt });
  const id = `food:${ts}`;
  markPortal(id);
  return { ok: true, id, ...summarizeResult(result) };
}));

app.post('/api/log/symptom', (req, res) => handleLogged(req, res, async () => {
  const { labelId, score } = req.body;
  const occurredAt = parseWhen(req);
  const a = await ensureApi();
  const { ts, result } = await a.insertSymptomEntry({ uid: accountUserId, labelId: Number(labelId), score: Number(score), occurredAt });
  const id = `symptom:${ts}`;
  markPortal(id);
  return { ok: true, id, ...summarizeResult(result) };
}));

app.post('/api/log/sleep', (req, res) => handleLogged(req, res, async () => {
  const { score } = req.body;
  const occurredAt = parseWhen(req);
  const a = await ensureApi();
  const { ts, result } = await a.insertSleepScore({ score: Number(score), pertainsTo: occurredAt });
  const id = `sleep:${ts}`;
  markPortal(id);
  return { ok: true, id, ...summarizeResult(result) };
}));

app.post('/api/log/stress', (req, res) => handleLogged(req, res, async () => {
  const { score } = req.body;
  const occurredAt = parseWhen(req);
  const a = await ensureApi();
  const { ts, result } = await a.insertStressScore({ score: Number(score), pertainsTo: occurredAt });
  const id = `stress:${ts}`;
  markPortal(id);
  return { ok: true, id, ...summarizeResult(result) };
}));

app.post('/api/log/period', (req, res) => handleLogged(req, res, async () => {
  const { duration } = req.body;
  const occurredAt = parseWhen(req);
  const a = await ensureApi();
  const { ts, result } = await a.insertPeriodLog({ uid: accountUserId, duration: Number(duration), pertainsTo: occurredAt });
  const id = `period:${ts}`;
  markPortal(id);
  return { ok: true, id, ...summarizeResult(result) };
}));

app.post('/api/log/med', (req, res) => handleLogged(req, res, async () => {
  const { medCreatedOn, dose, unitsId } = req.body;
  const occurredAt = parseWhen(req);
  const a = await ensureApi();
  const { ts, result } = await a.insertMedEntry({
    uid: accountUserId, medCreatedOn: Number(medCreatedOn), dose: Number(dose),
    unitsId: Number(unitsId), occurredAt,
  });
  const id = `med:${ts}`;
  markPortal(id);
  return { ok: true, id, ...summarizeResult(result) };
}));

// Stool/bowel-movement logging: confirmed NOT a separate system -- it's a regular symptom
// entry against FoodMarble's built-in "Stool Form" label, with symptom_score as the Bristol
// type (1-7). Confirmed live from a real capture of the account owner logging one. Separate
// descriptive tags (Painful, Mucus, Burning, ...) exist in the app (get_stool_tag_labels.php /
// update_stool_tag_labels.php), but no insert call attaching a tag to a specific entry was ever
// captured -- only the app toggling which tags are enabled/visible. Not implemented here.
const STOOL_FORM_LABEL_ID = 946684800005;
app.post('/api/log/stool', (req, res) => handleLogged(req, res, async () => {
  const bt = Number(req.body.bristolType);
  if (!Number.isFinite(bt) || bt < 1 || bt > 7) {
    throw Object.assign(new Error('bristolType must be a number 1-7 (the Bristol stool scale).'), { status: 400 });
  }
  const occurredAt = parseWhen(req);
  const a = await ensureApi();
  const { ts, result } = await a.insertSymptomEntry({ uid: accountUserId, labelId: STOOL_FORM_LABEL_ID, score: bt, occurredAt });
  const id = `symptom:${ts}`;
  markPortal(id);
  return { ok: true, id, ...summarizeResult(result) };
}));

// No confirmed delete shape for notes yet — this is insert-only.
app.post('/api/log/note', (req, res) => handleLogged(req, res, async () => {
  const { text } = req.body;
  if (!text || !text.trim()) throw Object.assign(new Error('Enter note text.'), { status: 400 });
  const occurredAt = parseWhen(req);
  const a = await ensureApi();
  const { ts, result } = await a.insertNote({ uid: accountUserId, text: text.trim(), when: occurredAt });
  const id = `note:${ts}`;
  markPortal(id);
  return { ok: true, id, ...summarizeResult(result) };
}));

// :id is "type:timestamp", e.g. "food:1797520307387" — see GET /api/history, which is what
// generates these ids from the real, live account data (no local store to look them up in).
app.delete('/api/history/:id', async (req, res) => {
  try {
    const [type, tsStr] = req.params.id.split(':');
    const ts = Number(tsStr);
    if (!type || !Number.isFinite(ts)) return res.status(400).json({ error: 'Bad entry id.' });
    const a = await ensureApi();
    if (type === 'food') {
      await a.deleteMealLog({ uid: accountUserId, loggedOn: ts });
    } else if (type === 'symptom') {
      await a.deleteSymptomEntry({ createdOn: ts });
    } else if (type === 'test') {
      await a.deleteTest({ uid: accountUserId, testCreatedOn: ts });
    } else {
      return res.status(400).json({ error: `Deleting a ${type} entry isn't supported — that endpoint's shape hasn't been confirmed yet.` });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Edit, for symptoms only: FoodMarble has no real update for these, so this deletes the old
// entry and inserts a new one in its place, using the collision-safe id generator. This is NOT
// atomic against FoodMarble -- if the insert fails after the delete succeeds, the old entry is
// gone and the response says so explicitly; it is not silently lost.
app.put('/api/history/:id', async (req, res) => {
  try {
    const [type, tsStr] = req.params.id.split(':');
    const oldTs = Number(tsStr);
    if (!Number.isFinite(oldTs)) return res.status(400).json({ error: 'Bad entry id.' });
    const a = await ensureApi();

    // Period logs have a real in-place update endpoint (confirmed) -- no delete+reinsert needed.
    if (type === 'period') {
      const { duration } = req.body;
      const occurredAt = parseWhen(req);
      const result = await a.updatePeriodLog({
        uid: accountUserId, createdOnKey: oldTs, duration: Number(duration), pertainsTo: occurredAt,
      });
      return res.json({ ok: true, id: req.params.id, updated: result['total updates'], message: result.message });
    }

    if (type !== 'symptom') {
      return res.status(400).json({ error: 'Only symptom and period entries can be edited; other types are unsupported.' });
    }
    const { labelId, score } = req.body;
    const occurredAt = parseWhen(req);
    await a.deleteSymptomEntry({ createdOn: oldTs });
    try {
      const { ts, result } = await a.insertSymptomEntry({ uid: accountUserId, labelId: Number(labelId), score: Number(score), occurredAt });
      const id = `symptom:${ts}`;
      markPortal(id);
      res.json({ ok: true, id, replacedId: req.params.id, ...summarizeResult(result) });
    } catch (insertErr) {
      res.status(502).json({
        error: `The old entry (${req.params.id}) was deleted, but the replacement insert failed: ${insertErr.message}. It needs to be re-logged manually.`,
      });
    }
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

const PORT = Number(process.env.PORT || 8099);
app.listen(PORT, () => {
  console.log(`[foodmarble-portal] listening on :${PORT} (addon=${IS_ADDON}, data=${DATA_DIR})`);
});
