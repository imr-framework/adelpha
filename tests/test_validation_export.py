import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from runtime.python.adelpha_runtime import validation_export as c6
from runtime.python.adelpha_runtime.reference_validation import digest


def row(value):
    return {
        "metric": "NRMSE",
        "unit": "%",
        "reference": None,
        "simulation": None,
        "delta": None,
        "paired": value,
        "note": "<test>",
    }


class ValidationExportTests(unittest.TestCase):
    def test_ranking_ties_and_unavailable(self):
        results = [
            {"id": str(i), "label": "L0", "rows": [row(value)]}
            for i, value in enumerate((None, 4, 3, 3))
        ]
        ranked = c6.rank(results, "NRMSE", "lower")
        self.assertEqual([entry["id"] for entry in ranked], ["2", "3", "1", "0"])
        self.assertEqual([entry["rank"] for entry in ranked], [1, 1, 3, None])

    def test_archive_provenance_integrity_and_no_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            def write(name, data):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(data, encoding="utf-8")
                return path

            subject = write("subject.json", "{}")
            registration = write(
                "registration/registration.json",
                json.dumps(
                    {
                        "method": "Rigid registration fixture",
                        "reference_to_fixed_ras_mm": np.eye(4).tolist(),
                    }
                ),
            )
            comparison = write("registration/comparison/comparison.json", "{}")
            metrics = write("registration/comparison/metrics/metrics.json", "{}")
            csv = write(
                "registration/comparison/metrics/metrics.csv", "metric,value\nNRMSE,4\n"
            )
            ref = write(
                "registration/comparison/reference_normalized.nii.gz",
                "reference fixture",
            )
            sim = write(
                "registration/comparison/acquisition-fixture_normalized.nii.gz",
                "simulation fixture",
            )
            seq = write("acquisition-fixture/acquisition.seq", "waveform fixture")
            recon = write(
                "acquisition-fixture/reconstructed.nii.gz", "reconstruction fixture"
            )
            acq = write(
                "acquisition-fixture/provenance.json",
                json.dumps(
                    {
                        "request": {"b0_t": 0.064},
                        "level": "L0",
                        "sequence_source": "built-in 3D TSE",
                        "sequence_sha256": digest(seq),
                    }
                ),
            )
            prepared = {
                "run": "comparison",
                "selected_runs": ["acquisition-fixture"],
                "shape": [2, 2, 1],
                "spacing": [1.72, 1.72, 5],
                "contrast_confirmed_by_user": "T2w",
                "input_sha256": "input hash",
                "reference_sha256": "reference hash",
                "registration_sha256": digest(registration),
                "valid_grid_percent": 90,
                "normalization": "WM median",
                "interpolation": "Linear",
                "images": [
                    {"id": "reference", "label": "Reference", "normalized": ref.name},
                    {
                        "id": "acquisition-fixture",
                        "label": "L0",
                        "normalized": sim.name,
                    },
                ],
                "sha256": {p.name: digest(p) for p in (ref, sim)},
                "source_acquisition_sha256": {
                    "acquisition-fixture": {p.name: digest(p) for p in (acq, recon)}
                },
            }
            report = {
                "comparison_folder": str(comparison.parent),
                "comparison_sha256": digest(comparison),
                "brain_voxels": 3,
                "wm_voxels": 2,
                "limitations": "Fixture",
                "sha256": {csv.name: digest(csv)},
                "results": [
                    {"id": "acquisition-fixture", "label": "L0", "rows": [row(4)]}
                ],
            }
            nibabel = SimpleNamespace(
                __version__="test",
                load=lambda _path: SimpleNamespace(dataobj=np.ones((2, 2, 1))),
            )
            destination = root / "baseline.zip"
            opts = {"slice": 0, "metric": "NRMSE", "direction": "lower"}
            with (
                patch.dict(sys.modules, {"nibabel": nibabel}),
                patch.object(c6, "reopen", return_value=prepared),
                patch.object(c6, "reopen_metrics", return_value=report),
            ):
                self.assertEqual(
                    c6.export(subject, metrics, destination, opts),
                    {"path": str(destination)},
                )
                before = digest(destination)
                with self.assertRaisesRegex(ValueError, "new ZIP filename"):
                    c6.export(subject, metrics, destination, opts)
                self.assertEqual(digest(destination), before)
                with zipfile.ZipFile(destination) as archive:
                    self.assertIsNone(archive.testzip())
                    markup = archive.read("report.html").decode()
                    self.assertIn("Ranking · NRMSE", markup)
                    self.assertIn("Acquisition protocol", markup)
                    self.assertIn("data:image/png;base64,", markup)
                    self.assertIn("&lt;test&gt;", markup)
                    self.assertNotIn(tmp, markup)
                    manifest = json.loads(archive.read("manifest.json"))
                    self.assertEqual(manifest["ranking"]["entries"][0]["rank"], 1)
                    self.assertEqual(
                        archive.read(
                            "acquisitions/acquisition-fixture/acquisition.seq"
                        ),
                        seq.read_bytes(),
                    )
                    for line in archive.read("SHA256SUMS").decode().splitlines():
                        sha, name = line.split("  ", 1)
                        self.assertEqual(
                            sha, c6.hashlib.sha256(archive.read(name)).hexdigest()
                        )
                seq.write_text("changed", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "acquisition.seq"):
                    c6.export(subject, metrics, root / "invalid.zip", opts)
                self.assertFalse((root / "invalid.zip").exists())
                self.assertFalse(list(root.glob(".adelpha-export-*")))


if __name__ == "__main__":
    unittest.main()
