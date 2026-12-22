# B2.1 — Subject-specific L0 3D TSE baseline

Install this cumulative replacement patch directly over B1.2; B2.0 is not required.
This is an experimental engineering baseline, not a validated scanner protocol.

## Run

1. Select the intended hardware scanner profile (e.g. 64 mT).
2. Open the saved subject.json. Generate the tissue model at the same field if needed.
   Previously generated B1 tissue maps can be reused without rerunning SynthSeg.
3. Return to acquisition. The MRZero acquisition L0 panel is now 3D Cartesian TSE.
4. Start with the values below. Click Run acquisition simulation.
5. Acquisition shows the reconstructed volume and partition slider/wheel navigation.
   Tissue model shows the analytical model maps, separately from the real MRZero output.
6. Each run saves independent files alongside subject.json. The displayed run path
   is absolute. The current result is session-local; saved outputs remain on disk.

| Parameter | First smoke test |
| --- | --- |
| Field | Match saved tissue model and scanner |
| Sequence | 3D Cartesian axial TSE |
| Echo spacing | 20 ms |
| Center echo index | 4 |
| Nominal effective TE | 80 ms |
| TR | 2000 ms |
| In-plane FOV | 220 mm |
| Slab FOV | 160 mm |
| Matrix | 32 |
| Partitions | 8 |
| ETL | 8 |
| Total bandwidth | 8000 Hz |
| Averages | 1 |

Increase echo spacing if the sequence timing is rejected under hardware constraints.
The effective TE is the nominal center-line echo time (echo spacing × center index),
not the first echo time. The sequence uses a full linear ky/kz ordering with a
cyclic rotation of echo slots per train so the central phase-encode line occurs
at the selected echo. This is not a claim of matching vendor-specific ordering.
The imported zero ky/kz line is checked against the requested echo slot.

## Pipeline

L0 maps -> check identity, units and hashes -> resample in physical millimetres
to a centered axial 3D grid -> MRZero phantom NPZ (PD, T1/T2 ms to s, ADC mm²/s
to 10^-3 mm²/s) -> existing PyPulseq RF, x readout, y/z encoding with independent
gradient/slew and RF amplitude limits -> timing-check -> write acquisition.seq ->
import into MRZero -> compare trajectory against PyPulseq -> execute phase
distribution graph -> complex ADC samples -> bin actual kx,ky,kz coordinates ->
3D inverse FFT -> save reconstructed volume. No analytical image is supplied to
MRZero, and L1–L4 are not applied after reconstruction.

Both phantom and sequence use the same physical FOV (x,y) and slab extent (z).
Target voxel spacing is FOV/matrix, FOV/matrix, slab FOV/partitions. Nearest
neighbour sampling keeps L0 fixed-tissue values without stretching. The volume
is centered on the model extent, which may not equal whole-brain coverage; check
FOV and slab. The simulation grid is scanner-local, not registered to anatomy.

## Run directory

    acquisition-<id>/
        acquisition.seq
        phantom.npz
        signal.npy
        trajectory.npy
        kspace.npy
        reconstructed.nii.gz
        provenance.json
        preview.json

The trajectory contains physical spatial frequencies and MRZero time. Complex
k-space and reconstructed NIfTI have shape (Nx, Ny, Nz); preview is flattened
(partition,row,column). Signal count = Nx*Ny*Nz. Provenance records geometry,
settings, actual source map checksums, sequence checksum, effective bandwidth,
echo ordering and nominal center-line TE.

## Scope and acceptance

Axial 3D Cartesian TSE, one average, even matrix 8–128 and even partitions 2–32.
ETL 2–16 must divide Ny*Nz; center echo must lie within ETL. TR must exceed
the full train; hardware timing is checked separately. Cap 131072 voxels to
limit CPU/memory load; the inherited worker timeout is 600 seconds.
The first test is intentionally coarse (6.875 x 6.875 x 20 mm); increase matrix
and partitions only after it works. Example 64 x 64 x 16 (65536 voxels).
RF is nonselective within the simulated volume: no physical slab-selective
profile, measured B0/B1, gradient nonlinearity, multi-coil receive, noise,
reference registration, or vendor-specific TSE train yet. ADC is included;
T2prime is assumed near infinite. Scalar homogeneity and hardware counts are
recorded, not simulated. No clinical use.

Run in the Python environment used by the MRZero worker with MRzeroCore, torch,
PyPI pypulseq, nibabel and pytest installed:

    python -m pytest -q sidecar/console/tests/test_mrzero_sim.py -k subject

The real integration test generates and imports a 3D TSE seq, checks complex
sample count, partition reconstruction, nominal center TE, and center k-space
amplitude response to different echo spacings. A skipped test is not acceptance.
Compare the synthetic asymmetric geometry and verify registration before
comparing Monash and Webb. After L0 acceptance, rerun the same acquisition with
L1–L3 maps and L4 component-wise complex signal summation before reconstruction.

References:
https://mrsources.github.io/MRzero-Core/nifti-coords.html
https://doi.org/10.1002/mrm.30055

## B2.2 — Sequence-independent local Pulseq import

Install B2.2 directly over B1.2 or B2.1. The built-in 3D TSE remains the default
and retains ESP, TR, FOV, matrix, slab, partitions, bandwidth, ETL and center
echo controls, nominal effective TE, calculated voxel geometry and read-only
scanner constraints. Axial Cartesian encoding, one average, 90/180 degree RF
and ideal B0/B1 remain explicit baseline restrictions.

