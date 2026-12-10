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
