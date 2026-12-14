"""Local SynthSeg adapter. Only the saved anatomical input enters inference."""

import argparse
import csv
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

import nibabel as nib
import numpy as np
from nibabel.processing import resample_from_to

# FreeSurfer segmentation IDs. These are provisional classes, not relaxometry.
GROUPS = {
    1: ("Cerebral WM", [2, 41]),
    2: ("Cortex", [3, 42]),
    3: ("CSF", [4, 5, 14, 15, 24, 43, 44]),
    4: ("Deep GM", [10, 11, 12, 13, 26, 28, 49, 50, 51, 52, 58, 60]),
    5: ("Cerebellar WM", [7, 46]),
    6: ("Cerebellar GM", [8, 47]),
    7: ("Brainstem", [16]),
    8: ("Hippocampus / amygdala", [17, 18, 53, 54]),
}
VERSION = "synthseg-native-v1"


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1048576), b""):
            h.update(chunk)
    return h.hexdigest()


def validate_grid(img):
    if len(img.shape) != 3 or np.prod(img.shape, dtype=object) > 128 * 1024**2:
        raise ValueError("Expected a single 3D volume within the viewer size limit.")
    if not (img.header["sform_code"] or img.header["qform_code"]):
        raise ValueError("Missing coded spatial transform.")
    if (
        not np.isfinite(img.affine).all()
        or abs(np.linalg.det(img.affine[:3, :3])) < 1e-10
    ):
        raise ValueError("Invalid spatial transform.")
    if img.header.get_xyzt_units()[0] not in ("mm", "unknown"):
        raise ValueError("Convert spatial units to mm before segmentation.")


def classify(source, folder):
    img = nib.load(folder / "synthseg.nii.gz")
    validate_grid(img)
    labels = np.asarray(img.dataobj)
    if (
        not np.isfinite(labels).all()
        or labels.min() < 0
        or labels.max() > 65535
        or not np.array_equal(labels, np.rint(labels))
    ):
        raise ValueError("Invalid SynthSeg label values.")
    # Nearest neighbour in physical coordinates, no registration or intensity windowing.
    aligned = resample_from_to(img, (source.shape, source.affine), order=0)
    ids = np.asarray(aligned.dataobj, dtype=np.uint16)
    lut = np.full(65536, 9, dtype=np.uint8)
    lut[0] = 0
    for code, (_, members) in GROUPS.items():
        lut[members] = code
    tissue = lut[ids]
    if not np.any((tissue > 0) & (tissue < 9)):
        raise ValueError(
            "No recognized brain labels overlap the input. Check transforms."
        )
    for name, data in [("labels_native", ids), ("tissues_native", tissue)]:
        output = nib.Nifti1Image(data, source.affine)
        output.header.set_xyzt_units(source.header.get_xyzt_units()[0])
        output.header.set_intent("label")
        nib.save(output, folder / (name + ".nii.gz"))
    # x varies fastest, as in the existing datasetVolume.ts preview.
    (folder / "overlay.u8").write_bytes(tissue.tobytes(order="F"))
    return np.bincount(tissue.ravel(), minlength=10).tolist()


def external_environment():
    """Do not inject frozen-runtime libraries or Python paths into FreeSurfer."""
    env = os.environ.copy()
    for key in ("LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"):
        if getattr(sys, "frozen", False):
            original = env.pop(key + "_ORIG", None)
            if original is None:
                env.pop(key, None)
            else:
                env[key] = original
    for key in ("PYTHONHOME", "PYTHONPATH", "VIRTUAL_ENV"):
        env.pop(key, None)
    return env


