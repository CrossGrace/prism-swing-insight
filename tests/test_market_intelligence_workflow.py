"""Regression checks for Market Intelligence workflow isolation and branching."""
import json
from pathlib import Path
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/market-intelligence.yml"
FIXTURE = ROOT / "tests/fixtures/market_intelligence_workflow_branches.json"


class MarketIntelligenceWorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # BaseLoader keeps GitHub's YAML 1.2 `on` key as a string.
        cls.workflow = yaml.load(WORKFLOW.read_text(), Loader=yaml.BaseLoader)
        cls.steps = {step.get("name", ""): step for step in cls.workflow["jobs"]["collect"]["steps"]}

    def test_dispatch_validation_input_is_explicit_boolean_default_off(self):
        spec = self.workflow["on"]["workflow_dispatch"]["inputs"]["validate_only"]
        self.assertEqual(spec["type"], "boolean")
        self.assertEqual(spec["default"], "false")

    def test_validation_only_keeps_temp_path_and_calendar_but_skips_node_and_restore(self):
        path_setup = self.steps["Configure local Market Intelligence store path"]
        self.assertIn('PRISM_STORAGE_ROOT=$RUNNER_TEMP/prism', path_setup["run"])
        self.assertIn('mkdir -p "$RUNNER_TEMP/prism"', path_setup["run"])
        self.assertIsNone(self.steps["Resolve KRX and US trading sessions"].get("if"))
        self.assertEqual(self.steps["Set up Node.js"].get("if"), "${{ !inputs.validate_only }}")
        self.assertEqual(self.steps["Restore local Market Intelligence store"].get("if"), "${{ !inputs.validate_only }}")
        self.assertEqual(self.steps["Summarize validation-only calendar result"].get("if"), "${{ inputs.validate_only }}")
        calendar_run = self.steps["Resolve KRX and US trading sessions"]["run"].lower()
        self.assertNotIn("sqlite", calendar_run)
        self.assertNotIn("node ", calendar_run)

    def test_secret_bearing_steps_are_disabled_in_validation_only(self):
        for step in self.workflow["jobs"]["collect"]["steps"]:
            env_text = json.dumps(step.get("env", {}))
            if "secrets." in env_text:
                with self.subTest(step=step.get("name", step.get("uses", "unnamed"))):
                    self.assertIn("!inputs.validate_only", step["if"])

    def test_every_collection_and_persistence_step_is_gated(self):
        gated = {
            "Collect shared macro indicators and executive summary",
            "Collect and store briefings",
            "Archive structured US market closes",
            "Record A1 pre-open decisions",
            "Ensure PointA observed A1 and L4 before the open",
            "Generate a retrospective OCI A1 decision",
            "Save local Market Intelligence store",
            "Upload local database snapshot",
        }
        for name in gated:
            with self.subTest(step=name):
                self.assertIn("!inputs.validate_only", self.steps[name]["if"])
        for name in ("Save local Market Intelligence store", "Upload local database snapshot"):
            condition = self.steps[name]["if"]
            self.assertIn("steps.calendar.outcome == 'success'", condition)
            self.assertIn("steps.calendar.outputs.mode != ''", condition)
            self.assertIn("steps.calendar.outputs.mode != 'closed'", condition)
        self.assertIn("github.event_name == 'schedule'", self.steps["Record A1 pre-open decisions"]["if"])
        self.assertIn("github.event.schedule == '20 23 * * *'", self.steps["Record A1 pre-open decisions"]["if"])
        self.assertIn("steps.calendar.outputs.mode == 'backfill'", self.steps["Collect shared macro indicators and executive summary"]["if"])
        self.assertIn("steps.calendar.outputs.mode == 'agent-replay'", self.steps["Generate a retrospective OCI A1 decision"]["if"])

    def test_late_primary_schedule_is_skipped_before_any_collection(self):
        self.assertIn("20 23 * * *", [entry["cron"] for entry in self.workflow["on"]["schedule"]])
        calendar = self.steps["Resolve KRX and US trading sessions"]
        run = calendar["run"]
        guard = run.index('[ "$MARKET_CRON" = "20 23 * * *" ]')
        self.assertIn('[ "$TRIGGER" = "schedule" ]', run[:guard + 40])
        self.assertIn('-ge 900', run[guard:guard + 80])
        # The skip exits before installing the calendar and without setting a mode,
        # so collection, cache and artifact steps are all skipped.
        self.assertLess(guard, run.index("pip install"))
        self.assertNotIn("GITHUB_OUTPUT", run[guard:run.index("pip install")])
        self.assertEqual(calendar["env"]["MARKET_CRON"], "${{ github.event.schedule }}")

    def test_branch_fixture_matches_side_effect_policy(self):
        cases = json.loads(FIXTURE.read_text())
        for case in cases:
            with self.subTest(case=case["name"]):
                validation_only = case["validate_only"]
                calendar_ok = case["calendar_outcome"] == "success"
                mode = case["mode"]
                active = not validation_only and calendar_ok
                expected = {
                    "cache_write": active and bool(mode) and mode != "closed",
                    "artifact_upload": active and bool(mode) and mode != "closed",
                    "macro_collection": active and mode in ("daily", "backfill"),
                    "briefing_collection": active and mode == "daily",
                    "a1_collection": active and mode == "daily" and case["event"] == "schedule" and case["schedule"] == "20 23 * * *",
                    "retrospective": active and mode == "agent-replay",
                }
                for side_effect, result in expected.items():
                    self.assertIs(case[side_effect], result, side_effect)


if __name__ == "__main__":
    unittest.main()
