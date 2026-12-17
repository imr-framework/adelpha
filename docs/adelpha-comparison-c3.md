# C3 — comparison preparation

C3 requires C2.3 and a saved subject with a reviewed C2 registration. It performs no new registration, acquisition, reconstruction, or IQ calibration.

1. Open Validation → Open saved registration (or register selected saved acquisitions).
2. Review alignment. Confirm that the selected acquisitions are intended to have the same contrast as the measured reference. This is user-supplied provenance because the old acquisition record cannot establish contrast reliably. Field strength must match.
3. Prepare quantitative comparison. Select any of the runs in the paired viewer; slice slider, single/pair layout and expanded view are shared. Open saved comparison.json later to recover the result without rerunning preparation.

Geometry: use the recorded source sampling affine in subject RAS mm, not the scanner-local reconstruction origin. Require a common acquisition grid and the same native SynthSeg input segmentation. Resample the original measured reference once using the C2 fixed-to-reference world transform (linear interpolation), and labels nearest neighbour. The reconstructed simulation arrays are copied without interpolation, with the documented source sampling affine. The common valid mask requires full linear interpolation support for finite measured reference and fixed input data, and finite values for all simulated runs. Brain evaluation mask is the intersection of this support and recognized input anatomical tissue classes 1–8; it is NOT an independently measured brain mask.

Normalization: cerebral WM class 1 is eroded in native anatomical space using a physical distance of more than 2 mm from its boundary (voxel spacing-based EDT), sampled on the comparison grid and intersected with common valid tissue. Require at least 20 WM voxels and finite positive median for each image. Divide each image by its own WM median on the identical mask. No histogram fitting, additive offset, denoising, bias correction or PSF matching. Outside valid support normalized voxels are zero; metrics must apply the saved masks. Original native data must be used for independent native-resolution/texture descriptors later. One reference-derived display window covers all images; .u8 previews are not metric inputs.

A new comparison folder is created inside the registration folder, containing comparison.json, raw and normalized float NIfTIs, valid_mask.nii.gz, brain_mask.nii.gz, wm_normalization_mask.nii.gz, tissue_labels.nii.gz and display previews. The manifest records registration and source hashes, run IDs, mask counts, scale factors, contrast confirmation, physical grid and individual output hashes. Reopening validates the registration and output hashes. Use the same masks when evaluating subsequent results; no IQ optimization is included. Batch size is capped at eight million simulated voxels for memory. C4 adds metrics, C5 batch ranking.

Local tests:
```bash
sidecar/dtam/.venv/bin/python -m pytest -v -rs tests/test_comparison.py tests/test_reference_validation.py
npm test -- --run src/twin/studio/DatasetLifecycle.test.tsx src/twin/studio/datasetVolume.test.ts
npx tsc --noEmit
cargo check --manifest-path src-tauri/Cargo.toml
```
