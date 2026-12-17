import json
from pathlib import Path

import pytest

console = Path(__file__).resolve().parents[1]


def test_studio_sequences_keep_their_parameters():
    import sys

    sys.path.insert(0, str(console))
    from services.api.mrzero_sim import low_field_request

    spin_echo = low_field_request(
        {"sequence": "se_2D", "tr_ms": 100, "te_ms": 5, "bandwidth_hz": 250}
    )
    assert spin_echo["sequence"] == "se_2D"
    assert spin_echo["te_ms"] == 5
    assert spin_echo["tr_ms"] == 100
    assert spin_echo["etl"] == 1

    turbo = low_field_request(
        {
            "sequence": "tse_3D",
            "tr_ms": 1000,
            "te_ms": 15,
            "etl": 8,
            "bandwidth_hz": 1000,
        }
    )
    assert turbo["sequence"] == "tse_3D"
    assert turbo["etl"] == 8
    assert turbo["te_ms"] == 15
    assert turbo["tr_ms"] == 1000


def test_unknown_sequence_is_rejected():
    import sys

    sys.path.insert(0, str(console))
    from services.api.mrzero_sim import run_suite

    with pytest.raises(ValueError, match="MRZero"):
        run_suite("low-field", {"sequence": "epi"})


def test_unknown_suite_is_rejected():
    import sys

    sys.path.insert(0, str(console))
    from services.api.mrzero_sim import run_suite

    with pytest.raises(ValueError, match="Unknown"):
        run_suite("not-a-suite")


def test_runner_reads_result_json(tmp_path, monkeypatch):
    import sys

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    def fake_run(command, **_kwargs):
        result = Path(command[-1])
        result.write_text(
            json.dumps(
                {"ok": True, "suite": "low-field", "echo": [0, 1], "image": None}
            ),
            encoding="utf-8",
        )
        return type("Proc", (), {"returncode": 0, "stdout": "", "stderr": ""})()

    monkeypatch.setattr(mrzero_sim.subprocess, "run", fake_run)
    payload = mrzero_sim.run_suite(
        "low-field", {"sequence": "se_2D", "te_ms": 5, "tr_ms": 100}
    )
    assert payload["ok"] is True
    assert payload["echo"] == [0, 1]


def test_packaged_runtime_uses_run_script(monkeypatch):
    import sys

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    seen = {}

    def fake_run(command, **_kwargs):
        seen["command"] = command
        Path(command[-1]).write_text(
            json.dumps({"ok": True, "echo": [0]}), encoding="utf-8"
        )
        return type("Proc", (), {"returncode": 0, "stdout": "", "stderr": ""})()

    monkeypatch.setattr(mrzero_sim.subprocess, "run", fake_run)
    monkeypatch.setattr(
        mrzero_sim.sys,
        "executable",
        "/usr/lib/Adelpha/python-runtime/adelpha-python-runtime",
    )
    payload = mrzero_sim.run_suite(
        "low-field", {"sequence": "se_2D", "te_ms": 5, "tr_ms": 100}
    )
    assert payload["ok"] is True
    assert seen["command"][1] == "run-script"
    assert seen["command"][2].endswith("mrzero_sim.py")


def _rf_rows(text: str) -> list[list[str]]:
    rows = []
    grab = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped == "[RF]":
            grab = True
            continue
        if grab:
            if stripped.startswith("["):
                break
            if stripped and not stripped.startswith("#"):
                rows.append(stripped.split())
    return rows


def test_written_seq_rf_records_include_time_shape_id(tmp_path):
    import sys

    sys.path.insert(0, str(console))
    from services.api.mrzero_sim import (
        _build_sequence,
        _import_pypulseq,
        low_field_request,
    )

    try:
        _import_pypulseq()
    except ImportError:
        pytest.skip("PyPI pypulseq is not installed")

    seq, _pe_order, _np = _build_sequence(
        low_field_request({"sequence": "se_2D", "te_ms": 5, "tr_ms": 100})
    )
    path = tmp_path / "sequence.seq"
    seq.write(str(path))
    rows = _rf_rows(path.read_text(encoding="utf-8"))
    assert rows, "the sequence file has no RF events"
    for row in rows:
        assert len(row) >= 8, row
    assert "time_shape_id" in path.read_text(encoding="utf-8")


