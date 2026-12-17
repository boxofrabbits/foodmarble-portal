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

// FoodMarble's insert_*.php responses carry real inserted/skipped/failed counts -- surface
// them instead of a bare {ok:true}, so a silent skip (e.g. a reused timestamp) is visible.
function summarizeResult(result) {
  if (!result) return {};
  const { inserted, failed, skipped, message } = result;
  return { inserted, failed, skipped, message };
}

// ISO 8601 with the server's own local offset (not UTC) -- e.g. "2026-12-17T08:30:00+00:00".
function toLocalIso(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const offH = pad(Math.floor(Math.abs(offsetMin) / 60));
  const offM = pad(Math.abs(offsetMin) % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${offH}:${offM}`;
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
    }));
    out.sort((a2, b2) => b2.occurredAt - a2.occurredAt);
    if (from != null) out = out.filter((t) => t.occurredAt >= from);
    if (to != null) out = out.filter((t) => t.occurredAt <= to);
    res.json(out);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Real account history, pulled live from FoodMarble on every request — confirmed real reads,
// not a local shadow copy. See API_NOTES.md "v4" for how this was discovered and confirmed.
app.get('/api/history', async (req, res) => {
  try {
    const days = req.query.days ? Number(req.query.days) : undefined;
    const from = req.query.from ? parseFilterTime(req.query.from) : (days ? Date.now() - days * 86400000 : null);
    const to = req.query.to ? parseFilterTime(req.query.to) : null;
    const typeFilter = req.query.type ? new Set(String(req.query.type).split(',').map((s) => s.trim())) : null;
    const a = await ensureApi();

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
    const entries = [];

    for (const log of mealData.meal_logs || []) {
      // meal_logs rows have no meal_created_on field at all — the real link is
      // log.created_on === meal.meal_created_on (both set to the same ts on insert).
      const meal = mealByCreatedOn.get(log.created_on);
      entries.push({
        id: `food:${log.logged_on}`,
        type: 'food',
        label: meal ? meal.label : '(meal definition not found)',
        detail: meal && meal.points ? `${meal.points} points` : null,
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
        deletable: false,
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

    entries.sort((a, b) => b.occurredAt - a.occurredAt);
    let out = entries.map((e) => ({
      ...e,
      occurredAtIso: toLocalIso(e.occurredAt),
      source: portalIds.has(e.id) ? 'portal' : 'app',
    }));
    if (from != null) out = out.filter((e) => e.occurredAt >= from);
    if (to != null) out = out.filter((e) => e.occurredAt <= to);
    if (typeFilter) out = out.filter((e) => typeFilter.has(e.type));
    res.json(out);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// req.body.when: a datetime-local string ("2026-12-17T08:30") from the browser, in the
// user's own local time zone, or omitted entirely for "now". Returns ms epoch or undefined.
function parseWhen(req) {
  if (!req.body.when) return undefined;
  const ms = new Date(req.body.when).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

app.post('/api/log/food', async (req, res) => {
  try {
    const { fid, name, amount } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts, result } = await a.insertFoodLog({ uid: accountUserId, fid: Number(fid), amount: Number(amount), label: name, occurredAt });
    const id = `food:${ts}`;
    markPortal(id);
    res.json({ ok: true, id, ...summarizeResult(result) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Fallback when the food picker doesn't have the real thing: a label-only entry,
// same as /api/log/food but with no fid/amount/nutrition data.
app.post('/api/log/custom-food', async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Enter a food name.' });
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts, result } = await a.insertCustomFoodLog({ uid: accountUserId, label: name.trim(), occurredAt });
    const id = `food:${ts}`;
    markPortal(id);
    res.json({ ok: true, id, ...summarizeResult(result) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/symptom', async (req, res) => {
  try {
    const { labelId, score } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts, result } = await a.insertSymptomEntry({ uid: accountUserId, labelId: Number(labelId), score: Number(score), occurredAt });
    const id = `symptom:${ts}`;
    markPortal(id);
    res.json({ ok: true, id, ...summarizeResult(result) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/sleep', async (req, res) => {
  try {
    const { score } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts, result } = await a.insertSleepScore({ score: Number(score), pertainsTo: occurredAt });
    const id = `sleep:${ts}`;
    markPortal(id);
    res.json({ ok: true, id, ...summarizeResult(result) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/stress', async (req, res) => {
  try {
    const { score } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts, result } = await a.insertStressScore({ score: Number(score), pertainsTo: occurredAt });
    const id = `stress:${ts}`;
    markPortal(id);
    res.json({ ok: true, id, ...summarizeResult(result) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/period', async (req, res) => {
  try {
    const { duration } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts, result } = await a.insertPeriodLog({ uid: accountUserId, duration: Number(duration), pertainsTo: occurredAt });
    const id = `period:${ts}`;
    markPortal(id);
    res.json({ ok: true, id, ...summarizeResult(result) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/med', async (req, res) => {
  try {
    const { medCreatedOn, dose, unitsId } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts, result } = await a.insertMedEntry({
      uid: accountUserId, medCreatedOn: Number(medCreatedOn), dose: Number(dose),
      unitsId: Number(unitsId), occurredAt,
    });
    const id = `med:${ts}`;
    markPortal(id);
    res.json({ ok: true, id, ...summarizeResult(result) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// No confirmed delete shape for notes yet — this is insert-only.
app.post('/api/log/note', async (req, res) => {
  try {
    const { text } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: 'Enter note text.' });
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts, result } = await a.insertNote({ uid: accountUserId, text: text.trim(), when: occurredAt });
    const id = `note:${ts}`;
    markPortal(id);
    res.json({ ok: true, id, ...summarizeResult(result) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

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
    } else {
      return res.status(400).json({ error: `Deleting a ${type} entry isn't supported — that endpoint's shape hasn't been confirmed yet.` });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

const PORT = Number(process.env.PORT || 8099);
app.listen(PORT, () => {
  console.log(`[foodmarble-portal] listening on :${PORT} (addon=${IS_ADDON}, data=${DATA_DIR})`);
});
