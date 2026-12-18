const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

let selectedSymptom = null; // { id, name }
let symptoms = [];

// ---------- meal builder (multi-ingredient food logging) ----------
const UNIT_OPTIONS = [
  { id: 2, label: 'g' },
  { id: 7, label: 'oz' },
  { id: 3, label: 'ml' },
  { id: 8, label: 'fl oz' },
  { id: 9, label: 'serving(s)' },
];
const FODMAP_KEYS = ['fructose', 'lactose', 'sorbitol', 'mannitol', 'inulin', 'fos', 'gos'];
const FODMAP_LABELS = { fructose: 'Fructose', lactose: 'Lactose', sorbitol: 'Sorbitol', mannitol: 'Mannitol', inulin: 'Inulin', fos: 'FOS', gos: 'GOS' };
const GRAMS_PER_OZ = 28.3495231;

let nextRowId = 1;
function newMealRow() {
  return { id: nextRowId++, mode: 'search', selectedFood: null, customName: '', amount: 1, unitsId: 2 };
}
let mealRows = [newMealRow()];
let mealNameTouched = false;
const mealSearchTimers = new Map();

function toGramsClient(food, amount, unitsId) {
  if (unitsId === 2) return amount;
  if (unitsId === 7) return amount * GRAMS_PER_OZ;
  if (unitsId === 9 && food.bif07 && food.bif09) return (amount * food.bif07) / food.bif09;
  return null;
}

function suggestedMealName() {
  return mealRows
    .map((r) => (r.mode === 'custom' ? r.customName.trim() : r.selectedFood ? r.selectedFood.name : ''))
    .filter(Boolean)
    .join(', ');
}
function updateMealNameSuggestion() {
  if (mealNameTouched) return;
  $('#meal-name').value = suggestedMealName();
}

function updateMealSubmitState() {
  const name = $('#meal-name').value.trim();
  const rowsValid = mealRows.length > 0 && mealRows.every((r) => {
    if (!Number.isFinite(r.amount) || r.amount <= 0) return false;
    return r.mode === 'custom' ? Boolean(r.customName.trim()) : Boolean(r.selectedFood);
  });
  $('#food-submit').disabled = !(name && rowsValid);
}