@pytest.mark.parametrize("matrix", [32, 128])
def test_studio_cartesian_matrix_reaches_pulseq(matrix):
    import sys

    sys.path.insert(0, str(console))
    from services.api.mrzero_sim import (
        _build_sequence,
        _import_pypulseq,
        low_field_request,
    )

    try:
        _import_pypulseq()
    except ImportError:
        pytest.skip("PyPI pypulseq is not installed")

    params = {"matrix": matrix, "fov_mm": 64, "te_ms": 16, "total_bandwidth_hz": 16000}
    seq, phase_order, effective_bandwidth = _build_sequence(low_field_request(params))
    adc_counts = [
        block.adc.num_samples
        for index in seq.block_events
        if (block := seq.get_block(index)).adc is not None
    ]
    assert phase_order == list(range(matrix))
    assert adc_counts == [matrix] * matrix
    assert effective_bandwidth == pytest.approx(16000)
    assert seq.check_timing()[0]

    if matrix == 128:
        with pytest.raises(ValueError, match="TE is too short"):
            _build_sequence(low_field_request({**params, "te_ms": 5}))


def test_tse_volume_encodes_each_partition_and_reconstructs_a_stack():
    import sys

    import numpy as np

    sys.path.insert(0, str(console))
    from services.api.mrzero_sim import (
        _build_sequence,
        _image,
        _import_pypulseq,
        _reconstruct,
        low_field_request,
    )

    try:
        _import_pypulseq()
    except ImportError:
        pytest.skip("PyPI pypulseq is not installed")

    params = low_field_request(
        {
            "sequence": "tse_3D",
            "matrix": 64,
            "slices": 8,
            "fov_mm": 200,
            "te_ms": 15,
            "tr_ms": 1000,
            "etl": 8,
            "total_bandwidth_hz": 32000,
        }
    )
    seq, profile_order, _ = _build_sequence(params)
    k_adc, *_ = seq.calculate_kspace()
    assert seq.check_timing()[0]
    assert k_adc.shape == (3, 64 * 64 * 8)
    expected_ky = np.tile(np.arange(-32, 32) / 0.2, 8)
    expected_kz = np.repeat(np.arange(-4, 4) / 0.1, 64)
    np.testing.assert_allclose(k_adc[1:, ::64], [expected_ky, expected_kz], atol=1e-5)

    volume = np.zeros((8, 64, 64))
    volume[2, 12, 15] = 1
    volume[5, 33, 41] = 2
    raw = np.fft.fftshift(np.fft.fftn(np.fft.ifftshift(volume))).ravel()
    reconstructed, _ = _reconstruct(np, raw, profile_order, 64, 8)
    np.testing.assert_allclose(reconstructed, volume, atol=1e-6)
    assert _image(reconstructed, 64)["depth"] == 8


@pytest.mark.parametrize("field_strength", [0.048, 0.064, 0.2])
def test_scanner_field_strength_is_preserved(field_strength):
    import sys

    sys.path.insert(0, str(console))
    from services.api.mrzero_sim import low_field_request

    assert low_field_request({"b0_t": field_strength})["b0_t"] == field_strength


