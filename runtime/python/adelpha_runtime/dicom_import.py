"""Inspect local MR series and convert an explicitly selected series."""

import json
import tempfile
import uuid
from importlib.metadata import version
from pathlib import Path


def scan(folder):
    from pydicom import dcmread
    from pydicom.errors import InvalidDicomError

    root = Path(folder)
    if not root.is_absolute() or not root.is_dir():
        raise ValueError("Select a local DICOM folder.")
    fields = [
        "SeriesInstanceUID",
        "SOPInstanceUID",
        "SeriesDescription",
        "SeriesNumber",
        "Modality",
        "NumberOfFrames",
    ]
    groups = {}
    for file in sorted(root.rglob("*")):
        if file.is_symlink() or not file.is_file():
            continue
        try:
            header = dcmread(file, stop_before_pixels=True, specific_tags=fields)
        except InvalidDicomError:
            continue
        uid = str(header.get("SeriesInstanceUID", ""))
        instance = str(header.get("SOPInstanceUID", ""))
        if header.get("Modality") != "MR" or not uid or not instance:
            continue
        series = groups.setdefault(
            uid,
            {
                "uid": uid,
                "number": str(header.get("SeriesNumber", "")),
                "description": str(header.get("SeriesDescription", "")),
                "frames": 0,
                "files": {},
            },
        )
        if instance not in series["files"]:
            series["files"][instance] = file
            series["frames"] += int(header.get("NumberOfFrames", 1))
    return groups


def run(options):
    groups = scan(options["folder"])
    if options["action"] == "list":
        return {
            "series": [
                {
                    **{k: v for k, v in item.items() if k != "files"},
                    "instances": len(item["files"]),
                }
                for item in groups.values()
            ]
        }
    if options["action"] != "convert":
        raise ValueError("Invalid DICOM import action.")
    series = groups.get(options["uid"])
    if not series:
        raise ValueError("The selected MR series is no longer present.")
    dest = Path(options["destination"])
    if not dest.is_absolute() or not dest.is_dir():
        raise ValueError("Select a local, writable NIfTI destination.")
    import nibabel as nib
    import numpy as np
    from pydicom import dcmread

    try:
        from dicom2nifti.convert_dicom import dicom_array_to_nifti
        from dicom2nifti.exceptions import ConversionError, ConversionValidationError
    except ImportError as exc:
        raise ValueError(
            "Install dicom2nifti into the Python environment used by Adelpha."
        ) from exc

    datasets = [dcmread(file) for file in series["files"].values()]
    with tempfile.TemporaryDirectory(dir=dest, prefix=".adelpha-dicom-") as temp:
        verified = Path(temp) / "verified"
        verified.mkdir()
        volume = verified / "structural.nii"
        converted_path = Path(temp) / "converted.nii"
        try:
            converted = dicom_array_to_nifti(
                datasets, str(converted_path), reorient_nifti=True
            )
        except (
            ConversionError,
            ConversionValidationError,
            NotImplementedError,
            RuntimeError,
            ValueError,
        ) as exc:
            raise ValueError(
                f"Python DICOM conversion failed ({type(exc).__name__}). "
                "Check that this is a complete structural series and that its pixel encoding is supported."
            ) from exc
        image = nib.load(converted_path, mmap=False)
        if (
            len(image.shape) != 3
            or min(image.shape) < 2
            or converted.get("BVAL_FILE")
            or converted.get("BVEC_FILE")
            or not (image.header["sform_code"] or image.header["qform_code"])
            or not np.isfinite(image.affine).all()
            or abs(np.linalg.det(image.affine[:3, :3])) < 1e-10
        ):
            raise ValueError(
                "Conversion did not produce one 3D structural image with valid geometry."
            )
        # DICOM patient coordinates and pixel spacing are defined in mm.
        image.header.set_xyzt_units("mm")
        nib.save(image, volume)
        saved = nib.load(volume)
        if saved.shape != image.shape or not np.allclose(
            saved.affine, image.affine, atol=1e-4, rtol=0
        ):
            raise ValueError("Saved NIfTI did not preserve converted geometry.")
        header = datasets[0]
        sidecar = {
            "ConversionSoftware": "dicom2nifti",
            "ConversionSoftwareVersion": version("dicom2nifti"),
        }
        for name, factor in (
            ("MagneticFieldStrength", 1),
            ("EchoTime", 0.001),
            ("RepetitionTime", 0.001),
            ("FlipAngle", 1),
            ("SliceThickness", 1),
            ("SpacingBetweenSlices", 1),
            ("PixelBandwidth", 1),
            ("EchoTrainLength", 1),
        ):
            try:
                value = float(header.get(name)) * factor
            except (TypeError, ValueError):
                continue
            if np.isfinite(value):
                sidecar[name] = value
        volume.with_suffix(".json").write_text(
            json.dumps(sidecar, indent=2), encoding="utf-8"
        )
        final = dest / ("dicom-import-" + uuid.uuid4().hex)
        verified.rename(final)
    return {"path": str(final / volume.name)}
