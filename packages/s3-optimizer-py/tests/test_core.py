"""Mirrors packages/s3-optimizer/test/core.test.js — shared vectors."""

import math
import unittest

from s3_optimizer import (
    analyze,
    pick_tier,
    plan,
    report,
    resolve_tiers,
    validate_env,
)


class TestCore(unittest.TestCase):
    def test_env_has_no_defaults(self):
        self.assertEqual(
            validate_env({}), ["bucket", "accessKeyId", "secretAccessKey", "region"]
        )
        self.assertEqual(
            validate_env(
                {"bucket": "b", "accessKeyId": "k", "secretAccessKey": "s", "region": "r"}
            ),
            [],
        )

    def test_tiers_default_to_2(self):
        self.assertEqual(len(resolve_tiers()), 2)
        self.assertEqual(len(resolve_tiers(3)), 3)
        self.assertEqual(len(resolve_tiers(5)), 5)

    def test_default_checks(self):
        self.assertEqual(pick_tier({"key": "a", "age": 40}, {"defaultFunction": "age", "thresholds": {"age": 30}}), 1)
        self.assertEqual(pick_tier({"key": "a", "age": 5}, {"defaultFunction": "age", "thresholds": {"age": 30}}), 0)
        self.assertEqual(pick_tier({"key": "a", "lastRead": 40}, {"defaultFunction": "lastRead", "thresholds": {"lastRead": 30}}), 1)
        self.assertEqual(pick_tier({"key": "a", "lastEdited": 40}, {"defaultFunction": "lastEdited", "thresholds": {"lastEdited": 30}}), 1)

    def test_custom_function_wins(self):
        self.assertEqual(pick_tier({"key": "a", "age": 1}, {"tieringFunction": lambda f, c: 1}), 1)

    def test_plan_only_lists_moves(self):
        out = plan(
            [
                {"key": "a", "age": 40, "bytes": 50, "currentTier": 0},
                {"key": "b", "age": 5, "bytes": 60, "currentTier": 0},
            ],
            {"defaultFunction": "age", "thresholds": {"age": 30}},
        )
        self.assertEqual(out, [{"key": "a", "bytes": 50, "from": 0, "to": 1}])

    def test_analyze_counts_bytes_by_tier(self):
        a = analyze([{"key": "a", "bytes": 100, "currentTier": 0}, {"key": "b", "bytes": 200, "currentTier": 1}])
        self.assertEqual(a["count"], 2)
        self.assertEqual(a["bytes"], 300)
        self.assertEqual(a["byTier"], {0: 100, 1: 200})

    def test_report_shows_savings(self):
        before = {"count": 1, "bytes": 1000000000, "byTier": {0: 1000000000}}
        moves = [{"key": "a", "bytes": 1000000000, "from": 0, "to": 1}]
        r = report(before, moves, {0: 0.023, 1: 0.004})
        self.assertGreater(r["savings"], 0)
        self.assertEqual(r["after"][1], 1000000000)

    def test_end_to_end_has_real_savings(self):
        files = [{"key": "a", "bytes": 1000000000, "age": 40, "currentTier": 0}]
        before = analyze(files)
        moves = plan(files, {"defaultFunction": "age", "thresholds": {"age": 30}})
        r = report(before, moves)
        self.assertGreater(r["savings"], 0)
        self.assertEqual(r["after"][0], 0)
        self.assertEqual(r["after"][1], 1000000000)

    def test_report_throws_on_missing_price_unknown_tier_overmove(self):
        before = {"count": 1, "bytes": 10, "byTier": {0: 10}}
        with self.assertRaises(ValueError):
            report(before, [{"key": "a", "bytes": 10, "from": 0, "to": 2}], {0: 0.023})
        with self.assertRaises(ValueError):
            report(before, [{"key": "a", "bytes": 99, "from": 0, "to": 1}])
        r = report(before, [])
        self.assertIsNot(r["before"], before["byTier"])

    def test_report_throws_on_duplicate_move_key(self):
        before = {"count": 1, "bytes": 100, "byTier": {0: 100}}
        with self.assertRaises(ValueError):
            report(before, [
                {"key": "a", "bytes": 40, "from": 0, "to": 1},
                {"key": "a", "bytes": 40, "from": 0, "to": 1},
            ])

    def test_missing_and_negative_bytes_throw(self):
        before = {"count": 1, "bytes": 10, "byTier": {0: 10}}
        with self.assertRaises(ValueError):
            report(before, [{"key": "a", "from": 0, "to": 1}])
        with self.assertRaises(ValueError):
            report(before, [{"key": "a", "bytes": -5, "from": 0, "to": 1}])
        with self.assertRaises(ValueError):
            analyze([{"key": "x", "bytes": -50, "currentTier": 0}])
        # 0-byte move still pays the request fee: savings go slightly negative
        r = report(before, [{"key": "z", "bytes": 0, "from": 0, "to": 1}])
        self.assertEqual(r["requestCost"], 0.000005)
        self.assertEqual(r["savings"], -0.000005)

    def test_report_nets_request_fees(self):
        before = {"count": 2, "bytes": 2000000000, "byTier": {0: 2000000000}}
        moves = [
            {"key": "a", "bytes": 1000000000, "from": 0, "to": 1},
            {"key": "b", "bytes": 1000000000, "from": 0, "to": 1},
        ]
        r = report(before, moves, {0: 0.023, 1: 0.004})
        self.assertEqual(r["requestCost"], 2 * 0.000005)
        self.assertEqual(r["savings"], r["beforeCost"] - r["afterCost"] - r["requestCost"])
        custom = report(before, moves, {0: 0.023, 1: 0.004}, request_cost_per_move=0.01)
        self.assertEqual(custom["requestCost"], 0.02)
        self.assertLess(custom["savings"], r["savings"])
        free = report(before, moves, {0: 0.023, 1: 0.004}, request_cost_per_move=0)
        self.assertEqual(free["savings"], free["beforeCost"] - free["afterCost"])
        with self.assertRaisesRegex(ValueError, "bad requestCostPerMove"):
            report(before, moves, {0: 0.023, 1: 0.004}, request_cost_per_move=-1)
        with self.assertRaisesRegex(ValueError, "bad requestCostPerMove"):
            report(before, moves, {0: 0.023, 1: 0.004}, request_cost_per_move=math.nan)

    def test_nonfinite_bytes_and_missing_key_throw(self):
        with self.assertRaises(ValueError):
            analyze([{"key": "x", "bytes": "100", "currentTier": 0}])
        with self.assertRaises(ValueError):
            analyze([{"key": "x", "bytes": math.nan, "currentTier": 0}])
        with self.assertRaises(ValueError):
            analyze([{"key": "x", "currentTier": 0}])
        with self.assertRaises(ValueError):
            analyze([{"bytes": 10, "currentTier": 0}])

    def test_defaults_cap_at_tier_1(self):
        out = plan(
            [{"key": "a", "age": 400, "bytes": 10, "currentTier": 0}],
            {"tiers": 3, "defaultFunction": "age", "thresholds": {"age": 30}},
        )
        self.assertEqual(out, [{"key": "a", "bytes": 10, "from": 0, "to": 1}])
        custom = plan(
            [{"key": "a", "age": 400, "bytes": 10, "currentTier": 0}],
            {"tiers": 3, "tieringFunction": lambda f, c: 2},
        )
        self.assertEqual(custom, [{"key": "a", "bytes": 10, "from": 0, "to": 2}])

    def test_resolve_tiers_output_feeds_plan(self):
        tiers = resolve_tiers(3)
        out = plan(
            [{"key": "a", "age": 400, "bytes": 10, "currentTier": 0}],
            {"tiers": tiers, "tieringFunction": lambda f, c: 2},
        )
        self.assertEqual(out, [{"key": "a", "bytes": 10, "from": 0, "to": 2}])

    def test_bad_current_tier_throws(self):
        with self.assertRaises(ValueError):
            analyze([{"key": "x", "bytes": 10, "currentTier": 1.5}])
        with self.assertRaises(ValueError):
            analyze([{"key": "x", "bytes": 10, "currentTier": "hot"}])
        with self.assertRaises(ValueError):
            analyze([{"key": "x", "bytes": 10, "currentTier": -1}])
        with self.assertRaises(ValueError):
            plan([{"key": "a", "bytes": 10, "age": 40, "currentTier": 1.5}], {})

    def test_unknown_and_garbage_functions_throw(self):
        with self.assertRaises(ValueError):
            pick_tier({"key": "a", "age": 5}, {"defaultFunction": "lastread"})
        with self.assertRaises(ValueError):
            pick_tier({"key": "a", "age": 5}, {"defaultFunction": "gae"})
        with self.assertRaises(ValueError):
            pick_tier({"key": "a", "age": 1}, {"tiers": 3, "tieringFunction": lambda f, c: 1.5})
        with self.assertRaises(ValueError):
            pick_tier({"key": "a", "age": 1}, {"tiers": 3, "tieringFunction": lambda f, c: math.nan})
        with self.assertRaises(ValueError):
            pick_tier({"key": "a", "age": 1}, {"tiers": 3, "tieringFunction": lambda f, c: "2"})
        with self.assertRaises(ValueError):
            pick_tier({"key": "a", "age": 1}, {"tiers": 3, "tieringFunction": lambda f, c: -1})
        self.assertEqual(pick_tier({"key": "a", "age": 1}, {"tiers": 3, "tieringFunction": lambda f, c: 99}), 2)

    def test_bad_tier_inputs_throw(self):
        for bad in [0, -1, 2.5, math.nan, "3", [], None]:
            with self.assertRaises(ValueError, msg=f"tiers={bad!r}"):
                pick_tier({"key": "a", "age": 1}, {"tiers": bad, "tieringFunction": lambda f, c: 0})
        for bad in [0, -1, 2.5, "3", None, []]:
            with self.assertRaises(ValueError, msg=f"resolveTiers({bad!r})"):
                resolve_tiers(bad)
        with self.assertRaises(ValueError):
            resolve_tiers([{"id": 5}, {"id": 99}])
        with self.assertRaises(ValueError):
            pick_tier({"key": "a", "age": 1}, {"tiers": [{"id": 5}, {"id": 99}], "tieringFunction": lambda f, c: 0})

    def test_bad_prices_and_before_throw(self):
        before = {"count": 1, "bytes": 100, "byTier": {0: 100}}
        for bad in [math.nan, math.inf, -0.05, "0.023"]:
            with self.assertRaises(ValueError, msg=f"price={bad!r}"):
                report(before, [], {0: bad, 1: 0.004})
        with self.assertRaises(ValueError):
            report(before, [], None)
        with self.assertRaises(ValueError):
            report({"count": 0, "bytes": 0}, [])
        with self.assertRaises(ValueError):
            report({"count": 1, "bytes": 10, "byTier": {0: 10}}, None)
        with self.assertRaises(ValueError):
            report(before, [], {0: 0.023, 1: 0.004, 2: "free"})
        with self.assertRaises(ValueError):
            report({"count": 1, "bytes": 100, "byTier": []}, [])
        with self.assertRaises(ValueError):
            report({"count": 1, "bytes": 999999, "byTier": {0: 10}}, [])

    def test_report_validates_before_and_to_tier(self):
        with self.assertRaises(ValueError):
            report({"count": 1, "bytes": 100, "byTier": {0: "100"}}, [], {0: 0.023})
        with self.assertRaises(ValueError):
            report(
                {"count": 1, "bytes": 10, "byTier": {0: 10}},
                [{"key": "a", "bytes": 5, "from": 0, "to": 1.5}],
                {0: 0.023, 1: 0.004, "1.5": 0.001},
            )

    def test_plan_min_bytes_pins_chilling_never_warming(self):
        old = {"key": "tiny-cold", "bytes": 100, "age": 90, "currentTier": 0}
        young = {"key": "tiny-hot", "bytes": 100, "age": 1, "currentTier": 1}
        self.assertEqual(len(plan([old], {"defaultFunction": "age"})), 1)
        self.assertEqual(len(plan([young], {"defaultFunction": "age"})), 1)
        self.assertEqual(plan([old], {"defaultFunction": "age", "minBytes": 1000}), [])
        self.assertEqual(len(plan([{**old, "bytes": 1000}], {"defaultFunction": "age", "minBytes": 1000})), 1)
        # warming is never pinned: access decision, not storage bet
        self.assertEqual(len(plan([young], {"defaultFunction": "age", "minBytes": 1000})), 1)
        with self.assertRaises(ValueError):
            plan([old], {"minBytes": -1})
        with self.assertRaises(ValueError):
            plan([old], {"minBytes": 1.5})

    def test_bools_are_not_integers(self):
        # JS parity: Number.isInteger(true) is false
        with self.assertRaises(ValueError):
            analyze([{"key": "x", "bytes": True, "currentTier": 0}])
        with self.assertRaises(ValueError):
            plan([{"key": "x", "bytes": 10, "age": 40, "currentTier": True}], {})


if __name__ == "__main__":
    unittest.main()