def test_scanner_hardware_limits_are_used_in_pulseq(tmp_path):
    import sys

    sys.path.insert(0, str(console))
    from services.api.mrzero_sim import (
        _build_sequence,
        _import_pypulseq,
        low_field_request,
    )

    try:
        pp = _import_pypulseq()
    except ImportError:
        pytest.skip("PyPI pypulseq is not installed")

    hardware = {
        "inhomogeneity_ppm": 95,
        "gradients": {
            "x": {"max_mt_m": 18, "slew_t_m_s": 35},
            "y": {"max_mt_m": 6, "slew_t_m_s": 12},
            "z": {"max_mt_m": 10, "slew_t_m_s": 20},
        },
        "rf": {"tx_channels": 2, "rx_channels": 4, "max_b1_ut": 25},
    }
    request = low_field_request(
        {
            "sequence": "tse_3D",
            "matrix": 32,
            "slices": 8,
            "fov_mm": 200,
            "te_ms": 25,
            "tr_ms": 1000,
            "total_bandwidth_hz": 16000,
            "scanner_hardware": hardware,
            "b0_t": 0.064,
        }
    )
    assert request["scanner_hardware"] == hardware
    assert request["inhomogeneity_ppm"] == 95
    seq, _, _ = _build_sequence(request)
    assert seq.system.B0 == pytest.approx(0.064)
    path = tmp_path / "hardware.seq"
    seq.write(str(path))
    exported = pp.Sequence()
    exported.read(str(path))
    assert exported.check_timing()[0]
    gamma = pp.Opts().gamma
    active_axes = set()
    rf_durations = []
    for block_id in exported.block_events:
        block = exported.get_block(block_id)
        if block.rf:
            rf_durations.append(block.rf.shape_dur)
            assert max(abs(block.rf.signal)) <= gamma * 25e-6 * 1.00001
        for axis, limits in hardware["gradients"].items():
            grad = getattr(block, f"g{axis}")
            if grad is not None and grad.amplitude:
                active_axes.add(axis)
                assert (
                    abs(grad.amplitude) <= gamma * limits["max_mt_m"] * 1e-3 * 1.00001
                )
                assert (
                    abs(grad.amplitude) / min(grad.rise_time, grad.fall_time)
                    <= gamma * limits["slew_t_m_s"] * 1.00001
                )
    assert active_axes == {"x", "y", "z"}
    assert min(rf_durations) >= 0.25 / (gamma * 25e-6)
    assert max(rf_durations) >= 0.5 / (gamma * 25e-6)


def test_mrzero_reconstruction_responds_to_scanner_off_resonance(tmp_path, monkeypatch):
    import sys

    import numpy as np
    from scipy.io import savemat

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    mrzero_sim._shim_typing()
    mr0 = pytest.importorskip("MRzeroCore")
    torch = pytest.importorskip("torch")

    # MRZero MAT channels are PD, T1, T2, B0 and B1. Use an asymmetric
    # object so changes in the readout direction are observable.
    maps = np.zeros((16, 16, 5), dtype=np.float32)
    maps[3:12, 4:9, 0] = 1
    maps[8:14, 9:13, 0] = 0.6
    maps[..., 1] = 1.0
    maps[..., 2] = 0.1
    maps[..., 4] = 1.0
    path = tmp_path / "phantom.mat"
    savemat(path, {"phantom": maps})
    monkeypatch.setattr(mrzero_sim, "_phantom_file", lambda _volume: path)

    params = {
        "matrix": 16,
        "fov_mm": 200,
        "te_ms": 20,
        "tr_ms": 1000,
        "total_bandwidth_hz": 4000,
    }

    def run(field, ppm):
        request = mrzero_sim.low_field_request({**params, "b0_t": field})
        hardware = request["scanner_hardware"]
        hardware["inhomogeneity_ppm"] = ppm
        request = mrzero_sim.low_field_request(
            {
                **params,
                "b0_t": field,
                "scanner_hardware": hardware,
            }
        )
        phantom = mrzero_sim._prepare_phantom(mr0, torch, request, 1.0)
        span = float(phantom.B0.max() - phantom.B0.min())
        assert span == pytest.approx(42.57747892e6 * field * ppm * 1e-6)
        # simulate writes Pulseq, imports it into MRZero, executes the graph
        # and reconstructs the actual complex signal.
        result = mrzero_sim.simulate(request)
        assert result["scanner_b0_t"] == field
        assert result["inhomogeneity_ppm"] == ppm
        return np.array(result["image"]["values"]), np.array(
            result["field_error_image"]["values"]
        )

    grad_enabled = torch.is_grad_enabled()
    try:
        uniform, zero = run(0.048, 0)
        reference, low_field_error = run(0.048, 500)
        high_field_uniform, high_field_error = run(0.2, 500)
    finally:
        torch.set_grad_enabled(grad_enabled)

    assert uniform.max() > 0
    np.testing.assert_array_equal(zero, np.zeros_like(zero))
    np.testing.assert_allclose(reference, uniform, atol=1e-5)
    np.testing.assert_allclose(high_field_uniform, uniform, atol=1e-5)
    assert np.linalg.norm(low_field_error) > 1e-3 * np.linalg.norm(uniform)
    assert np.linalg.norm(high_field_error - low_field_error) > 1e-3 * np.linalg.norm(
        uniform
    )


