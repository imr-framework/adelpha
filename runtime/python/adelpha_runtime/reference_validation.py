"""C2: read saved acquisitions and register a measured reference once to anatomy."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import tempfile
import uuid
from pathlib import Path

import numpy as np
from scipy import ndimage
from scipy.spatial.transform import Rotation

RUN = re.compile(r"acquisition-[0-9a-f]{32}")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def digest(path):
    with path.open("rb") as stream:
        h = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def subject_doc(path):
    path = Path(path)
    if not path.is_absolute() or path.name != "subject.json" or path.is_symlink():
        raise ValueError("Choose a saved subject.json.")
    doc = read_json(path)
    if doc.get("schema_version") != "1.0" or not doc.get("input"):
        raise ValueError("Invalid subject manifest.")
    return path, doc


def acquisition(root, doc, run):
    if not RUN.fullmatch(run):
        raise ValueError("Invalid acquisition ID.")
    folder = root / run
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError("Missing or linked acquisition folder.")
    p = read_json(folder / "provenance.json")
    if p.get("schema") == "adelpha-t2w-degradation-v1":
        affine = np.asarray(p["source_sampling_affine_mm"], dtype=float)
        shape = tuple(p["shape"])
        image = folder / "reconstructed.nii.gz"
        if (
            p.get("run") != run
            or p["input_sha256"] != doc["input"]["sha256"]
            or p["reference_sha256"] != (doc.get("reference") or {}).get("sha256")
            or len(shape) != 3
            or any(type(n) is not int or n < 2 for n in shape)
            or np.prod(shape, dtype=float) > 2097152
            or affine.shape != (4, 4)
            or not np.isfinite(affine).all()
            or not np.allclose(affine[3], [0, 0, 0, 1])
            or abs(np.linalg.det(affine[:3, :3])) < 1e-10
            or not image.is_file()
            or image.is_symlink()
        ):
            raise ValueError("Invalid T2w degradation acquisition for this subject.")
        return {
            "run": run,
            "folder": str(folder),
            "level": p["level"],
            "method": "t2w-degradation",
            "shape": list(shape),
            "matrix": shape[0],
            "slices": shape[2],
            "affine": affine.tolist(),
            "field_mT": 1000 * p["request"]["b0_t"],
            "te_ms": None,
            "tr_ms": None,
            "tissue_run": None,
        }
    req = p["request"]
    sm = req["subject_model"]
    if (
        p.get("schema") != "adelpha-subject-acquisition-v1"
        or p.get("run") != run
        or sm["sha256"] != doc["input"]["sha256"]
        or p["level"] != sm["level"]
        or p.get("trajectory") != "cartesian_3d"
    ):
        raise ValueError("Not a reconstructed acquisition of this subject.")
    matrix, slices = int(req["matrix"]), int(req["slices"])
    affine = np.asarray(p["source_sampling_affine_mm"], dtype=float)
    if (
        matrix < 2
        or slices < 2
        or matrix * matrix * slices > 1048576
        or affine.shape != (4, 4)
        or not np.isfinite(affine).all()
        or not np.allclose(affine[3], [0, 0, 0, 1])
        or not np.allclose(affine[:3, :3], np.diag(np.diag(affine)[:3]))
        or np.any(np.diag(affine)[:3] <= 0)
        or not (folder / "reconstructed.nii.gz").is_file()
        or (folder / "reconstructed.nii.gz").is_symlink()
    ):
        raise ValueError("Invalid or unsupported acquisition geometry.")
    return {
        "run": run,
        "level": p["level"],
        "folder": str(folder),
        "matrix": matrix,
        "slices": slices,
        "field_mT": 1000 * req["b0_t"],
        "te_ms": p.get("effective_te_ms"),
        "tr_ms": req.get("tr_ms"),
        "tissue_run": p["tissue_run"],
        "affine": affine.tolist(),
    }


def run_shape(run):
    return tuple(run.get("shape", (run["matrix"], run["matrix"], run["slices"])))


def reconstruction_affine(run):
    affine = np.asarray(run["affine"]).copy()
    if run.get("method") != "t2w-degradation":
        affine[:3, 3] = -affine[:3, :3] @ (np.array(run_shape(run)) // 2)
    return affine


def discover(path):
    path, doc = subject_doc(path)
    runs, skipped = [], []
    for folder in sorted(path.parent.glob("acquisition-*")):
        try:
            runs.append(acquisition(path.parent, doc, folder.name))
        except (OSError, ValueError, KeyError, TypeError) as exc:
            skipped.append({"run": folder.name, "reason": str(exc)})
    return {"runs": runs, "skipped": skipped}


def _scaled(data):
    finite = data[np.isfinite(data)]
    if not finite.size:
        raise ValueError("Image has no finite samples.")
    lo, hi = np.percentile(finite, [1, 99])
    if hi <= lo:
        raise ValueError("Image has no usable intensity range for registration.")
    return np.clip(
        (np.nan_to_num(data, nan=lo, posinf=hi, neginf=lo) - lo) / (hi - lo), 0, 1
    )


def rigid_register(fixed, fa, moving, ma):
    """Return fixed-world -> moving-world rigid map; MI on sampled anatomy.

    Center initialization, bounded 6-DOF search, coarse-to-fine image sampling.
    No scaling, warping, or optimization against a simulated image.
    """
    fixed, moving = _scaled(fixed), _scaled(moving)
    fc = fa[:3, :3] @ ((np.array(fixed.shape) - 1) / 2) + fa[:3, 3]
    mc = ma[:3, :3] @ ((np.array(moving.shape) - 1) / 2) + ma[:3, 3]
    inv_ma = np.linalg.inv(ma)

    def transform(p):
        r = Rotation.from_rotvec(p[:3]).as_matrix()
        t = np.eye(4)
        t[:3, :3] = r
        t[:3, 3] = mc + p[3:] - r @ fc
        return t

    def objective(p, world, fv):
        m = inv_ma @ transform(p)
        xyz = m[:3, :3] @ world + m[:3, 3, None]
        inside = np.all(
            (xyz >= 0) & (xyz <= np.array(moving.shape)[:, None] - 1), axis=0
        )
        overlap = inside.mean()
        if overlap < 0.3:
            return 10 + (1 - overlap)
        mv = ndimage.map_coordinates(moving, xyz[:, inside], order=1, prefilter=False)
        hist, _, _ = np.histogram2d(fv[inside], mv, bins=32, range=((0, 1), (0, 1)))
        hist = ndimage.gaussian_filter(hist, 0.6)
        prob = hist / hist.sum()
        independent = prob.sum(1)[:, None] * prob.sum(0)[None, :]
        mask = prob > 0
        mi = np.sum(prob[mask] * np.log(prob[mask] / independent[mask]))
        return -float(mi) + (1 - overlap)

    params = np.zeros(6)
    stages = []
    bounds = [(-0.35, 0.35)] * 3 + [(-35, 35)] * 3
    for spacing in (4.0, 2.0):
        stride = np.maximum(
            1, np.rint(spacing / np.linalg.norm(fa[:3, :3], axis=0)).astype(int)
        )
        coords = np.array(
            np.meshgrid(
                *(np.arange(0, n, s) for n, s in zip(fixed.shape, stride, strict=True)),
                indexing="ij",
            )
        ).reshape(3, -1)
        fv = fixed[tuple(coords)]
        # Keep background near anatomy as well as tissue; the whole empty FOV
        # must not dominate the metric.
        nonzero = fixed > 0.04
        support = ndimage.binary_dilation(nonzero, iterations=2)
        keep = support[tuple(coords)]
        coords, fv = coords[:, keep], fv[keep]
        if len(fv) < 50:
            raise ValueError("Insufficient anatomical samples for registration.")
        if len(fv) > 80000:
            subset = np.random.default_rng(0).choice(len(fv), 80000, replace=False)
            coords, fv = coords[:, subset], fv[subset]
        world = fa[:3, :3] @ coords + fa[:3, 3, None]
        before = objective(params, world, fv)
        # Local deterministic search avoids large discontinuous MI jumps on
        # sparse coarse grids. Each stage halves physical step sizes.
        cost = before
        for scale in (1.0, 0.5, 0.25):
            steps = np.array([0.06] * 3 + [spacing] * 3) * scale
            for _ in range(20):
                best, best_cost = params, cost
                for axis in [3, 4, 5, 0, 1, 2]:
                    for sign in (-1, 1):
                        candidate = params.copy()
                        candidate[axis] += sign * steps[axis]
                        if not bounds[axis][0] <= candidate[axis] <= bounds[axis][1]:
                            continue
                        value = objective(candidate, world, fv)
                        if value < best_cost - 1e-6:
                            best, best_cost = candidate, value
                if best_cost >= cost:
                    break
                params, cost = best, best_cost
        after = objective(params, world, fv)
        stages.append(
            {
                "spacing_mm": spacing,
                "cost_before": float(before),
                "cost_after": float(after),
            }
        )
    if stages[-1]["cost_after"] >= 10:
        raise ValueError("Insufficient physical overlap after registration.")
    return transform(params), stages


def register(path, runs):
    import nibabel as nib
    from nibabel.processing import resample_from_to

    path, doc = subject_doc(path)
    if (
        not doc.get("reference")
        or not runs
        or len(runs) > 100
        or len(set(runs)) != len(runs)
    ):
        raise ValueError(
            "Select a saved reference and one or more unique acquisitions."
        )
    selected = [acquisition(path.parent, doc, run) for run in runs]
    anchor = selected[0]
    for run in selected:
        if run.get("method") != anchor.get("method"):
            raise ValueError("Select runs with the same simulation method.")
        if run_shape(run) != run_shape(anchor) or not np.allclose(
            run["affine"], anchor["affine"], atol=1e-5, rtol=0
        ):
            raise ValueError(
                "Select runs on the same acquisition grid. Different grids require separate comparisons."
            )

    for run in selected:
        img = nib.load(Path(run["folder"]) / "reconstructed.nii.gz")
        expected_shape = run_shape(run)
        expected_local = reconstruction_affine(run)
        if (
            img.shape != expected_shape
            or not np.allclose(img.affine, expected_local, atol=1e-4, rtol=0)
            or img.header.get_xyzt_units()[0] != "mm"
        ):
            raise ValueError(
                "Reconstructed NIfTI does not match saved acquisition geometry."
            )

    def load(entry):
        source = Path(entry["path"])
        if digest(source) != entry["sha256"]:
            raise ValueError("Source image changed since the subject was saved.")
        img = nib.load(source)
        affine = np.array(img.affine, dtype=float)
        if (
            len(img.shape) != 3
            or not np.isfinite(affine).all()
            or not (img.header["sform_code"] or img.header["qform_code"])
            or img.header.get_xyzt_units()[0] != "mm"
            or abs(np.linalg.det(affine[:3, :3])) < 1e-10
        ):
            raise ValueError(
                "Registration requires 3D NIfTI with valid coded millimetre geometry."
            )
        return img

    fixed, moving = load(doc["input"]), load(doc["reference"])
    mapping, stages = rigid_register(
        fixed.get_fdata(dtype=np.float32),
        fixed.affine,
        moving.get_fdata(dtype=np.float32),
        moving.affine,
    )
    grid = np.asarray(anchor["affine"])
    shape = run_shape(anchor)
    # Resample reference in source-anatomy physical coordinates; the saved
    # simulation uses scanner-local origin, NOT the subject-world origin.
    resampled = resample_from_to(moving, (shape, mapping @ grid), order=1).get_fdata(
        dtype=np.float32
    )
    image = nib.Nifti1Image(resampled, grid)
    image.header.set_xyzt_units("mm")
    run = "registration-" + uuid.uuid4().hex
    final = path.parent / run
    record = {
        "schema": "adelpha-registration-c2-v1",
        "run": run,
        "folder": str(final),
        "reference_path": str(final / "registered_reference.nii.gz"),
        "selected_runs": runs,
        "input_sha256": doc["input"]["sha256"],
        "reference_sha256": doc["reference"]["sha256"],
        "fixed_to_reference_ras_mm": mapping.tolist(),
        "reference_to_fixed_ras_mm": np.linalg.inv(mapping).tolist(),
        "grid_affine_mm": grid.tolist(),
        "grid_shape": list(shape),
        "stages": stages,
        "method": "rigid MI, multiscale bounded coordinate search; linear reference interpolation",
        "status": "review required; not quantitative validation",
    }
    with tempfile.TemporaryDirectory(dir=path.parent, prefix=".registration-") as tmp:
        work = Path(tmp)
        nib.save(image, work / "registered_reference.nii.gz")
        (work / "registration.json").write_text(
            json.dumps(record, indent=2), encoding="utf-8"
        )
        work.rename(final)
    return record


def review_registration(path, registration):
    """Build display-only common-grid review from an existing rigid transform."""
    import nibabel as nib
    from nibabel.processing import resample_from_to

    path, doc = subject_doc(path)
    source = Path(registration)
    if (
        source.name != "registration.json"
        or source.parent.parent != path.parent
        or not re.fullmatch(r"registration-[0-9a-f]{32}", source.parent.name)
        or source.is_symlink()
        or source.parent.is_symlink()
    ):
        raise ValueError(
            "Choose registration.json in this subject's registration folder."
        )
    record = read_json(source)
    if (
        record.get("schema") != "adelpha-registration-c2-v1"
        or record.get("run") != source.parent.name
        or record["input_sha256"] != doc["input"]["sha256"]
        or record["reference_sha256"] != doc["reference"]["sha256"]
    ):
        raise ValueError("Registration does not match the current subject.")
    runs = [acquisition(path.parent, doc, run) for run in record["selected_runs"]]
    if not runs:
        raise ValueError("Registration has no acquisitions.")
    shape = tuple(record["grid_shape"])
    grid = np.asarray(record["grid_affine_mm"], dtype=float)
    mapping = np.asarray(record["fixed_to_reference_ras_mm"], dtype=float)
    if (
        any(shape != run_shape(r) or not np.allclose(grid, r["affine"]) for r in runs)
        or mapping.shape != (4, 4)
        or not np.isfinite(mapping).all()
        or not np.allclose(mapping[3], [0, 0, 0, 1])
        or not np.allclose(mapping[:3, :3].T @ mapping[:3, :3], np.eye(3), atol=1e-5)
        or not np.isclose(np.linalg.det(mapping[:3, :3]), 1)
    ):
        raise ValueError("Invalid saved rigid registration or acquisition grid.")

    def load(entry):
        original = Path(entry["path"])
        if digest(original) != entry["sha256"]:
            raise ValueError("Source image changed since registration.")
        image = nib.load(original)
        if (
            len(image.shape) != 3
            or image.header.get_xyzt_units()[0] != "mm"
            or not (image.header["sform_code"] or image.header["qform_code"])
        ):
            raise ValueError("Review requires coded millimetre geometry.")
        return image

    fixed, moving = load(doc["input"]), load(doc["reference"])

    def sample(image, target, order=1):
        return resample_from_to(image, (shape, target), order=order).get_fdata(
            dtype=np.float32
        )

    fixed_data = sample(fixed, grid)
    before = sample(moving, grid)
    after = sample(moving, mapping @ grid)
    support = nib.Nifti1Image(np.ones(moving.shape, dtype=np.uint8), moving.affine)
    before_support = sample(support, grid, 0) > 0.5
    after_support = sample(support, mapping @ grid, 0) > 0.5

    # One intensity window for both reference views; independently window the
    # high-field anatomy because T1/T2 contrast differs. Display only.
    def window(values):
        finite = values[np.isfinite(values)]
        if not finite.size:
            raise ValueError("No finite review samples.")
        lo, hi = np.percentile(finite, [1, 99])
        return float(lo), float(max(hi, lo + 1e-8))

    fixed_window = window(fixed.get_fdata(dtype=np.float32))
    reference_window = window(moving.get_fdata(dtype=np.float32))

    def pixels(values, limits):
        lo, hi = limits
        return np.rint(
            255 * np.clip((np.nan_to_num(values, nan=lo) - lo) / (hi - lo), 0, 1)
        ).astype(np.uint8)

    center = grid[:3, :3] @ ((np.array(shape) - 1) / 2) + grid[:3, 3]
    displacement = mapping[:3, :3] @ center + mapping[:3, 3] - center
    folder = source.parent / ("review-" + uuid.uuid4().hex)
    result = {
        "registration": record,
        "folder": str(folder),
        "shape": list(shape),
        "spacing": np.linalg.norm(grid[:3, :3], axis=0).tolist(),
        "rotation_xyz_deg": Rotation.from_matrix(mapping[:3, :3])
        .as_euler("xyz", degrees=True)
        .tolist(),
        "center_displacement_mm": displacement.tolist(),
        "reference_fov_before_percent": float(100 * before_support.mean()),
        "reference_fov_after_percent": float(100 * after_support.mean()),
        "fixed_window": fixed_window,
        "reference_window": reference_window,
        "files": {
            key: str(folder / (key + ".u8")) for key in ("fixed", "before", "after")
        },
    }
    with tempfile.TemporaryDirectory(dir=source.parent, prefix=".review-") as tmp:
        work = Path(tmp)
        for key, data, limits in (
            ("fixed", fixed_data, fixed_window),
            ("before", before, reference_window),
            ("after", after, reference_window),
        ):
            out = pixels(data, limits)
            if key == "before":
                out[~before_support] = 0
            if key == "after":
                out[~after_support] = 0
            (work / (key + ".u8")).write_bytes(out.tobytes(order="F"))
        (work / "review.json").write_text(
            json.dumps(result, indent=2), encoding="utf-8"
        )
        work.rename(folder)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--subject", required=True)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--runs")
    group.add_argument("--degrade")
    group.add_argument("--dicom-import")
    group.add_argument("--review")
    group.add_argument("--prepare")
    group.add_argument("--comparison")
    group.add_argument("--metrics")
    group.add_argument("--saved-metrics")
    group.add_argument("--export")
    parser.add_argument("--destination")
    parser.add_argument("--export-options")
    parser.add_argument("--contrast")
    args = parser.parse_args(argv)
    try:
        if args.dicom_import:
            from .dicom_import import run

            result = run(json.loads(args.dicom_import))
        elif args.degrade:
            from .t2w_degradation import run

            result = run(args.subject, json.loads(args.degrade))
        elif args.export:
            from .validation_export import export

            result = export(
                args.subject,
                args.export,
                args.destination,
                json.loads(args.export_options),
            )
        elif args.metrics or args.saved_metrics:
            from .comparison_metrics import evaluate, reopen_metrics

            result = (
                evaluate(args.subject, args.metrics)
                if args.metrics
                else reopen_metrics(args.subject, args.saved_metrics)
            )
        elif args.prepare or args.comparison:
            from .comparison import prepare, reopen

            result = (
                prepare(args.subject, args.prepare, args.contrast)
                if args.prepare
                else reopen(args.subject, args.comparison)
            )
        else:
            result = (
                review_registration(args.subject, args.review)
                if args.review
                else (
                    discover(args.subject)
                    if args.runs is None
                    else register(args.subject, json.loads(args.runs))
                )
            )
        print(json.dumps(result))
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, ImportError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0
