"""B1 tissue ablation model. Ideal independent-compartment spin echo, not MRZero."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import tempfile
import uuid
from importlib.resources import files
from pathlib import Path

import nibabel as nib
import numpy as np
import yaml
from scipy.ndimage import gaussian_filter
from scipy.sparse import csr_matrix

from ..synthseg import digest, validate_grid

PROPS = ("T1", "T2", "PD", "ADC")
VIEWS = (*PROPS, "signal", "noisy")
LEVELS = ("L0", "L1", "L2", "L3", "L4")
FIELDS = (47, 48, 50, 64, 200, 300, 500, 550, 1500, 3000)
LUT_NAME = "adelpha_brain_mr_lut_v0.1.yaml"
UNITS = {
    "T1": "ms",
    "T2": "ms",
    "PD": "relative to CSF",
    "ADC": "mm2/s",
    "signal": "relative amplitude",
    "noisy": "relative amplitude",
}


def load_lut():
    raw = files(__package__).joinpath("brain", LUT_NAME).read_bytes()
    lut = yaml.safe_load(raw)
    if lut.get("schema_version") != "0.1.0" or tuple(lut["fields_mT"]) != FIELDS:
        raise ValueError("Unsupported tissue LUT.")
    return lut, hashlib.sha256(raw).hexdigest()


def selected_constants(lut, field, codes, allow_proxies):
    if type(field) is not int or field not in FIELDS:
        raise ValueError("Choose an exact supported field strength in mT.")
    grouped = lut["synthseg_group_map"]
    constants, provenance = {}, {}
    for code in codes:
        if code == 0:
            continue
        if code not in grouped or code == 9:
            raise ValueError(
                "Unmapped segmentation labels. Review before tissue modeling."
            )
        tissue = grouped[code]
        values, entries = [], {}
        for prop in PROPS:
            entry = lut["fields"][field][tissue][prop]
            v = entry["value"]
            if (
                isinstance(v, bool)
                or not isinstance(v, (int, float))
                or not math.isfinite(v)
                or v <= 0
            ):
                raise ValueError(f"Missing or invalid {tissue} {prop}.")
            if (
                entry["status"] not in ("measured", "derived_measurement")
                and not allow_proxies
            ):
                raise ValueError(f"{tissue} {prop} requires explicit proxy approval.")
            if not entry["evidence"] or any(
                k not in lut["observations"]
                or lut["observations"][k]["source"] not in lut["sources"]
                for k in entry["evidence"]
            ):
                raise ValueError(f"Missing {tissue} {prop} evidence.")
            entries[prop] = entry
            values.append(v)
        constants[code] = np.array(values, dtype=np.float32)
        provenance[tissue] = entries
    return constants, provenance


def overlap_matrix(n_in, n_out):
    """Exact 1D overlap of source and destination voxel intervals, preserving FOV."""
    data, rows, cols = [], [], []
    step = n_in / n_out
    for i in range(n_out):
        lo, hi = i * step, (i + 1) * step
        for j in range(max(0, math.floor(lo)), min(n_in, math.ceil(hi))):
            w = max(0, min(hi, j + 1) - max(lo, j)) / step
            if w > 0:
                rows.append(i)
                cols.append(j)
                data.append(w)
    return csr_matrix(
        (np.asarray(data, dtype=np.float32), (rows, cols)), shape=(n_out, n_in)
    )


def volume_average(data, matrices):
    result = data.astype(np.float32, copy=False)
    for axis, matrix in enumerate(matrices):
        moved = np.moveaxis(result, axis, 0)
        shape = moved.shape
        result = np.moveaxis(
            (matrix @ moved.reshape(shape[0], -1)).reshape(matrix.shape[0], *shape[1:]),
            0,
            axis,
        )
    return result


def grid(shape, affine, voxel_mm, slice_mm=None):
    spacing = nib.affines.voxel_sizes(affine)
    if not np.isfinite(spacing).all() or np.any(spacing <= 0):
        raise ValueError("Invalid source spacing.")
    # Preserve cell support / physical extent rather than shifting the first centre.
    requested = np.full(3, voxel_mm, dtype=float)
    if slice_mm is not None:
        # Native axis most aligned with anatomical superior/inferior.
        requested[np.argmax(np.abs(affine[2, :3] / spacing))] = slice_mm
    target = tuple(
        max(1, min(n, math.ceil(n * s / v)))
        for n, s, v in zip(shape, spacing, requested, strict=True)
    )
    if math.prod(target) > 2_000_000:
        raise ValueError("Target grid exceeds two million voxels. Increase voxel size.")
    ratio = np.asarray(shape) / target
    mapping = np.eye(4)
    mapping[:3, :3] = np.diag(ratio)
    mapping[:3, 3] = (ratio - 1) / 2
    return target, affine @ mapping


def fractions_from_labels(labels, codes, target):
    mats = [overlap_matrix(n, m) for n, m in zip(labels.shape, target, strict=True)]
    fractions = np.stack([volume_average(labels == code, mats) for code in codes])
    if not np.allclose(fractions.sum(0), 1, atol=2e-5):
        raise ValueError("Fraction conservation failed.")
    return fractions / fractions.sum(0)


def sample_fields(constants, fractions, spacing, seed, cv, smooth_mm):
    """Shared random innovations for independent and correlated ablations.

    CV and Gaussian smoothing scale are exploration settings, not measured
    within-tissue variance. Each parameter has independent innovations.
    """
    rng = np.random.default_rng(seed)
    shape = fractions.shape[1:]
    independent, correlated = [], []
    sigma = np.sqrt(np.log1p(cv**2))
    for values in constants.values():
        i, c = [], []
        for value in values:
            z = rng.standard_normal(shape, dtype=np.float32)
            # Use a global field, mask only in downstream composition. No across-tissue mixing.
            smooth = gaussian_filter(
                z, np.asarray([smooth_mm] * 3) / spacing, mode="reflect"
            )
            std = float(smooth.std())
            smooth = (
                (smooth - smooth.mean()) / std if std > 1e-7 else np.zeros_like(smooth)
            )
            i.append((value * np.exp(sigma * z - sigma**2 / 2)).astype(np.float32))
            c.append((value * np.exp(sigma * smooth - sigma**2 / 2)).astype(np.float32))
        independent.append(np.stack(i))
        correlated.append(np.stack(c))
    return np.stack(independent), np.stack(correlated)


def spin_echo(maps, tr, te):
    t1, t2, pd, _ = maps
    # Zero is a mask convention; avoid division by zero.
    return np.where(
        pd > 0,
        pd
        * (-np.expm1(-tr / np.maximum(t1, 1e-6)))
        * np.exp(-te / np.maximum(t2, 1e-6)),
        0,
    ).astype(np.float32)


def build_levels(fractions, constants, spacing, *, tr, te, seed, cv, smooth_mm, noise):
    # codes and constants are ordered consistently, with background code 0 first.
    shape = fractions.shape[1:]
    keys = list(constants)
    dominant = fractions.argmax(0)
    independent, correlated = sample_fields(
        constants, fractions, spacing, seed, cv, smooth_mm
    )
    l0 = np.zeros((4, *shape), np.float32)
    l1 = l0.copy()
    l2 = l0.copy()
    for k, key in enumerate(keys):
        use = dominant == k + 1
        l0[:, use] = constants[key][:, None]
        l1[:, use] = independent[k][:, use]
        l2[:, use] = correlated[k][:, use]
    # Volume averaging of relaxation parameters is the deliberate L3 approximation.
    # PD includes fractional occupancy; relaxation/ADC averaged only over tissue.
    tissue = fractions[1:]
    occupancy = tissue.sum(0)
    l3 = np.sum(correlated * tissue[:, None, ...], axis=0)
    for p in (0, 1, 3):
        l3[p] = np.divide(
            l3[p], occupancy, out=np.zeros_like(l3[p]), where=occupancy > 0
        )
    l4_signal = np.sum(
        np.stack([spin_echo(p, tr, te) for p in correlated]) * tissue, axis=0
    )
    # Ideal zero-phase components, complex sum before magnitude. Shared receiver noise.
    rng = np.random.default_rng(np.random.SeedSequence([seed, 1]))
    additive = noise * (
        rng.standard_normal(shape, dtype=np.float32)
        + 1j * rng.standard_normal(shape, dtype=np.float32)
    )
    result = {}
    for level, maps in zip(LEVELS, (l0, l1, l2, l3, l3), strict=True):
        signal = l4_signal if level == "L4" else spin_echo(maps, tr, te)
        complex_signal = signal.astype(np.complex64)
        result[level] = dict(zip(PROPS, maps, strict=True)) | {
            "signal": np.abs(complex_signal),
            "noisy": np.abs(complex_signal + additive),
            "complex": complex_signal,
        }
    return result, correlated


def validate_options(field, voxel_mm, slice_mm, tr, te, seed, cv, smooth_mm, noise):
    if type(field) is not int or field not in FIELDS:
        raise ValueError("Unsupported target field.")
    bounds = [
        (voxel_mm, 0.5, 20),
        (slice_mm, 0.5, 20),
        (tr, 10, 30000),
        (te, 0.1, 3000),
        (cv, 0, 0.5),
        (smooth_mm, 0.1, 30),
        (noise, 0, 1),
    ]
    if (
        any(not math.isfinite(x) or not lo <= x <= hi for x, lo, hi in bounds)
        or te >= tr
    ):
        raise ValueError(
            "Invalid model settings. Require TE < TR and bounded parameters."
        )
    if type(seed) is not int or not 0 <= seed < 2**32:
        raise ValueError("Seed must be an unsigned 32-bit integer.")


def build(
    subject,
    expected,
    seg_run,
    *,
    field=64,
    voxel_mm=2.5,
    slice_mm=5.0,
    tr=2000,
    te=80,
    seed=2026,
    cv=0.05,
    smooth_mm=3.0,
    noise=0.0,
    allow_proxies=False,
):
    validate_options(field, voxel_mm, slice_mm, tr, te, seed, cv, smooth_mm, noise)
    if (
        not subject.is_absolute()
        or subject.name != "subject.json"
        or subject.is_symlink()
        or not re.fullmatch("[0-9a-f]{64}", expected)
        or not re.fullmatch("synthseg-[0-9a-f]{32}", seg_run)
    ):
        raise ValueError("Invalid saved subject or segmentation run.")
    doc = json.loads(subject.read_text())
    if doc.get("schema_version") != "1.0" or doc["input"]["sha256"] != expected:
        raise ValueError("Subject changed. Save and segment again.")
    input_file = Path(doc["input"]["path"])
    if digest(input_file) != expected:
        raise ValueError("Input image changed.")
    seg = subject.parent / seg_run
    active = subject.parent / f"adelpha-synthseg-{expected}.json"
    if json.loads(active.read_text())["run"] != seg_run:
        raise ValueError("Segmentation no longer current. Reopen subject.")
    record = json.loads((seg / "provenance.json").read_text())
    path = seg / "tissues_native.nii.gz"
    if (
        record["run"] != seg_run
        or record["input_sha256"] != expected
        or digest(path) != record["sha256"]["tissues_native.nii.gz"]
    ):
        raise ValueError("Segmentation identity or checksum mismatch.")
    img = nib.load(path)
    validate_grid(img)
    if img.header.get_xyzt_units()[0] != "mm":
        raise ValueError(
            "Confirm source spatial units are millimetres before modeling."
        )
    if list(img.shape) != doc["input"]["geometry"]["dims"] or not np.allclose(
        img.affine, doc["input"]["geometry"]["affine"], atol=1e-4, rtol=1e-5
    ):
        raise ValueError("Segmentation geometry mismatch.")
    labels = np.asarray(img.dataobj)
    if (
        not np.isfinite(labels).all()
        or np.any(labels != np.rint(labels))
        or np.any((labels < 0) | (labels > 9))
    ):
        raise ValueError("Invalid tissue labels.")
    codes = [0, *[int(x) for x in np.unique(labels) if x != 0]]
    if len(codes) < 2:
        raise ValueError("No brain tissue.")
    lut, lut_hash = load_lut()
    constants, provenance = selected_constants(lut, field, codes, allow_proxies)
    target, affine = grid(img.shape, img.affine, voxel_mm, slice_mm)
    fractions = fractions_from_labels(labels, codes, target)
    levels, components = build_levels(
        fractions,
        constants,
        nib.affines.voxel_sizes(affine),
        tr=tr,
        te=te,
        seed=seed,
        cv=cv,
        smooth_mm=smooth_mm,
        noise=noise,
    )
    # Use fixed display windows over all levels. For signal/noisy also share one scale.
    windows = {
        p: float(max(np.max(d[p]) for d in levels.values())) or 1.0 for p in VIEWS
    }
    windows["signal"] = windows["noisy"] = max(windows["signal"], windows["noisy"])
    run = "tissue-" + uuid.uuid4().hex
    root = subject.parent
    with tempfile.TemporaryDirectory(dir=root, prefix=".tissue-") as tmp:
        work = Path(tmp)
        hashes = {}
        (work / "lut.yaml").write_bytes(
            files(__package__).joinpath("brain", LUT_NAME).read_bytes()
        )
        hashes["lut.yaml"] = digest(work / "lut.yaml")
        if hashes["lut.yaml"] != lut_hash:
            raise ValueError("LUT changed during generation.")

        def save_volume(name, array):
            image = nib.Nifti1Image(
                array.astype(np.complex64 if np.iscomplexobj(array) else np.float32),
                affine,
            )
            image.header.set_xyzt_units("mm")
            nib.save(image, work / name)
            hashes[name] = digest(work / name)

        save_volume("fractions.nii.gz", np.moveaxis(fractions, 0, -1))
        # L4 component maps: axis 3 = component codes[1:], axis 4 = T1,T2,PD,ADC.
        save_volume("L4_components.nii.gz", np.moveaxis(components, (0, 1), (-2, -1)))
        for level, maps in levels.items():
            for p, values in maps.items():
                save_volume(f"{level}_{p}.nii.gz", values)
                if p in VIEWS:
                    name = f"{level}_{p}.u8"
                    (work / name).write_bytes(
                        np.rint(np.clip(values / windows[p], 0, 1) * 255)
                        .astype(np.uint8)
                        .tobytes(order="F")
                    )
                    hashes[name] = digest(work / name)
        report = {
            "schema": "adelpha-tissue-b1-v1",
            "run": run,
            "seg_run": seg_run,
            "input_sha256": expected,
            "seg_sha256": record["sha256"]["tissues_native.nii.gz"],
            "lut_sha256": lut_hash,
            "lut_version": lut["schema_version"],
            "lut_name": LUT_NAME,
            "field_mT": field,
            "dims": list(target),
            "affine": affine.tolist(),
            "spacing": nib.affines.voxel_sizes(affine).tolist(),
            "codes": codes,
            "properties": list(PROPS),
            "windows": windows,
            "units": UNITS,
            "settings": {
                "voxel_mm": voxel_mm,
                "slice_mm": slice_mm,
                "tr_ms": tr,
                "te_ms": te,
                "seed": seed,
                "cv": cv,
                "smooth_sigma_mm": smooth_mm,
                "complex_noise_sd": noise,
                "allow_proxies": allow_proxies,
            },
            "values": provenance,
            "sha256": hashes,
            "model": "ideal-independent-compartment-spin-echo; no encoding, scanner effects, exchange or registration",
        }
        if (
            digest(input_file) != expected
            or json.loads(active.read_text())["run"] != seg_run
            or digest(path) != record["sha256"]["tissues_native.nii.gz"]
        ):
            raise ValueError("Input or segmentation changed during generation.")
        (work / "provenance.json").write_text(json.dumps(report, indent=2))
        work.rename(root / run)
    pointer = root / f".{run}.json"
    pointer.write_text(json.dumps(report, indent=2))
    os.replace(pointer, root / f"adelpha-tissue-{seg_run}.json")
    return run


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--subject", required=True, type=Path)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--seg-run", required=True)
    parser.add_argument("--settings", required=True, help="JSON settings")
    args = parser.parse_args(argv)
    try:
        print(
            build(args.subject, args.sha256, args.seg_run, **json.loads(args.settings))
        )
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.exit(1, str(exc) + "\n")
    return 0
