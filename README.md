# OverADP

Roster-aware fantasy football draft assistant with walk-forward validation,
uncertainty ranges, and live opportunity-cost Target Intel.

**Live site:** [overadp.com](https://overadp.com)

## Structure

- `/` — Landing page (SEO + conversion)
- `/draft-assistant/` — Paid-search campaign landing page
- `/app/` — Draft board application
- `/draft/` — New draft room (preview, not linked yet). Rules and suggestions live in
  `site/draft/engine.js`; `tests/draft_engine.test.js` checks they match `/app/`.
  `scripts/draft_room_e2e.mjs` runs login, payment and saving in Chrome with fake accounts and cards
- `/app/data/` — Pre-computed projections (JSON)

## Updating Data

### Daily draft-market refresh

Production refreshes current half-PPR ADP, teams, bye weeks, current player
availability, kicker depth charts, the K/DEF Week 1-3 schedule model, and
sleeper/bust labels every morning during draft season:

```bash
python scripts/refresh_market_data.py
python scripts/validate_draft_data.py
```

The scheduled GitHub workflow runs the same commands and commits only after
all freshness, player-count, team/bye, duplicate, and source-join gates pass.
Daily market updates do not retrain or silently change the projection model,
and they do not invalidate a saved in-progress draft.

Availability status combines a current public NFL injury/suspension feed with
nflverse's daily roster release and official weekly injury reports under CC BY
4.0. Sleeper remains a roster and depth-chart input. During preseason, reviewed
season-opening outlooks fill gaps in the live feeds. Target Intel converts each
status into weekly availability probability, includes realistic replacement
production during missed games, and prices return uncertainty plus bench-slot
opportunity cost. Confirmed suspensions preserve post-return upside rather than
receiving an arbitrary fixed ranking penalty.

### Full projection refresh

From the full `nflmodel` working tree:

```bash
python -m src.api.export_static --seasons 5 --scoring half_ppr
cp src/api/static/data/*.json site/app/data/
python scripts/validate_draft_data.py
```

Run full model exports deliberately after meaningful preseason/roster changes,
then review accuracy, player coverage, and the browser rehearsal before
publishing.

After any projection rebuild, add the inputs behind the app's AVOID warnings
(model-only points, ADP-implied points, games missed last season):

```bash
python scripts/add_avoid_inputs.py --projections path/to/projections_2026.csv
```

Target Intel follows ADP, applies the roster rules and skips AVOID players. If
these fields are missing, the app shows the published bust list instead and
Target Intel follows ADP without skipping anyone.

See [`docs/DRAFT_DAY_RUNBOOK.md`](docs/DRAFT_DAY_RUNBOOK.md) for the release
and pre-draft checklist. See
[`docs/KDEF_STREAMING_MODEL.md`](docs/KDEF_STREAMING_MODEL.md) for the special
teams formulas, holdout evidence, and release gates.

After each production deploy, verify the real registration-to-checkout path
without making a charge:

```bash
python scripts/production_funnel_smoke.py --netlify-env
```

## Deploy

Connected to GitHub → Netlify. Auto-deploys on push to `main`.
