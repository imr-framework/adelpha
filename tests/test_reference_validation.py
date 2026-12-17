"""C2 saved acquisition discovery and rigid transform regression tests."""

import json
from pathlib import Path

import numpy as np
import pytest
from scipy import ndimage

from runtime.python.adelpha_runtime.reference_validation import (
    discover,
    register,
    rigid_register,
)


def test_rigid_registration_asymmetric_translation():
    xyz = np.indices((36, 36, 36), dtype=float)
    fixed = np.zeros((36, 36, 36))
    for center, radius, amplitude in [
        ([12, 18, 14], 4, 1),
        ([24, 11, 20], 5, 0.7),
        ([21, 25, 24], 3, 0.5),
    ]:
        fixed += amplitude * np.exp(
            -np.sum((xyz - np.asarray(center)[:, None, None, None]) ** 2, axis=0)
            / (2 * radius**2)
        )
    moving = ndimage.shift(fixed, (3, -2, 1), order=1)
    transform, stages = rigid_register(fixed, np.eye(4), moving, np.eye(4))
    np.testing.assert_allclose(
        transform[:3, :3].T @ transform[:3, :3], np.eye(3), atol=1e-6
    )
    np.testing.assert_allclose(np.linalg.det(transform[:3, :3]), 1)
    np.testing.assert_allclose(transform @ [18, 18, 18, 1], [21, 16, 19, 1], atol=1.5)
    assert stages[-1]["cost_after"] <= stages[-1]["cost_before"]


def make_run(root, run, level, matrix=16, sha="input"):
    folder = root / run
    folder.mkdir()
    (folder / "reconstructed.nii.gz").touch()
    (folder / "provenance.json").write_text(
        json.dumps(
            {
                "schema": "adelpha-subject-acquisition-v1",
                "run": run,
                "level": level,
                "trajectory": "cartesian_3d",
                "tissue_run": "tissue-test",
                "effective_te_ms": 208.4,
                "source_sampling_affine_mm": np.eye(4).tolist(),
                "request": {
                    "matrix": matrix,
                    "slices": 8,
                    "b0_t": 0.064,
                    "tr_ms": 2000,
                    "subject_model": {"sha256": sha, "level": level},
                },
            }
        )
    )


def test_discovery_is_subject_specific_and_read_only(tmp_path):
    subject = tmp_path / "subject.json"
    subject.write_text(
        json.dumps({"schema_version": "1.0", "input": {"sha256": "input"}})
    )
    for i in range(4):
        make_run(tmp_path, "acquisition-" + str(i) * 32, f"L{i}")
    make_run(tmp_path, "acquisition-" + "a" * 32, "L0", sha="other")
    make_run(tmp_path, "acquisition-" + "b" * 32, "L0")
    (tmp_path / ("acquisition-" + "b" * 32) / "reconstructed.nii.gz").unlink()
    before = set(tmp_path.iterdir())
    result = discover(subject)
    assert [r["level"] for r in result["runs"]] == ["L0", "L1", "L2", "L3"]
    assert len(result["skipped"]) == 2
    assert set(tmp_path.iterdir()) == before


def test_registration_saves_one_transform_for_batch(tmp_path):
    nib = pytest.importorskip("nibabel")
    from runtime.python.adelpha_runtime.reference_validation import digest

    xyz = np.indices((32, 32, 32), dtype=float)
    fixed = np.exp(
        -np.sum((xyz - np.array([11, 18, 14])[:, None, None, None]) ** 2, axis=0) / 28
    )
    fixed += 0.7 * np.exp(
        -np.sum((xyz - np.array([22, 10, 22])[:, None, None, None]) ** 2, axis=0) / 20
    )
    for name, data in [
        ("input", fixed),
        ("reference", ndimage.shift(fixed, (2, -1, 1))),
    ]:
        img = nib.Nifti1Image(data.astype(np.float32), np.eye(4))
        img.header.set_xyzt_units("mm")
        nib.save(img, tmp_path / f"{name}.nii.gz")
    subject = tmp_path / "subject.json"
    doc = {"schema_version": "1.0"}
    for name in ("input", "reference"):
        path = tmp_path / f"{name}.nii.gz"
        doc[name] = {"path": str(path), "sha256": digest(path)}
    subject.write_text(json.dumps(doc))
    runs = ["acquisition-" + str(i) * 32 for i in range(4)]
    for i, run in enumerate(runs):
        make_run(tmp_path, run, f"L{i}", sha=doc["input"]["sha256"])
        local = np.eye(4)
        local[:3, 3] = [-8, -8, -4]
        reconstructed = nib.Nifti1Image(np.zeros((16, 16, 8), dtype=np.float32), local)
        reconstructed.header.set_xyzt_units("mm")
        nib.save(reconstructed, tmp_path / run / "reconstructed.nii.gz")

    record = register(subject, runs)
    assert record["selected_runs"] == runs
    registered = nib.load(record["reference_path"])
    assert registered.shape == (16, 16, 8)
    np.testing.assert_allclose(registered.affine, np.eye(4))
    np.testing.assert_allclose(
        np.asarray(record["reference_to_fixed_ras_mm"])
        @ record["fixed_to_reference_ras_mm"],
        np.eye(4),
        atol=1e-6,
    )
    assert record["status"].startswith("review required")
    from runtime.python.adelpha_runtime.reference_validation import review_registration

    registration_path = tmp_path / record["run"] / "registration.json"
    original = registration_path.read_bytes()
    review = review_registration(subject, registration_path)
    assert review["registration"]["selected_runs"] == runs
    assert review["shape"] == [16, 16, 8]
    assert len(review["rotation_xyz_deg"]) == 3
    assert 0 <= review["reference_fov_before_percent"] <= 100
    assert 0 <= review["reference_fov_after_percent"] <= 100
    for preview in review["files"].values():
        assert len(Path(preview).read_bytes()) == 16 * 16 * 8
    assert registration_path.read_bytes() == original
    with pytest.raises(ValueError, match="this subject"):
        review_registration(subject, tmp_path / "registration.json")

    make_run(
        tmp_path, "acquisition-" + "f" * 32, "L0", matrix=32, sha=doc["input"]["sha256"]
    )
    with pytest.raises(ValueError, match="same acquisition grid"):
        register(subject, [runs[0], "acquisition-" + "f" * 32])
