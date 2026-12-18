"""C4: read-only quantitative evaluation of a saved C3 comparison."""

from __future__ import annotations

import csv
import json
import tempfile
import uuid
from pathlib import Path

import numpy as np
from scipy import ndimage
from scipy.spatial.transform import Rotation
from scipy.stats import wasserstein_distance

from .comparison import reopen
from .reference_validation import digest, read_json


def value(x):
    return float(x) if np.isfinite(x) else None


def ratio(a, b):
    return (
        value(a / b) if np.isfinite(a) and np.isfinite(b) and abs(b) > 1e-12 else None
    )


def row(metric, unit, reference=None, simulation=None, paired=None, note=""):
    delta = (
        None
        if reference is None or simulation is None
        else value(simulation - reference)
    )
    return {
        "metric": metric,
        "unit": unit,
        "reference": reference,
        "simulation": simulation,
        "delta": delta,
        "paired": paired,
        "note": note,
    }


def masked_ssim(reference, simulation, mask, spacing, data_range):
    """3D Gaussian-weighted SSIM; local moments only use valid brain voxels."""
    sigma = 3.0 / np.asarray(spacing, dtype=float)  # mm
    m = mask.astype(np.float64)
    r = np.where(mask, reference, 0).astype(np.float64)
    s = np.where(mask, simulation, 0).astype(np.float64)

    def smooth(x):
        return ndimage.gaussian_filter(x, sigma, mode="constant", cval=0)

    weight = smooth(m)
    den = np.maximum(weight, 1e-12)
    mr, ms = smooth(r) / den, smooth(s) / den
    vr = np.maximum(smooth(r * r) / den - mr * mr, 0)
    vs = np.maximum(smooth(s * s) / den - ms * ms, 0)
    cov = smooth(r * s) / den - mr * ms
    c1, c2 = (0.01 * data_range) ** 2, (0.03 * data_range) ** 2
    score = ((2 * mr * ms + c1) * (2 * cov + c2)) / (
        (mr * mr + ms * ms + c1) * (vr + vs + c2)
    )
    use = mask & (weight >= 0.5)
    return value(np.mean(score[use])) if use.any() else None


def nmi(reference, simulation):
    # Explicit fixed normalized intensity bins; values outside [0,8] use
    # overflow bins. No intensity clipping for any other metric.
    bins = np.r_[-np.inf, np.linspace(0, 8, 65), np.inf]
    hist, _, _ = np.histogram2d(reference, simulation, bins=(bins, bins))
    p = hist / hist.sum()

    def entropy(arr):
        q = arr[arr > 0]
        return -float(np.sum(q * np.log(q)))

    return ratio(entropy(p.sum(0)) + entropy(p.sum(1)), entropy(p))


def tissue_summary(image, labels, mask, wm):
    out = {}
    for name, roi in (
        ("WM", wm),
        ("GM", mask & (labels == 2)),
        ("CSF", mask & (labels == 3)),
    ):
        count = int(roi.sum())
        if count >= 20:
            vals = image[roi].astype(np.float64)
            out[name] = (float(vals.mean()), float(vals.std()), count)
        else:
            out[name] = (None, None, count)
    return out


def correlation_at_lag(image, roi, axis, lag):
    first = [slice(None)] * 3
    second = [slice(None)] * 3
    first[axis], second[axis] = slice(None, -lag), slice(lag, None)
    first, second = tuple(first), tuple(second)
    valid = roi[first] & roi[second]
    if valid.sum() < 30:
        return None
    a, b = image[first][valid].astype(float), image[second][valid].astype(float)
    a -= a.mean()
    b -= b.mean()
    return ratio(np.dot(a, b), np.linalg.norm(a) * np.linalg.norm(b))


def correlation_length(image, roi, axis, spacing):
    # First crossing of 1/e on positive lags, linear interpolation. No
    # extrapolation; return unavailable if data do not bracket the crossing.
    previous, distance = 1.0, 0.0
    for lag in range(1, min(image.shape[axis], int(20 / spacing) + 1)):
        corr = correlation_at_lag(image, roi, axis, lag)
        if corr is None:
            return None
        if corr <= np.exp(-1):
            return value(
                distance
                + (lag * spacing - distance)
                * (previous - np.exp(-1))
                / (previous - corr)
            )
        previous, distance = corr, lag * spacing
    return None


