# C2: saved acquisitions and reference registration

Open a saved subject with a measured reference and choose **Validation → Find saved acquisitions**. The subject directory is the discovery root; each checkbox identifies a specific acquisition run. Select a set of runs with identical source sampling grids. Multiple runs may have the same tissue level; the run ID is the identity. Previously saved acquisitions are not changed or rerun.

Only completed reconstructed subject acquisitions with the C-series predecessor's provenance schema are supported. Raw-only acquisitions, invalid manifests, and runs of another input checksum are skipped. Later reconstruction or IQ result formats should add explicit adapters rather than infer provenance from filenames.

Registration is six-parameter rigid alignment of measured reference to original anatomical input, using mutual information and deterministic multiscale bounded coordinate search. The implementation initializes from image centers and requires coded millimetre NIfTI geometry. It does not fit any simulated image, apply image-quality correction, or scale/deform anatomy. A poor starting pose or cropped FOV may need review and a future manual initialization option. Successful completion is not evidence of successful registration; inspect the alignment.

The saved source sampling affine maps the simulated grid to subject anatomy RAS mm. The reconstruction NIfTI uses a scanner-centered local origin, so do not align to its affine directly. C2 saves a transform and linearly resampled reference on the source sampling grid for review. All selected runs share the same transform, and output is a new registration folder beside subject.json. The original reference and simulations are unchanged.

Each registration folder contains registration.json and registered_reference.nii.gz. JSON records both transform directions, acquisition IDs, input/reference checksums, target geometry, method and cost diagnostics. Registration is marked review required. Final common resolution/intensity handling and comparison metrics belong to C3–C5. A saved-reference preview is available during the current session; reloading old registration records is not yet implemented.

## Local checks
```bash
sidecar/dtam/.venv/bin/python -m pytest -v -rs tests/test_reference_validation.py
npm test -- --run src/twin/studio/DatasetLifecycle.test.tsx src/twin/studio/datasetVolume.test.ts
npx tsc --noEmit
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo check --manifest-path src-tauri/Cargo.toml
```

## C2.2 visual registration review

After registering, the Validation tab creates a four-panel common-grid review: fixed anatomy, reference before registration (identity world mapping), reference after registration (saved rigid mapping), and red/cyan overlay. All four share a radiological axial slice index. The two reference views share one intensity window derived from the original reference; the fixed anatomy has its own window. These are display-only previews and must not be used for quantitative image similarity.

For an existing C2 registration, choose **Open saved registration…** and select its registration.json. No simulation or registration optimizer is rerun. A new review folder under the registration folder contains review.json and three display-only .u8 arrays. Existing files are unchanged. The transform diagnostics show Euler angles, displacement of the comparison-grid center, and reference FOV coverage (not anatomical overlap). The MI optimizer costs are diagnostics only. Independent low-field anatomical masks and landmarks are required for Dice, surface distances and target registration error; C2.2 does not manufacture a reference mask from the fixed segmentation.