def test_mrzero_import_preserves_constrained_pulseq_trajectory(tmp_path):
    import sys

    import numpy as np

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    mrzero_sim._shim_typing()
    mr0 = pytest.importorskip("MRzeroCore")
    params = {
        "sequence": "tse_3D",
        "matrix": 16,
        "slices": 4,
        "fov_mm": 200,
        "te_ms": 25,
        "tr_ms": 1000,
        "total_bandwidth_hz": 8000,
        "scanner_hardware": {
            "inhomogeneity_ppm": 20,
            "gradients": {
                "x": {"max_mt_m": 12, "slew_t_m_s": 18},
                "y": {"max_mt_m": 5, "slew_t_m_s": 10},
                "z": {"max_mt_m": 8, "slew_t_m_s": 15},
            },
            "rf": {"tx_channels": 1, "rx_channels": 1, "max_b1_ut": 25},
        },
    }
    sequence, _, _ = mrzero_sim._build_sequence(mrzero_sim.low_field_request(params))
    path = tmp_path / "constrained.seq"
    sequence.write(str(path))
    imported = mr0.Sequence.import_file(str(path))
    reference, *_ = sequence.calculate_kspace()
    actual = imported.get_kspace().cpu().numpy()
    assert actual.shape == (16 * 16 * 4, 4)
    # The .seq format rounds gradient amplitudes when serializing.
    np.testing.assert_allclose(actual[:, :3], reference.T, rtol=1e-4, atol=0.03)


def _subject_params(tmp_path):
    return {
        "sequence": "tse_3D",
        "matrix": 16,
        "fov_mm": 160,
        "slices": 4,
        "slab_fov_mm": 20,
        "etl": 4,
        "center_echo": 2,
        "te_ms": 20,
        "tr_ms": 1000,
        "total_bandwidth_hz": 4000,
        "b0_t": 0.064,
        "averages": 1,
        "orientation": "Axial",
        "trajectory": "Cartesian",
        "subject_model": {
            "subject": str(tmp_path / "subject.json"),
            "sha256": "a" * 64,
            "seg_run": "synthseg-" + "b" * 32,
            "tissue_run": "tissue-" + "c" * 32,
            "level": "L0",
        },
    }


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("sequence", "se_2D"),
        ("matrix", 1024),
        ("orientation", "Coronal"),
        ("trajectory", "Radial"),
        ("averages", 2),
        ("te_ms", 1001),
        ("slices", 1),
    ],
)
def test_subject_baseline_rejects_unsupported_acquisitions(tmp_path, key, value):
    import sys

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    payload = _subject_params(tmp_path)
    payload[key] = value
    with pytest.raises(ValueError, match="Subject baseline"):
        mrzero_sim.low_field_request(payload)


