"""C4 analytical metric checks, independent of UI display windows."""

import numpy as np

from runtime.python.adelpha_runtime.comparison_metrics import evaluate_arrays


def fixture():
    rng = np.random.default_rng(2026)
    r = rng.uniform(0.5, 2, (12, 12, 12))
    labels = np.ones(r.shape, dtype=np.uint8)
    labels[8:10] = 2
    labels[10:] = 3
    m = np.ones(r.shape, bool)
    m[0] = False
    return r, labels, m, m & (labels == 1)


def test_identical_images_and_missing_independent_evidence():
    r, labels, m, wm = fixture()
    metrics = {
        row["metric"]: row
        for row in evaluate_arrays(r, r, m, labels, wm, [1.5, 1.5, 5], 2)
    }
    assert metrics["NRMSE"]["paired"] == 0
    assert metrics["Wasserstein-1 intensity distance"]["paired"] == 0
    np.testing.assert_allclose(metrics["3D SSIM"]["paired"], 1, atol=1e-8)
    for name in ("Dice", "TRE", "SNR", "Effective PSF FWHM"):
        assert metrics[name]["paired"] is None and metrics[name]["note"]


def test_gain_and_masked_outlier():
    r, labels, m, wm = fixture()
    s = 2 * r
    s[~m] = 99999
    metrics = {
        row["metric"]: row
        for row in evaluate_arrays(r, s, m, labels, wm, [1.5, 1.5, 5], 2)
    }
    np.testing.assert_allclose(metrics["NRMSE"]["paired"], 100)
    np.testing.assert_allclose(
        metrics["Signed bias (sim − ref)"]["paired"], r[m].mean()
    )
    np.testing.assert_allclose(metrics["WM/GM signal ratio"]["delta"], 0, atol=1e-10)
    assert metrics["3D SSIM"]["paired"] < 1


def test_known_signed_contrast():
    r, labels, m, wm = fixture()
    r[labels == 1] = 1
    r[labels == 2] = 2
    r[labels == 3] = 4
    s = r.copy()
    s[labels == 2] = 1.5
    metrics = {
        row["metric"]: row for row in evaluate_arrays(r, s, m, labels, wm, [1, 1, 1], 4)
    }
    np.testing.assert_allclose(metrics["WM−GM signed contrast"]["reference"], -100 / 3)
    np.testing.assert_allclose(metrics["WM−GM signed contrast"]["simulation"], -20)
    assert metrics["WM X lag-1 correlation"]["simulation"] is None


def test_nifti_residual_and_persistence(tmp_path, monkeypatch):
    import json

    import pytest

    nib = pytest.importorskip("nibabel")
    from runtime.python.adelpha_runtime import comparison_metrics as metrics

    r, labels, mask, wm = fixture()
    folder = tmp_path / "comparison"
    folder.mkdir()
    (tmp_path / "registration.json").write_text(
        json.dumps({"fixed_to_reference_ras_mm": np.eye(4).tolist()})
    )
    (folder / "comparison.json").write_text("{}")
    grid = np.diag([1.5, 1.5, 5, 1])

    def save(name, data):
        image = nib.Nifti1Image(data.astype(np.float32), grid)
        image.header.set_xyzt_units("mm")
        nib.save(image, folder / name)

    for name, data in [
        ("valid_mask", mask),
        ("brain_mask", mask),
        ("wm_normalization_mask", wm),
        ("tissue_labels", labels),
        ("ref", r),
        ("sim", 2 * r),
    ]:
        save(name + ".nii.gz", data)
    record = {
        "folder": str(folder),
        "shape": list(r.shape),
        "grid_affine_mm": grid.tolist(),
        "spacing": [1.5, 1.5, 5],
        "images": [
            {"id": "reference", "normalized": "ref.nii.gz"},
            {"id": "acquisition-test", "label": "L0", "normalized": "sim.nii.gz"},
        ],
    }
    monkeypatch.setattr(metrics, "reopen", lambda *_: record)
    output = metrics.evaluate("unused", "unused")
    from pathlib import Path

    out = Path(output["folder"])
    signed = nib.load(out / output["results"][0]["signed"])
    np.testing.assert_allclose(signed.affine, grid)
    np.testing.assert_allclose(signed.get_fdata()[mask], r[mask], atol=1e-6)
    assert not signed.get_fdata()[~mask].any()
    assert (out / "metrics.csv").is_file() and (out / "metrics.json").is_file()
    assert (folder / "comparison.json").read_text() == "{}"
