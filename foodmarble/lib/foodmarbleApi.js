// Thin wrapper around FoodMarble's internal v3 REST API.
// Reverse-engineered via live traffic capture (mitmproxy) against the real app —
// see API_NOTES.md in the webportal project for full details on every endpoint.
// Every call is a POST, application/x-www-form-urlencoded, with user_email/user_password
// repeated on every single request (no session token, no bearer header — confirmed).

const BASE = 'https://api.foodmarble.com/v3';

async function post(path, params) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    body.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  const res = await fetch(`${BASE}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) {
    const err = new Error(json.message || `FoodMarble API error (${res.status})`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

// A plain Date.now() can collide when two inserts happen in the same millisecond (confirmed:
// an external agent driving this API in a tight loop hit this with symptom entries — the
// second insert silently overwrote/was skipped because FoodMarble keys rows by created_on).
// This guarantees every id this process hands out is strictly increasing and never repeats,
// even across a backdated "when" that reuses an earlier real-world moment.
let _lastTs = 0;
function nextTs() {
  const now = Date.now();
  _lastTs = now > _lastTs ? now : _lastTs + 1;
  return _lastTs;
}

export class FoodMarbleApi {
  constructor({ email, password }) {
    this.email = email;
    this.password = password;
  }

  _creds() {
    return { user_email: this.email, user_password: this.password };
  }

  // login.php's exact response shape is unconfirmed (only signup.php was captured),
  // but both almost certainly return the same {user_id, user_alias, email, ...} shape.
  async login() {
    return post('login.php', this._creds());
  }

  async getDevice(uuid) {
    return post('get_device.php', { ...this._creds(), uuid: uuid || '' });
  }

  async getStoolTags() {
    return post('get_stool_tags.php', this._creds());
  }

  // Confirmed real: the mobile app only calls these on a full login (so everyday app usage
  // never shows this traffic), but they're plain stateless reads, callable any time, and
  // return full account history — no pagination, no date filtering.
  async getAllMealData() {
    return post('get_all_meal_data.php', this._creds());
  }

  async getAllTestData() {
    return post('get_all_test_data.php', this._creds());
  }

  async getSymptomEntries() {
    return post('get_symptom_entries.php', this._creds());
  }

  async getSleepScores() {
    return post('get_sleep_scores.php', this._creds());
  }

  async getStressScores() {
    return post('get_stress_scores.php', this._creds());
  }

  async getNotes() {
    return post('get_notes.php', this._creds());
  }

  // Includes custom symptoms the account has created, not just the stock ones.
  // include_expanded_defaults is required to get back built-in-but-special labels like
  // "Stool Form" (confirmed: omitting it drops that label from the response entirely).
  async getSymptoms() {
    return post('get_symptoms.php', { ...this._creds(), include_expanded_defaults: true });
  }

  // `medications` is FoodMarble's global catalog (all returned as uid:0, hidden:true in
  // practice) -- the real account's logged doses live in `medication_entries`.
  async getAllMedData() {
    return post('get_all_med_data.php', this._creds());
  }

  async getPeriodLogs() {
    return post('get_period_logs.php', this._creds());
  }

  // uid: the account's internal numeric id (from signup/login response).
  // occurredAt: ms epoch for when this was actually eaten — defaults to now.
  // rowId (created_on/logged_on) is always a fresh unique id, independent of occurredAt, so
  // two entries backdated to the same minute never collide.
  // points/personalisedPoints: optional, if a known real value is ever available (FoodMarble
  // does not compute these -- whatever is sent here is stored permanently, verbatim).
  // unitsId: what `amount` is measured in -- confirmed by logging a known test item under each
  // option in the real app and reading back the result: 2=grams (default), 3=millilitres,
  // 7=ounces, 8=fluid ounces, 9=servings (amount is then a fraction/multiple of the food's own
  // default serving size, bif07 in get_foods.php). 1/4/5/6 not seen.
  async insertFoodLog({ uid, fid, amount, label, occurredAt, points, personalisedPoints, unitsId }) {
    const rowId = nextTs();
    const consumedOn = occurredAt || rowId;
    const meal = {
      uid, meal_created_on: rowId, label, sub_label: label,
      category_created_on: null, points: points || 0, personalised_points: personalisedPoints ?? points ?? 0,
      hidden: false, uploaded: false, parent_meal_created_on: null,
    };
    const content = {
      uid, meal_created_on: rowId, custom_food_created_on: 0,
      fid, amount, units_id: unitsId || 2, type: 'BUILT_IN_FOOD', id: fid,
    };
    const log = { consumed_on: consumedOn, created_on: rowId, logged_on: rowId, uid, uploaded: false };
    const result = await post('insert_all_meal_data.php', {
      ...this._creds(),
      meals: [meal],
      meal_contents: [content],
      meal_logs: [log],
      combo_logs: [],
      custom_foods: [],
    });
    return { ts: rowId, result };
  }

  // Multi-item meal: items is [{fid, amount}, ...] for real food-database items, and/or
  // [{customName, amount}, ...] for a custom (non-database) ingredient -- both can be mixed in
  // the same meal. Points/FODMAP are NOT computed server-side -- re-checked a real capture
  // directly: the real app's own insert for "Guacamole" sent points:11 in the REQUEST itself,
  // not 0. FoodMarble just stores whatever points value the client sends, verbatim; a meal
  // logged here with points:0 (below) genuinely stores 0 permanently. The real app computes
  // this client-side from undecoded nutrition fields in get_foods.php -- not reproduced here.
  // The custom-ingredient shape is confirmed from a real capture: the app defines it as
  // its own custom_foods[] row first (own id, "CUSTOM_FOOD" type, fid:0 placeholder), then
  // references it the same way a real item is referenced -- the app does this across several
  // separate calls as the user adds each ingredient one at a time; this sends it all in one.
  // points/personalisedPoints: optional, if a known real value is ever available (FoodMarble
  // does not compute these -- whatever is sent here is stored permanently, verbatim).
  // Each item may set its own unitsId -- see insertFoodLog for the confirmed meanings
  // (2=grams default, 3=millilitres, 7=ounces, 8=fluid ounces, 9=servings).
  async insertMealLog({ uid, label, items, occurredAt, points, personalisedPoints }) {
    const rowId = nextTs();
    const consumedOn = occurredAt || rowId;
    const meal = {
      uid, meal_created_on: rowId, label, sub_label: label,
      category_created_on: null, points: points || 0, personalised_points: personalisedPoints ?? points ?? 0,
      hidden: false, uploaded: false, parent_meal_created_on: null,
    };
    const customFoods = [];
    const contents = items.map((item) => {
      if (item.fid !== undefined) {
        return {
          uid, meal_created_on: rowId, custom_food_created_on: 0,
          fid: item.fid, amount: item.amount, units_id: item.unitsId || 2, type: 'BUILT_IN_FOOD', id: item.fid,
        };
      }
      const customId = nextTs();
      customFoods.push({
        custom_food_created_on: customId, label: item.customName, sub_label: null,
        default_quantity: item.amount, default_units_id: item.unitsId || 2, uploaded: false, hidden: false,
      });
      return {
        uid, meal_created_on: rowId, custom_food_created_on: customId,
        fid: 0, amount: item.amount, units_id: item.unitsId || 2, type: 'CUSTOM_FOOD', id: customId,
      };
    });
    const log = { consumed_on: consumedOn, created_on: rowId, logged_on: rowId, uid, uploaded: false };
    const result = await post('insert_all_meal_data.php', {
      ...this._creds(),
      meals: [meal],
      meal_contents: contents,
      meal_logs: [log],
      custom_foods: customFoods,
      combo_logs: [],
    });
    return { ts: rowId, result };
  }

  // Fallback for a food not in the database: label only, no nutrition breakdown.
  async insertCustomFoodLog({ uid, label, occurredAt }) {
    const rowId = nextTs();
    const consumedOn = occurredAt || rowId;
    const meal = {
      uid, meal_created_on: rowId, label, sub_label: label,
      category_created_on: null, points: 0, personalised_points: 0,
      hidden: false, uploaded: false, parent_meal_created_on: null,
    };
    const log = { consumed_on: consumedOn, created_on: rowId, logged_on: rowId, uid, uploaded: false };
    const result = await post('insert_all_meal_data.php', {
      ...this._creds(),
      meals: [meal],
      meal_contents: [],
      meal_logs: [log],
      combo_logs: [],
      custom_foods: [],
    });
    return { ts: rowId, result };
  }

  async deleteMealLog({ uid, loggedOn }) {
    return post('delete_meal_logs.php', {
      ...this._creds(),
      post_data: [{ logged_on: loggedOn, uid }],
    });
  }

  // occurredAt: ms epoch for when the symptom happened — defaults to now.
  async insertSymptomEntry({ uid, labelId, score, occurredAt }) {
    const rowId = nextTs();
    const result = await post('insert_symptom_entries.php', {
      ...this._creds(),
      post_data: [{
        uid, created_on: rowId, pertains_to: occurredAt || rowId,
        symptom_label_created_on: labelId, symptom_score: score,
      }],
    });
    return { ts: rowId, result };
  }

  // Confirmed shape: a single object, not an array — unlike every insert endpoint.
  async deleteSymptomEntry({ createdOn }) {
    return post('delete_symptom_entry.php', {
      ...this._creds(),
      post_data: { created_on: createdOn },
    });
  }

  async deleteTest({ uid, testCreatedOn }) {
    return post('delete_test.php', {
      ...this._creds(),
      post_data: { test_created_on: testCreatedOn, uid },
    });
  }

  async insertSleepScore({ score, pertainsTo }) {
    const rowId = nextTs();
    const result = await post('insert_sleep_scores.php', {
      ...this._creds(),
      post_data: [{ created_on: rowId, pertains_to: pertainsTo || rowId, sleep_score: score }],
    });
    return { ts: rowId, result };
  }

  async insertStressScore({ score, pertainsTo }) {
    const rowId = nextTs();
    const result = await post('insert_stress_scores.php', {
      ...this._creds(),
      post_data: [{ created_on: rowId, pertains_to: pertainsTo || rowId, stress_score: score }],
    });
    return { ts: rowId, result };
  }

  // duration: number of days. pertainsTo: which day this entry is for (defaults to today).
  async insertPeriodLog({ uid, duration, pertainsTo }) {
    const rowId = nextTs();
    const result = await post('insert_period_logs.php', {
      ...this._creds(),
      post_data: [{ created_on: rowId, duration, pertains_to: pertainsTo || rowId, uid, uploaded: false }],
    });
    return { ts: rowId, result };
  }

  // Confirmed real in-place update (unlike symptoms, which have none) -- the row key field is
  // named created_on_key here, not created_on like every insert endpoint.
  async updatePeriodLog({ uid, createdOnKey, duration, pertainsTo }) {
    return post('update_period_logs.php', {
      ...this._creds(),
      post_data: [{ created_on_key: createdOnKey, duration, pertains_to: pertainsTo, uid }],
    });
  }

  // Hides (or re-shows) a symptom label -- confirmed real, and confirmed a SINGLE-row array is
  // enough (the real app sometimes sends its whole ~36-label catalog, sometimes just one
  // changed row -- both produce a successful update, so the minimal form is used here). This
  // doesn't delete anything: the label and its past entries stay, it just stops being offered
  // as an option. commonSymptom is only sent for a stock label -- confirmed real custom-label
  // hides never include that field at all.
  async updateSymptomLabel({ uid, symptomCreatedOn, label, hidden, commonSymptom }) {
    const row = { uid, symptom_created_on: symptomCreatedOn, label, hidden: hidden ? 1 : 0 };
    if (commonSymptom !== undefined) row.common_symptom = commonSymptom;
    return post('update_symptoms.php', { ...this._creds(), post_data: [row] });
  }

  // medCreatedOn: the catalog medication's id (from getAllMedData().medications).
  async insertMedEntry({ uid, medCreatedOn, dose, unitsId, occurredAt }) {
    const rowId = nextTs();
    // The real app always sends all three keys, blank-string for the ones it has nothing
    // for this call — matched here in case the endpoint expects all three present.
    const result = await post('insert_all_med_data.php', {
      ...this._creds(),
      medications: '',
      medication_entries: [{
        uid, med_created_on: medCreatedOn, med_logged_on: rowId,
        med_consumed_on: occurredAt || rowId, dose, units_id: unitsId,
      }],
      medication_regimens: '',
    });
    return { ts: rowId, result };
  }

  // when: ms epoch this note pertains to — defaults to now.
  async insertNote({ uid, text, when }) {
    const rowId = nextTs();
    const result = await post('insert_notes.php', {
      ...this._creds(),
      post_data: [{ uid, created_on: rowId, pertains_to: when || rowId, text, is_uploaded: false }],
    });
    return { ts: rowId, result };
  }
}