def evaluate_arrays(
    reference, simulation, mask, labels, wm, spacing, data_range, *, tissue_metrics=True
):
    if (
        not mask.any()
        or not np.isfinite(reference[mask]).all()
        or not np.isfinite(simulation[mask]).all()
    ):
        raise ValueError("Common brain evaluation mask must contain finite samples.")
    r, s = reference[mask].astype(float), simulation[mask].astype(float)
    error = s - r
    rows = [
        row("NRMSE", "%", paired=ratio(100 * np.linalg.norm(error), np.linalg.norm(r))),
        row("RMSE", "normalized signal", paired=value(np.sqrt(np.mean(error**2)))),
        row("MAE", "normalized signal", paired=value(np.mean(np.abs(error)))),
        row(
            "Signed bias (sim − ref)", "normalized signal", paired=value(np.mean(error))
        ),
        row(
            "3D SSIM",
            "unitless",
            paired=masked_ssim(reference, simulation, mask, spacing, data_range),
            note="Gaussian sigma 3 mm; masked local moments; fixed reference range",
        ),
        row(
            "NMI",
            "unitless",
            paired=nmi(r, s),
            note="(H(ref)+H(sim))/H(joint); fixed bins, overflow bins",
        ),
        row(
            "Wasserstein-1 intensity distance",
            "normalized signal",
            paired=value(wasserstein_distance(r, s)),
        ),
    ]
    if tissue_metrics:
        ref, sim = (
            tissue_summary(reference, labels, mask, wm),
            tissue_summary(simulation, labels, mask, wm),
        )
        for name in ("WM", "GM", "CSF"):
            a, sa, count = ref[name]
            b, sb, _ = sim[name]
            rows.append(
                row(
                    name + " mean signal",
                    "normalized signal",
                    a,
                    b,
                    note=f"{count} fixed anatomical ROI voxels",
                )
            )
            rows.append(
                row(
                    name + " intensity CV",
                    "%",
                    None if a is None else ratio(100 * sa, a),
                    None if b is None else ratio(100 * sb, b),
                    note="Tissue variation, not receiver noise",
                )
            )

        def contrast(t, a, b):
            x, y = t[a][0], t[b][0]
            return None if x is None or y is None else ratio(100 * (x - y), x + y)

        def tissue_ratio(t, a, b):
            x, y = t[a][0], t[b][0]
            return None if x is None or y is None else ratio(x, y)

        def cjv(t):
            a, sa, _ = t["WM"]
            b, sb, _ = t["GM"]
            return None if a is None or b is None else ratio(sa + sb, abs(a - b))

        for a, b in (("WM", "GM"), ("CSF", "WM")):
            rows.append(
                row(
                    a + "/" + b + " signal ratio",
                    "unitless",
                    tissue_ratio(ref, a, b),
                    tissue_ratio(sim, a, b),
                )
            )
            rows.append(
                row(
                    a + "−" + b + " signed contrast",
                    "%",
                    contrast(ref, a, b),
                    contrast(sim, a, b),
                )
            )
        rows.append(row("WM/GM CJV", "unitless", cjv(ref), cjv(sim)))
        for i, axis in enumerate("XYZ"):
            rows.append(
                row(
                    "WM " + axis + " lag-1 correlation",
                    "unitless",
                    correlation_at_lag(reference, wm, i, 1),
                    correlation_at_lag(simulation, wm, i, 1),
                    note=f"Lag {spacing[i]:.3g} mm; texture, not noise",
                )
            )
            rows.append(
                row(
                    "WM " + axis + " correlation length",
                    "mm",
                    correlation_length(reference, wm, i, spacing[i]),
                    correlation_length(simulation, wm, i, spacing[i]),
                    note="First 1/e crossing, up to 20 mm; unavailable if not bracketed",
                )
            )
    for name, unit, note in [
        ("TRE", "mm", "Independent landmarks not supplied"),
        ("ASSD", "mm", "Independent matched masks not supplied"),
        ("HD95", "mm", "Independent matched masks not supplied"),
        ("Dice", "%", "Independent matched masks not supplied"),
        ("Effective PSF FWHM", "mm", "No independently characterized edge/phantom"),
        ("MTF50", "cycles/mm", "No independently characterized edge/phantom"),
        ("SNR", "unitless", "No repeated acquisition or independent noise measurement"),
        ("CNR", "unitless", "No independent noise estimate"),
        (
            "Noise power spectrum",
            "normalized signal²·mm³",
            "No independent noise realization",
        ),
    ]:
        rows.append(row(name, unit, note=note))
    return rows


