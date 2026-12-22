"""Exercise scheduling against the project plan without changing its tracker."""

import unittest
from pathlib import Path

from plan import plan, read_board

PRODUCT = Path("STAGE_A_PLAN.md").read_text(encoding="utf-8")
SOURCE = Path("STAGE_A_TASKS.md").read_text(encoding="utf-8")
HEADER, TRACKER = SOURCE.split("| ID | Статус | Исполнитель и подтверждение |\n|---|---|---|\n")
EMPTY = HEADER + "| ID | Статус | Исполнитель и подтверждение |\n|---|---|---|\n"
TASKS = "\n## A01 " + TRACKER.split("\n## A01 ", 1)[1]


def board(done=(), rows=""):
    return EMPTY + "".join(f"| {key} | принята | fixture |\n" for key in done) + rows + TASKS


class PlanTest(unittest.TestCase):
    def test_subset_preserves_dependencies_and_zone_ownership(self):
        state = board(["01.01", "01.02"])
        result = plan(state, PRODUCT, only=["01.04", "01.05"])
        self.assertEqual(result["total"], 2)
        self.assertEqual([c["id"] for c in result["ready"]], ["01.04"])
        self.assertEqual(result["waiting"]["01.05"], ["01.03", "01.04"])
        self.assertTrue(plan(state, PRODUCT, only=["01.02"])["complete"])
        for ids in (["01.03", "02.02"], ["99.99"]):
            with self.assertRaises(ValueError):
                plan(state, PRODUCT, only=ids)

    def test_start_and_resume(self):
        self.assertEqual([c["id"] for c in plan(board(), PRODUCT)["ready"]], ["01.01"])
        state = board(["01.01", "01.02", "01.04"],
                      "| 01.03 | на проверке | worker1, /tmp/d, abc |\n"
                      "| 01.10 | заблокирована | fixture |\n")
        result = plan(state, PRODUCT)
        self.assertEqual([c["id"] for c in result["ready"]], ["01.06", "01.12"])
        self.assertEqual(result["waiting"]["01.05"], ["01.03"])
        self.assertIn("01.10", result["blocked"])
        self.assertIn("06.06", plan(board(), PRODUCT, "A05")["waiting"]["05.05"])

    def test_no_double_booking(self):
        for worker, directory in [("worker1", "/tmp/b"), ("worker2", "/tmp/a")]:
            state = board(["01.01", "01.02", "01.04"],
                          "| 01.06 | назначена | worker1, /tmp/a, abc |\n"
                          f"| 01.10 | назначена | {worker}, {directory}, abc |\n")
            with self.assertRaises(ValueError):
                plan(state, PRODUCT)

    def test_invalid_boards(self):
        for state in (board(["01.02"]), board(["01.01", "01.01"]),
                      board().replace("K | - |", "K | 01.02 |"),
                      board().replace("K | - |", "K | 99.22 |"),
                      board().split("| 14.08 |")[0]):
            with self.assertRaises(ValueError):
                plan(state, PRODUCT)

    def test_all_cards_reachable(self):
        cards, _ = read_board(board())
        done = set()
        while len(done) < len(cards):
            before = len(done)
            for stage in sorted({c["stage"] for c in cards.values()}):
                ready = plan(board(sorted(done)), PRODUCT, stage)["ready"]
                self.assertEqual(len(ready), len({c["zone"] for c in ready}))
                for card in ready:
                    self.assertTrue(set(card["after"]) <= done)
                    if card["id"] == "14.08":
                        self.assertEqual(len(done), len(cards) - 1)
                done.update(c["id"] for c in ready)
            self.assertGreater(len(done), before)
        self.assertTrue(plan(board(done), PRODUCT)["complete"])


if __name__ == "__main__":
    unittest.main()