function renderFodmapPreview() {
  const box = $('#meal-fodmap-preview');
  const totals = Object.fromEntries(FODMAP_KEYS.map((k) => [k, 0]));
  let counted = 0, skipped = 0;
  for (const row of mealRows) {
    if (row.mode === 'custom') { if (row.customName.trim()) skipped++; continue; }
    if (!row.selectedFood) continue;
    if (!Number.isFinite(row.amount) || row.amount <= 0) continue;
    const grams = toGramsClient(row.selectedFood, row.amount, row.unitsId);
    if (grams == null) { skipped++; continue; }
    counted++;
    for (const k of FODMAP_KEYS) totals[k] += ((row.selectedFood[k] || 0) * grams) / 100;
  }
  if (!counted) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="fodmap-preview-title">Estimated FODMAP load</div>
    <div class="fodmap-preview-grid">
      ${FODMAP_KEYS.map((k) => `<div class="fodmap-preview-item"><span class="label">${FODMAP_LABELS[k]}</span><span>${totals[k].toFixed(2)}g</span></div>`).join('')}
    </div>
    ${skipped ? `<div class="fodmap-preview-note">${skipped} ingredient(s) not included (custom, or logged in ml/fl oz — can't convert to grams).</div>` : ''}
  `;
}

function renderMealRow(row) {
  const unitOptions = UNIT_OPTIONS.map((u) => `<option value="${u.id}" ${row.unitsId === u.id ? 'selected' : ''}>${u.label}</option>`).join('');
  let mainHtml;
  if (row.mode === 'custom') {
    mainHtml = `<input type="text" class="meal-custom-name" placeholder="e.g. Mum's gravy" value="${escapeAttr(row.customName)}" data-row-id="${row.id}" autocomplete="off">`;
  } else if (row.selectedFood) {
    mainHtml = `<div class="selected-chip"><span>${escapeHtml(row.selectedFood.name)}</span><button class="chip-x meal-clear-food" data-row-id="${row.id}" aria-label="Clear">×</button></div>`;
  } else {
    mainHtml = `<input type="text" class="meal-food-search" placeholder="Search foods…" autocomplete="off" data-row-id="${row.id}">
      <div class="results hidden meal-food-results" data-row-id="${row.id}"></div>`;
  }
  return `
    <div class="meal-row" data-row-id="${row.id}">
      <div class="meal-row-main">
        ${mainHtml}
        <button class="link-btn meal-mode-toggle" data-row-id="${row.id}" type="button">${row.mode === 'custom' ? 'Search the food database instead' : "Can't find it? Enter manually"}</button>
      </div>
      <div class="meal-row-amount">
        <input type="number" class="meal-amount" min="0" step="0.1" value="${row.amount}" data-row-id="${row.id}">
        <select class="meal-units" data-row-id="${row.id}">${unitOptions}</select>
        <button class="meal-row-remove" data-row-id="${row.id}" aria-label="Remove ingredient" ${mealRows.length <= 1 ? 'disabled' : ''}>🗑</button>
      </div>
    </div>
  `;
}

function renderMealRows() {
  $('#meal-ingredients').innerHTML = mealRows.map(renderMealRow).join('');
  updateMealSubmitState();
  renderFodmapPreview();
}

async function runMealFoodSearch(rowId, q) {
  const box = document.querySelector(`.meal-food-results[data-row-id="${rowId}"]`);
  if (!box) return;
  if (!q.trim()) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const items = await api(`api/foods?q=${encodeURIComponent(q)}`);
  if (!items.length) {
    box.innerHTML = '<div class="no-results">No foods match that search</div>';
  } else {
    box.innerHTML = items.map((f) => {
      const data = { fructose: f.fructose, lactose: f.lactose, sorbitol: f.sorbitol, mannitol: f.mannitol, inulin: f.inulin, fos: f.fos, gos: f.gos, bif07: f.bif07, bif09: f.bif09 };
      return `<div class="result-item" data-id="${f.id}" data-name="${escapeAttr(f.name)}" data-fodmap="${escapeAttr(JSON.stringify(data))}">${escapeHtml(f.name)}</div>`;
    }).join('');
  }
  box.classList.remove('hidden');
}

$('#meal-ingredients').addEventListener('input', (e) => {
  const rowId = Number(e.target.dataset.rowId);
  if (!rowId) return;
  if (e.target.classList.contains('meal-food-search')) {
    clearTimeout(mealSearchTimers.get(rowId));
    const q = e.target.value;
    mealSearchTimers.set(rowId, setTimeout(() => runMealFoodSearch(rowId, q), 150));
  } else if (e.target.classList.contains('meal-custom-name')) {
    const row = mealRows.find((r) => r.id === rowId);
    if (row) row.customName = e.target.value;
    updateMealSubmitState();
    updateMealNameSuggestion();
  } else if (e.target.classList.contains('meal-amount')) {
    const row = mealRows.find((r) => r.id === rowId);
    if (row) row.amount = Number(e.target.value);
    updateMealSubmitState();
    renderFodmapPreview();
  }
});

$('#meal-ingredients').addEventListener('change', (e) => {
  const rowId = Number(e.target.dataset.rowId);
  if (!rowId || !e.target.classList.contains('meal-units')) return;
  const row = mealRows.find((r) => r.id === rowId);
  if (row) row.unitsId = Number(e.target.value);
  renderFodmapPreview();
});

$('#meal-ingredients').addEventListener('click', (e) => {
  const resultItem = e.target.closest('.result-item');
  if (resultItem) {
    const rowId = Number(resultItem.closest('.meal-food-results').dataset.rowId);
    const row = mealRows.find((r) => r.id === rowId);
    if (row) row.selectedFood = { id: Number(resultItem.dataset.id), name: resultItem.dataset.name, ...JSON.parse(resultItem.dataset.fodmap) };
    renderMealRows();
    updateMealNameSuggestion();
    return;
  }
  const clearBtn = e.target.closest('.meal-clear-food');
  if (clearBtn) {
    const row = mealRows.find((r) => r.id === Number(clearBtn.dataset.rowId));
    if (row) row.selectedFood = null;
    renderMealRows();
    updateMealNameSuggestion();
    return;
  }
  const toggleBtn = e.target.closest('.meal-mode-toggle');
  if (toggleBtn) {
    const row = mealRows.find((r) => r.id === Number(toggleBtn.dataset.rowId));
    if (row) { row.mode = row.mode === 'custom' ? 'search' : 'custom'; row.selectedFood = null; row.customName = ''; }
    renderMealRows();
    updateMealNameSuggestion();
    return;
  }
  const removeBtn = e.target.closest('.meal-row-remove');
  if (removeBtn && !removeBtn.disabled) {
    mealRows = mealRows.filter((r) => r.id !== Number(removeBtn.dataset.rowId));
    renderMealRows();
    updateMealNameSuggestion();
  }
});

$('#meal-add-ingredient').addEventListener('click', () => {
  mealRows.push(newMealRow());
  renderMealRows();
});

$('#meal-name').addEventListener('input', () => {
  mealNameTouched = true;
  updateMealSubmitState();
});

$('#food-submit').addEventListener('click', async () => {
  const btn = $('#food-submit');
  btn.disabled = true;
  try {
    const name = $('#meal-name').value.trim();
    const when = $('#food-when').value;
    const items = mealRows.map((r) => (r.mode === 'custom'
      ? { customName: r.customName.trim(), amount: r.amount, unitsId: r.unitsId }
      : { fid: r.selectedFood.id, amount: r.amount, unitsId: r.unitsId }));
    await api('api/log/meal', { method: 'POST', body: JSON.stringify({ name, items, when }) });
    toast(`Logged ${name}`);
    mealRows = [newMealRow()];
    mealNameTouched = false;
    $('#meal-name').value = '';
    renderMealRows();
  } catch (err) {
    toast(err.message, true);
  } finally {
    updateMealSubmitState();
  }
});

// datetime-local wants "YYYY-MM-DDTHH:mm" in LOCAL time (no timezone suffix).
function nowForInput() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}
for (const id of ['food-when', 'symptom-when', 'sleep-when', 'stress-when', 'med-when', 'period-when', 'note-when']) {
  $(`#${id}`).value = nowForInput();
}

