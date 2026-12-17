"""Run the Engineering Studio acquisition with MRZero.

2D spin echo and 3D turbo spin echo are Bloch-simulated with MRzeroCore.
The studio receives reconstructed slices, a noisy copy, and a field-error
copy. Torch stays in a subprocess so the API process does not import it.
"""

from __future__ import annotations

import contextlib
import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path

SEQUENCES = ("se_2D", "tse_3D")
NAMES = {"se_2D": "2D Spin-Echo", "tse_3D": "3D Turbo Spin-Echo"}
PHANTOM_URL = "https://github.com/MRsources/MRzero-Core/raw/main/documentation/playground_mr0/numerical_brain_cropped.mat"
VOLUME_PHANTOM_URL = "https://raw.githubusercontent.com/MRsources/MRzero-Core/main/documentation/playground_mr0/subject05.npz"
DEFAULT_FOV_MM = 220.0
DEFAULT_MATRIX = 32
SUBJECT_MAX_VOXELS = 1_048_576

DEFAULTS = {
    "sequence": "se_2D",
    "b0_t": 0.5,
    "inhomogeneity_ppm": 20.0,
    "gmax_mt_m": 15.0,
    "tr_ms": 100.0,
    "te_ms": 5.0,
    "flip_deg": 90.0,
    "averages": 1.0,
    "voxel_mm": 1.0,
    "bandwidth_hz": 250.0,
}

LIMITS = {
    "inhomogeneity_ppm": (0.0, 80.0),
    "gmax_mt_m": (5.0, 40.0),
    "tr_ms": (4.0, 4000.0),
    "te_ms": (1.0, 800.0),
    "flip_deg": (5.0, 180.0),
    "averages": (1.0, 8.0),
    "voxel_mm": (0.4, 20.0),
    "bandwidth_hz": (40.0, 4000.0),
}