def _subject_fixture(tmp_path):
    import hashlib

    import numpy as np

    nib = pytest.importorskip("nibabel")
    params = _subject_params(tmp_path)
    selected = params["subject_model"]
    source = tmp_path / "input.nii"
    source.write_bytes(b"synthetic input identity")
    selected["sha256"] = hashlib.sha256(source.read_bytes()).hexdigest()
    root = tmp_path / selected["tissue_run"]
    root.mkdir()
    (tmp_path / "subject.json").write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "input": {"path": str(source), "sha256": selected["sha256"]},
            }
        )
    )
    (tmp_path / f"adelpha-synthseg-{selected['sha256']}.json").write_text(
        json.dumps({"run": selected["seg_run"]})
    )
    affine = np.diag([10.0, 10.0, 5.0, 1.0])
    pd = np.zeros((16, 16, 4), np.float32)
    pd[4:11, 5:10, :] = 1
    pd[10:13, 10:12, 2:] = 0.5
    hashes = {}
    for name, values in {
        "PD": pd,
        "T1": np.full_like(pd, 600),
        "T2": np.full_like(pd, 50),
        "ADC": np.full_like(pd, 0.0008),
    }.items():
        for index in range(4):
            path = root / f"L{index}_{name}.nii.gz"
            # Distinct T1 values test actual level-specific file selection.
            img = nib.Nifti1Image(
                values + index * 100 if name == "T1" else values, affine
            )
            img.header.set_xyzt_units("mm")
            nib.save(img, path)
            hashes[path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
    report = {
        "schema": "adelpha-tissue-b1-v1",
        "run": selected["tissue_run"],
        "input_sha256": selected["sha256"],
        "seg_run": selected["seg_run"],
        "field_mT": 64,
        "dims": list(pd.shape),
        "affine": affine.tolist(),
        "sha256": hashes,
    }
    for path in (
        root / "provenance.json",
        tmp_path / f"adelpha-tissue-{selected['seg_run']}.json",
    ):
        path.write_text(json.dumps(report))
    return params, root


def test_subject_map_geometry_units_and_field_guard(tmp_path):
    import sys

    import numpy as np

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    params, root = _subject_fixture(tmp_path)
    request = mrzero_sim.low_field_request(params)
    maps, affine, _ = mrzero_sim._subject_maps(request)
    assert maps["PD"].shape == (16, 16, 4)
    assert np.max(maps["PD"]) == 1
    assert maps["T1"][maps["PD"] > 0].min() == 600
    assert np.diag(affine).tolist() == [10, 10, 5, 1]
    with pytest.raises(ValueError, match="field must match"):
        mrzero_sim._subject_maps({**request, "b0_t": 0.2})
    with (root / "L0_PD.nii.gz").open("ab") as stream:
        stream.write(b"changed")
    with pytest.raises(ValueError, match="checksum"):
        mrzero_sim._subject_maps(request)


def test_subject_real_pulseq_mrzero_and_te_response(tmp_path):
    import sys

    import numpy as np

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    mrzero_sim._shim_typing()
    pytest.importorskip("MRzeroCore")
    pytest.importorskip("torch")
    params, _ = _subject_fixture(tmp_path)
    first = mrzero_sim.simulate(mrzero_sim.low_field_request(params))
    second = mrzero_sim.simulate(mrzero_sim.low_field_request({**params, "te_ms": 30}))
    a, b = Path(first["output_folder"]), Path(second["output_folder"])
    assert a != b
    for folder in (a, b):
        assert (folder / "acquisition.seq").is_file()
        assert (folder / "reconstructed.nii.gz").is_file()
        assert np.load(folder / "signal.npy").shape == (1024,)
        assert np.load(folder / "trajectory.npy").shape == (1024, 4)
        k = np.load(folder / "kspace.npy")
        assert k.shape == (16, 16, 4) and np.iscomplexobj(k)
        assert np.isfinite(k).all()
    assert first["image"]["depth"] == second["image"]["depth"] == 4
    assert first["effective_te_ms"] == 40
    assert second["effective_te_ms"] == 60
    # Verify the center phase line is acquired at the selected echo slot.
    provenance = json.loads((a / "provenance.json").read_text())
    assert provenance["phase_encode_order"].index(2 * 16 + 8) % 4 == 1
    # Compare center k-space amplitude, not separately normalized preview.
    dc_a = abs(np.load(a / "kspace.npy")[8, 8, 2])
    dc_b = abs(np.load(b / "kspace.npy")[8, 8, 2])
    assert dc_a > dc_b > 0
    assert dc_b / dc_a == pytest.approx(np.exp(-20 / 50), rel=0.4)


def test_subject_cartesian_binning_preserves_asymmetric_grid():
    import sys

    import numpy as np

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    n = 8
    slices = 4
    original = np.zeros((n, n, slices))
    original[1, 5, 1] = 1
    original[6, 2, 3] = 0.4
    k = np.fft.fftshift(np.fft.fftn(np.fft.ifftshift(original)))
    # Readout/phase encode may have different acquisition order.
    xyz = np.indices((n, n, slices)).reshape(3, -1).T[::-1] - [
        n // 2,
        n // 2,
        slices // 2,
    ]
    trajectory = np.column_stack((xyz / [0.2, 0.2, 0.08], np.zeros(n * n * slices)))
    signal = k[xyz[:, 0] + n // 2, xyz[:, 1] + n // 2, xyz[:, 2] + slices // 2]
    recovered_k, recovered = mrzero_sim._subject_reconstruct(
        np, trajectory, signal, 200, 80, n, slices
    )
    np.testing.assert_allclose(recovered_k, k, atol=1e-6)
    np.testing.assert_allclose(recovered, original, atol=1e-6)


@pytest.mark.parametrize("center_echo", [1, 2, 4, 8])
def test_subject_tse_center_echo_order(center_echo):
    import sys

    sys.path.insert(0, str(console))
    from services.api.mrzero_sim import _phase_encode_groups

    groups = _phase_encode_groups(32, 8, 8, center_echo)
    assert all(len(group) == 8 for group in groups)
    lines = [line for group in groups for line in group]
    assert sorted(lines) == list(range(256))
    assert lines.index(4 * 32 + 16) % 8 == center_echo - 1


@pytest.mark.parametrize(
    ("key", "value", "message"),
    [
        ("center_echo", 5, "center echo"),
        ("slab_fov_mm", 0, "slab FOV"),
        ("tr_ms", 60, "echo train duration"),
    ],
)
def test_subject_tse_invalid_geometry_or_echo_settings(tmp_path, key, value, message):
    import sys

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    payload = _subject_params(tmp_path)
    payload[key] = value
    with pytest.raises(ValueError, match=message):
        mrzero_sim.low_field_request(payload)


def test_subject_custom_grid_classification():
    import sys

    import numpy as np

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    n, z = 8, 4
    xyz = np.indices((n, n, z)).reshape(3, -1).T - [n // 2, n // 2, z // 2]
    trajectory = np.column_stack((xyz / [0.2, 0.2, 0.08], np.zeros(n * n * z)))
    request = {"matrix": n, "slices": z, "fov_mm": 200, "slab_fov_mm": 80}
    assert mrzero_sim._custom_grid_kind(np, trajectory, request) == "cartesian_3d"
    assert mrzero_sim._custom_grid_kind(np, trajectory[:-1], request) == "raw"
    repeated = trajectory.copy()
    repeated[-1] = repeated[0]
    assert mrzero_sim._custom_grid_kind(np, repeated, request) == "raw"
    shifted = trajectory.copy()
    shifted[:, 2] += 1 / 0.08
    assert mrzero_sim._custom_grid_kind(np, shifted, request) == "raw"


def test_subject_custom_waveform_limits(tmp_path):
    import sys
    from types import SimpleNamespace

    import numpy as np

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    request = mrzero_sim.low_field_request(_subject_params(tmp_path))
    gamma = 42.577e6
    wave = np.array([[0, 0.001, 0.002], [0, gamma * 0.01, 0]])
    seq = SimpleNamespace(
        check_timing=lambda: (True, []),
        system=SimpleNamespace(gamma=gamma),
        waveforms_and_times=lambda: ([wave, np.empty((2, 0)), np.empty((2, 0))],),
        block_events=[1],
        get_block=lambda _: SimpleNamespace(
            rf=SimpleNamespace(signal=np.array([gamma * 10e-6]))
        ),
        calculate_kspace=lambda: (np.zeros((3, 2)),),
        duration=lambda: (0.002,),
    )
    _, info = mrzero_sim._inspect_custom_seq(np, seq, request)
    assert info["peak_b1_ut"] == pytest.approx(10)
    assert info["gradients"]["x"]["max_mt_m"] == pytest.approx(10)
    assert info["gradients"]["x"]["slew_t_m_s"] == pytest.approx(10)
    request["scanner_hardware"]["gradients"]["x"]["max_mt_m"] = 5
    with pytest.raises(ValueError, match="X gradient"):
        mrzero_sim._inspect_custom_seq(np, seq, request)


def test_subject_custom_seq_exact_bytes_and_run(tmp_path):
    import base64
    import sys

    import numpy as np

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    mrzero_sim._shim_typing()
    pytest.importorskip("MRzeroCore")
    pytest.importorskip("torch")
    params, _ = _subject_fixture(tmp_path)
    seq, _, _ = mrzero_sim._build_sequence(mrzero_sim.low_field_request(params))
    path = tmp_path / "external.seq"
    seq.write(str(path))
    raw = path.read_bytes()
    custom = {**params, "custom_seq_b64": base64.b64encode(raw).decode()}
    inspection = mrzero_sim.simulate(
        mrzero_sim.low_field_request({**custom, "inspect_only": True})
    )
    assert inspection["inspection"]["trajectory"] == "cartesian_3d"
    result = mrzero_sim.simulate(mrzero_sim.low_field_request(custom))
    folder = Path(result["output_folder"])
    assert (folder / "acquisition.seq").read_bytes() == raw
    assert result["image"]["depth"] == 4
    assert result["effective_te_ms"] is None
    assert np.load(folder / "kspace.npy").shape == (16, 16, 4)
    # Deliberately mismatched candidate geometry must not fabricate an image.
    other = mrzero_sim.simulate(mrzero_sim.low_field_request({**custom, "matrix": 8}))
    folder = Path(other["output_folder"])
    assert other["trajectory"] == "raw"
    assert other["image"] is None
    assert np.load(folder / "signal.npy").shape == (1024,)
    assert not (folder / "reconstructed.nii.gz").exists()


def test_subject_custom_payload_validation(tmp_path):
    import base64
    import sys

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    params = _subject_params(tmp_path)
    encoded = base64.b64encode(b"[VERSION]").decode()
    request = mrzero_sim.low_field_request({**params, "custom_seq_b64": encoded})
    assert request["custom_seq_b64"] == encoded
    with pytest.raises(ValueError, match="encoding"):
        mrzero_sim.low_field_request({**params, "custom_seq_b64": "!!!"})


@pytest.mark.parametrize(
    "level,t1", [("L0", 600), ("L1", 700), ("L2", 800), ("L3", 900)]
)
def test_subject_selected_level_maps(tmp_path, level, t1):
    import sys

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    params, _ = _subject_fixture(tmp_path)
    params["subject_model"]["level"] = level
    request = mrzero_sim.low_field_request(params)
    maps, _, _ = mrzero_sim._subject_maps(request)
    assert maps["T1"][maps["PD"] > 0].min() == t1


def test_subject_l4_rejected_before_simulation(tmp_path):
    import sys

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    params = _subject_params(tmp_path)
    params["subject_model"]["level"] = "L4"
    with pytest.raises(ValueError, match="multi-component"):
        mrzero_sim.low_field_request(params)


def test_subject_real_l2_acquisition_preserves_level(tmp_path):
    import sys

    import numpy as np

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim

    mrzero_sim._shim_typing()
    pytest.importorskip("MRzeroCore")
    pytest.importorskip("torch")
    params, _ = _subject_fixture(tmp_path)
    params["subject_model"]["level"] = "L2"
    output = mrzero_sim.simulate(mrzero_sim.low_field_request(params))
    assert output["level"] == "L2"
    folder = Path(output["output_folder"])
    provenance = json.loads((folder / "provenance.json").read_text())
    assert provenance["level"] == "L2"
    assert set(provenance["source_map_sha256"]) == {
        f"L2_{p}.nii.gz" for p in ("PD", "T1", "T2", "ADC")
    }
    with np.load(folder / "phantom.npz") as phantom:
        assert np.allclose(phantom["T1_map"][phantom["PD_map"] > 0], 0.8)


def test_subject_reference_geometry_odd_partitions_and_partial_train(tmp_path):
    import sys

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim as m

    params = {
        **_subject_params(tmp_path),
        "matrix": 110,
        "slices": 25,
        "etl": 8,
        "center_echo": 4,
        "tr_ms": 5500,
    }
    request = m.low_field_request(params)
    assert (
        request["slices"] == 25
        and request["matrix"] == 110
        and request["tr_ms"] == 5500
    )
    groups = m._phase_encode_groups(110, 25, 8, 4)
    lines = [line for group in groups for line in group]
    assert sorted(lines) == list(range(2750))
    assert len(groups[-1]) == 6
    assert lines.index(12 * 110 + 55) % 8 == 3


def test_subject_real_odd_partition_partial_train(tmp_path):
    import sys

    import numpy as np

    sys.path.insert(0, str(console))
    from services.api import mrzero_sim as m

    m._shim_typing()
    pytest.importorskip("MRzeroCore")
    pytest.importorskip("torch")
    params, _ = _subject_fixture(tmp_path)
    output = m.simulate(
        m.low_field_request(
            {**params, "matrix": 15, "slices": 3, "etl": 4, "center_echo": 2}
        )
    )
    assert output["matrix"] == 15 and output["slices"] == 3
    assert output["image"]["depth"] == 3
    folder = Path(output["output_folder"])
    assert np.load(folder / "kspace.npy").shape == (15, 15, 3)