// ---------- tabs ----------
$$('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.tab-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    $$('.tab-panel').forEach((p) => p.classList.add('hidden'));
    $(`#tab-${btn.dataset.tab}`).classList.remove('hidden');
    if (btn.dataset.tab === 'history') { $('#day-date-input').value = selectedDate; renderDayStrip(); loadDay(selectedDate); }
    if (btn.dataset.tab === 'dashboard') loadDashboard();
  });
});

$('#dashboard-view-history').addEventListener('click', () => {
  $('.tab-btn[data-tab="history"]').click();
});

// ---------- toast ----------
let toastTimer = null;
function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

async function api(path, opts) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// ---------- setup banner ----------
async function checkStatus() {
  try {
    const status = await api('api/status');
    $('#setup-banner').classList.toggle('hidden', status.configured);
  } catch {
    $('#setup-banner').classList.remove('hidden');
  }
}

// ---------- symptoms ----------
async function loadSymptoms() {
  symptoms = await api('api/symptoms');
  $('#symptom-chips').innerHTML = symptoms.map((s) =>
    `<button type="button" class="symptom-chip" data-id="${s.id}" data-name="${escapeAttr(s.name)}">${escapeHtml(s.name)}</button>`
  ).join('');
}

$('#symptom-chips').addEventListener('click', (e) => {
  const chip = e.target.closest('.symptom-chip');
  if (!chip) return;
  $$('.symptom-chip').forEach((c) => c.classList.remove('selected'));
  chip.classList.add('selected');
  selectedSymptom = { id: Number(chip.dataset.id), name: chip.dataset.name };
  $('#symptom-submit').disabled = false;
});

