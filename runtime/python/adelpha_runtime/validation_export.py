"""C6 offline report and checksummed baseline archive."""

from __future__ import annotations

import base64
import hashlib
import html
import json
import os
import struct
import tempfile
import zipfile
import zlib
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

from .comparison import reopen
from .comparison_metrics import reopen_metrics
from .reference_validation import digest, read_json


def _png(values):
    height, width = values.shape

    def chunk(kind, data):
        return (
            struct.pack(">I", len(data))
            + kind
            + data
            + struct.pack(">I", zlib.crc32(kind + data))
        )

    header = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    scanlines = b"".join(b"\0" + line.tobytes() for line in values)
    return base64.b64encode(
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(scanlines))
        + chunk(b"IEND", b"")
    ).decode("ascii")


def rank(results, metric, direction):
    if direction not in {"lower", "higher", "absolute-paired", "absolute-delta"}:
        raise ValueError("Invalid ranking direction.")
    entries = []
    for run in results:
        row = next((item for item in run["rows"] if item["metric"] == metric), None)
        score = (
            None
            if row is None
            else row["delta" if direction == "absolute-delta" else "paired"]
        )
        if score is not None and direction.startswith("absolute"):
            score = abs(score)
        entries.append(
            {
                "id": run["id"],
                "level": run["label"],
                "unit": row["unit"] if row else "",
                "value": score,
                "rank": None,
            }
        )
    if not any(item["value"] is not None for item in entries):
        raise ValueError("Choose a metric with at least one available result.")
    entries.sort(
        key=lambda item: (
            item["value"] is None,
            (item["value"] or 0) * (-1 if direction == "higher" else 1),
        )
    )
    previous, current_rank = None, 0
    for index, item in enumerate(entries, 1):
        score = item["value"]
        if score is None:
            continue
        if previous is None or abs(score - previous) > 1e-10 * max(1, abs(previous)):
            current_rank = index
        item["rank"] = current_rank
        previous = score
    return entries


