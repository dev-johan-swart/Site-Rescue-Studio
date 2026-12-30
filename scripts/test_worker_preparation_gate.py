"""Regression checks for the production worker preparation safety gate."""

from pathlib import Path
import os
import re
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]
WORKER = (ROOT / ".github/workflows/automation-worker.yml").read_text(encoding="utf-8")


class WorkerPreparationGateTests(unittest.TestCase):
    def test_first_batch_runs_strict_preparation_before_worker(self):
        preparation = WORKER.index("Prepare the same-day reserve before the first worker batch")
        invocation = WORKER.index("Invoke one production batch")
        self.assertLess(preparation, invocation)
        self.assertIn("if: ${{ inputs.batch == '1' }}", WORKER)
        self.assertIn("mode=prepare&strict=true", WORKER)
        self.assertIn("preparationOnly == true", WORKER)
        self.assertIn("preparationRunId != null", WORKER)

    def test_partial_strict_readiness_is_valid_when_boolean(self):
        # Strict target attainment is not required for the 30-site fallback.
        self.assertIn("(.strictReadiness | type == \"boolean\")", WORKER)
        self.assertIn("(.queueDepth | type == \"number\")", WORKER)

    def test_operational_floor_boundaries_execute_workflow_condition(self):
        # Execute the exact shell condition from the workflow, rather than a
        # duplicated Python approximation of the production gate.
        match = re.search(
            r'(?m)^\s*if \[ "\$target" -ne 110 \] \|\| \[ "\$queue_depth" -lt 30 \]; then$',
            WORKER,
        )
        self.assertIsNotNone(match, "workflow must retain the exact 110/30 safety condition")
        gate = match.group(0).strip() + '\n  echo BLOCKED\nfi\n'

        def blocked(target, queue_depth):
            result = subprocess.run(
                ["bash", "-c", gate],
                env={**os.environ, "target": str(target), "queue_depth": str(queue_depth)},
                check=True,
                capture_output=True,
                text=True,
            )
            return "BLOCKED" in result.stdout

        for depth in (110, 60, 45, 34, 30):
            with self.subTest(queue_depth=depth):
                self.assertFalse(blocked(110, depth))
        for target, depth in ((110, 29), (109, 110), (110, 0)):
            with self.subTest(target=target, queue_depth=depth):
                self.assertTrue(blocked(target, depth))

    def test_worker_block_is_reported_as_reserve_not_ready(self):
        self.assertIn(".reserveNotReady == true", WORKER)
        self.assertIn("Classification: reserve_not_ready", WORKER)
        self.assertIn("No batch was claimed and no scan was started.", WORKER)


if __name__ == "__main__":
    unittest.main()