def _clamp(body: dict, key: str) -> float:
    lo, hi = LIMITS[key]
    raw = body.get(key, DEFAULTS[key])
    try:
        value = float(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{key} must be a number.") from exc
    if not math.isfinite(value):
        raise ValueError(f"{key} must be a finite number.")
    return min(hi, max(lo, value))


def _extra_int(body: dict, key: str, default: int, lo: int, hi: int) -> int:
    raw = body.get(key, default)
    try:
        value = round(float(raw))
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{key} must be a number.") from exc
    return min(hi, max(lo, value))


def _scanner_hardware(raw: object, request: dict) -> dict:
    if raw is None:
        return {
            "inhomogeneity_ppm": request["inhomogeneity_ppm"],
            "gradients": {
                axis: {"max_mt_m": request["gmax_mt_m"], "slew_t_m_s": 40.0}
                for axis in "xyz"
            },
            "rf": {"tx_channels": 1, "rx_channels": 1, "max_b1_ut": 120.0},
        }

    def number(value, minimum):
        result = float(value)
        if not math.isfinite(result) or result < minimum:
            raise ValueError
        return result

    try:
        gradients = {
            axis: {
                key: number(raw["gradients"][axis][key], 1e-6)
                for key in ("max_mt_m", "slew_t_m_s")
            }
            for axis in "xyz"
        }
        rf = raw["rf"]
        tx = number(rf["tx_channels"], 1)
        rx = number(rf["rx_channels"], 1)
        if not tx.is_integer() or not rx.is_integer():
            raise ValueError
        return {
            "inhomogeneity_ppm": number(raw["inhomogeneity_ppm"], 0),
            "gradients": gradients,
            "rf": {
                "tx_channels": int(tx),
                "rx_channels": int(rx),
                "max_b1_ut": number(rf["max_b1_ut"], 1e-6),
            },
        }
    except (KeyError, TypeError, ValueError, OverflowError) as exc:
        raise ValueError(
            "Invalid scanner homogeneity, gradient limits or RF values."
        ) from exc


def low_field_request(body: dict | None) -> dict:
    payload = body or {}
    sequence = str(payload.get("sequence") or DEFAULTS["sequence"])
    if sequence not in SEQUENCES:
        raise ValueError(
            "MRZero simulates the 2D spin echo and the 3D turbo spin echo."
        )
    request = {"sequence": sequence}
    for key in LIMITS:
        request[key] = _clamp(payload, key)
    try:
        field_strength = float(payload.get("b0_t", DEFAULTS["b0_t"]))
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError(
            "Main field strength must be a positive finite number in tesla."
        ) from exc
    if not math.isfinite(field_strength) or field_strength <= 0:
        raise ValueError(
            "Main field strength must be a positive finite number in tesla."
        )
    request["b0_t"] = field_strength
    hardware = _scanner_hardware(payload.get("scanner_hardware"), request)
    request["scanner_hardware"] = hardware
    request["inhomogeneity_ppm"] = hardware["inhomogeneity_ppm"]
    request["gmax_mt_m"] = hardware["gradients"]["x"]["max_mt_m"]
    try:
        matrix = float(payload.get("matrix", DEFAULT_MATRIX))
        fov_mm = float(payload.get("fov_mm", DEFAULT_FOV_MM))
        total_bandwidth = (
            float(payload["total_bandwidth_hz"])
            if "total_bandwidth_hz" in payload
            else None
        )
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError(
            "Base Resolution, FOV, and total receiver bandwidth must be numbers."
        ) from exc
    if not matrix.is_integer() or matrix < 8:
        raise ValueError("Base Resolution must be a whole number of at least 8.")
    if not math.isfinite(fov_mm) or fov_mm <= 0:
        raise ValueError("FOV must be positive and finite.")
    request["matrix"] = int(matrix)
    request["fov_mm"] = fov_mm
    if total_bandwidth is not None:
        if not math.isfinite(total_bandwidth) or total_bandwidth <= 0:
            raise ValueError("Total receiver bandwidth must be positive and finite.")
        request["total_bandwidth_hz"] = total_bandwidth
    request["te_ms"] = min(request["te_ms"], request["tr_ms"])
    request["averages"] = round(request["averages"])
    request["etl"] = _extra_int(payload, "etl", 8 if sequence == "tse_3D" else 1, 1, 16)
    request["slices"] = 1
    if sequence == "tse_3D":
        try:
            slices = float(payload.get("slices", 1))
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError("Slices must be a positive whole number.") from exc
        if not slices.is_integer() or slices < 1:
            raise ValueError("Slices must be a positive whole number.")
        request["slices"] = int(slices)
    else:
        request["etl"] = 1
    if "subject_model" in payload:
        request["subject_model"] = _subject_request(payload, request)
    return request


def run_suite(suite: str, body: dict | None = None) -> dict:
    if suite != "low-field":
        raise ValueError(f"Unknown suite '{suite}'.")
    request = low_field_request(body)
    try:
        return _run_mr0_worker(request)
    except Exception:
        import logging

        logging.getLogger(__name__).exception("MRZero simulation worker failed")
        raise
    finally:
        import gc

        gc.collect()


def _worker_command(params: Path, result: Path) -> list[str]:
    script = Path(__file__).resolve()
    python = sys.executable
    try:
        from adelpha_runtime.workers import worker_argv

        return worker_argv(python, script, str(params), str(result))
    except ImportError:
        if Path(python.replace("\\", "/")).name.lower().removesuffix(
            ".exe"
        ) == "adelpha-python-runtime" or getattr(sys, "frozen", False):
            return [python, "run-script", str(script), str(params), str(result)]
        return [python, str(script), str(params), str(result)]


def _import_pypulseq():
    """Load PyPI pypulseq, not the MRI4ALL vendor copy.

    MRzeroCore defaults to pulseq-rs, which rejects the vendor's 7-column RF
    records (``id amp mag_id phase_id delay freq phase``) as an invalid RF
    event. PyPI pypulseq 1.4+ writes ``time_shape_id``, center, and use.
    """
    import importlib

    vendor_root = Path(__file__).resolve().parents[2]
    vendor = vendor_root / "pypulseq"
    original = sys.path[:]
    filtered = []
    for entry in sys.path:
        try:
            resolved = Path(entry).resolve()
        except OSError:
            filtered.append(entry)
            continue
        if resolved in {vendor_root, vendor}:
            continue
        filtered.append(entry)
    sys.path[:] = filtered
    try:
        for name in [
            key
            for key in sys.modules
            if key == "pypulseq" or key.startswith("pypulseq.")
        ]:
            del sys.modules[name]
        return importlib.import_module("pypulseq")
    finally:
        sys.path[:] = original


def _run_mr0_worker(request: dict) -> dict:
    with tempfile.TemporaryDirectory(prefix="adelpha-mr0-") as tmp:
        params = Path(tmp) / "params.json"
        result = Path(tmp) / "result.json"
        params.write_text(json.dumps(request), encoding="utf-8")
        env = os.environ.copy()
        # Do not put the imaging-console tree first: its vendored pypulseq
        # writes RF events that pulseq-rs cannot parse.
        env["PYTHONPATH"] = ""
        env["MPLBACKEND"] = "Agg"
        env["MPLCONFIGDIR"] = str(Path(tmp) / "mpl")
        try:
            proc = subprocess.run(
                _worker_command(params, result),
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
                timeout=1800 if "subject_model" in request else 600,
                cwd=tmp,
            )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(
                f"MRZero worker exceeded {exc.timeout:g} seconds; reduce volume or echo train complexity and retry."
            ) from exc
        if not result.exists():
            detail = (proc.stderr or "MRZero simulation failed.").strip()
            raise RuntimeError(
                f"MRZero worker exited with code {proc.returncode}: {detail[-8000:]}"
            )
        payload = json.loads(result.read_text(encoding="utf-8"))
    if not payload.get("ok"):
        raise RuntimeError(
            str(payload.get("error") or "MRZero simulation failed.")
            + ("\n" + payload["traceback"] if payload.get("traceback") else "")
        )
    return payload


def _shim_typing() -> None:
    import typing

    if hasattr(typing, "Self"):
        return
    from typing_extensions import Self

    typing.Self = Self


def _phantom_file(volume: bool) -> Path:
    from urllib.request import urlretrieve

    cache = Path.home() / ".cache" / "adelpha" / "mr0"
    cache.mkdir(parents=True, exist_ok=True)
    dest = cache / ("subject05.npz" if volume else "numerical_brain_cropped.mat")
    if not dest.exists():
        url = VOLUME_PHANTOM_URL if volume else PHANTOM_URL
        with tempfile.TemporaryDirectory(dir=cache) as temp_dir:
            downloaded = Path(temp_dir) / dest.name
            urlretrieve(url, downloaded)
            downloaded.replace(dest)
    return dest


def _delay(pp, system, seconds: float):
    step = float(system.grad_raster_time)
    snapped = math.floor(max(0.0, seconds) / step) * step
    if snapped < step:
        return None
    return pp.make_delay(snapped)


def _snap_flat(system, samples: int, flat: float) -> float:
    adc = float(system.adc_raster_time)
    grad = float(system.grad_raster_time)
    step = samples * adc
    steps = max(1, round(flat / step))
    while steps < 100000:
        duration = steps * step
        if abs(duration / grad - round(duration / grad)) < 1e-3:
            return duration
        steps += 1
    return flat


def _readout(
    pp,
    system,
    samples: int,
    fov: float,
    bandwidth: float,
    te: float,
    t180: float,
    tpre: float,
):
    requested = _snap_flat(system, samples, max(4e-4, samples / bandwidth))
    flat = requested
    for _ in range(6):
        gx = pp.make_trapezoid(
            channel="x", flat_area=samples / fov, flat_time=flat, system=system
        )
        center = float(gx.rise_time) + float(gx.flat_time) / 2
        room = te / 2 - t180 / 2 - tpre - center
        if room >= -1e-5:
            return gx
        flat = _snap_flat(system, samples, max(4e-4, flat + 2 * room - 2e-4))
    raise ValueError("TE is shorter than this spin echo allows. Raise TE.")


def _phase_encode_groups(samples, slices, etl, center_echo=None):
    profile_count = samples * slices
    groups = [
        list(range(start, min(profile_count, start + etl)))
        for start in range(0, profile_count, etl)
    ]
    if center_echo is not None:
        # Rotate each full linear train by the same offset so central ky/kz
        # occurs at the requested echo. No duplicate or missing profiles.
        center_line = (slices // 2) * samples + samples // 2
        shift = (center_line % etl - (center_echo - 1)) % etl
        groups = [group[shift:] + group[:shift] for group in groups]
        # A final partial train is valid. If the center lies in a short train,
        # swap it into a full train's requested echo slot when necessary.
        containing = next(group for group in groups if center_line in group)
        slot = center_echo - 1
        if len(containing) > slot:
            index = containing.index(center_line)
            containing[index], containing[slot] = containing[slot], containing[index]
        else:
            full = next(group for group in groups if len(group) > slot)
            index = containing.index(center_line)
            containing[index], full[slot] = full[slot], containing[index]
    return groups


def _build_sequence(request: dict):
    pp = _import_pypulseq()

    samples = request["matrix"]
    fov = request["fov_mm"] * 1e-3
    slices = request["slices"]
    slab_fov = request.get("slab_fov_mm", request["fov_mm"] / 2) * 1e-3
    te = float(request["te_ms"]) * 1e-3
    tr = float(request["tr_ms"]) * 1e-3
    etl = int(request["etl"])
    hardware = request["scanner_hardware"]
    systems = {
        axis: pp.Opts(
            max_grad=limits["max_mt_m"],
            grad_unit="mT/m",
            max_slew=limits["slew_t_m_s"],
            slew_unit="T/m/s",
            B0=request["b0_t"],
            rf_ringdown_time=20e-6,
            rf_dead_time=100e-6,
            adc_dead_time=10e-6,
        )
        for axis, limits in hardware["gradients"].items()
    }
    system = systems["x"]
    max_b1 = hardware["rf"]["max_b1_ut"] * 1e-6
    rf_step = system.block_duration_raster

    def rf_duration(turns):
        duration = max(100e-6, turns / (system.gamma * max_b1))
        return math.ceil(duration / rf_step - 1e-9) * rf_step

    rf90 = pp.make_block_pulse(
        flip_angle=math.pi / 2,
        duration=rf_duration(0.25),
        delay=system.rf_dead_time,
        system=system,
        use="excitation",
    )
    rf180 = pp.make_block_pulse(
        flip_angle=math.pi,
        duration=rf_duration(0.5),
        delay=system.rf_dead_time,
        phase_offset=math.pi / 2,
        system=system,
        use="refocusing",
    )
    t180 = float(pp.calc_duration(rf180))
    tpre = 8e-4
    if "total_bandwidth_hz" in request:
        flat = _snap_flat(system, samples, samples / request["total_bandwidth_hz"])
        try:
            gx = pp.make_trapezoid(
                channel="x", flat_area=samples / fov, flat_time=flat, system=system
            )
        except (AssertionError, ValueError) as exc:
            raise ValueError(
                "Readout exceeds the gradient limits. Lower bandwidth or increase FOV."
            ) from exc
    else:
        gx = _readout(pp, system, samples, fov, request["bandwidth_hz"], te, t180, tpre)
    encoding_areas = {"x": gx.area / 2, "y": (samples // 2) / fov}
    if slices > 1:
        encoding_areas["z"] = (slices // 2) / slab_fov
    for axis, area in encoding_areas.items():
        shortest = pp.make_trapezoid(channel=axis, area=area, system=systems[axis])
        tpre = max(tpre, pp.calc_duration(shortest))
    center = gx.rise_time + gx.flat_time / 2
    if te / 2 - t180 / 2 < tpre + center:
        raise ValueError(
            "TE is too short for the requested matrix, FOV, and bandwidth under the gradient and B1+ limits. Raise TE."
        )
    adc = pp.make_adc(
        num_samples=samples, duration=gx.flat_time, delay=gx.rise_time, system=system
    )
    gx_pre = pp.make_trapezoid(
        channel="x", area=-gx.area / 2, duration=tpre, system=system
    )
    spoil = pp.make_trapezoid(channel="z", area=16 * samples / fov, system=systems["z"])
    seq = pp.Sequence(system)
    pe_order: list[int] = []
    groups = _phase_encode_groups(samples, slices, etl, request.get("center_echo"))
    excite = float(rf90.delay) + float(getattr(rf90, "shape_dur", rf90.t[-1])) / 2
    refocus = float(rf180.delay) + float(getattr(rf180, "shape_dur", rf180.t[-1])) / 2
    read_center = float(gx.rise_time) + float(gx.flat_time) / 2

    def play(lines: range | list[int], record: bool) -> None:
        clock = 0.0

        def add(*events):
            nonlocal clock
            seq.add_block(*events)
            clock += float(pp.calc_duration(*events))

        def wait_until(target: float) -> None:
            gap = _delay(pp, system, target - clock)
            if target - clock < -1e-4:
                raise ValueError("TE is shorter than this spin echo allows. Raise TE.")
            if gap is not None:
                add(gap)

        add(rf90)
        for index, line in enumerate(lines):
            wait_until(excite + te / 2 + index * te - refocus)
            add(rf180)
            iz, iy = divmod(line, samples)
            ky = (iy - samples // 2) / fov
            gy = pp.make_trapezoid(
                channel="y", area=ky, duration=tpre, system=systems["y"]
            )
            gy_rew = pp.make_trapezoid(
                channel="y", area=-ky, duration=tpre, system=systems["y"]
            )
            wait_until(excite + (index + 1) * te - read_center - tpre)
            if slices > 1:
                kz = (iz - slices // 2) / slab_fov
                gz = pp.make_trapezoid(
                    channel="z", area=kz, duration=tpre, system=systems["z"]
                )
                gz_rew = pp.make_trapezoid(
                    channel="z", area=-kz, duration=tpre, system=systems["z"]
                )
                add(gx_pre, gy, gz)
            else:
                add(gx_pre, gy)
            wait_until(excite + (index + 1) * te - read_center)
            add(gx, adc)
            if slices > 1:
                add(gx_pre, gy_rew, gz_rew)
            else:
                add(gx_pre, gy_rew)
            if record:
                pe_order.append(line)
        add(spoil)
        if clock - tr > 1e-4:
            raise ValueError(
                "TR is shorter than this echo train. Raise TR or lower the echo train."
            )
        tail = _delay(pp, system, tr - clock)
        if tail is not None:
            add(tail)

    for _steady in range(2):
        play(range(0), False)
    for lines in groups:
        play(lines, True)

    ok, report = seq.check_timing()
    if not ok:
        detail = (
            report
            if isinstance(report, str)
            else "; ".join(str(item) for item in report)
        )
        raise ValueError(detail or "The pulse sequence timing is not playable.")
    return seq, pe_order, samples / gx.flat_time


def _simulate_once(mr0, seq, phantom):
    data = phantom.build()
    graph = mr0.compute_graph(seq, data, 200, 1e-3)
    signal = mr0.execute_graph(graph, seq, data, 1e-3, 1e-3, print_progress=False)
    return signal.detach().cpu().numpy().reshape(-1)


def _prepare_phantom(mr0, torch, request: dict, scale: float):
    samples = request["matrix"]
    slices = request["slices"]
    volume = slices > 1
    path = str(_phantom_file(volume))
    phantom = (
        mr0.VoxelGridPhantom.load(path)
        if volume
        else mr0.VoxelGridPhantom.load_mat(path)
    )
    if slices > 1 and (phantom.PD.ndim != 3 or phantom.PD.shape[2] < 2):
        raise ValueError("The numerical phantom must contain a volume for 3D TSE.")
    phantom = phantom.interpolate(samples, samples, slices)
    phantom.D = phantom.D * 0
    fov = request["fov_mm"] * 1e-3
    phantom.size = torch.tensor([fov, fov, fov / 2 if slices > 1 else 5e-3])
    coords = torch.linspace(-0.5, 0.5, samples).view(samples, 1, 1)
    span = (
        42.57747892e6
        * float(request["b0_t"])
        * float(request["inhomogeneity_ppm"])
        * 1e-6
    )
    phantom.B0 = coords.expand_as(phantom.B0) * span * scale
    return phantom


def _image(values, samples: int) -> dict:
    flat = [round(float(value), 5) for value in values.reshape(-1)]
    image = {"width": samples, "height": samples, "values": flat}
    if values.shape[0] > 1:
        image["depth"] = values.shape[0]
    return image


def _reconstruct(np, samples, pe_order: list[int], samples_n: int, slices: int):
    if samples.size != len(pe_order) * samples_n:
        raise RuntimeError(
            f"MRZero returned {samples.size} samples for {len(pe_order)} profiles."
        )
    raw = samples.reshape(len(pe_order), samples_n)
    kspace = np.zeros((slices * samples_n, samples_n), dtype=np.complex64)
    kspace[pe_order] = raw
    kspace = kspace.reshape(slices, samples_n, samples_n)
    image = np.fft.fftshift(np.fft.ifftn(np.fft.ifftshift(kspace)))
    magnitude = np.abs(image).astype(np.float64)
    center_profile = (slices // 2) * samples_n + samples_n // 2
    echo = np.abs(raw[pe_order.index(center_profile)])
    peak = float(echo.max()) or 1.0
    return magnitude, [round(float(value) / peak, 4) for value in echo]


def _subject_request(payload, request):
    """Validate the deliberately narrow first subject-specific acquisition."""
    import re

    subject = payload.get("subject_model")
    if not isinstance(subject, dict):
        raise TypeError("Invalid subject model.")
    path = Path(str(subject.get("subject", "")))
    if not path.is_absolute() or path.name != "subject.json":
        raise ValueError("Select a saved subject.json.")
    for key, pattern in (
        ("sha256", "[0-9a-f]{64}"),
        ("seg_run", "synthseg-[0-9a-f]{32}"),
        ("tissue_run", "tissue-[0-9a-f]{32}"),
    ):
        if not re.fullmatch(pattern, str(subject.get(key, ""))):
            raise ValueError(f"Invalid subject model {key}.")
    if subject.get("level") not in ("L0", "L1", "L2", "L3"):
        raise ValueError(
            "Choose L0–L3. L4 requires multi-component complex signal simulation and is not implemented."
        )
    if payload.get("custom_seq_b64") is not None:
        import base64
        import binascii

        encoded = payload["custom_seq_b64"]
        if not isinstance(encoded, str) or len(encoded) > 12_000_000:
            raise ValueError("Pulseq file exceeds the size limit.")
        try:
            raw = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise ValueError("Invalid Pulseq file encoding.") from exc
        if not raw or len(raw) > 8_000_000:
            raise ValueError("Pulseq file must contain 1–8000000 bytes.")
        slab = float(payload.get("slab_fov_mm", 0))
        if (
            subject.get("level") not in ("L0", "L1", "L2", "L3")
            or request["sequence"] != "tse_3D"
            or payload.get("orientation") != "Axial"
            or request["matrix"] < 8
            or request["slices"] < 2
            or request["matrix"] ** 2 * request["slices"] > SUBJECT_MAX_VOXELS
            or not math.isfinite(slab)
            or slab <= 0
        ):
            raise ValueError(
                "Custom Pulseq requires explicit axial phantom geometry (matrix ≥8, partitions ≥2, at most 1048576 voxels)."
            )
        request["slab_fov_mm"] = slab
        request["custom_seq_b64"] = encoded
        request["inspect_only"] = payload.get("inspect_only") is True
        return {
            key: str(subject[key])
            for key in ("subject", "sha256", "seg_run", "tissue_run", "level")
        }
    if (
        request["sequence"] != "tse_3D"
        or subject.get("level") not in ("L0", "L1", "L2", "L3")
        or request["slices"] < 2
        or request["matrix"] ** 2 * request["slices"] > SUBJECT_MAX_VOXELS
        or payload.get("averages", 1) != 1
        or payload.get("orientation") != "Axial"
        or payload.get("trajectory") != "Cartesian"
        or not 0 < float(payload.get("te_ms", 0)) < float(payload.get("tr_ms", 0))
        or not math.isfinite(float(payload.get("tr_ms", 0)))
        or "total_bandwidth_hz" not in request
    ):
        raise ValueError(
            "Subject baseline supports L0–L3 axial Cartesian 3D TSE, one average, matrix ≥8, partitions ≥2, at most 1048576 voxels, valid echo spacing/TR."
        )
    # Subject protocols are not silently clamped to the legacy phantom ranges.
    request["te_ms"] = float(payload["te_ms"])
    request["tr_ms"] = float(payload["tr_ms"])
    etl = float(payload.get("etl", 0))
    if not etl.is_integer() or not 2 <= etl <= 256:
        raise ValueError(
            "ETL must be an integer from 2 to 256 (worker resource guard)."
        )
    request["etl"] = int(etl)
    slab = float(payload.get("slab_fov_mm", 0))
    echo = float(payload.get("center_echo", 0))
    if (
        not math.isfinite(slab)
        or slab <= 0
        or not echo.is_integer()
        or not 1 <= echo <= min(request["etl"], request["matrix"] * request["slices"])
    ):
        raise ValueError("Choose a positive slab FOV and center echo within ETL.")
    if request["tr_ms"] <= request["te_ms"] * min(
        request["etl"], request["matrix"] * request["slices"]
    ):
        raise ValueError("TR must exceed the echo train duration.")
    request["slab_fov_mm"] = slab
    request["center_echo"] = int(echo)
    return {
        key: str(subject[key])
        for key in ("subject", "sha256", "seg_run", "tissue_run", "level")
    }


def _subject_maps(request):
    """Read checked selected-level maps and sample the centered axial volume in physical mm."""
    import hashlib

    import nibabel as nib
    import numpy as np
    from nibabel.processing import resample_from_to

    selected = request["subject_model"]
    subject = Path(selected["subject"])

    def checked(path):
        if path.is_symlink() or not path.is_file():
            raise ValueError("Missing or linked subject model file.")
        return path

    def read(path):
        return json.loads(checked(path).read_text(encoding="utf-8"))

    def verify(path, expected):
        h = hashlib.sha256()
        with checked(path).open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                h.update(block)
        if h.hexdigest() != expected:
            raise ValueError("Subject model checksum mismatch.")

    doc = read(subject)
    if (
        doc.get("schema_version") != "1.0"
        or doc["input"]["sha256"] != selected["sha256"]
    ):
        raise ValueError("Subject changed. Reopen and regenerate the tissue model.")
    verify(Path(doc["input"]["path"]), selected["sha256"])
    root = subject.parent
    seg = read(root / f"adelpha-synthseg-{selected['sha256']}.json")
    if seg["run"] != selected["seg_run"]:
        raise ValueError("Segmentation changed.")
    pointer = read(root / f"adelpha-tissue-{selected['seg_run']}.json")
    folder = root / selected["tissue_run"]
    if folder.is_symlink():
        raise ValueError("Linked tissue folder is not supported.")
    report = read(folder / "provenance.json")
    if (
        report != pointer
        or report.get("schema") != "adelpha-tissue-b1-v1"
        or report.get("run") != selected["tissue_run"]
        or report.get("seg_run") != selected["seg_run"]
        or report.get("input_sha256") != selected["sha256"]
    ):
        raise ValueError("Tissue model changed. Reopen the subject.")
    if not math.isclose(report["field_mT"], 1000 * request["b0_t"], abs_tol=1e-8):
        raise ValueError("Tissue field must match the active scanner field.")
    maps = {}
    target = None
    for prop in ("PD", "T1", "T2", "ADC"):
        name = f"{selected['level']}_{prop}.nii.gz"
        path = folder / name
        verify(path, report["sha256"][name])
        img = nib.load(path)
        if (
            list(img.shape) != report["dims"]
            or not np.isfinite(img.affine).all()
            or not np.allclose(img.affine, report["affine"])
            or img.header.get_xyzt_units()[0] != "mm"
        ):
            raise ValueError("Tissue map geometry mismatch.")
        if target is None:
            center = nib.affines.apply_affine(img.affine, (np.array(img.shape) - 1) / 2)
            n = request["matrix"]
            pitch = request["fov_mm"] / n
            # A scanner-centred FFT grid, aligned to subject RAS axes. No stretching.
            target = np.diag(
                [pitch, pitch, request["slab_fov_mm"] / request["slices"], 1.0]
            )
            target[:3, 3] = center - target[:3, :3] @ [
                n // 2,
                n // 2,
                request["slices"] // 2,
            ]
        values = np.asarray(
            resample_from_to(
                img,
                ((request["matrix"], request["matrix"], request["slices"]), target),
                order=0,
            ).dataobj,
            dtype=np.float32,
        )
        if not np.isfinite(values).all() or np.any(values < 0):
            raise ValueError("Invalid quantitative tissue map.")
        maps[prop] = values
    mask = maps["PD"] > 1e-6
    if not mask.any() or np.any(maps["T1"][mask] <= 0) or np.any(maps["T2"][mask] <= 0):
        raise ValueError("No valid tissue in the volume; check FOV.")
    return maps, target, report


def _subject_phantom(mr0, np, maps, target, path):
    """Use the stable NPZ phantom loader, not the analytical signal maps."""
    pd = maps["PD"]
    active = pd > 1e-6
    np.savez(
        path,
        PD_map=pd,
        T1_map=np.where(active, maps["T1"] / 1000, 1),
        T2_map=np.where(active, maps["T2"] / 1000, 0.1),
        D_map=maps["ADC"] * 1000,  # MRZero uses 10^-3 mm²/s.
        T2dash_map=np.full_like(pd, 1000),  # Near-ideal, no measured T2'.
        B0_map=np.zeros_like(pd),
        B1_map=np.ones_like(pd),
        FOV=np.array(pd.shape) * np.diag(target)[:3] / 1000,
    )
    return mr0.VoxelGridPhantom.load(str(path))


def _subject_reconstruct(np, ktraj, signal, fov_mm, slab_fov_mm, n, slices):
    """Bin by physical Cartesian coordinates, preserving phase-encode sign."""
    xyz = ktraj[:, :3] * (np.array([fov_mm, fov_mm, slab_fov_mm]) / 1000)
    offset = xyz - xyz.min(axis=0)
    bins = np.rint(offset).astype(int)
    if (
        not np.allclose(offset, bins, atol=0.05, rtol=0)
        or np.any(bins < 0)
        or np.any(bins >= np.array([n, n, slices]))
        or np.unique(bins, axis=0).shape[0] != n * n * slices
    ):
        raise ValueError("Imported ADC trajectory is not a complete Cartesian grid.")
    kspace = np.zeros((n, n, slices), dtype=np.complex64)
    kspace[bins[:, 0], bins[:, 1], bins[:, 2]] = signal
    image = np.abs(np.fft.fftshift(np.fft.ifftn(np.fft.ifftshift(kspace)))).astype(
        np.float32
    )
    return kspace, image


def _inspect_custom_seq(np, seq, request):
    """Inspect waveform limits without invoking hardware or changing the file."""
    ok, problems = seq.check_timing()
    if not ok:
        raise ValueError(f"Pulseq timing check failed: {problems}")
    gamma = float(seq.system.gamma)
    hardware = request["scanner_hardware"]
    waves = seq.waveforms_and_times()[0]
    peaks = {}
    for axis, wave in zip("xyz", waves[:3], strict=True):
        if wave.size:
            t, g = np.asarray(wave[0]).real, np.asarray(wave[1]).real
            if not np.isfinite(t).all() or not np.isfinite(g).all():
                raise ValueError("Nonfinite gradient waveform.")
            dt, dg = np.diff(t), np.diff(g)
            if np.any(dt < 0) or np.any((dt == 0) & (np.abs(dg) > 1e-6)):
                raise ValueError("Discontinuous gradient waveform.")
            slew = np.max(np.abs(dg[dt > 0] / dt[dt > 0]), initial=0) / gamma
            peak = np.max(np.abs(g), initial=0) / gamma * 1000
        else:
            peak = slew = 0.0
        limits = hardware["gradients"][axis]
        if peak > limits["max_mt_m"] * 1.001 or slew > limits["slew_t_m_s"] * 1.001:
            raise ValueError(f"Pulseq exceeds {axis.upper()} gradient or slew limit.")
        peaks[axis] = {"max_mt_m": float(peak), "slew_t_m_s": float(slew)}
    rf = 0.0
    for idx in seq.block_events:
        pulse = getattr(seq.get_block(idx), "rf", None)
        if pulse is not None:
            values = np.abs(pulse.signal)
            if not np.isfinite(values).all():
                raise ValueError("Nonfinite RF waveform.")
            rf = max(rf, float(values.max(initial=0)) / gamma * 1e6)
    if rf > hardware["rf"]["max_b1_ut"] * 1.001:
        raise ValueError("Pulseq exceeds scanner RF amplitude limit.")
    reference, *_ = seq.calculate_kspace()
    if (
        reference.shape[1] < 1
        or reference.shape[1] > 1_000_000
        or not np.isfinite(reference).all()
    ):
        raise ValueError("Pulseq must have 1–1000000 finite ADC samples.")
    info = {
        "adc_samples": int(reference.shape[1]),
        "duration_s": float(seq.duration()[0]),
        "gradients": peaks,
        "peak_b1_ut": rf,
    }
    definitions = getattr(seq, "definitions", {})
    declared = definitions.get("FOV")
    if isinstance(declared, (list, tuple, np.ndarray)):
        fov = np.asarray(declared, dtype=float)
        if fov.shape == (3,) and np.isfinite(fov).all() and np.all(fov > 0):
            info["declared_fov_mm"] = (fov * 1000).tolist()
    return reference, info


def _custom_grid_kind(np, ktraj, request):
    """Only complete 3D Cartesian grids receive an automatic FFT."""
    n, z = request["matrix"], request["slices"]
    if ktraj.shape[0] != n * n * z:
        return "raw"
    try:
        _subject_reconstruct(
            np,
            ktraj,
            np.zeros(ktraj.shape[0], dtype=np.complex64),
            request["fov_mm"],
            request["slab_fov_mm"],
            n,
            z,
        )
    except ValueError:
        return "raw"
    # Do not silently reconstruct a shifted phase-encode grid, or partial data.
    scaled = (
        ktraj[:, :3]
        * np.array([request["fov_mm"], request["fov_mm"], request["slab_fov_mm"]])
        / 1000
    )
    if np.any(np.abs(scaled.min(axis=0) + np.array([n // 2, n // 2, z // 2])) > 0.55):
        return "raw"
    return "cartesian_3d"


def _subject_acquisition(request):
    """Baseline: actual Pulseq -> MRZero -> complex samples -> Cartesian FFT."""
    import base64
    import hashlib
    import uuid

    import MRzeroCore as mr0
    import nibabel as nib
    import numpy as np
    import torch

    custom = "custom_seq_b64" in request
    if not request.get("inspect_only"):
        maps, affine, report = _subject_maps(request)
    if not custom:
        seq, pe_order, bandwidth = _build_sequence(request)
    else:
        pe_order, bandwidth = [], None
    n = request["matrix"]
    slices = request["slices"]
    root = Path(request["subject_model"]["subject"]).parent
    run = "acquisition-" + uuid.uuid4().hex
    with tempfile.TemporaryDirectory(dir=root, prefix=".acquisition-") as tmp:
        work = Path(tmp)
        path = work / "acquisition.seq"
        if custom:
            path.write_bytes(base64.b64decode(request["custom_seq_b64"], validate=True))
            pp = _import_pypulseq()
            seq = pp.Sequence()
            seq.read(str(path))
            reference, inspection = _inspect_custom_seq(np, seq, request)
        else:
            seq.write(str(path))
            reference, *_ = seq.calculate_kspace()
            inspection = {}
        imported = mr0.Sequence.import_file(str(path))
        ktraj = imported.get_kspace().detach().cpu().numpy()
        if ktraj.shape != (reference.shape[1], 4) or not np.allclose(
            ktraj[:, :3], reference.T, atol=0.03, rtol=1e-4
        ):
            raise ValueError(
                "Imported Pulseq trajectory differs from the PyPulseq trajectory."
            )
        # Cross-check the zero ky/kz line in the imported trajectory against the
        # chosen echo slot; the readout center itself may lie between ADC samples.
        kind = _custom_grid_kind(np, ktraj, request) if custom else "cartesian_3d"
        if (
            custom
            and "declared_fov_mm" in inspection
            and not np.allclose(
                inspection["declared_fov_mm"],
                [request["fov_mm"], request["fov_mm"], request["slab_fov_mm"]],
                rtol=0.01,
                atol=0.1,
            )
        ):
            kind = "raw"
            inspection["geometry_warning"] = (
                "Declared Pulseq FOV differs from the confirmed geometry."
            )
        if request.get("inspect_only"):
            return {"ok": True, "inspection": {**inspection, "trajectory": kind}}
        center_lines = np.flatnonzero(np.all(np.abs(ktraj[::n, 1:3]) < 0.03, axis=1))
        if not custom and (
            center_lines.size != 1
            or int(center_lines[0]) % request["etl"] != request["center_echo"] - 1
        ):
            raise ValueError("Imported center phase line is not at the requested echo.")
        phantom = _subject_phantom(mr0, np, maps, affine, work / "phantom.npz")
        with torch.no_grad():
            signal = _simulate_once(mr0, imported, phantom)
        if signal.size != ktraj.shape[0] or not np.isfinite(signal).all():
            raise ValueError("Invalid MRZero ADC samples.")
        np.save(work / "signal.npy", signal)
        np.save(work / "trajectory.npy", ktraj)
        # Scanner-local affine only until orientation/registration validation.
        local = affine.copy()
        local[:3, 3] = -local[:3, :3] @ [n // 2, n // 2, slices // 2]
        preview = None
        if kind == "cartesian_3d":
            kspace, image = _subject_reconstruct(
                np, ktraj, signal, request["fov_mm"], request["slab_fov_mm"], n, slices
            )
            np.save(work / "kspace.npy", kspace)
            img = nib.Nifti1Image(image, local)
            img.header.set_xyzt_units("mm")
            nib.save(img, work / "reconstructed.nii.gz")
            preview = _image(image.transpose(2, 1, 0), n)
        effective_te = None if custom else request["center_echo"] * request["te_ms"]
        payload = {
            "ok": True,
            "run": run,
            "output_folder": str(root / run),
            "matrix": n,
            "field_mT": report["field_mT"],
            "level": request["subject_model"]["level"],
            "image": preview,
            "trajectory": kind,
            "adc_samples": int(signal.size),
            "slices": slices,
            "slab_fov_mm": request["slab_fov_mm"],
            "echo_spacing_ms": None if custom else request["te_ms"],
            "effective_te_ms": effective_te,
            "etl": None if custom else request["etl"],
            "center_echo": None if custom else request["center_echo"],
        }
        (work / "provenance.json").write_text(
            json.dumps(
                {
                    "schema": "adelpha-subject-acquisition-v1",
                    "run": run,
                    "request": {
                        k: v
                        for k, v in request.items()
                        if k != "custom_seq_b64"
                        and (
                            not custom
                            or k
                            in {
                                "subject_model",
                                "b0_t",
                                "scanner_hardware",
                                "matrix",
                                "slices",
                                "fov_mm",
                                "slab_fov_mm",
                            }
                        )
                    },
                    "sequence_source": "custom" if custom else "built-in 3D TSE",
                    "level": request["subject_model"]["level"],
                    "tissue_run": report["run"],
                    "source_sampling_affine_mm": affine.tolist(),
                    "reconstruction_affine_mm": local.tolist(),
                    "effective_bandwidth_hz": bandwidth,
                    "phase_encode_order": pe_order,
                    "effective_te_ms": effective_te,
                    "trajectory": kind,
                    "inspection": inspection,
                    "echo_ordering": "from imported file"
                    if custom
                    else "linear ky/kz, cyclic echo-slot rotation",
                    "sequence_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                    "versions": {
                        module.__name__: str(getattr(module, "__version__", "unknown"))
                        for module in (mr0, np, nib, torch)
                    },
                    "source_map_sha256": {
                        key: report["sha256"][key]
                        for key in (
                            f"{request['subject_model']['level']}_{p}.nii.gz"
                            for p in ("PD", "T1", "T2", "ADC")
                        )
                    },
                    "assumptions": "centered axial volume; nearest-neighbour maps; RF from Pulseq (built-in RF nonselective); ideal B0/B1; single coil; T2prime=1000 s; no noise; unregistered scanner grid",
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        (work / "preview.json").write_text(json.dumps(payload), encoding="utf-8")
        work.rename(root / run)
    return payload


def simulate(request: dict) -> dict:
    if "subject_model" in request:
        return _subject_acquisition(request)
    import time

    import MRzeroCore as mr0
    import numpy as np
    import torch

    torch.set_grad_enabled(False)
    started = time.perf_counter()
    samples = request["matrix"]
    slices = request["slices"]
    seq, pe_order, effective_bandwidth = _build_sequence(request)
    with tempfile.TemporaryDirectory(prefix="adelpha-mr0-seq-") as tmp:
        path = str(Path(tmp) / "sequence.seq")
        seq.write(path)
        seq0 = mr0.Sequence.import_file(path)
    uniform_phantom = _prepare_phantom(mr0, torch, request, 0.0)
    spins = int(torch.count_nonzero(uniform_phantom.PD > 1e-6))
    uniform = _simulate_once(mr0, seq0, uniform_phantom)
    magnitude, echo = _reconstruct(np, uniform, pe_order, samples, slices)
    rng = np.random.default_rng(1)
    sigma = 0.045 * float(magnitude.max() or 1.0) / math.sqrt(request["averages"])
    noise = rng.normal(0.0, sigma, magnitude.shape)
    noisy = np.clip(magnitude + noise, 0.0, None)
    if float(request["inhomogeneity_ppm"]) > 0:
        shifted = _simulate_once(mr0, seq0, _prepare_phantom(mr0, torch, request, 1.0))
        inhomogeneous, _echo = _reconstruct(np, shifted, pe_order, samples, slices)
    else:
        inhomogeneous = magnitude
    center = magnitude[
        slices // 2, samples // 4 : 3 * samples // 4, samples // 4 : 3 * samples // 4
    ]
    snr = float(np.mean(center) / (sigma or 1e-6))
    shots = math.ceil(len(pe_order) / request["etl"])
    elapsed = time.perf_counter() - started
    payload = {
        "ok": True,
        "suite": "low-field",
        "title": NAMES[request["sequence"]],
        "summary": f"MRZero phase-distribution graph, {slices} reconstructed partition(s).",
        "phantom": "numerical brain (subject05)" if slices > 1 else "numerical brain",
        "spins": spins,
        "profiles": len(pe_order),
        "samples_per_profile": samples,
        "scanner_b0_t": request["b0_t"],
        "gmax_mt_m": request["gmax_mt_m"],
        "scanner_hardware": request["scanner_hardware"],
        "inhomogeneity_ppm": request["inhomogeneity_ppm"],
        "sequence": NAMES[request["sequence"]],
        "sequence_id": request["sequence"],
        "tr_ms": request["tr_ms"],
        "te_ms": request["te_ms"],
        "flip_deg": request["flip_deg"],
        "averages": request["averages"],
        "voxel_mm": request["fov_mm"] / samples,
        "fov_mm": request["fov_mm"],
        "matrix": samples,
        "bandwidth_hz": request.get("total_bandwidth_hz", request["bandwidth_hz"]),
        "effective_total_bandwidth_hz": round(effective_bandwidth, 3),
        "scan_time_s": round(shots * request["tr_ms"] * request["averages"] / 1000, 3),
        "snr": round(snr, 2),
        "elapsed_s": round(elapsed, 3),
        "echo": echo,
        "image": _image(magnitude, samples),
        "noise_image": _image(noise, samples),
        "field_error_image": _image(inhomogeneous - magnitude, samples),
        "noisy_image": _image(noisy, samples),
        "inhomogeneous_image": _image(inhomogeneous, samples),
        "reconstruction_error": "",
    }
    if slices > 1:
        payload["slab_fov_mm"] = request["fov_mm"] / 2
    del seq, seq0, uniform_phantom, uniform, magnitude, noisy, inhomogeneous
    with contextlib.suppress(Exception):
        torch.cuda.empty_cache()
    import gc

    gc.collect()
    return payload


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("usage: mrzero_sim.py params.json result.json")
    destination = Path(sys.argv[2])
    try:
        _shim_typing()
        request = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
        payload = simulate(request)
    except Exception as exc:  # noqa: BLE001 - Return failures across the worker JSON boundary.
        import traceback

        payload = {
            "ok": False,
            "error": f"{type(exc).__name__}: {exc}",
            "traceback": traceback.format_exc(),
        }
    finally:
        import gc

        with contextlib.suppress(Exception):
            import torch

            torch.cuda.empty_cache()
        gc.collect()
    destination.write_text(json.dumps(payload), encoding="utf-8")
    raise SystemExit(0 if payload.get("ok") else 1)


if __name__ == "__main__":
    main()
