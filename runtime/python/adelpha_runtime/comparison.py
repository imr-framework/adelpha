"""C3: common-grid comparison preparation, without fitting the reference."""

from __future__ import annotations

import json
import re
import tempfile
import uuid
from pathlib import Path

import numpy as np
from scipy import ndimage

from .reference_validation import (
    acquisition,
    digest,
    read_json,
    reconstruction_affine,
    run_shape,
    subject_doc,
)

CONTRASTS = {"T1w", "T2w", "T2w SPACE", "FLAIR"}


def normalization(reference, simulations, labels, wm_core, valid):
    """One common anatomical mask; independent scalar WM medians, no fitting."""
    arrays = [reference, *simulations]
    valid = valid & np.logical_and.reduce([np.isfinite(a) for a in arrays])
    brain = valid & (labels >= 1) & (labels <= 8)
    wm = brain & (labels == 1) & wm_core
    if np.count_nonzero(wm) < 20:
        raise ValueError(
            "Insufficient common eroded cerebral WM (minimum 20 voxels). Check coverage and segmentation."
        )
    medians = [float(np.median(a[wm])) for a in arrays]
    if any(not np.isfinite(m) or m <= 0 for m in medians):
        raise ValueError(
            "WM normalization requires a positive finite median in every image."
        )
    normalized = []
    for data, median in zip(arrays, medians, strict=True):
        out = np.zeros(data.shape, dtype=np.float32)
        out[valid] = data[valid] / median
        if not np.isfinite(out).all():
            raise ValueError("Nonfinite normalized intensities.")
        normalized.append(out)
    return valid, brain, wm, medians, normalized


def _registration(subject, registration):
    path, doc = subject_doc(subject)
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
        raise ValueError("Registration does not match current subject.")
    ids = record["selected_runs"]
    if not ids or len(ids) > 100 or len(set(ids)) != len(ids):
        raise ValueError("Invalid registration acquisition selection.")
    runs = [acquisition(path.parent, doc, run) for run in ids]
    shape = tuple(record["grid_shape"])
    grid = np.asarray(record["grid_affine_mm"], dtype=float)
    mapping = np.asarray(record["fixed_to_reference_ras_mm"], dtype=float)
    if (
        grid.shape != (4, 4)
        or not np.isfinite(grid).all()
        or any(
            shape != run_shape(r)
            or not np.allclose(grid, r["affine"], atol=1e-5, rtol=0)
            for r in runs
        )
        or mapping.shape != (4, 4)
        or not np.isfinite(mapping).all()
        or not np.allclose(mapping[3], [0, 0, 0, 1])
        or not np.allclose(mapping[:3, :3].T @ mapping[:3, :3], np.eye(3), atol=1e-5)
        or not np.isclose(np.linalg.det(mapping[:3, :3]), 1)
    ):
        raise ValueError("Invalid registration transform or common grid.")
    return path, doc, source, record, runs, shape, grid, mapping


