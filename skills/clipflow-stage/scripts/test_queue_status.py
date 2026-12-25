"""Test feature scheduling independently of any project plan."""

import unittest

from queue_status import status


class QueueTest(unittest.TestCase):
    def setUp(self):
        self.api = dict(id="api", task="Filter", paths=["server/search"])
        self.ui = dict(id="ui", task="Form", paths=["web"])
        self.flow = dict(id="flow", task="Connect", paths=["test"], after=["api", "ui"])
        self.data = dict(
            goal="Search",
            checks=["Search works"],
            delegation=[
                {"agent": "reviewer-1", "role": "reviewer", "task": task}
                for task in ("api", "ui", "flow")
            ],
            tasks=[self.api, self.ui, self.flow],
        )
        self.sha = "a" * 40

    def read(self):
        return status(self.data, self.sha, lambda sha: sha == self.sha)

    def test_feature_without_plan(self):
        self.assertEqual(self.read()["ready"], ["api", "ui"])
        self.api.update(status="running", owner="one", branch="api", worktree="/a", base="base")
        self.ui.update(status="blocked", reason="Missing fixture")
        self.assertEqual(self.read()["action"], "wait")
        self.api.update(status="review", reviewer="reviewer-1")
        self.assertEqual(self.read()["action"], "review")
        self.api.update(
            status="accepted",
            evidence="Api test",
            commits=[self.sha],
            review_evidence="Reviewer reproduced API test",
        )
        self.assertEqual(self.read()["action"], "unblock")
        self.ui.update(status="pending")
        self.assertEqual(self.read()["ready"], ["ui"])

    def test_conflicting_paths_and_workers(self):
        self.ui.update(paths=["server/search/filter.py"])
        self.assertEqual(self.read()["ready"], ["api"])
        self.api.update(status="running", owner="one", branch="api", worktree="/a", base="base")
        self.ui.update(status="running", owner="two", branch="ui", worktree="/b", base="base")
        with self.assertRaises(ValueError):
            self.read()
        self.ui.update(paths=["web"], owner="one")
        with self.assertRaises(ValueError):
            self.read()

    def test_acceptance_requires_integration_and_current_checks(self):
        for task in self.data["tasks"]:
            task.update(
                status="accepted",
                evidence="Passed",
                commits=[self.sha],
                reviewer="reviewer-1",
                review_evidence="Reviewer reproduced checks",
            )
        self.assertEqual(self.read()["action"], "verify")
        self.data["verification"] = dict(head=self.sha, results={"Search works": "E2E passed"})
        self.assertEqual(self.read()["action"], "complete")
        self.assertEqual(status(self.data, self.sha, lambda _: True, clean=False)["action"], "verify")
        self.data["verification"]["head"] = "old"
        self.assertEqual(self.read()["action"], "verify")
        self.ui.update(commits=["b" * 40])
        with self.assertRaises(ValueError):
            self.read()

    def test_requires_spawn_record_and_independent_review(self):
        without_team = dict(goal="Search", checks=["Search works"], tasks=[dict(self.api)])
        self.assertEqual(status(without_team, self.sha, lambda _: True)["action"], "dispatch")
        without_team["tasks"][0].update(
            status="running", owner="one", branch="api", worktree="/a", base="base"
        )
        with self.assertRaises(ValueError):
            status(without_team, self.sha, lambda _: True)
        without_team["delegation_error"] = "spawn_agent unavailable in session"
        self.assertEqual(status(without_team, self.sha, lambda _: True)["action"], "wait")
        without_team["tasks"][0].update(
            status="accepted",
            commits=[self.sha],
            evidence="Passed",
            reviewer="coordinator",
            review_evidence="Coordinator review",
        )
        with self.assertRaises(ValueError):
            status(without_team, self.sha, lambda _: True)
        without_team["tasks"][0]["self_review"] = "No reviewer tool available"
        self.assertEqual(status(without_team, self.sha, lambda _: True)["action"], "verify")

        self.api.update(
            status="accepted",
            owner="one",
            evidence="Passed",
            commits=[self.sha],
        )
        with self.assertRaises(ValueError):
            self.read()
        self.api.update(reviewer="one", review_evidence="Self review")
        with self.assertRaises(ValueError):
            self.read()
        self.api.update(reviewer="missing-reviewer")
        with self.assertRaises(ValueError):
            self.read()
        self.api.update(reviewer="reviewer-1")
        self.data["delegation"] = [
            entry for entry in self.data["delegation"] if entry["task"] != "api"
        ]
        with self.assertRaises(ValueError):
            self.read()

    def test_reject_broken_dependencies(self):
        for dependency in ["unknown", "flow"]:
            self.api.update(after=[dependency])
            with self.assertRaises(ValueError):
                self.read()
        self.api.update(after=["ui"], status="accepted", commits=[], evidence="Passed")
        with self.assertRaises(ValueError):
            self.read()


if __name__ == "__main__":
    unittest.main()