The tissue model panel now puts analytical preview TR/TE/noise under an optional
disclosure and renames phantom grid spacing. Those values do not control the
actual acquisition; the analytical diagnostics are preserved.

Select Custom Pulseq (.seq), browse the local file (maximum 8 MB), and enter
the intended axial simulation FOV/matrix/partitions. Inspect Pulseq validates
PyPulseq timing, decompressed per-axis gradient amplitude/slew, RF peak B1,
finite ADC trajectory and MRZero import agreement; it reports ADC count,
duration, waveform peaks, candidate trajectory class and file FOV if present.
Actual simulation repeats the checks, requires explicit confirmation of geometry,
and saves the exact original bytes and hash. It never calls the scanner
execution path. This is a limited amplitude/timing check, not clinical hardware
safety certification. Custom timing, RF and bandwidth are not edited in Adelpha.

Complete, centered 3D Cartesian sampling matching the confirmed geometry
receives a 3D FFT. Repeated, partial, non-Cartesian or mismatched grids are
raw-only: signal.npy, trajectory.npy, phantom.npz, acquisition.seq, provenance.json
and preview.json are saved; no reconstructed NIfTI or kspace grid is fabricated.
Raw-only is not a claim that MRZero implements every Pulseq feature: import
and simulation must succeed; unsupported files fail visibly. Slice-selective
pulse accuracy, non-Cartesian reconstruction, multiple echoes/coils, automatic
orientation, sequence registry adapters and independent phantom oversampling
remain future validation work. Custom geometry is explicit and still sampled
at the selected simulation matrix. If a declared FOV is present and differs,
automatic reconstruction is disabled. No scanning hardware is commanded.

Use the output of a successful built-in 3D TSE run (acquisition.seq) as the first
custom file. Enter identical geometry, inspect, confirm and simulate; compare
the actual complex signal and trajectory against the original run, not the
independently normalized images. Next, try a different compatible sequence.

    python -m pytest -q sidecar/console/tests/test_mrzero_sim.py -k subject

The real custom integration test writes a sequence, imports exactly those bytes,
runs both matching and mismatching geometry, and checks raw-only behavior.

## B2.3 — Final three-tab workflow (supersedes earlier UI instructions)

Install the B2.3 cumulative replacement over B2.2 (or B1.2 onward).
The viewer has exactly three tabs:
- Input: anatomy/segmentation by default; optional baseline L0 T1, T2, PD and ADC maps.
- Reference: measured low-field image, unchanged.
- Simulation: only actual MRZero outputs; choose L0, L1, L2 or L3 to browse results.

Prepare quantitative phantom replaces Generate L0–L4. The existing worker still
writes quantitative maps for all levels and retains analytical diagnostics on
disk, but the UI hides analytical signal previews and their TR, TE and noise
controls. They are not acquisition parameters. L0 fixed tissue, L1 independent
variation, L2 spatial correlation and L3 effective partial-volume maps each feed
MRZero as PD, T1, T2, ADC. L3 is an effective relaxation approximation, not a
multi-compartment simulation. L4 is disabled in the UI and rejected by the
backend until component-wise complex signal summation is implemented.

Select the simulation level in the acquisition panel, choose built-in 3D TSE
or custom Pulseq, and click Run simulation. The selected level's own NIfTI
maps and hashes are checked; saved provenance identifies it. Run each level
separately with identical settings. Navigate completed levels using the
Simulation result dropdown. Results are cached in the current session for the
same subject, tissue run, scanner and sequence/geometry settings; changing
settings hides incompatible results. Every successful run is independently
saved on disk as before. Saved NIfTI files remain on disk. The Acquisition viewer can page completed
comparison runs; a full per-run history browser is still limited. Run all levels is
deferred. Input and Reference are never overwritten by reconstructed output.
Custom raw-only outcomes remain explicitly labelled without invented images.

Acceptance: verify L0–L3 under identical built-in and imported sequences,
confirm provenance and compare the actual raw complex signals. Use the same
Python worker environment for the subject tests. L4 must not be reported as
completed.

## C0 — Reference metadata and acquisition diagnostics

C0 supersedes B2's artificial parity, 32 partition, 128 matrix and full-train
restrictions for subject simulation. Integer matrices >=8 and partitions >=2
are allowed (including odd values); short final echo trains encode every line.
ETL 2–256 and the 1,048,576 voxel guard are implementation/resource limits,
not scanner limitations; larger volumes warn above 131,072. Subject TR/ESP
are passed without legacy phantom clamping; timing must still be feasible.
The subject worker timeout is 1800 seconds. Real odd-grid acquisition must
pass local MRZero/PyPulseq regression before use as a validation result.

Input and Reference have independent metadata panels immediately above the
image. The adjoining same-stem JSON (e.g. sub_T2.nii.gz -> sub_T2.json)
provides BIDS TR/TE/TI in seconds converted to ms, ETL/TurboFactor if present,
and other reported fields. Missing acquisition metadata remains unavailable.
The native NIfTI matrix/spacing and derived image FOV describe reconstructed
geometry, not necessarily prescribed acquisition geometry; native axes and
affine orientation are identified. NIfTI time spacing is not assumed to be TR.
No DICOM parsing or BIDS directory inheritance is introduced here.
EffectiveEchoSpacing is a phase-encoding timing field, not automatically TSE ESP.

Invalid geometry is shown directly above Run simulation; the action is disabled
until corrected. Failed inspection or simulation captures request settings
(excluding sequence bytes), the error and worker traceback if available.
Save error log exports a local text file. Backend errors are also logged by the
runtime. Successful acquisitions retain normal provenance/output directories.