def locate_freesurfer(env, mac_base=Path("/Applications/freesurfer")):
    """Respect configured FreeSurfer; also discover standard macOS installations."""
    home = env.get("FREESURFER_HOME")
    if home:
        root = Path(home).expanduser().resolve()
        exe = root / "bin" / "mri_synthseg"
        if not exe.is_file() or not os.access(exe, os.X_OK):
            raise ValueError(f"mri_synthseg missing in FREESURFER_HOME: {root}")
        return str(exe), root, True
    exe = shutil.which("mri_synthseg", path=env.get("PATH", ""))
    if exe:
        root = Path(exe).resolve().parent.parent
        return exe, root, False
    if sys.platform == "darwin":
        base = mac_base
        candidates = [
            p
            for p in [base, *sorted(base.glob("*"))]
            if (p / "bin" / "mri_synthseg").is_file()
            and os.access(p / "bin" / "mri_synthseg", os.X_OK)
            and (p / "SetUpFreeSurfer.sh").is_file()
        ]
        if len(candidates) == 1:
            root = candidates[0]
            return str(root / "bin" / "mri_synthseg"), root, True
        if len(candidates) > 1:
            raise ValueError(
                "Multiple FreeSurfer installations found. Set FREESURFER_HOME and launch Adelpha from that terminal."
            )
    raise ValueError(
        "mri_synthseg missing. Install FreeSurfer, configure its license and restart Adelpha. For a custom location, set FREESURFER_HOME before launch."
    )


def freesurfer_command(args, root, setup, env):
    if not setup:
        return args
    env["FREESURFER_HOME"] = str(root)
    script = root / "SetUpFreeSurfer.sh"
    if not script.is_file():
        raise ValueError(f"FreeSurfer setup script missing: {script}")
    # Pass the path and every argument positionally, including spaces.
    return [
        "/bin/bash",
        "--noprofile",
        "--norc",
        "-c",
        'source "$1" || exit $?; shift; exec "$@"',
        "adelpha-synthseg",
        str(script),
        *args,
    ]


