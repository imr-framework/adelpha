# Local SynthSeg for Engineering Studio

Part A: development integration for Adelpha after dataset milestones 1A and 1B. Extract the replacement ZIP at the repository root after checking git status. It replaces the dataset panel and adds the bundled local adapter. It does not contain the LUT or change MRZero acquisition physics. The ZIP does not include FreeSurfer, model weights, data or a Python environment. Use a locally configured FreeSurfer installation with mri_synthseg, its license and inference dependencies ready. See https://surfer.nmr.mgh.harvard.edu/fswiki/SynthSeg for installation and first-run setup. Do any interactive setup in Terminal first. The app runs non-interactively with four CPU threads.

## Setup on a Mac

Adelpha uses its existing Python runtime rather than a second segmentation environment. It selects the same runtime as the supervisor (DTAM venv when present, then runtime/python/.venv, or the packaged executable). For a source checkout, install the declared Python dependencies:

```bash
make install-python-runtime
```

If the environments already exist, the same command updates the runtime package and installs nibabel. Remove any previous ADELPHA_SEGMENT_PYTHON export; this variable is no longer read.

FreeSurfer remains an independently installed and licensed dependency. On macOS a single installation under /Applications/freesurfer is detected automatically, including the versioned 8.2.0 layout. The worker sources its SetUpFreeSurfer.sh in the child process. When multiple installations exist or FreeSurfer is installed elsewhere, launch from a terminal configured for the desired installation.

```bash
export FREESURFER_HOME=/Applications/freesurfer/8.2.0
source "$FREESURFER_HOME/SetUpFreeSurfer.sh"
command -v mri_synthseg
make tauri-dev
```

The installed application's frozen runtime includes its NIfTI dependencies at build time. It invokes the dedicated segment-anatomy subcommand of that runtime; no system Python is required. A new release must build and smoke-test the packaged worker before distribution. FreeSurfer itself is not bundled. For Linux or nonstandard installations configure FreeSurfer's environment before launching.

## Tests

```bash
runtime/python/.venv/bin/python -m pytest -q -rs tests/test_adelpha_synthseg.py
npm test -- --run src/twin/studio/SynthSeg.test.tsx src/twin/studio/DatasetLifecycle.test.tsx src/twin/studio/DatasetStudio.test.tsx src/twin/studio/datasetVolume.test.ts src/twin/studio/StudioApplication.test.tsx
npx tsc --noEmit
cargo check --manifest-path src-tauri/Cargo.toml
```

The default Python tests use a synthetic command-line substitute. For real inference, replace the example path below with the absolute path of a saved 1B subject. This test runs inference in a temporary directory and checks native geometry and the presence of WM, cortex and CSF. It does not establish segmentation accuracy. Use a whole-brain case. To avoid a second inference, skip this optional test and run in the UI instead.

```bash
ADELPHA_TEST_SUBJECT="/absolute/path/to/subject.json" runtime/python/.venv/bin/python -m pytest -q -s tests/test_adelpha_synthseg.py -k real_model
```

## Use

Restart with make tauri-dev. Open a saved custom subject or save a new one. Select Standard or Robust, then Segment anatomy. Standard is the default for a new input. Use Standard for the initial 3 T T1w Monash case. Robust adds the official --robust flag. Stage 2 reports Running, then Review overlay. Input shows a colored overlay. Set opacity to zero for anatomy alone. Reference remains untouched. Adjust slice and inspect ventricular boundaries, cortex, basal ganglia, brainstem and cerebellum, especially on thick-slice data. Expand Review outputs for the regional predicted QC and volumes in mL. Any predicted QC below 0.65 is highlighted for review (Billot et al., PNAS 2023, https://doi.org/10.1073/pnas.2216399120). No automatic QC approval. For a separate low-field segmentation save the low-field image as the anatomical input in a different subject. Keep the paired reference out of simulation development for a held-out comparison.

The adapter checks the input digest, dimensions and affine, then runs the following in a private temporary directory beside subject.json, with a 30-minute timeout. Robust mode appends --robust.

```bash
mri_synthseg --i input.nii.gz --o synthseg.nii.gz --cpu --threads 4 --qc qc.csv --vol volumes.csv
```

The input is a temporary copy. Images must be scalar 3D NIfTI with a coded transform. Unknown spatial units are treated as mm for inference. Verify these before use. Conflicting transforms may need to be resolved externally. Low-field data quality must be evaluated independently.

## Results

Each successful inference creates a synthseg-<run ID> directory beside subject.json. It contains synthseg.nii.gz (raw output), labels_native.nii.gz (anatomical IDs on the input grid), tissues_native.nii.gz (coarse groups), overlay.u8 (x-fastest viewer buffer), qc.csv, volumes.csv, inference.log and provenance.json. The CSV files are native SynthSeg reports. The JSON records the selected mode, regional QC scores and mm³ volumes, input and output hashes, available FreeSurfer build information, launcher hash, class assignments, counts and timing. Archive the exact installed model weights separately for scientific reproducibility. Output data and paths are sensitive. Keep them outside Git.

The app restores the latest successful overlay and regional summaries for this input hash in this subject directory, checking its dimensions and checksum. Rerun explicitly after changing FreeSurfer or models. Each rerun keeps prior runs. Save as creates a separate directory without prior results. Stage 2 does not assign quantitative relaxation times, enable custom simulation, or register the reference.

## Release smoke check

After building the platform bundle, verify the worker entry point before shipping:

```bash
src-tauri/resources/python-runtime/adelpha-python-runtime segment-anatomy --help
```

Then run the same command with `--subject /absolute/path/to/subject.json --sha256 <input hash> --mode standard` using a disposable test subject and a licensed FreeSurfer installation. Verify a zero exit code and the saved provenance/overlay. The help check tests dispatch and package imports, while the second check tests external inference. Neither is a segmentation accuracy benchmark.

## Part A1 — Environment preflight and regression suite

Clicking Segment anatomy now first runs the same selected runtime with
`segment-anatomy --check`. A successful check launches mri_synthseg --help in
the external installation's environment and verifies that the required CLI
options are present. It does not read images or run the model. The command has
a 60-second timeout. The UI blocks inference on failure, displays setup
instructions and allows retry. Existing valid outputs are retained. The CLI
check cannot validate license acceptance, model weights, sufficient RAM or
successful inference. These require the optional real-model smoke test.

Run the full targeted suite from the repository root:

```bash
bash scripts/test_synthseg.sh
```

The suite resolves the same development Python as Tauri, tests the local fake
CLI and UI, compiles TypeScript and runs dedicated Rust tests. It does not
require FreeSurfer or patient data for the default cases. The real-model test
is skipped unless ADELPHA_TEST_SUBJECT points to a saved subject. To also
verify your real FreeSurfer installation without reading a subject:

```bash
ADELPHA_TEST_REAL_PREFLIGHT=1 bash scripts/test_synthseg.sh
```

To exercise the actual model, point ADELPHA_TEST_SUBJECT to a saved Monash
subject.json and run the suite. Inference outputs go to a temporary directory
and the original anatomy is not overwritten. This is a smoke test, not a
measurement of segmentation accuracy. For a release build, run the bundled
runtime with `segment-anatomy --check` as well as the earlier release smoke
commands, preferably from a Finder-launched app with a standard installed
FreeSurfer. Test missing FreeSurfer on a clean test machine, not by deleting
your working installation.
