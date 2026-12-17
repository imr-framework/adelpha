"""C3 geometry, shared ROI normalization and immutable comparison outputs."""

import json
from pathlib import Path

import numpy as np
import pytest

from runtime.python.adelpha_runtime.comparison import normalization, prepare, reopen
from runtime.python.adelpha_runtime.reference_validation import digest


def test_common_valid_mask_and_independent_scalar_normalization():
    labels = np.ones((5, 5, 5), dtype=np.uint8)
    labels[0] = 2
    core = labels == 1
    reference = np.where(labels == 1, 10.0, 5.0)
    simulation = np.where(labels == 1, 20.0, 15.0)
    simulation[1, 1, 1] = np.nan
    valid = np.ones(labels.shape, dtype=bool)
    valid[-1] = False
    valid, brain, wm, medians, normalized = normalization(
        reference, [simulation], labels, core, valid
    )
    assert not valid[1, 1, 1] and not valid[-1].any()
    assert np.array_equal(brain, valid)
    assert np.array_equal(wm, (labels == 1) & valid)
    assert medians == [10.0, 20.0]
    assert normalized[0][0, 0, 0] == 0.5
    assert normalized[1][0, 0, 0] == 0.75  # no contrast matching
    assert np.all(normalized[1][~valid] == 0)


def test_rejects_empty_roi_and_zero_signal():
    labels = np.ones((4, 4, 4), dtype=np.uint8)
    valid = labels > 0
    with pytest.raises(ValueError, match="Insufficient"):
        normalization(labels, [labels], labels, ~valid, valid)
    with pytest.raises(ValueError, match="positive finite median"):
        normalization(labels, [np.zeros_like(labels)], labels, valid, valid)


def test_c3_geometry_and_reopen(tmp_path):
    nib = pytest.importorskip("nibabel")
    shape = (16, 16, 8)
    grid = np.eye(4)
    grid[:3, 3] = [10, 20, 30]
    label = np.zeros(shape, dtype=np.uint8)
    label[2:14, 2:14, 1:7] = 1
    label[0:2] = 2
    reference = np.where(label == 1, 10.0, 5.0).astype(np.float32)

    def save(path, values, affine):
        img = nib.Nifti1Image(values, affine)
        img.header.set_xyzt_units("mm")
        nib.save(img, path)

    fixed_path, moving_path = tmp_path / "fixed.nii.gz", tmp_path / "moving.nii.gz"
    save(fixed_path, reference, grid)
    mapping = np.eye(4)
    mapping[0, 3] = 3
    save(moving_path, reference, mapping @ grid)
    subject = tmp_path / "subject.json"
    subject.write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "input": {"path": str(fixed_path), "sha256": digest(fixed_path)},
                "reference": {
                    "path": str(moving_path),
                    "sha256": digest(moving_path),
                    "field_strength_t": 0.064,
                    "contrast": "T2w",
                },
            }
        )
    )
    seg = "synthseg-" + "a" * 32
    sf = tmp_path / seg
    sf.mkdir()
    lp = sf / "tissues_native.nii.gz"
    save(lp, label, grid)
    (sf / "provenance.json").write_text(
        json.dumps(
            {
                "version": "synthseg-native-v1",
                "run": seg,
                "input_sha256": digest(fixed_path),
                "sha256": {lp.name: digest(lp)},
            }
        )
    )
    runs = ["acquisition-" + str(i) * 32 for i in range(2)]
    local = np.eye(4)
    local[:3, 3] = [-8, -8, -4]
    for i, run in enumerate(runs):
        folder = tmp_path / run
        folder.mkdir()
        sim = reference * (i + 2)
        save(folder / "reconstructed.nii.gz", sim, local)
        (folder / "provenance.json").write_text(
            json.dumps(
                {
                    "schema": "adelpha-subject-acquisition-v1",
                    "run": run,
                    "level": f"L{i}",
                    "tissue_run": "tissue",
                    "trajectory": "cartesian_3d",
                    "source_sampling_affine_mm": grid.tolist(),
                    "request": {
                        "matrix": 16,
                        "slices": 8,
                        "b0_t": 0.064,
                        "subject_model": {
                            "sha256": digest(fixed_path),
                            "level": f"L{i}",
                            "seg_run": seg,
                        },
                    },
                }
            )
        )
    reg = "registration-" + "b" * 32
    rf = tmp_path / reg
    rf.mkdir()
    rp = rf / "registration.json"
    rp.write_text(
        json.dumps(
            {
                "schema": "adelpha-registration-c2-v1",
                "run": reg,
                "input_sha256": digest(fixed_path),
                "reference_sha256": digest(moving_path),
                "selected_runs": runs,
                "grid_shape": list(shape),
                "grid_affine_mm": grid.tolist(),
                "fixed_to_reference_ras_mm": mapping.tolist(),
            }
        )
    )
    before = rp.read_bytes()
    with pytest.raises(ValueError, match="same contrast"):
        prepare(subject, rp, "T1w")
    result = prepare(subject, rp, "T2w")
    folder = Path(result["folder"])
    assert rp.read_bytes() == before
    assert result["valid_grid_percent"] == 100
    assert [i["wm_median"] for i in result["images"]] == [10, 20, 30]
    reference_result = nib.load(folder / "reference_normalized.nii.gz")
    np.testing.assert_allclose(reference_result.affine, grid)
    for run in runs:
        np.testing.assert_allclose(
            nib.load(folder / (run + "_normalized.nii.gz")).get_fdata(),
            reference_result.get_fdata(),
        )
    assert reopen(subject, folder / "comparison.json")["run"] == result["run"]
    (folder / "reference.u8").write_bytes(b"tampered")
    with pytest.raises(ValueError, match="checksum"):
        reopen(subject, folder / "comparison.json")
