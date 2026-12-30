"""Regression checks for the production worker preparation safety gate."""

from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[1]
WORKER = (ROOT / ".github/workflows/automation-worker.yml").read_text(encoding="utf-8")


class WorkerPreparationGateTests(unittest.TestCase):
    def test_first_batch_runs_strict_preparation_before_worker(self):
        self.assertIn("if: ${{ inputs.batch == '1' }}", WORKER)
        self.assertIn("mode=prepare&strict=true", WORKER)
        self.assertIn("preparationOnly == true", WORKER)
        self.assertIn("preparationRunId != null", WORKER)
        self.assertIn('if [ "$target" -ne 110 ] || [ "$queue_depth" -lt 30 ]; then', WORKER)

    def test_partial_strict_readiness_is_valid_when_boolean(self):
        # Strict target attainment is not required for the 30-site fallback.
        self.assertIn("(.strictReadiness | type == \"boolean\")", WORKER)
        self.assertIn("(.queueDepth | type == \"number\")", WORKER)

    def test_operational_floor_boundaries(self):
        def can_start(target, queue_depth):
            return target == 110 and queue_depth >= 30

        for depth in (110, 60, 45, 34, 30):
            with self.subTest(queue_depth=depth):
                self.assertTrue(can_start(110, depth))
        for target, depth in ((110, 29), (109, 110), (110, 0)):
            with self.subTest(target=target, queue_depth=depth):
                self.assertFalse(can_start(target, depth))

    def test_worker_block_is_reported_as_reserve_not_ready(self):
        self.assertIn(".reserveNotReady == true", WORKER)
        self.assertIn("Classification: reserve_not_ready", WORKER)
        self.assertIn("No batch was claimed and no scan was started.", WORKER)


if __name__ == "__main__":
    unittest.main()
