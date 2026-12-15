# C5 — batch comparison and metric-specific ranking

Open the same prepared C3 comparison, then **Open saved metrics…** and select its C4 metrics.json. The local worker verifies the original comparison, schema, acquisition identities, geometry, mask counts and output checksums. No simulation, registration, normalization or metric calculation is repeated. Alternatively, Compute quantitative metrics generates a fresh C4 report.

**Batch metrics and ranking** replaces the image area with a scrollable report. Choose a metric; click a ranked acquisition to return to its images. A second table displays all rankable metrics in their physical or normalized units across acquisitions. Duplicate tissue levels are distinguished by run ID. Missing values have no rank. Ties share rank. The ranking direction is explicit: lower error, higher SSIM/NMI, absolute signed bias, or absolute difference from measured reference for individual tissue statistics. Applied rigid transformations and coverage aren't ranked; unavailable metrics aren't used. No composite metric, weights, or automatic winner across criteria. Ranking is restricted to the same immutable C3 comparison, not across subjects/protocols. The existing C4 JSON and CSV remain the data source; C6 handles report export.

**Batch grid** displays a reference and up to four acquisitions per page (images or residuals), with synchronized slice position. Shared auto uses the largest robust peak over the entire batch for intensity comparability; the manual shared and independent inspection windows remain available. Residuals use the C4 saved scale. Expanded comparison works for both images and report. Individual metric details are height-limited to preserve viewing space.

Local checks:
```bash
sidecar/dtam/.venv/bin/python -m pytest -v -rs tests/test_saved_metrics.py
npm test -- --run src/twin/studio/DatasetLifecycle.test.tsx src/twin/studio/datasetVolume.test.ts src/twin/studio/comparisonRanking.test.ts
npx tsc --noEmit
cargo check --manifest-path src-tauri/Cargo.toml
```
