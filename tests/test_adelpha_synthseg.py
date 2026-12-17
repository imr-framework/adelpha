import json
import os
import sys
from pathlib import Path

import nibabel as nib
import numpy as np
import pytest

from runtime.python.adelpha_runtime import synthseg as adapter


@pytest.fixture
def subject(tmp_path, monkeypatch):
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    # A fake CLI exercises real subprocess, NIfTI I/O and resampling, not inference.
    exe = tmp_path / "mri_synthseg"
    exe.write_text(
        f"#!{sys.executable}\n"
        + """
import sys,os
from pathlib import Path
import numpy as np
import nibabel as nib
def file(flag):
    return Path(sys.argv[sys.argv.index(flag)+1])
if '--help' in sys.argv:
    if os.getenv('FAKE_HELP_FAIL'):
        sys.exit('Missing inference dependency')
    print('--i --o --cpu --threads --qc --vol --robust')
    sys.exit(0)
assert '--cpu' in sys.argv
assert ('--robust' in sys.argv) == bool(os.getenv('FAKE_ROBUST'))
assert nib.load(file('--i')).shape==(3,2,2)
if os.getenv('FAKE_FAIL'):
    sys.exit('Model failure')
labels=np.zeros((5,2,2),dtype=np.int16)
labels[4,0,0]=2
labels[2,0,0]=42
labels[0,0,0]=43
labels[0,1,1]=111
a=np.diag([-1.,1.,1.,1.])
a[0,3]=4
nib.save(nib.Nifti1Image(labels,a),file('--o'))
for f in ('--qc','--vol'):
    file(f).write_text('subject,value\\\\ninput,0.9\\\\n')
""".replace("\\\\n", "\\n")
    )
    exe.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])
    path = tmp_path / "original image.nii.gz"
    img = nib.Nifti1Image(
        np.ones((3, 2, 2), dtype=np.float32), np.diag([2.0, 1.0, 1.0, 1.0])
    )
    img.header.set_xyzt_units("mm")
    nib.save(img, path)
    doc = tmp_path / "subject.json"
    fingerprint = adapter.digest(path)
    doc.write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "input": {
                    "path": str(path),
                    "sha256": fingerprint,
                    "field_strength_t": 0.064,
                    "contrast": "T2w",
                    "geometry": {
                        "dims": list(img.shape),
                        "affine": img.affine.tolist(),
                    },
                },
                "reference": {"path": "must-never-be-read.nii"},
            }
        )
    )
    return doc, fingerprint


def test_native_alignment_and_labels(subject):
    doc, checksum = subject
    output = doc.parent / adapter.run(doc, checksum)
    native = nib.load(output / "labels_native.nii.gz")
    np.testing.assert_allclose(native.affine, np.diag([2.0, 1.0, 1.0, 1.0]))
    np.testing.assert_array_equal(native.get_fdata()[:, 0, 0], [2, 42, 43])
    tissue = nib.load(output / "tissues_native.nii.gz").get_fdata()
    np.testing.assert_array_equal(tissue[:, 0, 0], [1, 2, 3])
    assert tissue[2, 1, 1] == 9
    np.testing.assert_array_equal(
        np.fromfile(output / "overlay.u8", dtype=np.uint8), tissue.ravel(order="F")
    )
    assert adapter.digest(doc.parent / "original image.nii.gz") == checksum
    assert (
        json.loads((output / "provenance.json").read_text())["input_sha256"] == checksum
    )


def test_failed_rerun_preserves_result(subject, monkeypatch):
    doc, checksum = subject
    run = adapter.run(doc, checksum)
    monkeypatch.setenv("FAKE_FAIL", "1")
    with pytest.raises(ValueError, match="Model failure"):
        adapter.run(doc, checksum)
    assert (
        json.loads(next(doc.parent.glob("adelpha-synthseg-*.json")).read_text())["run"]
        == run
    )
    assert not list(doc.parent.glob(".segment-*"))


def test_wrong_input(subject):
    doc, _ = subject
    with pytest.raises(ValueError, match="changed"):
        adapter.run(doc, "0" * 64)


def test_bad_grid(subject):
    doc, checksum = subject
    record = json.loads(doc.read_text())
    record["input"]["geometry"]["affine"][0][3] = 3
    doc.write_text(json.dumps(record))
    with pytest.raises(ValueError, match="geometry"):
        adapter.run(doc, checksum)


