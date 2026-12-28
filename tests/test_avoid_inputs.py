import importlib.util
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "add_avoid_inputs", Path(__file__).resolve().parents[1] / "scripts/add_avoid_inputs.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def roster(player, week, status, code="A01"):
    return {"game_type": "REG", "position": "WR", "gsis_id": player, "pfr_id": f"pfr-{player}",
            "week": str(week), "status": status, "status_description_abbr": code}


def snap(player, week, count):
    return {"game_type": "REG", "pfr_player_id": f"pfr-{player}", "week": str(week), "offense_snaps": str(count)}


class AvoidInputsTest(unittest.TestCase):
    def test_counts_injuries_but_not_suspensions_or_scratches(self):
        rows = [roster("a", 1, "ACT"), roster("a", 2, "INA"), roster("a", 3, "RES", "R01"),
                roster("a", 4, "RES", "R40"), roster("scratch", 1, "INA"), roster("scratch", 2, "ACT")]
        missed = MODULE.count_games_missed(rows, [snap("a", 1, 50), snap("scratch", 2, 3)])
        self.assertEqual(missed, {"a": 2, "scratch": 0})

    def test_recovers_adp_half_of_the_blend_and_leaves_projection_alone(self):
        players = [
            {"player_id": "a", "adp": 40.0, "projected_points": 130.0, "model_used": "public_v6"},
            {"player_id": "b", "adp": 200.0, "projected_points": 50.0, "model_used": "public_v6"},
            {"player_id": "c", "adp": 90.0, "projected_points": 80.0, "model_used": "catboost"},
        ]
        self.assertEqual(MODULE.add_fields(players, {"a": 110.0, "b": 50.0}, {"a": 7}), 1)
        self.assertEqual((players[0]["adp_implied_points"], players[0]["games_missed_lag1"]), (150.0, 7.0))
        self.assertIsNone(players[1]["adp_implied_points"])
        self.assertIsNone(players[2]["model_points"])
        self.assertEqual(players[0]["projected_points"], 130.0)


if __name__ == "__main__":
    unittest.main()