def prepare(subject, registration, contrast):
    import nibabel as nib
    from nibabel.processing import resample_from_to

    path, doc, source, record, runs, shape, grid, mapping = _registration(
        subject, registration
    )
    if contrast not in CONTRASTS or contrast != doc["reference"].get("contrast"):
        raise ValueError(
            "Confirm the selected simulated acquisitions have the same contrast as the measured reference."
        )
    if any(
        not np.isclose(
            r["field_mT"], 1000 * float(doc["reference"]["field_strength_t"])
        )
        for r in runs
    ):
        raise ValueError("Acquisition field does not match measured reference field.")
    if len(runs) * int(np.prod(shape)) > 8 * 1048576:
        raise ValueError(
            "Comparison exceeds the batch memory guard. Select fewer acquisitions."
        )

    def load(entry):
        p = Path(entry["path"])
        if digest(p) != entry["sha256"]:
            raise ValueError("Source image changed since registration.")
        return checked_image(p)

    def checked_image(p):
        img = nib.load(p)
        if (
            len(img.shape) != 3
            or img.header.get_xyzt_units()[0] != "mm"
            or not (img.header["sform_code"] or img.header["qform_code"])
            or not np.isfinite(img.affine).all()
            or abs(np.linalg.det(img.affine[:3, :3])) < 1e-10
        ):
            raise ValueError("Expected coded millimetre 3D image geometry.")
        return img

    fixed, moving = load(doc["input"]), load(doc["reference"])

    def sample(img, target, order):
        return resample_from_to(
            img, (shape, target), order=order, mode="constant", cval=0
        ).get_fdata(dtype=np.float32)

    degradation = all(r.get("method") == "t2w-degradation" for r in runs)
    seg_id = labels_path = None
    if degradation:
        labels = np.zeros(shape, dtype=np.uint8)
        wm_core = np.zeros(shape, dtype=bool)
    else:
        provenances = [read_json(Path(r["folder"]) / "provenance.json") for r in runs]
        segs = {p["request"]["subject_model"]["seg_run"] for p in provenances}
        if len(segs) != 1:
            raise ValueError(
                "Selected acquisitions must share the same anatomical segmentation."
            )
        seg_id = segs.pop()
        if not re.fullmatch(r"synthseg-[0-9a-f]{32}", seg_id):
            raise ValueError("Invalid segmentation ID.")
        seg_folder = path.parent / seg_id
        if seg_folder.is_symlink():
            raise ValueError("Linked segmentation not supported.")
        seg_record = read_json(seg_folder / "provenance.json")
        labels_path = seg_folder / "tissues_native.nii.gz"
        if (
            seg_record.get("version") != "synthseg-native-v1"
            or seg_record.get("run") != seg_id
            or seg_record["input_sha256"] != doc["input"]["sha256"]
            or labels_path.is_symlink()
            or digest(labels_path) != seg_record["sha256"][labels_path.name]
        ):
            raise ValueError("Segmentation provenance or checksum mismatch.")
        label_img = checked_image(labels_path)
        native_labels = np.asarray(label_img.dataobj)
        if (
            native_labels.shape != fixed.shape
            or not np.allclose(label_img.affine, fixed.affine)
            or not np.isfinite(native_labels).all()
            or not np.isin(native_labels, np.arange(10)).all()
        ):
            raise ValueError("Invalid native tissue labels.")

        labels = sample(label_img, grid, 0).astype(np.uint8)
        # Pad with background so erosion does not treat array edges as tissue.
        spacing = np.linalg.norm(label_img.affine[:3, :3], axis=0)
        native_wm = native_labels == 1
        core = (
            ndimage.distance_transform_edt(np.pad(native_wm, 1), sampling=spacing)[
                1:-1, 1:-1, 1:-1
            ]
            > 2.0
        )
        wm_core = (
            sample(nib.Nifti1Image(core.astype(np.uint8), label_img.affine), grid, 0)
            > 0.5
        )
    native_ref = moving.get_fdata(dtype=np.float32)
    finite = np.isfinite(native_ref)
    reference = sample(
        nib.Nifti1Image(np.where(finite, native_ref, 0), moving.affine),
        mapping @ grid,
        1,
    )
    # Require full interpolation support, not merely nearest-voxel coverage.
    valid = (
        sample(
            nib.Nifti1Image(finite.astype(np.float32), moving.affine), mapping @ grid, 1
        )
        >= 1 - 1e-6
    )
    fixed_finite = np.isfinite(fixed.get_fdata(dtype=np.float32))
    valid &= (
        sample(nib.Nifti1Image(fixed_finite.astype(np.float32), fixed.affine), grid, 1)
        >= 1 - 1e-6
    )
    simulations = []
    acquisition_hashes = {}
    for run in runs:
        image = checked_image(Path(run["folder"]) / "reconstructed.nii.gz")
        local = reconstruction_affine(run)
        if image.shape != shape or not np.allclose(
            image.affine, local, atol=1e-4, rtol=0
        ):
            raise ValueError("Reconstructed image differs from recorded scanner grid.")
        simulations.append(image.get_fdata(dtype=np.float32))
        acquisition_hashes[run["run"]] = {
            name: digest(Path(run["folder"]) / name)
            for name in ("reconstructed.nii.gz", "provenance.json")
        }
    if degradation:
        sampled_input = sample(fixed, grid, 1)
        positive = sampled_input[valid & (sampled_input > 0)]
        if not positive.size:
            raise ValueError(
                "No positive source foreground in the common field of view."
            )
        foreground = sampled_input > 0.10 * np.percentile(positive, 95)
        valid &= np.logical_and.reduce(
            [np.isfinite(a) for a in [reference, *simulations]]
        )
        brain = valid & foreground
        if np.count_nonzero(brain) < 20:
            raise ValueError("Insufficient common source foreground.")
        wm = wm_core
        medians = [float(np.median(a[brain])) for a in [reference, *simulations]]
        if any(not np.isfinite(m) or m <= 0 for m in medians):
            raise ValueError(
                "Foreground normalization requires positive medians. Review alignment and coverage."
            )
        normalized = [
            np.where(valid, a / m, 0).astype(np.float32)
            for a, m in zip([reference, *simulations], medians, strict=True)
        ]
    else:
        valid, brain, wm, medians, normalized = normalization(
            reference, simulations, labels, wm_core, valid
        )
    # Same display window for every image; metrics must use the float volumes.
    peak = float(np.percentile(normalized[0][brain], 99.5))
    if not np.isfinite(peak) or peak <= 0:
        raise ValueError("Invalid reference display range.")
    out_id = "comparison-" + uuid.uuid4().hex
    folder = source.parent / out_id
    result = {
        "schema": "adelpha-comparison-c3-v1",
        "run": out_id,
        "folder": str(folder),
        "registration": str(source),
        "registration_sha256": digest(source),
        "input_sha256": doc["input"]["sha256"],
        "reference_sha256": doc["reference"]["sha256"],
        "selected_runs": record["selected_runs"],
        "source_acquisition_sha256": acquisition_hashes,
        "segmentation": seg_id,
        "segmentation_sha256": digest(labels_path) if labels_path else None,
        "contrast_confirmed_by_user": contrast,
        "shape": list(shape),
        "spacing": np.linalg.norm(grid[:3, :3], axis=0).tolist(),
        "grid_affine_mm": grid.tolist(),
        "normalization": "per-image median in identical common native-eroded cerebral WM ROI",
        "erosion_mm": 2.0,
        "interpolation": "reference linear, labels nearest; simulations unchanged grid",
        "valid_voxels": int(valid.sum()),
        "brain_voxels": int(brain.sum()),
        "wm_voxels": int(wm.sum()),
        "valid_grid_percent": float(100 * valid.mean()),
        "display_peak": peak,
        "images": [],
        "sha256": {},
        "limitations": "source-derived tissue ROIs, not independent anatomical masks; no PSF matching, no denoising, no bias correction; native acquisitions preserved",
    }
    if degradation:
        result.update(
            method="t2w-degradation",
            normalization="per-image median in common source foreground",
            erosion_mm=0,
            interpolation="reference and source foreground input linear; simulations unchanged grid",
            limitations="Source foreground threshold: 10% of the sampled positive source 95th percentile. Includes nonbrain signal when present. Reference apparent SNR was used for calibration. Tissue metrics unavailable.",
        )
    with tempfile.TemporaryDirectory(dir=source.parent, prefix=".comparison-") as tmp:
        work = Path(tmp)

        def save(name, data):
            img = nib.Nifti1Image(data, grid)
            img.header.set_xyzt_units("mm")
            nib.save(img, work / name)

        for name, data in (
            ("valid_mask", valid),
            ("brain_mask", brain),
            ("wm_normalization_mask", wm),
        ):
            save(name + ".nii.gz", data.astype(np.uint8))
        save("tissue_labels.nii.gz", labels)
        ids = ["reference", *[r["run"] for r in runs]]
        raw = [reference, *simulations]
        for i, (key, data, norm, median) in enumerate(
            zip(ids, raw, normalized, medians, strict=True)
        ):
            raw_name, norm_name, preview_name = (
                key + "_raw.nii.gz",
                key + "_normalized.nii.gz",
                key + ".u8",
            )
            save(raw_name, data)
            save(norm_name, norm)
            pixels = np.rint(255 * np.clip(norm / peak, 0, 1)).astype(np.uint8)
            (work / preview_name).write_bytes(pixels.tobytes(order="F"))
            result["images"].append(
                {
                    "id": key,
                    "label": "Measured reference" if i == 0 else runs[i - 1]["level"],
                    "wm_median": median,
                    "raw": raw_name,
                    "normalized": norm_name,
                    "preview": preview_name,
                }
            )
        result["sha256"] = {p.name: digest(p) for p in work.iterdir()}
        (work / "comparison.json").write_text(
            json.dumps(result, indent=2), encoding="utf-8"
        )
        work.rename(folder)
    return result