$('#symptom-score').addEventListener('input', (e) => {
  $('#symptom-score-val').textContent = Number(e.target.value).toFixed(1);
});

$('#symptom-submit').addEventListener('click', async () => {
  if (!selectedSymptom) return;
  const btn = $('#symptom-submit');
  btn.disabled = true;
  try {
    const score = Number($('#symptom-score').value);
    const when = $('#symptom-when').value;
    await api('api/log/symptom', {
      method: 'POST',
      body: JSON.stringify({ labelId: selectedSymptom.id, labelName: selectedSymptom.name, score, when }),
    });
    toast(`Logged ${selectedSymptom.name}`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = !selectedSymptom;
  }
});

// ---------- sleep / stress ----------
$('#sleep-score').addEventListener('input', (e) => {
  $('#sleep-score-val').textContent = Number(e.target.value).toFixed(1);
});
$('#stress-score').addEventListener('input', (e) => {
  $('#stress-score-val').textContent = Number(e.target.value).toFixed(1);
});

$('#sleep-submit').addEventListener('click', async () => {
  try {
    const when = $('#sleep-when').value;
    await api('api/log/sleep', { method: 'POST', body: JSON.stringify({ score: Number($('#sleep-score').value), when }) });
    toast('Sleep score logged');
  } catch (err) { toast(err.message, true); }
});

$('#stress-submit').addEventListener('click', async () => {
  try {
    const when = $('#stress-when').value;
    await api('api/log/stress', { method: 'POST', body: JSON.stringify({ score: Number($('#stress-score').value), when }) });
    toast('Stress score logged');
  } catch (err) { toast(err.message, true); }
});

// ---------- medications ----------
let selectedMed = null; // { id, name, unitsId }
let medSearchTimer = null;

$('#med-search').addEventListener('input', (e) => {
  const q = e.target.value;
  clearTimeout(medSearchTimer);
  medSearchTimer = setTimeout(() => runMedSearch(q), 150);
});

async function runMedSearch(q) {
  const box = $('#med-results');
  if (!q.trim()) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const items = await api(`api/medications?q=${encodeURIComponent(q)}`);
  if (!items.length) {
    box.innerHTML = '<div class="no-results">No medications match that search</div>';
  } else {
    box.innerHTML = items.map((m) =>
      `<div class="result-item" data-id="${m.med_created_on}" data-name="${escapeAttr(m.trade_name)}" data-dose="${m.default_dose}" data-units="${m.units_id}">${escapeHtml(m.trade_name)}</div>`
    ).join('');
  }
  box.classList.remove('hidden');
}

$('#med-results').addEventListener('click', (e) => {
  const item = e.target.closest('.result-item');
  if (!item || !item.dataset.id) return;
  selectedMed = { id: Number(item.dataset.id), name: item.dataset.name, unitsId: Number(item.dataset.units) };
  $('#med-selected-name').textContent = selectedMed.name;
  $('#med-selected').classList.remove('hidden');
  $('#med-dose').value = item.dataset.dose;
  $('#med-search').value = '';
  $('#med-results').classList.add('hidden');
  $('#med-submit').disabled = false;
});

$('#med-clear').addEventListener('click', () => {
  selectedMed = null;
  $('#med-selected').classList.add('hidden');
  $('#med-submit').disabled = true;
});

$('#med-submit').addEventListener('click', async () => {
  if (!selectedMed) return;
  const btn = $('#med-submit');
  btn.disabled = true;
  try {
    const dose = Number($('#med-dose').value);
    const when = $('#med-when').value;
    await api('api/log/med', {
      method: 'POST',
      body: JSON.stringify({ medCreatedOn: selectedMed.id, dose, unitsId: selectedMed.unitsId, when }),
    });
    toast(`Logged ${selectedMed.name}`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = !selectedMed;
  }
});

// ---------- period ----------
$('#period-submit').addEventListener('click', async () => {
  try {
    const duration = Number($('#period-duration').value);
    const when = $('#period-when').value;
    await api('api/log/period', { method: 'POST', body: JSON.stringify({ duration, when }) });
    toast('Period logged');
  } catch (err) { toast(err.message, true); }
});

// ---------- note ----------
$('#note-text').addEventListener('input', (e) => {
  $('#note-submit').disabled = !e.target.value.trim();
});

$('#note-submit').addEventListener('click', async () => {
  const text = $('#note-text').value.trim();
  if (!text) return;
  const btn = $('#note-submit');
  btn.disabled = true;
  try {
    const when = $('#note-when').value;
    await api('api/log/note', { method: 'POST', body: JSON.stringify({ text, when }) });
    toast('Note logged');
    $('#note-text').value = '';
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = !$('#note-text').value.trim();
  }
});

// ---------- history: day tabs (calendar strip) ----------

function toDateStr(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function addDays(d, n) {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

const STRIP_SIZE = 10;
let selectedDate = toDateStr(new Date());
let stripEnd = new Date(); // rightmost (latest) date currently shown in the strip
$('#day-date-input').max = selectedDate;
$('#day-date-input').value = selectedDate;

function renderDayStrip() {
  const todayStr = toDateStr(new Date());
  const days = [];
  for (let i = STRIP_SIZE - 1; i >= 0; i--) days.push(addDays(stripEnd, -i));
  $('#day-strip').innerHTML = days.map((d) => {
    const ds = toDateStr(d);
    const classes = ['day-chip'];
    if (ds === todayStr) classes.push('today');
    if (ds === selectedDate) classes.push('selected');
    return `<div class="${classes.join(' ')}" data-date="${ds}"><span class="dow">${d.toLocaleDateString(undefined, { weekday: 'short' })}</span><span class="dom">${d.getDate()}</span></div>`;
  }).join('');
}

$('#day-strip').addEventListener('click', (e) => {
  const chip = e.target.closest('.day-chip');
  if (!chip) return;
  selectedDate = chip.dataset.date;
  $('#day-date-input').value = selectedDate;
  renderDayStrip();
  loadDay(selectedDate);
});

$('#day-prev').addEventListener('click', () => {
  stripEnd = addDays(stripEnd, -STRIP_SIZE);
  renderDayStrip();
});

$('#day-next').addEventListener('click', () => {
  const today = new Date();
  const proposed = addDays(stripEnd, STRIP_SIZE);
  stripEnd = proposed > today ? today : proposed;
  renderDayStrip();
});

// Jumping straight to any date (instead of paging the strip chip-by-chip) is what makes this
// scale once there's months of data — the strip alone would get tedious to navigate back through.
$('#day-date-input').addEventListener('change', (e) => {
  if (!e.target.value) return;
  const jumpDate = new Date(`${e.target.value}T00:00:00`);
  const today = new Date();
  selectedDate = e.target.value;
  stripEnd = jumpDate > today ? today : jumpDate;
  renderDayStrip();
  loadDay(selectedDate);
});

$('#day-today-btn').addEventListener('click', () => {
  selectedDate = toDateStr(new Date());
  stripEnd = new Date();
  $('#day-date-input').value = selectedDate;
  renderDayStrip();
  loadDay(selectedDate);
});

async function loadDay(dateStr) {
  const data = await api(`api/day?date=${dateStr}`);
  const entries = data.entries || [];
  const list = $('#history-list');
  $('#history-empty').classList.toggle('hidden', entries.length > 0);
  const d = new Date(`${dateStr}T00:00:00`);
  const todayStr = toDateStr(new Date());
  const yestStr = toDateStr(addDays(new Date(), -1));
  $('#day-heading').textContent = dateStr === todayStr ? 'Today'
    : dateStr === yestStr ? 'Yesterday'
    : d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

  // A meal eaten shortly before midnight can still tint this morning's early entries --
  // pull in just the trailing meals from before this day started (not shown, only used to
  // compute _effect below) so the gradient doesn't wrongly reset at the day boundary.
  let trailingMeals = [];
  if (data.dayStart != null) {
    try {
      trailingMeals = await api(`api/history?type=food&from=${data.dayStart - MEAL_EFFECT_HOURS * 3600000}&to=${data.dayStart}`);
    } catch { /* best-effort -- the gradient just won't cross midnight if this fails */ }
  }
  applyMealEffect([...trailingMeals, ...entries]);

  // /api/day returns oldest-first (that order matters to API consumers like the nutrition
  // agent) -- this view shows newest-first, so just reverse the display, not the API.
  list.innerHTML = [...entries].reverse().map((e) => renderEntry(e, { effect: e._effect })).join('');
}

// ---------- dashboard (home tab) ----------
async function loadDashboard() {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const [recent, tests, sleepStress] = await Promise.all([
    api(`api/history?from=${since}`),
    api('api/tests').catch(() => []),
    api('api/history?days=14&type=sleep,stress').catch(() => []),
  ]);

  // --- FODMAP hero ---
  const foodEntries = recent.filter((e) => e.type === 'food');
  const totals = Object.fromEntries(FODMAP_KEYS.map((k) => [k, 0]));
  let countedMeals = 0;
  for (const e of foodEntries) {
    if (!e.fodmap) continue;
    const any = FODMAP_KEYS.some((k) => e.fodmap[k] > 0);
    if (any) countedMeals++;
    for (const k of FODMAP_KEYS) totals[k] += e.fodmap[k] || 0;
  }
  for (const k of FODMAP_KEYS) totals[k] = Math.round(totals[k] * 100) / 100;

  const fodmapBox = $('#dashboard-fodmap');
  const nonZero = FODMAP_KEYS.filter((k) => totals[k] > 0);
  fodmapBox.innerHTML = FODMAP_KEYS.map((k) =>
    `<div class="fodmap-preview-item"><span class="label">${FODMAP_LABELS[k]}</span><span>${totals[k].toFixed(2)}g</span></div>`
  ).join('');

  const noteEl = $('#dashboard-fodmap-note');
  if (foodEntries.length === 0) {
    noteEl.textContent = 'No meals logged in the last 24 hours.';
    noteEl.classList.remove('hidden');
  } else if (countedMeals === 0) {
    noteEl.textContent = `${foodEntries.length} meal(s) logged, but none had ingredients the database could match (label-only entries) — so no FODMAP data to show.`;
    noteEl.classList.remove('hidden');
  } else if (nonZero.length === 0) {
    noteEl.textContent = `${countedMeals} of ${foodEntries.length} meal(s) matched, all FODMAP-free so far.`;
    noteEl.classList.remove('hidden');
  } else if (countedMeals < foodEntries.length) {
    noteEl.textContent = `From ${countedMeals} of ${foodEntries.length} meal(s) logged — the rest were label-only.`;
    noteEl.classList.remove('hidden');
  } else {
    noteEl.classList.add('hidden');
  }

  // --- stat tiles ---
  const symptoms24h = recent.filter((e) => e.type === 'symptom');
  const lastSleep = sleepStress.find((e) => e.type === 'sleep');
  const lastStress = sleepStress.find((e) => e.type === 'stress');
  const lastTest = (tests || [])[0];

  const tiles = [
    { icon: '🍽️', value: String(foodEntries.length), label: 'meals (24h)' },
    symptoms24h.length
      ? { icon: '😣', value: String(symptoms24h.length), label: 'symptoms (24h)' }
      : { icon: '😣', value: 'None', label: 'symptoms (24h)', empty: true },
    lastTest
      ? { icon: '💨', value: `H2 ${Number(lastTest.h2_ppm ?? 0).toFixed(0)} · CH4 ${Number(lastTest.ch4_ppm ?? 0).toFixed(0)}`, label: `last breath test${lastTest.is_practice ? ' (practice)' : ''} · ${timeAgo(lastTest.occurredAt)}` }
      : { icon: '💨', value: 'None yet', label: 'breath test', empty: true },
    lastSleep
      ? { icon: '😴', value: lastSleep.detail, label: `sleep score · ${timeAgo(lastSleep.occurredAt)}` }
      : { icon: '😴', value: 'None yet', label: 'sleep score', empty: true },
    lastStress
      ? { icon: '😰', value: lastStress.detail, label: `stress score · ${timeAgo(lastStress.occurredAt)}` }
      : { icon: '😰', value: 'None yet', label: 'stress score', empty: true },
  ];
  $('#dashboard-stats').innerHTML = tiles.map((t) => `
    <div class="stat-tile ${t.empty ? 'stat-empty' : ''}">
      <div class="stat-icon">${t.icon}</div>
      <div class="stat-value">${escapeHtml(String(t.value))}</div>
      <div class="stat-label">${escapeHtml(t.label)}</div>
    </div>
  `).join('');

  // --- recent activity list (last 24h, newest first; read-only -- delete from History) ---
  const ordered = [...recent].sort((a, b) => b.occurredAt - a.occurredAt);
  $('#dashboard-recent-empty').classList.toggle('hidden', ordered.length > 0);
  $('#dashboard-recent').innerHTML = ordered.map((e) => renderEntry(e, { showDelete: false })).join('');
}

function timeAgo(ts) {
  const mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

// effect: 0-1+ (can exceed 1 when several recent meals stack; clamped before use here) --
// how strongly this entry falls within a recent meal's digestive-effect window. Rendered as
// a green tint so symptoms near a meal visually "glow" the same colour as that meal, fading
// out the further past it they are -- a rough eyeballing aid, not a causal claim.
function renderEntry(e, { showDelete = true, effect = 0 } = {}) {
  const time = new Date(e.occurredAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const deletable = Boolean(e.deletable);
  const alpha = Math.min(1, effect) * 0.3;
  const style = alpha > 0.01 ? ` style="background: rgba(31, 157, 107, ${alpha.toFixed(2)});"` : '';
  return `
    <div class="history-entry"${style}>
      <div class="history-body">
        <div class="history-label">${escapeHtml(e.label)}</div>
        ${e.detail ? `<div class="history-detail">${escapeHtml(e.detail)}</div>` : ''}
      </div>
      <div class="history-time">${time}</div>
      ${showDelete ? `<button class="history-delete" data-id="${e.id}" ${deletable ? '' : 'disabled title="Deleting this type isn\'t supported yet"'}>Delete</button>` : ''}
    </div>
  `;
}

// How many hours a meal's green tint fades over, and whether several meals within that
// window stack (add up) or the strongest just wins. Assigns each entry (not just symptoms --
// a meal itself always gets intensity >= 1, as its own anchor) an `_effect` value based on
// every meal at or before it within MEAL_EFFECT_HOURS.
const MEAL_EFFECT_HOURS = 6;
function applyMealEffect(entries) {
  const meals = entries.filter((e) => e.type === 'food');
  for (const e of entries) {
    let intensity = 0;
    for (const m of meals) {
      const elapsedH = (e.occurredAt - m.occurredAt) / 3600000;
      if (elapsedH >= 0 && elapsedH <= MEAL_EFFECT_HOURS) intensity += 1 - elapsedH / MEAL_EFFECT_HOURS;
    }
    e._effect = intensity;
  }
  return entries;
}

$('#history-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('.history-delete');
  if (!btn || btn.disabled) return;
  if (!confirm('Delete this entry from FoodMarble?')) return;
  try {
    await api(`api/history/${btn.dataset.id}`, { method: 'DELETE' });
    toast('Deleted');
    loadDay(selectedDate);
  } catch (err) {
    toast(err.message, true);
  }
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

// ---------- init ----------
checkStatus();
loadSymptoms();
renderMealRows();
loadDashboard();
