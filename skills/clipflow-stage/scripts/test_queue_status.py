"""Test feature scheduling independently of any project plan."""

import unittest

from queue_status import status


class QueueTest(unittest.TestCase):
    def setUp(self):
        self.api = dict(id="api", task="Filter", paths=["server/search"])
        self.ui = dict(id="ui", task="Form", paths=["web"])
        self.flow = dict(id="flow", task="Connect", paths=["test"], after=["api", "ui"])
        self.data = dict(goal="Search", checks=["Search works"], tasks=[self.api, self.ui, self.flow])
        self.sha = "a" * 40

    def read(self):
        return status(self.data, self.sha, lambda sha: sha == self.sha)

    def test_feature_without_plan(self):
        self.assertEqual(self.read()["ready"], ["api", "ui"])
        self.api.update(status="running", owner="one", branch="api", worktree="/a", base="base")
        self.ui.update(status="blocked", reason="Missing fixture")
        self.assertEqual(self.read()["action"], "wait")
        self.api.update(status="review")
        self.assertEqual(self.read()["action"], "review")
        self.api.update(status="accepted", evidence="Api test", commits=[self.sha])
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
            task.update(status="accepted", evidence="Passed", commits=[self.sha])
        self.assertEqual(self.read()["action"], "verify")
        self.data["verification"] = dict(head=self.sha, results={"Search works": "E2E passed"})
        self.assertEqual(self.read()["action"], "complete")
        self.assertEqual(status(self.data, self.sha, lambda _: True, clean=False)["action"], "verify")
        self.data["verification"]["head"] = "old"
        self.assertEqual(self.read()["action"], "verify")
        self.ui.update(commits=["b" * 40])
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