def reopen(subject, comparison):
    path, doc = subject_doc(subject)
    source = Path(comparison)
    if (
        source.name != "comparison.json"
        or source.parent.parent.parent != path.parent
        or not re.fullmatch(r"comparison-[0-9a-f]{32}", source.parent.name)
        or source.is_symlink()
        or source.parent.is_symlink()
        or source.parent.parent.is_symlink()
    ):
        raise ValueError("Choose comparison.json inside this subject.")
    result = read_json(source)
    registration = source.parent.parent / "registration.json"
    _, _, _, record, _, shape, grid, _ = _registration(subject, registration)
    if (
        result.get("schema") != "adelpha-comparison-c3-v1"
        or result["run"] != source.parent.name
        or result["input_sha256"] != doc["input"]["sha256"]
        or result["reference_sha256"] != doc["reference"]["sha256"]
        or result["registration_sha256"] != digest(registration)
        or result["selected_runs"] != record["selected_runs"]
        or tuple(result["shape"]) != shape
        or not np.allclose(result["grid_affine_mm"], grid)
        or result["contrast_confirmed_by_user"] != doc["reference"].get("contrast")
    ):
        raise ValueError("Comparison provenance mismatch.")
    expected = ["reference", *record["selected_runs"]]
    if [image["id"] for image in result["images"]] != expected:
        raise ValueError("Comparison image list mismatch.")
    for image in result["images"]:
        for key, suffix in (
            ("preview", ".u8"),
            ("raw", "_raw.nii.gz"),
            ("normalized", "_normalized.nii.gz"),
        ):
            if image[key] != image["id"] + suffix or image[key] not in result["sha256"]:
                raise ValueError("Invalid comparison file name.")
    for name in (
        "valid_mask.nii.gz",
        "brain_mask.nii.gz",
        "wm_normalization_mask.nii.gz",
        "tissue_labels.nii.gz",
    ):
        if name not in result["sha256"]:
            raise ValueError("Missing comparison mask.")
    for name, sha in result["sha256"].items():
        file = source.parent / name
        if Path(name).name != name or file.is_symlink() or digest(file) != sha:
            raise ValueError("Comparison file checksum mismatch.")
    result["folder"] = str(source.parent)
    return result
