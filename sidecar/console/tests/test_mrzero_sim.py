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