def _report(comparison, metrics, ranking, panels, provenance):
    def esc(value):
        return html.escape(str(value), quote=True)

    def cell(value):
        if value is None:
            return "—"
        return esc(f"{value:.6g}" if isinstance(value, float) else value)

    def table(headers, rows):
        head = "".join(f"<th scope='col'>{cell(x)}</th>" for x in headers)
        body = "".join(
            "<tr>" + "".join(f"<td>{cell(x)}</td>" for x in row) + "</tr>"
            for row in rows
        )
        return f"<div class='table-wrap'><table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div>"

    details = []
    for run in metrics["results"]:
        rows = [
            (
                r["metric"],
                r["unit"],
                r["reference"],
                r["simulation"],
                r["delta"],
                r["paired"],
                r["note"],
            )
            for r in run["rows"]
        ]
        details.append(
            f"<h3>{esc(run['label'])} · <code>{esc(run['id'])}</code></h3>"
            + table(
                (
                    "Metric",
                    "Unit",
                    "Reference",
                    "Simulation",
                    "Delta",
                    "Paired",
                    "Notes",
                ),
                rows,
            )
        )
    labels = [f"{item['label']} · {item['id'][-8:]}" for item in metrics["results"]]
    by_run = [{r["metric"]: r for r in run["rows"]} for run in metrics["results"]]
    names = list(dict.fromkeys(name for rows in by_run for name in rows))
    comparison_rows = []
    for name in names:
        available = [rows[name] for rows in by_run if name in rows]
        reference = next(
            (r["reference"] for r in available if r["reference"] is not None), None
        )
        values = []
        for rows in by_run:
            row = rows.get(name)
            values.append(
                None
                if row is None
                else row["simulation"]
                if row["simulation"] is not None
                else row["paired"]
            )
        comparison_rows.append((name, available[0]["unit"], reference, *values))
    figures = "".join(
        f"<figure><img alt='{esc(label)}' src='data:image/png;base64,{png}' style='aspect-ratio:{ratio:.9g}'><figcaption>{esc(label)}</figcaption></figure>"
        for label, png, ratio in panels
    )
    styles = """
    :root{color:#16283b;background:#edf2f7;font:16px/1.55 system-ui,sans-serif}
    *{box-sizing:border-box}body{margin:0}main{max-width:1160px;margin:auto;padding:32px 22px}
    header,section{background:white;border:1px solid #d7e1eb;border-radius:14px;padding:24px;margin:0 0 16px}
    header{background:#122840;color:#fff;border-top:5px solid #43bba9}h1,h2,h3,p{margin:0 0 12px}
    h1{font-size:clamp(1.6rem,4vw,2.4rem)}h2{font-size:1.25rem}h3{font-size:1rem;margin-top:22px}
    .table-wrap{overflow:auto}table{width:100%;border-collapse:collapse;font-size:.84rem;font-variant-numeric:tabular-nums}
    td,th{text-align:left;padding:9px;border-bottom:1px solid #dfe7ef;overflow-wrap:anywhere}th{background:#edf5fa}
    tbody tr:nth-child(even){background:#f6f9fc}.gallery{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
    figure{margin:0;padding:8px;border:1px solid #dfe7ef;border-radius:8px}img{width:100%;height:auto;display:block}figcaption{font-size:.82rem}
    code{font-size:.82em;overflow-wrap:anywhere}nav{display:flex;gap:14px;flex-wrap:wrap}a{color:#086d66}
    @media print{:root,header{background:white;color:#16283b}main{padding:0}header,section{border:0;padding:8px}nav{display:none}tr,figure{break-inside:avoid}thead{display:table-header-group}}
    """
    summary = table(
        ("Comparison property", "Value"),
        [
            ("Contrast confirmed by user", comparison["contrast_confirmed_by_user"]),
            ("Matrix", " × ".join(map(str, comparison["shape"]))),
            (
                "Voxel spacing (mm)",
                " × ".join(f"{v:.4g}" for v in comparison["spacing"]),
            ),
            ("Common grid coverage (%)", comparison["valid_grid_percent"]),
            ("Evaluation voxels", metrics["brain_voxels"]),
            (
                "WM normalization voxels",
                metrics["wm_voxels"]
                if comparison.get("method") != "t2w-degradation"
                else "Unavailable",
            ),
            ("Intensity normalization", comparison["normalization"]),
            ("Interpolation", comparison["interpolation"]),
        ],
    )
    ranks = table(
        ("Rank", "Level", "Acquisition ID", "Ranking value", "Unit"),
        [
            (x["rank"], x["level"], x["id"], x["value"], x["unit"])
            for x in ranking["entries"]
        ],
    )
    registration = provenance["registration"]
    transform = table(
        ("RAS axis", "R", "A", "S", "Translation column (mm)"),
        [
            (axis, *row)
            for axis, row in zip(
                "RAS", registration["reference_to_fixed_ras_mm"][:3], strict=True
            )
        ],
    )
    protocols = table(
        (
            "Level",
            "Sequence",
            "Field (T)",
            "TR (ms)",
            "Effective TE (ms)",
            "Echo spacing (ms)",
            "ETL",
            "BW (Hz)",
            "Assumptions",
        ),
        [
            (
                item["level"],
                item["sequence"],
                item["b0_t"],
                item["tr_ms"],
                item["effective_te_ms"],
                item["echo_spacing_ms"],
                item["etl"],
                item["bandwidth_hz"],
                item["assumptions"],
            )
            for item in provenance["protocols"]
        ],
    )
    return f"""<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
    <title>Adelpha baseline validation</title><style>{styles}</style><main>
    <header><h1>Adelpha baseline validation</h1><p>{
        esc(
            "T2w image degradation comparison"
            if comparison.get("method") == "t2w-degradation"
            else "Physics-based comparison"
        )
    } · {esc(provenance["exported_utc"])}</p>
    <code>{esc(provenance["comparison_id"])}</code></header>
    <section><nav><a href="#validation">Validation</a><a href="#images">Axial comparison</a><a href="#ranking">Ranking</a><a href="#metrics">Metrics</a><a href="#provenance">Provenance</a></nav></section>
    <section id="validation"><h2>Validation and comparison setup</h2>{summary}<p>{
        esc(metrics["limitations"])
    }</p><details><summary>Applied rigid registration</summary>
    <p>{
        esc(registration["method"])
    }. Transform maps reference RAS coordinates to fixed anatomy RAS coordinates.</p>
    {transform}</details><h3>Acquisition protocol</h3>{protocols}</section>
    <section id="images"><h2>Axial comparison · slice {
        provenance["slice_one_based"]
    }</h2><p>Shared display window 0–{
        cell(provenance["display_upper"])
    } normalized signal. Radiological orientation, anterior up.</p><div class="gallery">{
        figures
    }</div></section>
    <section id="ranking"><h2>Ranking · {esc(ranking["metric"])}</h2><p>{
        esc(ranking["direction_label"])
    }. Dashes indicate unavailable values.</p>{ranks}</section>
    <section id="metrics"><h2>Metrics across acquisitions</h2>
    {table(("Metric", "Unit", "Reference", *labels), comparison_rows)}
    <details><summary>Full per-acquisition metrics and definitions</summary><p>Delta is simulation minus reference.</p>{
        "".join(details)
    }</details></section>
    <section id="provenance"><h2>Provenance</h2>{
        table(
            ("Artifact", "SHA-256"),
            [
                ("C3 comparison", provenance["comparison_sha256"]),
                ("C2 registration", provenance["registration_sha256"]),
                ("C4 metrics", provenance["metrics_sha256"]),
            ],
        )
    }
    <p>See manifest.json and SHA256SUMS in the archive for software versions, file inventory and verification.</p></section></main></html>"""


