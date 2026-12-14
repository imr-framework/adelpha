import json

import nibabel as nib
import numpy as np
import pytest

from runtime.python.adelpha_runtime.tissue_properties import model as m


def test_lut_and_proxies():
    lut, checksum = m.load_lut()
    with pytest.raises(ValueError, match="proxy approval"):
        m.selected_constants(lut, 64, [0, 1, 2, 3], False)
    vals, evidence = m.selected_constants(lut, 64, [0, 1, 2, 3], True)
    np.testing.assert_allclose(vals[1], [259, 81.3, 0.6217, 0.0007])
    np.testing.assert_allclose(vals[2], [393, 108, 0.8487, 0.00089])
    assert vals[3][0] == 3695
    assert len(checksum) == 64
    assert evidence["csf"]["T1"]["status"] == "field_proxy"


def test_unknown_label_and_field():
    lut, _ = m.load_lut()
    with pytest.raises(ValueError, match="Unmapped"):
        m.selected_constants(lut, 64, [0, 9], True)
    with pytest.raises(ValueError, match="exact supported"):
        m.selected_constants(lut, 63, [0, 1], True)


@pytest.mark.parametrize("n,k", [(5, 2), (7, 3), (12, 4), (4, 4), (1, 1)])
def test_conservative_overlap(n, k):
    mat = m.overlap_matrix(n, k).toarray()
    np.testing.assert_allclose(mat.sum(1), 1, atol=1e-6)
    np.testing.assert_allclose(mat.sum(0), k / n, atol=1e-6)


def test_grid_centre_and_extent():
    a = np.diag([-1.0, 2.0, 3.0, 1.0])
    a[:3, 3] = [10, 20, 30]
    source = (7, 9, 5)
    target, dst = m.grid(source, a, 4)
    np.testing.assert_allclose(
        nib.affines.apply_affine(a, (np.array(source) - 1) / 2),
        nib.affines.apply_affine(dst, (np.array(target) - 1) / 2),
    )
    np.testing.assert_allclose(
        nib.affines.apply_affine(a, [-0.5] * 3),
        nib.affines.apply_affine(dst, [-0.5] * 3),
    )


def test_partial_volume_and_volume_conservation():
    labels = np.array([1, 2, 2, 0, 0]).reshape(5, 1, 1)
    frac = m.fractions_from_labels(labels, [0, 1, 2], (2, 1, 1))
    np.testing.assert_allclose(frac[:, 0, 0, 0], [0, 0.4, 0.6], atol=1e-6)
    np.testing.assert_allclose(frac.sum((1, 2, 3)) * 2.5, [2, 1, 2], atol=1e-6)


def fixture_model(cv=0, noise=0):
    fractions = np.ones((3, 8, 8, 8), dtype=np.float32)
    fractions[0] *= 0
    fractions[1] *= 0.6
    fractions[2] *= 0.4
    constants = {
        1: np.array([259, 81.3, 0.6217, 0.0007], dtype=np.float32),
        2: np.array([3695, 1584, 1, 0.00318], dtype=np.float32),
    }
    return (
        fractions,
        constants,
        {"tr": 2000, "te": 80, "seed": 7, "cv": cv, "smooth_mm": 2, "noise": noise},
    )


def test_l4_component_signal_matches_analytic_and_differs_from_l3():
    f, c, o = fixture_model()
    lv, _ = m.build_levels(f, c, np.ones(3), **o)
    se = lambda x: x[2] * (1 - np.exp(-2000 / x[0])) * np.exp(-80 / x[1])
    expected = 0.6 * se(c[1]) + 0.4 * se(c[2])
    np.testing.assert_allclose(lv["L4"]["signal"], expected, rtol=1e-6)
    assert not np.allclose(lv["L3"]["signal"], lv["L4"]["signal"])
    np.testing.assert_array_equal(lv["L0"]["signal"], lv["L1"]["signal"])
    np.testing.assert_array_equal(lv["L1"]["signal"], lv["L2"]["signal"])


