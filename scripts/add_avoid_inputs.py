#!/usr/bin/env python3
"""Add the inputs behind the app's AVOID warnings to the published player board.

Writes three fields to every skill player in site/app/data/players.json (and its
src/api/static/data mirror):

  model_points        model-only half-PPR projection, before the 50/50 ADP blend
  adp_implied_points  points implied by the player's ADP (null without real ADP)
  games_missed_lag1   last season's games missed while on a roster

The app warns when model_points is 25%+ below adp_implied_points. Projections,
ADP and every other field are left unchanged. Run it after any board rebuild:

  python scripts/add_avoid_inputs.py --projections path/to/projections_2026.csv

--projections is research/public_model_v6/out/projections_<season>.csv from the
model-experiments branch. Roster and snap data: nflverse (CC BY 4.0).
"""
from __future__ import annotations

import argparse
import csv
import gzip
import io
import json
import urllib.request
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TARGETS = [ROOT / "site/app/data/players.json", ROOT / "src/api/static/data/players.json"]
NFLVERSE = "https://github.com/nflverse/nflverse-data/releases/download"
SKILL = {"QB", "RB", "WR", "TE"}
# A healthy scratch is also listed inactive, so an inactive week only counts as
# missed for players who have a real offensive role when they do play.
MIN_ROLE_SNAPS = 10
# Reserve codes that are not injuries: league suspension and left squad.
SUSPENDED_OR_LEFT = {"R06", "R40"}


def read_csv(path: str):
    with urllib.request.urlopen(f"{NFLVERSE}/{path}", timeout=120) as response:
        text = gzip.decompress(response.read()).decode("utf-8")
    return csv.DictReader(io.StringIO(text))


def count_games_missed(roster_rows, snap_rows) -> dict[str, int]:
    """Weeks on reserve (not suspended), or inactive with a real role, without a snap."""
    snaps: dict[str, dict[int, float]] = defaultdict(dict)
    for row in snap_rows:
        count = float(row["offense_snaps"] or 0)
        if row["game_type"] == "REG" and count > 0:
            snaps[row["pfr_player_id"]][int(row["week"])] = count
    missed: dict[str, set[int]] = defaultdict(set)
    seen: set[str] = set()
    for row in roster_rows:
        if row["game_type"] != "REG" or row["position"] not in SKILL or not row["gsis_id"]:
            continue
        player = row["gsis_id"]
        seen.add(player)
        played = snaps.get(row["pfr_id"], {})
        week = int(row["week"])
        if week in played:
            continue
        role = bool(played) and sum(played.values()) / len(played) >= MIN_ROLE_SNAPS
        suspended = row["status_description_abbr"] in SUSPENDED_OR_LEFT
        if (row["status"] == "RES" and not suspended) or (row["status"] == "INA" and role):
            missed[player].add(week)
    # Bye weeks have no roster row; traded players can still span 18 weeks.
    return {player: min(17, len(missed.get(player, ()))) for player in seen}


def add_fields(players: list[dict], model_points: dict[str, float], missed: dict[str, int]) -> int:
    priced = 0
    for player in players:
        model = model_points.get(player["player_id"])
        blended = player.get("model_used") == "public_v6" and 0 < float(player.get("adp") or 200) < 200
        player["model_points"] = round(model, 1) if model is not None else None
        player["adp_implied_points"] = None
        if model is not None and blended:
            # The board is a 50/50 average, so the ADP half is recoverable.
            player["adp_implied_points"] = round(2 * float(player["projected_points"]) - model, 1)
            priced += 1
        player["games_missed_lag1"] = float(missed.get(player["player_id"], 0))
    return priced


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--projections", type=Path, required=True)
    parser.add_argument("--last-season", type=int, default=2025)
    args = parser.parse_args()
    with args.projections.open(newline="") as handle:
        model_points = {row["player_id"]: float(row["proj_half"]) for row in csv.DictReader(handle)}
    year = args.last_season
    missed = count_games_missed(
        read_csv(f"weekly_rosters/roster_weekly_{year}.csv.gz"),
        read_csv(f"snap_counts/snap_counts_{year}.csv.gz"),
    )
    for path in TARGETS:
        raw = path.read_text()
        players = json.loads(raw)
        priced = add_fields(players, model_points, missed)
        indent = 2 if raw.startswith("[\n") else None
        path.write_text(json.dumps(players, indent=indent, ensure_ascii="\\u" in raw) + ("\n" if raw.endswith("\n") else ""))
        print(f"{path.relative_to(ROOT)}: {priced} priced players, "
              f"{sum(1 for p in players if p['games_missed_lag1'] > 0)} missed games last season")


if __name__ == "__main__":
    main()
