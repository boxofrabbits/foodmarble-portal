import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FoodMarbleApi } from './lib/foodmarbleApi.js';
import { Db } from './lib/db.js';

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
const db = new Db(path.join(DATA_DIR, 'db.json'));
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

app.get('/api/history', (req, res) => {
  const days = req.query.days ? Number(req.query.days) : undefined;
  res.json(db.listEntries({ days }));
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
    const entry = db.addEntry({
      type: 'food',
      label: name,
      detail: `${amount} serving(s)`,
      apiRef: { loggedOn: ts, uid: accountUserId },
      occurredAt: ts,
    });
    res.json(entry);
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
    const entry = db.addEntry({
      type: 'food',
      label: name.trim(),
      detail: 'custom entry, no nutrition data',
      apiRef: { loggedOn: ts, uid: accountUserId },
      occurredAt: ts,
    });
    res.json(entry);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/symptom', async (req, res) => {
  try {
    const { labelId, labelName, score } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    const { ts } = await a.insertSymptomEntry({ uid: accountUserId, labelId: Number(labelId), score: Number(score), occurredAt });
    const entry = db.addEntry({
      type: 'symptom',
      label: labelName,
      detail: `severity ${score}`,
      apiRef: { createdOn: ts },
      occurredAt: ts,
    });
    res.json(entry);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/sleep', async (req, res) => {
  try {
    const { score } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    await a.insertSleepScore({ score: Number(score), pertainsTo: occurredAt });
    const entry = db.addEntry({ type: 'sleep', label: 'Sleep score', detail: String(score), apiRef: null, occurredAt });
    res.json(entry);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/log/stress', async (req, res) => {
  try {
    const { score } = req.body;
    const occurredAt = parseWhen(req);
    const a = await ensureApi();
    await a.insertStressScore({ score: Number(score), pertainsTo: occurredAt });
    const entry = db.addEntry({ type: 'stress', label: 'Stress score', detail: String(score), apiRef: null, occurredAt });
    res.json(entry);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/history/:id', async (req, res) => {
  try {
    const entry = db.getEntry(req.params.id);
    if (!entry) return res.status(404).json({ error: 'Not found' });
    if (!entry.apiRef) {
      return res.status(400).json({ error: `Deleting a ${entry.type} entry isn't supported yet — that endpoint's shape hasn't been confirmed.` });
    }
    const a = await ensureApi();
    if (entry.type === 'food') {
      await a.deleteMealLog({ uid: entry.apiRef.uid, loggedOn: entry.apiRef.loggedOn });
    } else if (entry.type === 'symptom') {
      await a.deleteSymptomEntry({ createdOn: entry.apiRef.createdOn });
    } else {
      return res.status(400).json({ error: `Deleting a ${entry.type} entry isn't supported.` });
    }
    db.removeEntry(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

const PORT = Number(process.env.PORT || 8099);
app.listen(PORT, () => {
  console.log(`[foodmarble-portal] listening on :${PORT} (addon=${IS_ADDON}, data=${DATA_DIR})`);
});