def evaluate(subject, comparison):
    import nibabel as nib

    record = reopen(subject, comparison)
    root = Path(record["folder"])
    shape = tuple(record["shape"])
    grid = np.asarray(record["grid_affine_mm"], dtype=float)
    axes = grid[:3, :3]
    spacing = np.linalg.norm(axes, axis=0)
    saved_spacing = np.asarray(record["spacing"], dtype=float)
    if (
        saved_spacing.shape != (3,)
        or not np.isfinite(spacing).all()
        or np.any(spacing <= 0)
        or not np.allclose(saved_spacing, spacing, atol=1e-5, rtol=0)
    ):
        raise ValueError("Invalid comparison spacing.")
    unit_axes = axes / spacing
    if not np.allclose(unit_axes.T @ unit_axes, np.eye(3), atol=1e-5, rtol=0):
        raise ValueError(
            "Physical-distance metrics require an orthogonal comparison grid."
        )

    def load(name):
        image = nib.load(root / name)
        if (
            image.shape != shape
            or not np.allclose(image.affine, grid, atol=1e-4, rtol=0)
            or image.header.get_xyzt_units()[0] != "mm"
        ):
            raise ValueError("Comparison file geometry mismatch.")
        return image.get_fdata(dtype=np.float32)

    valid, brain, wm = [
        load(name)
        for name in (
            "valid_mask.nii.gz",
            "brain_mask.nii.gz",
            "wm_normalization_mask.nii.gz",
        )
    ]
    if (
        any(not np.isin(a, [0, 1]).all() for a in (valid, brain, wm))
        or np.any((brain > 0) & (valid == 0))
        or np.any((wm > 0) & (brain == 0))
    ):
        raise ValueError("Invalid comparison masks.")
    mask, wm = brain > 0, wm > 0
    labels = load("tissue_labels.nii.gz")
    if not np.isin(labels, np.arange(10)).all() or np.any(wm & (labels != 1)):
        raise ValueError("Invalid tissue mask labels.")
    if not mask.any():
        raise ValueError("Empty brain evaluation mask.")
    r = load(record["images"][0]["normalized"])
    # Reference-only dynamic range, independent of display slider.
    data_range = float(np.percentile(r[mask], 99.5))
    if not np.isfinite(data_range) or data_range <= 0:
        raise ValueError("Invalid reference intensity scale.")
    registration = read_json(root.parent / "registration.json")
    matrix = np.asarray(registration["fixed_to_reference_ras_mm"])
    center = grid[:3, :3] @ ((np.array(shape) - 1) / 2) + grid[:3, 3]
    displacement = matrix[:3, :3] @ center + matrix[:3, 3] - center
    rotation = Rotation.from_matrix(matrix[:3, :3]).as_euler("xyz", degrees=True)
    geometry_rows = [
        row(
            "Common valid grid coverage",
            "%",
            paired=float(100 * np.mean(valid)),
            note="Coverage, not registration accuracy",
        )
    ]
    for i, axis in enumerate("XYZ"):
        geometry_rows.append(
            row(
                "Applied " + axis + " rotation",
                "degrees",
                paired=float(rotation[i]),
                note="Rigid correction, not residual error",
            )
        )
        geometry_rows.append(
            row(
                "Applied grid-center " + axis + " displacement",
                "mm",
                paired=float(displacement[i]),
                note="Fixed-to-reference correction, not TRE",
            )
        )
    folder = root / ("metrics-" + uuid.uuid4().hex)
    results = []
    with tempfile.TemporaryDirectory(dir=root, prefix=".metrics-") as tmp:
        work = Path(tmp)
        for image in record["images"][1:]:
            s = load(image["normalized"])
            rows = geometry_rows + evaluate_arrays(
                r,
                s,
                mask,
                labels,
                wm,
                spacing,
                data_range,
                tissue_metrics=record.get("method") != "t2w-degradation",
            )
            key = image["id"]
            err = np.zeros(shape, dtype=np.float32)
            err[mask] = s[mask] - r[mask]
            for suffix, data in (("signed", err), ("absolute", np.abs(err))):
                out = nib.Nifti1Image(data, grid)
                out.header.set_xyzt_units("mm")
                nib.save(out, work / (key + "_" + suffix + ".nii.gz"))
            results.append(
                {
                    "id": key,
                    "label": image["label"],
                    "rows": rows,
                    "signed": key + "_signed.nii.gz",
                    "absolute": key + "_absolute.nii.gz",
                }
            )
        peak = max(
            float(np.percentile(np.abs(load(i["normalized"])[mask] - r[mask]), 99))
            for i in record["images"][1:]
        )
        report = {
            "schema": "adelpha-metrics-c4-v1",
            "folder": str(folder),
            "comparison_sha256": digest(root / "comparison.json"),
            "shape": list(shape),
            "spacing": spacing.tolist(),
            "brain_voxels": int(mask.sum()),
            "wm_voxels": int(wm.sum()),
            "reference_data_range": data_range,
            "residual_display_peak": max(peak, 1e-6),
            "results": results,
            "limitations": record["limitations"]
            if record.get("method") == "t2w-degradation"
            else "Source-derived ROIs; apparent texture on resampled grid, not true noise or native PSF. No additional fitting.",
        }
        with (work / "metrics.csv").open("w", newline="", encoding="utf-8") as stream:
            writer = csv.DictWriter(
                stream,
                fieldnames=[
                    "acquisition",
                    "level",
                    "metric",
                    "unit",
                    "reference",
                    "simulation",
                    "delta",
                    "paired",
                    "note",
                ],
            )
            writer.writeheader()
            for item in results:
                for metric in item["rows"]:
                    writer.writerow(
                        {"acquisition": item["id"], "level": item["label"], **metric}
                    )
        report["sha256"] = {p.name: digest(p) for p in work.iterdir()}
        (work / "metrics.json").write_text(
            json.dumps(report, indent=2, allow_nan=False), encoding="utf-8"
        )
        work.rename(folder)
    return report


