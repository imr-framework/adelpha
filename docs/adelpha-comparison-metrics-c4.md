# C4 — quantitative comparison metrics

Use an existing C3 prepared comparison (T2w reference for T2w acquisition). Click Compute quantitative metrics in the Prepared comparison viewer, select an acquisition, expand Quantitative metrics, and choose Images, Signed residual, or Absolute residual. No simulation, registration, normalization, or CLim is repeated or fitted. Select runs to inspect; a later C5 will add cross-run ranking.

The backend checks C3 provenance and output hashes, physical geometry and common mask validity. It saves a new metrics-* directory under the comparison folder. metrics.json and metrics.csv record all selected runs, paired and per-image descriptors and explicit nulls for unavailable measurements. Signed and absolute residual NIfTIs use the common brain mask (zero outside; consult the C3 mask), common grid and normalized signal units. The residual viewer uses the same display scale across the batch (maximum per-run 99th percentile absolute error); this does not affect metrics. Reopening the comparison and clicking Compute again generates a new immutable metrics record.

## Definitions

- Paired NRMSE = 100 * norm(sim-ref)/norm(ref); RMSE, MAE and signed bias in WM-normalized signal, all on the common brain evaluation mask.
- 3D SSIM: Gaussian local moments (sigma 3 mm per physical axis, masked moments, centers with >=50% valid local kernel support), C1=(0.01 L)^2, C2=(0.03 L)^2. L is the fixed reference 99.5th percentile in the brain mask, not CLim. No clipping of voxel values.
- NMI = (H(ref)+H(sim))/H(joint); fixed normalized bins [0,8] with under/overflow bins; identical nonconstant images give 2. Constant/undefined scores unavailable. Wasserstein-1 intensity distance on same common mask.
- WM uses the common eroded cerebral WM ROI; GM/CSF use fixed source-derived cortical GM/CSF labels in the evaluation mask (not independent reference segmentation). Minimum 20 samples per ROI. Mean, CV (100 SD/mean), signed contrast (100*(meanA-meanB)/(meanA+meanB)), ratios and CJV. A zero denominator is unavailable. Delta = simulation minus reference.
- Directional WM lag-1 Pearson correlation, and first positive-lag 1/e crossing of correlation (linear interpolation, >=30 pair samples, max lag 20 mm, no extrapolation). These are apparent texture descriptors on the common grid, not receiver noise or native spatial resolution. Actual native PSF/MTF and true SNR/CNR/noise PSD require separately suitable data and remain unavailable.
- Coverage and applied rigid rotations/center displacement are geometric diagnostics, not accuracy. TRE, Dice, ASSD and HD95 require independent landmarks or masks and are unavailable in the current dataset contract.
- Metrics are research software outputs, not clinical image quality certification. No composite score or IQ optimization is applied. Use the same comparison/metric definition and independent evaluation cohort for subsequent experiments.

## Local checks
```bash
sidecar/dtam/.venv/bin/python -m pytest -v -rs tests/test_comparison_metrics.py tests/test_comparison.py tests/test_reference_validation.py
npm test -- --run src/twin/studio/DatasetLifecycle.test.tsx src/twin/studio/datasetVolume.test.ts
npx tsc --noEmit
cargo check --manifest-path src-tauri/Cargo.toml
```