def export(subject, metrics_path, destination, options):
    import nibabel as nib
    import scipy

    destination = Path(destination)
    if (
        destination.suffix.lower() != ".zip"
        or not destination.parent.is_dir()
        or destination.exists()
    ):
        raise ValueError("Choose a new ZIP filename in an existing directory.")
    metrics_path = Path(metrics_path)
    metrics = reopen_metrics(subject, metrics_path)
    root = Path(metrics["comparison_folder"])
    comparison_path = root / "comparison.json"
    comparison = reopen(subject, comparison_path)
    registration = root.parent / "registration.json"
    slice_index = options["slice"]
    if (
        not isinstance(slice_index, int)
        or isinstance(slice_index, bool)
        or not 0 <= slice_index < comparison["shape"][2]
    ):
        raise ValueError("Invalid report slice.")
    metric, direction = options["metric"], options["direction"]
    ranking = {
        "metric": metric,
        "direction": direction,
        "entries": rank(metrics["results"], metric, direction),
        "direction_label": {
            "lower": "Lower is better",
            "higher": "Higher is better",
            "absolute-paired": "Smallest absolute paired value",
            "absolute-delta": "Closest to measured reference",
        }[direction],
    }
    planes = []
    for image in comparison["images"]:
        data = nib.load(root / image["normalized"])
        plane = np.asarray(data.dataobj[:, :, slice_index], dtype=np.float32).T[
            ::-1, ::-1
        ]
        planes.append((image["label"] + " · " + image["id"], plane))
    peak = max(
        1e-6,
        max(
            float(np.percentile(plane[plane > 0], 99.5)) if np.any(plane > 0) else 0
            for _, plane in planes
        ),
    )
    shape, spacing = comparison["shape"], comparison["spacing"]
    ratio = shape[0] * spacing[0] / (shape[1] * spacing[1])
    panels = [
        (name, _png(np.rint(255 * np.clip(plane / peak, 0, 1)).astype(np.uint8)), ratio)
        for name, plane in planes
    ]
    registration_record = read_json(registration)
    provenance = {
        "schema": "adelpha-baseline-c6-v1",
        "exported_utc": datetime.now(timezone.utc).isoformat(),
        "comparison_id": comparison["run"],
        "slice_one_based": slice_index + 1,
        "display_upper": peak,
        "comparison_sha256": digest(comparison_path),
        "registration_sha256": digest(registration),
        "metrics_sha256": digest(metrics_path),
        "input_sha256": comparison["input_sha256"],
        "reference_sha256": comparison["reference_sha256"],
        "acquisitions": comparison["selected_runs"],
        "export_runtime": {
            "python": os.sys.version.split()[0],
            "numpy": np.__version__,
            "scipy": scipy.__version__,
            "nibabel": nib.__version__,
        },
        "ranking": ranking,
        "registration": {
            key: registration_record[key]
            for key in ("method", "reference_to_fixed_ras_mm")
        },
    }
    files = {
        "comparison/comparison.json": comparison_path,
        "registration/registration.json": registration,
        "metrics/metrics.json": metrics_path,
    }
    files.update({"comparison/" + name: root / name for name in comparison["sha256"]})
    files.update(
        {"metrics/" + name: metrics_path.parent / name for name in metrics["sha256"]}
    )
    expected_hashes = {
        "comparison/comparison.json": metrics["comparison_sha256"],
        "registration/registration.json": comparison["registration_sha256"],
        "metrics/metrics.json": provenance["metrics_sha256"],
    }
    expected_hashes.update(
        {"comparison/" + name: sha for name, sha in comparison["sha256"].items()}
    )
    expected_hashes.update(
        {"metrics/" + name: sha for name, sha in metrics["sha256"].items()}
    )
    provenance["protocols"] = []
    subject_root = Path(subject).parent
    for run in comparison["selected_runs"]:
        run_folder = subject_root / run
        hashes = comparison["source_acquisition_sha256"][run]
        acquisition_path = run_folder / "provenance.json"
        if (
            acquisition_path.is_symlink()
            or digest(acquisition_path) != hashes["provenance.json"]
        ):
            raise ValueError("Acquisition provenance changed after preparation.")
        acquisition = read_json(acquisition_path)
        request = acquisition["request"]
        provenance["protocols"].append(
            {
                "id": run,
                "level": acquisition["level"],
                "sequence": acquisition.get("sequence_source", request.get("sequence")),
                "b0_t": request.get("b0_t"),
                "tr_ms": request.get("tr_ms"),
                "echo_spacing_ms": request.get("te_ms"),
                "etl": request.get("etl"),
                "effective_te_ms": acquisition.get("effective_te_ms"),
                "bandwidth_hz": acquisition.get("effective_bandwidth_hz"),
                "assumptions": acquisition.get(
                    "assumptions", acquisition.get("noise_model")
                ),
            }
        )
        artifacts = dict(hashes)
        if acquisition.get("schema") != "adelpha-t2w-degradation-v1":
            artifacts["acquisition.seq"] = acquisition["sequence_sha256"]
        for name, sha in artifacts.items():
            path = run_folder / name
            if (
                name
                not in {"provenance.json", "reconstructed.nii.gz", "acquisition.seq"}
                or path.is_symlink()
            ):
                raise ValueError("Invalid acquisition artifact.")
            archive_path = f"acquisitions/{run}/{name}"
            files[archive_path] = path
            expected_hashes[archive_path] = sha
    provenance["files"] = expected_hashes
    report = _report(comparison, metrics, ranking, panels, provenance)
    fd, tmp = tempfile.mkstemp(
        dir=destination.parent, prefix=".adelpha-export-", suffix=".zip"
    )
    os.close(fd)
    try:
        with zipfile.ZipFile(
            tmp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=3
        ) as archive:
            archive.writestr("report.html", report)
            archive.writestr(
                "manifest.json", json.dumps(provenance, indent=2, allow_nan=False)
            )
            archive.writestr(
                "README.txt",
                "Open report.html locally. Verify with shasum -a 256 -c SHA256SUMS after extraction.\n"
                "Research archive contains subject-derived volumes and original provenance with local paths.\n"
                "Native source images and executable environment are referenced by provenance and hashes.\n",
            )
            for name, path in files.items():
                archive.write(path, name)
        with zipfile.ZipFile(tmp) as archive:
            names = archive.namelist()
            checksums = []
            for name in names:
                with archive.open(name) as stream:
                    sha = hashlib.sha256()
                    for block in iter(lambda: stream.read(1048576), b""):
                        sha.update(block)
                checksum = sha.hexdigest()
                if (
                    name in provenance["files"]
                    and checksum != provenance["files"][name]
                ):
                    raise ValueError(f"Source artifact checksum mismatch: {name}.")
                checksums.append(f"{checksum}  {name}\n")
        with zipfile.ZipFile(tmp, "a") as archive:
            archive.writestr("SHA256SUMS", "".join(checksums))
        os.link(tmp, destination)  # publish atomically without overwriting
    finally:
        Path(tmp).unlink(missing_ok=True)
    return {"path": str(destination)}