def preflight():
    """Probe the external CLI without reading a subject or running inference."""
    env = external_environment()
    exe, root, setup = locate_freesurfer(env)
    command = freesurfer_command([exe, "--help"], root, setup, env)
    try:
        proc = subprocess.run(
            command,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=60,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ValueError(
            "FreeSurfer setup timed out. Check the installation in Terminal."
        ) from exc
    except OSError as exc:
        raise ValueError(f"Unable to launch mri_synthseg: {exc}") from exc
    help_text = proc.stdout.decode(errors="replace")
    required = ("--i", "--o", "--cpu", "--threads", "--qc", "--vol", "--robust")
    if proc.returncode or not all(flag in help_text for flag in required):
        raise ValueError(
            "FreeSurfer mri_synthseg could not report the required options. "
            "Check the FreeSurfer installation, license and terminal setup. "
            + help_text[-1000:]
        )
    return str(root)


def run(subject, expected, mode="standard"):
    if mode not in ("standard", "robust"):
        raise ValueError("Invalid segmentation mode.")
    if subject.name != "subject.json" or subject.is_symlink():
        raise ValueError("Choose a saved subject.json.")
    doc = json.loads(subject.read_text(encoding="utf-8"))
    entry = doc["input"]
    path = Path(entry["path"])
    if (
        doc.get("schema_version") != "1.0"
        or not path.is_absolute()
        or not path.name.lower().endswith((".nii", ".nii.gz"))
    ):
        raise ValueError("Invalid subject or anatomical input.")
    if entry["sha256"] != expected or digest(path) != expected:
        raise ValueError("Anatomical image changed. Reopen and save the subject.")
    source = nib.load(path)
    validate_grid(source)
    geometry = entry["geometry"]
    if (
        list(source.shape) != geometry["dims"]
        or geometry.get("affine") is None
        or not np.allclose(source.affine, geometry["affine"], rtol=1e-5, atol=1e-4)
    ):
        raise ValueError(
            "Saved and loaded geometry disagree. Check NIfTI qform and sform."
        )
    env = external_environment()
    exe, freesurfer_root, setup = locate_freesurfer(env)
    start = time.monotonic()
    run_id = "synthseg-" + uuid.uuid4().hex
    root = subject.parent
    with tempfile.TemporaryDirectory(dir=root, prefix=".segment-") as temp:
        work = Path(temp)
        # A private copy avoids writing beside the original or depending on its basename.
        local = work / (
            "input.nii.gz" if path.name.lower().endswith(".gz") else "input.nii"
        )
        shutil.copyfile(path, local)
        if digest(local) != expected:
            raise ValueError("Input changed during import.")
        args = [
            exe,
            "--i",
            str(local),
            "--o",
            str(work / "synthseg.nii.gz"),
            "--cpu",
            "--threads",
            "4",
            "--qc",
            str(work / "qc.csv"),
            "--vol",
            str(work / "volumes.csv"),
        ]
        if mode == "robust":
            args.append("--robust")
        command = freesurfer_command(args, freesurfer_root, setup, env)
        proc = subprocess.run(
            command,
            env=env,
            cwd=work,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=1800,
            check=False,
        )
        local.unlink()
        (work / "inference.log").write_bytes(proc.stdout)
        if proc.returncode:
            raise ValueError(
                "SynthSeg failed. Check FreeSurfer setup and license. "
                + proc.stdout.decode(errors="replace")[-1000:]
            )
        summaries = {}
        for name in ("qc.csv", "volumes.csv"):
            with (work / name).open(encoding="utf-8-sig") as f:
                rows = list(csv.reader(f))
            if len(rows) != 2 or len(rows[1]) < 2 or len(rows[0]) != len(rows[1]):
                raise ValueError("Incomplete " + name)
            keys = [key.strip() for key in rows[0][1:]]
            values = [float(value) for value in rows[1][1:]]
            if len(set(keys)) != len(keys) or not np.isfinite(values).all():
                raise ValueError("Invalid values in " + name)
            if min(values) < 0 or (name == "qc.csv" and max(values) > 1):
                raise ValueError("Invalid range in " + name)
            summaries[name] = [
                {"region": key, "value": value}
                for key, value in zip(keys, values, strict=True)
            ]
        counts = classify(source, work)
        if (
            digest(path) != expected
            or json.loads(subject.read_text(encoding="utf-8"))["input"] != entry
        ):
            raise ValueError("Subject changed during segmentation. Reopen and retry.")
        stamp = freesurfer_root / "build-stamp.txt"
        report = {
            "version": VERSION,
            "run": run_id,
            "mode": mode,
            "qc": summaries["qc.csv"],
            "volumes_mm3": summaries["volumes.csv"],
            "input_sha256": expected,
            "field_strength_t": entry["field_strength_t"],
            "contrast": entry["contrast"],
            "dims": list(source.shape),
            "affine": source.affine.tolist(),
            "spatial_units": source.header.get_xyzt_units()[0],
            "command": [arg.replace(str(work), "<work>") for arg in command],
            "freesurfer_home": str(freesurfer_root),
            "executable_sha256": digest(Path(exe)),
            "freesurfer": stamp.read_text().strip() if stamp.is_file() else "unknown",
            "elapsed_s": round(time.monotonic() - start, 2),
            "counts": counts,
            "classes": {
                0: "Background",
                **{k: v[0] for k, v in GROUPS.items()},
                9: "Other / unmapped",
            },
            "label_groups": GROUPS,
            "sha256": {p.name: digest(p) for p in work.iterdir() if p.is_file()},
        }
        payload = json.dumps(report, indent=2)
        (work / "provenance.json").write_text(payload, encoding="utf-8")
        work.rename(root / run_id)
    # Publish the pointer only after all outputs pass validation.
    pointer = root / ("." + run_id + ".json")
    pointer.write_text(payload, encoding="utf-8")
    pointer.replace(root / ("adelpha-synthseg-" + expected + ".json"))
    return run_id


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--check", action="store_true", help="Check FreeSurfer without loading images"
    )
    parser.add_argument("--subject", type=Path)
    parser.add_argument("--sha256")
    parser.add_argument("--mode", choices=["standard", "robust"], default="standard")
    options = parser.parse_args(argv)
    try:
        if options.check:
            print(preflight())
        else:
            if options.subject is None or options.sha256 is None:
                parser.error("--subject and --sha256 are required for inference")
            print(run(options.subject, options.sha256, options.mode))
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        subprocess.TimeoutExpired,
        nib.filebasedimages.ImageFileError,
    ) as err:
        print(str(err), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
