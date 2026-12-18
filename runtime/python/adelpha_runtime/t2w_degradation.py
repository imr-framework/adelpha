"""Run the LFsim image-domain pilot and save an Adelpha acquisition."""

import json
import struct
import sys
import tempfile
import uuid
from pathlib import Path

import numpy as np

from .reference_validation import digest, subject_doc


def run(subject, options):
    import nibabel as nib
    from nibabel.processing import resample_from_to

    checkout = Path(__file__).resolve().parents[3] / "external" / "LFsim"
    if not (checkout / "lfsim_t2w.py").is_file():
        raise ValueError(
            "Install lfsim_t2w.py in external/LFsim in the Adelpha source checkout."
        )
    if not (checkout / "keaDataProcessing.py").is_file():
        raise ValueError("Initialize the LFsim submodule before running degradation.")
    sys.path.insert(0, str(checkout))
    try:
        from lfsim_t2w import (
            apply_noise,
            degrade,
            load_volume,
            noise_power,
            reference_sigma,
            report_sampling,
            signal_proxy,
        )
    finally:
        sys.path.remove(str(checkout))

    path, doc = subject_doc(subject)
    source_entry = doc["input"]
    reference_entry = doc.get("reference")
    source_contrast = source_entry.get("contrast")
    t2_contrasts = {"T2w", "T2w SPACE"}
    if reference_entry:
        if (
            source_contrast not in t2_contrasts
            or reference_entry.get("contrast") not in t2_contrasts
        ):
            raise ValueError(
                "Reference-calibrated degradation requires a T2w input and reference."
            )
    elif source_contrast not in t2_contrasts | {"T1w"}:
        raise ValueError(
            "Save a T2w input, or a T1w input for a reference-free smoke test."
        )
    for key, entry in (("input", source_entry), ("reference", reference_entry)):
        if entry and digest(Path(entry["path"])) != entry["sha256"]:
            raise ValueError(f"The saved {key} image changed. Save the subject again.")
    field_mt = (
        float(reference_entry["field_strength_t"]) * 1000
        if reference_entry
        else float(options["targetFieldMt"])
    )
    if not np.isfinite(field_mt) or field_mt <= 0:
        raise ValueError("Enter a finite positive target field in mT.")
    resolution = np.asarray(options["resolution"], dtype=float)
    if resolution.shape != (3,) or not np.all(
        np.isfinite(resolution) & (resolution > 0)
    ):
        raise ValueError("Enter three finite positive spacings in mm.")
    source, data, spacing = load_volume(Path(doc["input"]["path"]))
    sizes = np.floor(np.asarray(data.shape) * (spacing / resolution) + 0.5)
    if not np.all((sizes >= 2) & (sizes <= 2097152)) or np.prod(sizes) > 2097152:
        raise ValueError(
            "Choose a grid with at least two voxels per axis and at most 2,097,152 voxels."
        )
    psf_scale = float(options.get("psfScale", 1.0))
    clean, affine, sigma_mm = degrade(
        source, data, spacing, resolution, psf_scale=psf_scale
    )
    sampling = report_sampling(
        data.shape, spacing, clean.shape, resolution, sigma_mm, psf_scale
    )
    reference_snr = count = assumed_snr = None
    if reference_entry:
        _, reference, _ = load_volume(Path(reference_entry["path"]))
        sigma_ref, count = reference_sigma(reference, None)
        reference_snr = signal_proxy(reference) / sigma_ref
    elif options.get("assumedSnr") is not None:
        assumed_snr = float(options["assumedSnr"])
        if not np.isfinite(assumed_snr) or assumed_snr <= 0:
            raise ValueError("Enter a finite positive assumed SNR, or leave it blank.")
    target_snr = reference_snr if reference_entry else assumed_snr
    if target_snr is not None and (not np.isfinite(target_snr) or target_snr <= 0):
        raise ValueError("The target SNR must be finite and positive.")
    sigma = signal_proxy(clean) / target_snr if target_snr is not None else 0.0
    files = []
    noise_dir = options.get("noiseDir")
    simulated = clean
    if target_snr is not None:
        if noise_dir:
            root = Path(noise_dir)
            candidates = [
                folder
                for folder in (root / "data_axial", root / "noise_niv")
                if folder.is_dir()
            ]
            if not any(root.glob("*.3d")) and len(candidates) == 1:
                root = candidates[0]
            try:
                power, files = noise_power(root)
            except struct.error as exc:
                raise ValueError(
                    "A Kea noise file has an invalid header or payload size."
                ) from exc
        else:
            power = np.ones((2, 2, 2))
        simulated = apply_noise(clean, power, sigma, seed=0)
    run_id = "acquisition-" + uuid.uuid4().hex
    final = path.parent / run_id
    provenance = {
        "schema": "adelpha-t2w-degradation-v1",
        "run": run_id,
        "level": "T1w degradation smoke test"
        if source_contrast == "T1w"
        else "T2w degradation",
        "source_contrast": source_contrast,
        "input_sha256": doc["input"]["sha256"],
        "reference_sha256": reference_entry["sha256"] if reference_entry else None,
        "sampling": sampling,
        "source_sampling_affine_mm": affine.tolist(),
        "shape": list(clean.shape),
        "request": {
            "b0_t": field_mt / 1000,
            "resolution_mm": resolution.tolist(),
            "sequence": "Image-domain degradation",
        },
        "noise_model": "Kea repeat-difference spectrum"
        if files
        else ("complex Gaussian AWGN" if target_snr is not None else "none"),
        "noise_files": [{"path": str(f.resolve()), "sha256": digest(f)} for f in files],
        "seed": 0,
        "reference_apparent_snr": reference_snr,
        "assumed_apparent_snr": assumed_snr,
        "reference_air_samples": count,
        "simulated_quadrature_sigma": sigma,
    }
    with tempfile.TemporaryDirectory(dir=path.parent, prefix=".degradation-") as tmp:
        work = Path(tmp) / run_id
        work.mkdir()
        for name, values in (("resolution_only", clean), ("reconstructed", simulated)):
            image = nib.Nifti1Image(values, affine)
            image.header.set_xyzt_units("mm")
            nib.save(image, work / (name + ".nii.gz"))
        (work / "provenance.json").write_text(
            json.dumps(provenance, indent=2), encoding="utf-8"
        )
        sampled = resample_from_to(source, (clean.shape, affine), order=1).get_fdata(
            dtype=np.float32
        )
        for name, values in (("input", sampled), ("simulation", simulated)):
            peak = max(float(np.percentile(values, 99.5)), 1e-6)
            pixels = np.rint(255 * np.clip(values / peak, 0, 1)).astype(np.uint8)
            (work / f"{name}_preview.u8").write_bytes(pixels.tobytes(order="F"))
        work.rename(final)
    return {
        "run": run_id,
        "path": str(final / "reconstructed.nii.gz"),
        "preview": {
            "input": str(final / "input_preview.u8"),
            "simulation": str(final / "simulation_preview.u8"),
            "shape": list(clean.shape),
            "spacing": resolution.tolist(),
        },
    }
