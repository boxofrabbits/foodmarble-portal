# FoodMarble Portal

A standalone Home Assistant add-on: a friendly, custom-designed interface to your own
FoodMarble account — log food (real search over the FoodMarble food database, including
multi-item meals that mix real and custom ingredients), symptoms, sleep, stress, period,
medications, stool (Bristol scale) and notes, with a calendar-style day-by-day view of your
**real account history** — not just what was logged through this app.

Built against FoodMarble's internal v3 REST API, reverse-engineered via live traffic capture
against the real app (not an official or public API). Endpoint details and confirmed field
shapes are documented separately in the originating project's `API_NOTES.md`.

## Installing

1. In Home Assistant: **Settings → Add-ons → Add-on Store → ⋮ → Repositories**, add:
   `https://github.com/boxofrabbits/foodmarble-portal`
2. Find **FoodMarble Portal** in the store and install it.
3. Open its **Configuration** tab and enter your FoodMarble account email and password.
4. Start the add-on, then open it from the sidebar.

## What it can do

- **Log**: food (real food-database search, including a multi-item meal that mixes real and
  custom ingredients), a label-only custom food fallback, symptoms (including stool entries —
  FoodMarble logs these as a regular symptom under the Bristol scale), sleep score, stress
  score, period, medications (searched against FoodMarble's real medication catalog) and notes.
  Every log entry takes a custom "when" to backdate it, interpreted as Europe/London time
  (BST-aware) unless you pass an explicit UTC offset.
- **History**: a day-by-day calendar strip (with a direct date-jump, so it scales past a few
  months of data) showing your **real FoodMarble account history** — everything logged in the
  official app too, not just entries made through this add-on.
- **Delete**: food, symptom (and therefore stool) and breath-test entries. Sleep, stress,
  period, medication and note entries don't have a confirmed delete endpoint yet.
- **Edit**: symptom entries (delete + re-insert under one call) and period entries (a genuine
  in-place update). A custom symptom label can also be hidden (not deleted — FoodMarble has no
  real delete for labels, only hide).
- **Units**: grams, ounces, millilitres, fluid ounces and servings are all decoded and
  selectable for food amounts.
- **Raw FODMAP data**: fructose, lactose, sorbitol, mannitol, inulin, FOS and GOS are decoded
  (grams per 100g) for every food in the database, confirmed against the real app's own FODMAP
  breakdown screen. The Log tab's meal builder shows a live running total as you add
  ingredients; `GET /api/foods` and the log endpoints expose it directly too. FoodMarble's own
  `points`/`personalised_points` integer score is **not** reproduced (confirmed it isn't a
  direct function of FODMAP content, likely folds in other undecoded nutrition fields, and
  `personalised_points` depends on the account's own sensitivity profile regardless) — it can
  be passed through explicitly if a real value is ever available, otherwise it's stored as 0.

## For another agent/integration

See `AGENT_INTEGRATION.md` in the originating project for a full REST reference (every
endpoint, field shapes, idempotency via an optional `externalId`, and how to call this add-on
from Home Assistant's own API/MCP tooling without going through its web UI).
