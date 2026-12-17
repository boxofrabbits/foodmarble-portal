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

// Real account history, pulled live from FoodMarble on every request — confirmed real reads,
// not a local shadow copy. See API_NOTES.md "v4" for how this was discovered and confirmed.
app.get('/api/history', async (req, res) => {
  try {
    const days = req.query.days ? Number(req.query.days) : undefined;
    const cutoff = days ? Date.now() - days * 86400000 : null;
    const a = await ensureApi();

    const [mealData, testData, symptomEntries, sleepScores, stressScores, notes, liveSymptoms] = await Promise.all([
      a.getAllMealData(), a.getAllTestData(), a.getSymptomEntries(),
      a.getSleepScores(), a.getStressScores(), a.getNotes(),
      a.getSymptoms().catch(() => null), // best-effort: falls back to the bundled list below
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

    entries.sort((a, b) => b.occurredAt - a.occurredAt);
    res.json(cutoff ? entries.filter((e) => e.occurredAt >= cutoff) : entries);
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
    const { ts } = await a.insertFoodLog({ uid: accountUserId, fid: Number(fid), amount: Number(amount), label: name, occurredAt });
    res.json({ ok: true, id: `food:${ts}` });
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
    const { ts } = await a.insertCustomFoodLog({ uid: accountUserId, label: name.trim(), occurredAt });
    res.json({ ok: true, id: `food:${ts}` });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/symptom', async (req, res) => {
  try {
    const { labelId, score } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts } = await a.insertSymptomEntry({ uid: accountUserId, labelId: Number(labelId), score: Number(score), occurredAt });
    res.json({ ok: true, id: `symptom:${ts}` });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/sleep', async (req, res) => {
  try {
    const { score } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts } = await a.insertSleepScore({ score: Number(score), pertainsTo: occurredAt });
    res.json({ ok: true, id: `sleep:${ts}` });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/stress', async (req, res) => {
  try {
    const { score } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts } = await a.insertStressScore({ score: Number(score), pertainsTo: occurredAt });
    res.json({ ok: true, id: `stress:${ts}` });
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
