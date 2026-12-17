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
  async getSymptoms() {
    return post('get_symptoms.php', this._creds());
  }

  // uid: the account's internal numeric id (from signup/login response).
  // occurredAt: ms epoch for when this was actually eaten — defaults to now.
  async insertFoodLog({ uid, fid, amount, label, occurredAt }) {
    const ts = occurredAt || Date.now();
    const meal = {
      uid, meal_created_on: ts, label, sub_label: label,
      category_created_on: null, points: 0, personalised_points: 0,
      hidden: false, uploaded: false, parent_meal_created_on: null,
    };
    const content = {
      uid, meal_created_on: ts, custom_food_created_on: 0,
      fid, amount, units_id: 2, type: 'BUILT_IN_FOOD', id: fid,
    };
    const log = { consumed_on: ts, created_on: ts, logged_on: ts, uid, uploaded: false };
    await post('insert_all_meal_data.php', {
      ...this._creds(),
      meals: [meal],
      meal_contents: [content],
      meal_logs: [log],
      combo_logs: [],
      custom_foods: [],
    });
    return { ts };
  }

  // Fallback for a food not in the database: label only, no nutrition breakdown.
  async insertCustomFoodLog({ uid, label, occurredAt }) {
    const ts = occurredAt || Date.now();
    const meal = {
      uid, meal_created_on: ts, label, sub_label: label,
      category_created_on: null, points: 0, personalised_points: 0,
      hidden: false, uploaded: false, parent_meal_created_on: null,
    };
    const log = { consumed_on: ts, created_on: ts, logged_on: ts, uid, uploaded: false };
    await post('insert_all_meal_data.php', {
      ...this._creds(),
      meals: [meal],
      meal_contents: [],
      meal_logs: [log],
      combo_logs: [],
      custom_foods: [],
    });
    return { ts };
  }

  async deleteMealLog({ uid, loggedOn }) {
    return post('delete_meal_logs.php', {
      ...this._creds(),
      post_data: [{ logged_on: loggedOn, uid }],
    });
  }

  // occurredAt: ms epoch for when the symptom happened — defaults to now.
  async insertSymptomEntry({ uid, labelId, score, occurredAt }) {
    const ts = occurredAt || Date.now();
    await post('insert_symptom_entries.php', {
      ...this._creds(),
      post_data: [{
        uid, created_on: ts, pertains_to: ts,
        symptom_label_created_on: labelId, symptom_score: score,
      }],
    });
    return { ts };
  }

  // Confirmed shape: a single object, not an array — unlike every insert endpoint.
  async deleteSymptomEntry({ createdOn }) {
    return post('delete_symptom_entry.php', {
      ...this._creds(),
      post_data: { created_on: createdOn },
    });
  }

  async insertSleepScore({ score, pertainsTo }) {
    const ts = Date.now();
    await post('insert_sleep_scores.php', {
      ...this._creds(),
      post_data: [{ created_on: ts, pertains_to: pertainsTo || ts, sleep_score: score }],
    });
    return { ts };
  }

  async insertStressScore({ score, pertainsTo }) {
    const ts = Date.now();
    await post('insert_stress_scores.php', {
      ...this._creds(),
      post_data: [{ created_on: ts, pertains_to: pertainsTo || ts, stress_score: score }],
    });
    return { ts };
  }
}
