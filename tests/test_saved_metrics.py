"""C5: reopen existing C4 reports without computing or changing artifacts."""

import json
import tempfile
from pathlib import Path
from unittest.mock import patch

from runtime.python.adelpha_runtime import comparison_metrics as metrics


def test_reopen_metric_report_checks_provenance_and_hashes():
    with tempfile.TemporaryDirectory() as tmp:
        comparison = Path(tmp) / "comparison"
        comparison.mkdir()
        manifest = comparison / "comparison.json"
        manifest.write_text("{}")
        folder = comparison / ("metrics-" + "a" * 32)
        folder.mkdir()
        run = "acquisition-" + "b" * 32
        record = {
            "folder": str(comparison),
            "shape": [2, 2, 2],
            "spacing": [1, 1, 1],
            "brain_voxels": 8,
            "wm_voxels": 4,
            "images": [{"id": "reference"}, {"id": run}],
        }
        for name in ("metrics.csv", run + "_signed.nii.gz", run + "_absolute.nii.gz"):
            (folder / name).write_bytes(b"fixture")
        report = {
            "schema": "adelpha-metrics-c4-v1",
            "folder": str(folder),
            "comparison_sha256": metrics.digest(manifest),
            "shape": [2, 2, 2],
            "spacing": [1, 1, 1],
            "brain_voxels": 8,
            "wm_voxels": 4,
            "residual_display_peak": 2,
            "results": [
                {
                    "id": run,
                    "label": "L0",
                    "rows": [
                        {
                            "metric": "NRMSE",
                            "reference": None,
                            "simulation": None,
                            "delta": None,
                            "paired": 12,
                        }
                    ],
                    "signed": run + "_signed.nii.gz",
                    "absolute": run + "_absolute.nii.gz",
                }
            ],
            "sha256": {p.name: metrics.digest(p) for p in folder.iterdir()},
        }
        source = folder / "metrics.json"
        source.write_text(json.dumps(report))
        original = source.read_bytes()
        with patch.object(metrics, "reopen", return_value=record):
            out = metrics.reopen_metrics("unused", source)
            assert out["comparison_folder"] == str(comparison)
            assert out["results"][0]["rows"][0]["paired"] == 12
            assert source.read_bytes() == original
            (folder / "metrics.csv").write_bytes(b"changed")
            try:
                metrics.reopen_metrics("unused", source)
            except ValueError as exc:
                assert "checksum" in str(exc)
            else:
                raise AssertionError("Tampered metrics accepted")