def test_reproducibility_and_smoothness():
    f, c, o = fixture_model(0.05)
    lv, _ = m.build_levels(f, c, np.ones(3), **o)
    lv2, _ = m.build_levels(f, c, np.ones(3), **o)
    for l in m.LEVELS:
        for k in lv[l]:
            np.testing.assert_array_equal(lv[l][k], lv2[l][k])
    rough = lambda a: np.mean(np.diff(a, axis=0) ** 2)
    assert rough(lv["L2"]["T1"]) < rough(lv["L1"]["T1"])


def test_same_noise_and_pure_components():
    f, c, o = fixture_model(noise=0.01)
    f[1] = 1
    f[2] = 0
    lv, _ = m.build_levels(f, c, np.ones(3), **o)
    for l in m.LEVELS:
        np.testing.assert_array_equal(lv[l]["signal"], lv["L0"]["signal"])
        np.testing.assert_array_equal(lv[l]["noisy"], lv["L0"]["noisy"])
    assert not np.array_equal(lv["L0"]["signal"], lv["L0"]["noisy"])


@pytest.fixture
def subject(tmp_path):
    a = np.diag([1.0, 1.0, 1.0, 1.0])
    source = tmp_path / "input.nii.gz"
    img = nib.Nifti1Image(np.ones((5, 4, 3), np.float32), a)
    img.header.set_xyzt_units("mm")
    nib.save(img, source)
    checksum = m.digest(source)
    doc = tmp_path / "subject.json"
    doc.write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "input": {
                    "path": str(source),
                    "sha256": checksum,
                    "geometry": {"dims": [5, 4, 3], "affine": a.tolist()},
                },
                "reference": {"path": "never read"},
            }
        )
    )
    run = "synthseg-" + "a" * 32
    folder = tmp_path / run
    folder.mkdir()
    labels = np.ones(img.shape, np.uint8)
    labels[2:4] = 2
    labels[4:] = 3
    seg = nib.Nifti1Image(labels, a)
    seg.header.set_xyzt_units("mm")
    p = folder / "tissues_native.nii.gz"
    nib.save(seg, p)
    rec = {"run": run, "input_sha256": checksum, "sha256": {p.name: m.digest(p)}}
    (folder / "provenance.json").write_text(json.dumps(rec))
    (tmp_path / f"adelpha-synthseg-{checksum}.json").write_text(json.dumps(rec))
    return doc, checksum, run


def test_saved_outputs_roundtrip_and_failed_rerun(subject):
    doc, checksum, seg = subject
    rid = m.build(*subject, allow_proxies=True)
    root = doc.parent / rid
    r = json.loads((root / "provenance.json").read_text())
    assert r["seg_run"] == seg and r["field_mT"] == 64
    assert len(r["sha256"]) == 68
    for l in m.LEVELS:
        for p in m.VIEWS:
            assert m.digest(root / f"{l}_{p}.u8") == r["sha256"][f"{l}_{p}.u8"]
            image = nib.load(root / f"{l}_{p}.nii.gz")
            assert list(image.shape) == r["dims"]
            np.testing.assert_allclose(image.affine, r["affine"], atol=1e-6)
    assert nib.load(root / "L4_components.nii.gz").shape[-2:] == (3, 4)
    with pytest.raises(ValueError, match="proxy approval"):
        m.build(*subject)
    pointer = doc.parent / f"adelpha-tissue-{seg}.json"
    assert json.loads(pointer.read_text())["run"] == rid
    rid2 = m.build(*subject, allow_proxies=True, seed=8)
    assert rid2 != rid and root.is_dir()
    assert m.digest(doc.parent / "input.nii.gz") == checksum


def test_tampered_segmentation_rejected(subject):
    doc, _, seg = subject
    (doc.parent / seg / "tissues_native.nii.gz").write_bytes(b"tampered")
    with pytest.raises(ValueError, match="checksum"):
        m.build(*subject, allow_proxies=True)
    assert not list(doc.parent.glob("tissue-*"))


def test_anisotropic_axial_spacing():
    # Native axis 0 is superior/inferior, so slice thickness applies there.
    a = np.array([[0, 1, 0, 0], [0, 0, 1, 0], [1, 0, 0, 0], [0, 0, 0, 1]], dtype=float)
    target, dst = m.grid((20, 20, 20), a, 2, 5)
    assert target == (4, 10, 10)
    np.testing.assert_allclose(nib.affines.voxel_sizes(dst), [5, 2, 2])
