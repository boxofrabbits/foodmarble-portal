const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

let selectedFood = null; // { id, name }
let foodAmount = 1;
let selectedSymptom = null; // { id, name }
let symptoms = [];
let customFoodMode = false;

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
  });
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

// ---------- food search ----------
let foodSearchTimer = null;
$('#food-search').addEventListener('input', (e) => {
  const q = e.target.value;
  clearTimeout(foodSearchTimer);
  foodSearchTimer = setTimeout(() => runFoodSearch(q), 150);
});

async function runFoodSearch(q) {
  const box = $('#food-results');
  if (!q.trim()) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const items = await api(`api/foods?q=${encodeURIComponent(q)}`);
  if (!items.length) {
    box.innerHTML = '<div class="no-results">No foods match that search</div>';
  } else {
    box.innerHTML = items.map((f) =>
      `<div class="result-item" data-id="${f.id}" data-name="${escapeAttr(f.name)}">${escapeHtml(f.name)}</div>`
    ).join('');
  }
  box.classList.remove('hidden');
}

$('#food-results').addEventListener('click', (e) => {
  const item = e.target.closest('.result-item');
  if (!item || !item.dataset.id) return;
  selectedFood = { id: Number(item.dataset.id), name: item.dataset.name };
  $('#food-selected-name').textContent = selectedFood.name;
  $('#food-selected').classList.remove('hidden');
  $('#food-search').value = '';
  $('#food-results').classList.add('hidden');
  updateFoodSubmitState();
});

$('#food-clear').addEventListener('click', () => {
  selectedFood = null;
  $('#food-selected').classList.add('hidden');
  updateFoodSubmitState();
});

// ---------- custom food fallback ----------
$('#food-custom-toggle').addEventListener('click', () => {
  customFoodMode = !customFoodMode;
  $('#food-custom-row').classList.toggle('hidden', !customFoodMode);
  $('#food-custom-toggle').textContent = customFoodMode
    ? 'Search the food database instead'
    : "Can't find it? Enter it manually";
  if (customFoodMode) {
    selectedFood = null;
    $('#food-selected').classList.add('hidden');
    $('#food-search').value = '';
    $('#food-results').classList.add('hidden');
  } else {
    $('#food-custom-name').value = '';
  }
  updateFoodSubmitState();
});

$('#food-custom-name').addEventListener('input', updateFoodSubmitState);

function updateFoodSubmitState() {
  $('#food-submit').disabled = customFoodMode
    ? !$('#food-custom-name').value.trim()
    : !selectedFood;
}

$$('.step-btn[data-step="food"]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const dir = Number(btn.dataset.dir);
    foodAmount = Math.max(0.25, Math.round((foodAmount + dir * 0.25) * 100) / 100);
    $('#food-amount-val').textContent = foodAmount;
  });
});

$('#food-submit').addEventListener('click', async () => {
  const when = $('#food-when').value;
  const btn = $('#food-submit');
  btn.disabled = true;
  try {
    if (customFoodMode) {
      const name = $('#food-custom-name').value.trim();
      if (!name) return;
      await api('api/log/custom-food', { method: 'POST', body: JSON.stringify({ name, when }) });
      toast(`Logged ${name}`);
      $('#food-custom-name').value = '';
    } else {
      if (!selectedFood) return;
      await api('api/log/food', {
        method: 'POST',
        body: JSON.stringify({ fid: selectedFood.id, name: selectedFood.name, amount: foodAmount, when }),
      });
      toast(`Logged ${selectedFood.name}`);
      selectedFood = null;
      $('#food-selected').classList.add('hidden');
    }
  } catch (err) {
    toast(err.message, true);
  } finally {
    updateFoodSubmitState();
  }
});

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
const TYPE_ICON = { food: '🍽️', symptom: '😣', sleep: '😴', stress: '😰', test: '💨', note: '📝', med: '💊', period: '🩸' };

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
  list.innerHTML = entries.map(renderEntry).join('');
}

function renderEntry(e) {
  const time = new Date(e.occurredAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const deletable = Boolean(e.deletable);
  return `
    <div class="history-entry">
      <div class="history-icon">${TYPE_ICON[e.type] || '•'}</div>
      <div class="history-body">
        <div class="history-label">${escapeHtml(e.label)}</div>
        ${e.detail ? `<div class="history-detail">${escapeHtml(e.detail)}</div>` : ''}
      </div>
      <div class="history-time">${time}</div>
      <button class="history-delete" data-id="${e.id}" ${deletable ? '' : 'disabled title="Deleting this type isn\'t supported yet"'}>🗑</button>
    </div>
  `;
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
