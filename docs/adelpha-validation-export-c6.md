# C6 validation report and baseline archive

Apply these replacement files over C5. Restart Adelpha so it loads the updated native command and Python worker.

1. Open **Validation** and load the saved comparison for the baseline acquisitions.
2. Use **Open saved metrics…** and select the C4 `metrics.json` under that comparison. You can also compute metrics from the saved comparison.
3. Choose the metric under **Batch metrics and ranking**. Position the comparison slice in the images view.
4. Select **Export baseline archive…** and give the ZIP a new filename, such as `monash-64mT-physics-baseline.zip`.
5. Extract it and open `report.html` in a browser. Use the browser's print command to save a PDF if needed.

The offline report records registration, acquisition protocol, grid and normalization, a common-scale axial comparison, and the metric-specific ranking. The export derives its display window from the selected slice across the archived images. CLim changes in Adelpha are independent of the exported metrics and display window.

The ZIP contains the original registration, comparison and metrics manifests, the comparison NIfTIs and masks, residual volumes, the metrics CSV, and each selected acquisition's `.seq`, reconstruction and provenance. `manifest.json` records the active ranking, source hashes and export runtime versions. Keep the ZIP in the dataset's authorized storage because it contains subject-derived images and the original manifests contain local paths. Native scans and generated tissue-property maps are identified by source hashes in the archived provenance. Retain them and the software environment separately for a full simulation rerun.

From the extracted archive, verify the member checksums with:

```bash
shasum -a 256 -c SHA256SUMS
```

## Tests

From the repository root:

```bash
python -m unittest discover -s tests -p test_validation_export.py
npx tsc --noEmit
npx vitest run src/twin/studio/DatasetLifecycle.test.tsx src/twin/studio/comparisonRanking.test.ts
cargo fmt --manifest-path src-tauri/Cargo.toml --check
```