def test_missing_tool(subject, monkeypatch):
    monkeypatch.setenv("PATH", "")
    monkeypatch.setattr(adapter.sys, "platform", "linux")
    with pytest.raises(ValueError, match="mri_synthseg missing"):
        adapter.run(*subject)


@pytest.mark.skipif(
    not os.environ.get("ADELPHA_TEST_SUBJECT"),
    reason="Set ADELPHA_TEST_SUBJECT for local FreeSurfer inference",
)
def test_real_model(tmp_path):
    source = Path(os.environ["ADELPHA_TEST_SUBJECT"])
    doc = tmp_path / "subject.json"
    doc.write_bytes(source.read_bytes())
    record = json.loads(doc.read_text())
    output = tmp_path / adapter.run(doc, record["input"]["sha256"])
    image = nib.load(record["input"]["path"])
    tissue = nib.load(output / "tissues_native.nii.gz")
    assert tissue.shape == image.shape
    np.testing.assert_allclose(tissue.affine, image.affine, atol=1e-4)
    assert {1, 2, 3}.issubset(np.unique(tissue.get_fdata()))


def test_robust_mode_and_metrics(subject, monkeypatch):
    doc, checksum = subject
    monkeypatch.setenv("FAKE_ROBUST", "1")
    folder = doc.parent / adapter.run(doc, checksum, "robust")
    record = json.loads((folder / "provenance.json").read_text())
    assert record["mode"] == "robust"
    assert "--robust" in record["command"]
    assert record["qc"] == [{"region": "value", "value": 0.9}]
    assert record["volumes_mm3"] == [{"region": "value", "value": 0.9}]
    assert (folder / "inference.log").is_file()


def test_rejects_invalid_mode(subject):
    with pytest.raises(ValueError, match="Invalid segmentation mode"):
        adapter.run(*subject, mode="other")


def test_configured_freesurfer_setup_with_spaces(subject, monkeypatch):
    doc, checksum = subject
    home = doc.parent / "FreeSurfer install"
    (home / "bin").mkdir(parents=True)
    exe = home / "bin" / "mri_synthseg"
    exe.write_bytes((doc.parent / "mri_synthseg").read_bytes())
    exe.chmod(0o700)
    (home / "SetUpFreeSurfer.sh").write_text("export FAKE_ROBUST=1\n")
    monkeypatch.setenv("FREESURFER_HOME", str(home))
    result = doc.parent / adapter.run(doc, checksum, "robust")
    report = json.loads((result / "provenance.json").read_text())
    assert report["freesurfer_home"] == str(home)
    assert "--robust" in report["command"]


def test_frozen_external_environment(monkeypatch):
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setenv("LD_LIBRARY_PATH", "/bundled")
    monkeypatch.setenv("LD_LIBRARY_PATH_ORIG", "/original")
    monkeypatch.setenv("DYLD_LIBRARY_PATH", "/bundled")
    monkeypatch.setenv("PYTHONPATH", "/bundled")
    monkeypatch.setenv("PYTHONHOME", "/bundled")
    env = adapter.external_environment()
    assert env["LD_LIBRARY_PATH"] == "/original"
    assert "DYLD_LIBRARY_PATH" not in env
    assert "PYTHONPATH" not in env
    assert "PYTHONHOME" not in env


def test_runtime_cli_dispatch(subject):
    import subprocess

    doc, checksum = subject
    root = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "adelpha_runtime",
            "segment-anatomy",
            "--subject",
            str(doc),
            "--sha256",
            checksum,
            "--mode",
            "standard",
        ],
        cwd=root / "runtime" / "python",
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert (doc.parent / result.stdout.strip() / "provenance.json").is_file()


def test_preflight_no_inference_or_subject_access(subject):
    doc, _ = subject
    doc.unlink()
    assert adapter.preflight()
    assert not list(doc.parent.glob("synthseg-*"))


def test_preflight_failed_help(subject, monkeypatch):
    monkeypatch.setenv("FAKE_HELP_FAIL", "1")
    with pytest.raises(ValueError, match="Missing inference dependency"):
        adapter.preflight()


def test_preflight_missing(monkeypatch):
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    monkeypatch.setenv("PATH", "")
    monkeypatch.setattr(adapter.sys, "platform", "linux")
    with pytest.raises(ValueError, match="Install FreeSurfer"):
        adapter.preflight()


