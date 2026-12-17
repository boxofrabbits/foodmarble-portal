# FoodMarble Portal

A standalone Home Assistant add-on: a friendly, custom-designed interface to your own
FoodMarble account — log food (real search over the FoodMarble food database), symptoms,
sleep and stress scores, with a day-by-day history of everything logged through this app.

Built against FoodMarble's internal v3 REST API, reverse-engineered via live traffic capture
against the real app (not an official or public API). Endpoint details and confirmed field
shapes are documented separately in the originating project's `API_NOTES.md`.

## Installing

1. In Home Assistant: **Settings → Add-ons → Add-on Store → ⋮ → Repositories**, add:
   `https://github.com/boxofrabbits/foodmarble-portal`
2. Find **FoodMarble Portal** in the store and install it.
3. Open its **Configuration** tab and enter your FoodMarble account email and password.
4. Start the add-on, then open it from the sidebar.

## What it can and can't do

- **Log**: food (real food-database search), symptoms, sleep score, stress score.
- **History**: only shows what's been logged *through this app* — FoodMarble's server has no
  endpoint to read back your existing account history, so this can't show entries made in the
  official app.
- **Delete**: food and symptom entries logged through this app can be deleted. Sleep and
  stress entries can't yet — that delete endpoint's shape hasn't been confirmed safe.