def reopen_metrics(subject, metrics):
    """Verify a saved C4 report against its immutable C3 comparison."""
    import re

    source = Path(metrics)
    if (
        source.name != "metrics.json"
        or not re.fullmatch(r"metrics-[0-9a-f]{32}", source.parent.name)
        or source.is_symlink()
        or source.parent.is_symlink()
    ):
        raise ValueError("Choose metrics.json inside a saved comparison.")
    comparison = source.parent.parent / "comparison.json"
    record = reopen(subject, comparison)
    report = read_json(source)
    if (
        report.get("schema") != "adelpha-metrics-c4-v1"
        or report.get("comparison_sha256") != digest(comparison)
        or report.get("shape") != record["shape"]
        or not np.allclose(report["spacing"], record["spacing"], atol=1e-6, rtol=0)
        or report.get("brain_voxels") != record["brain_voxels"]
        or report.get("wm_voxels") != record["wm_voxels"]
        or not np.isfinite(report["residual_display_peak"])
        or report["residual_display_peak"] <= 0
    ):
        raise ValueError("Metrics provenance does not match the saved comparison.")
    expected = [img["id"] for img in record["images"][1:]]
    if [item["id"] for item in report["results"]] != expected:
        raise ValueError("Metrics acquisition list mismatch.")
    required = {"metrics.csv"}
    for item in report["results"]:
        for suffix in ("signed", "absolute"):
            name = item["id"] + "_" + suffix + ".nii.gz"
            if item[suffix] != name:
                raise ValueError("Invalid residual filename.")
            required.add(name)
        names = set()
        for metric in item["rows"]:
            if metric["metric"] in names:
                raise ValueError("Duplicate metric row.")
            names.add(metric["metric"])
            for field in ("reference", "simulation", "delta", "paired"):
                val = metric[field]
                if val is not None and (
                    not isinstance(val, (int, float))
                    or isinstance(val, bool)
                    or not np.isfinite(val)
                ):
                    raise ValueError("Invalid saved metric value.")
    if not required.issubset(report["sha256"]):
        raise ValueError("Missing metrics output checksum.")
    for name, sha in report["sha256"].items():
        p = source.parent / name
        if Path(name).name != name or p.is_symlink() or digest(p) != sha:
            raise ValueError("Metrics file checksum mismatch.")
    report["folder"] = str(source.parent)
    report["comparison_folder"] = record["folder"]
    return report