@pytest.mark.parametrize(
    "kind", ["missing", "nonexecutable", "setup_missing", "setup_failure"]
)
def test_configured_installation_errors(tmp_path, monkeypatch, kind):
    home = tmp_path / "fs"
    (home / "bin").mkdir(parents=True)
    exe = home / "bin" / "mri_synthseg"
    if kind != "missing":
        exe.write_text("#!/bin/sh\necho --i --o --cpu --threads --qc --vol --robust\n")
        exe.chmod(0o600 if kind == "nonexecutable" else 0o700)
    if kind == "setup_failure":
        (home / "SetUpFreeSurfer.sh").write_text("return 1\n")
    monkeypatch.setenv("FREESURFER_HOME", str(home))
    with pytest.raises(ValueError):
        adapter.preflight()


@pytest.mark.parametrize("count", [0, 1, 2])
def test_mac_discovery(tmp_path, monkeypatch, count):
    monkeypatch.setattr(adapter.sys, "platform", "darwin")
    for i in range(count):
        root = tmp_path / str(i)
        (root / "bin").mkdir(parents=True)
        exe = root / "bin" / "mri_synthseg"
        exe.touch()
        exe.chmod(0o700)
        (root / "SetUpFreeSurfer.sh").touch()
    if count == 1:
        exe, root, setup = adapter.locate_freesurfer({"PATH": ""}, tmp_path)
        assert root == tmp_path / "0"
        assert setup and Path(exe).is_file()
    else:
        with pytest.raises(ValueError, match="Multiple" if count else "missing"):
            adapter.locate_freesurfer({"PATH": ""}, tmp_path)


def test_preflight_timeout(subject, monkeypatch):
    import subprocess

    def timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired("mri_synthseg", 60)

    monkeypatch.setattr(adapter.subprocess, "run", timeout)
    with pytest.raises(ValueError, match="timed out"):
        adapter.preflight()


@pytest.mark.parametrize(
    "filename,value",
    [
        ("qc.csv", "nan"),
        ("qc.csv", "1.1"),
        ("qc.csv", "-0.1"),
        ("volumes.csv", "-1"),
        ("volumes.csv", "inf"),
    ],
)
def test_invalid_output_does_not_publish(subject, monkeypatch, filename, value):
    doc, checksum = subject
    original = adapter.subprocess.run

    def corrupt(*args, **kwargs):
        result = original(*args, **kwargs)
        (kwargs["cwd"] / filename).write_text(f"subject,region\ninput,{value}\n")
        return result

    monkeypatch.setattr(adapter.subprocess, "run", corrupt)
    with pytest.raises(ValueError, match="Invalid"):
        adapter.run(doc, checksum)
    assert not list(doc.parent.glob("adelpha-synthseg-*.json"))
    assert not list(doc.parent.glob(".segment-*"))


@pytest.mark.parametrize("value", [-1, 1.5, 65536, float("nan"), 0])
def test_rejects_bad_label_map(tmp_path, value):
    source = nib.Nifti1Image(np.ones((2, 2, 2)), np.eye(4))
    labels = np.full(source.shape, value, dtype=np.float32)
    nib.save(nib.Nifti1Image(labels, np.eye(4)), tmp_path / "synthseg.nii.gz")
    with pytest.raises(ValueError, match="Invalid SynthSeg|No recognized"):
        adapter.classify(source, tmp_path)


def test_successful_reruns_preserve_both_versions(subject):
    doc, checksum = subject
    first = adapter.run(doc, checksum)
    second = adapter.run(doc, checksum)
    assert first != second
    for name in (first, second):
        root = doc.parent / name
        manifest = json.loads((root / "provenance.json").read_text())
        for filename, digest in manifest["sha256"].items():
            assert adapter.digest(root / filename) == digest
    assert (
        json.loads(next(doc.parent.glob("adelpha-synthseg-*.json")).read_text())["run"]
        == second
    )


def test_runtime_cli_preflight(subject):
    import subprocess

    root = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        [sys.executable, "-m", "adelpha_runtime", "segment-anatomy", "--check"],
        cwd=root / "runtime" / "python",
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip()
    assert not list(subject[0].parent.glob("synthseg-*"))
