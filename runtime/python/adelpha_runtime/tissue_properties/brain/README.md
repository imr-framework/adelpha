# Adelpha brain MR tissue-property LUT v0.1.0

11 December 2026 · Healthy adult in vivo research reference · Draft for expert review

## Contents and usage

- YAML is the canonical machine-readable resource. Integer field keys are in **mT**, deliberately separating 47, 48, 50, 64, 200, 300, 500, 550, 1500 and 3000. The 50 mT entry is an explicit literature anchor.
- CSV is a flattened view (one row per field, tissue and property). The YAML observations dictionary holds source-level values, variability, original units, method notes and alternative observations.
- The generator reproduces these files using Python and PyYAML. Run it from a clean output directory with the path argument described in the script.

Example YAML access:

```python
import yaml

with open("adelpha_brain_mr_lut_v0.1.yaml") as f:
    lut = yaml.safe_load(f)
entry = lut["fields"][48]["cortical_gray_matter"]["T1"]
assert entry["value"] == 327
assert entry["status"] == "field_proxy"
print(entry)
for evidence_id in entry["evidence"]:
    observation = lut["observations"][evidence_id]
    print(observation, lut["sources"][observation["source"]])
```

## Selected parenchymal relaxation candidates

| Field (mT) | WM T1 (ms) | GM T1 (ms) | WM T2 (ms) | GM T2 (ms) | Evidence status |
|---:|---:|---:|---:|---:|---|
| 47, 48 | 275 | 327 | 102 | 102 | 50 mT proxies |
| 50 | 275 | 327 | 102 | 102 | O'Reilly & Webb; combined WM/GM T2 |
| 64 | 259 | 393 | 81.3 | 108 | Jordanova et al., manual ROI |
| 200 | 361 | 635 | 85.4 | 110.1 | Direct T1; interpolated T2 |
| 300 | 413.9 | 667.9 | 86.8 | 110.9 | Interpolated |
| 500 | 480.6 | 709.3 | 88.7 | 111.8 | Interpolated |
| 550 | 493 | 717 | 89 | 112 | Campbell-Washburn et al. 2019 |
| 1500 | 656 | 1188 | 77.9 | 97.2 | Rooney T1; West reciprocal mean R2 |
| 3000 | 968.47 | 1338.04 | 72.7 | 93.5 | Pfirrmann T1; West reciprocal mean R2 |

These are candidate inputs, not a unified experimentally measured dispersion curve. Do not smooth away between-study differences or force monotonicity without independent validation. The broad GM ROIs at 50/64/550 mT are used as representatives for cortical labels; anatomical specificity differs between studies.

## Evidence audit

Each of the following records was checked against the accessible primary publication text, table or abstract. The exact extraction locator is in the YAML. The references listed below are for tracking and verification, not proof that all derived or transferred values have been measured at their target field.

| Source | Persistent reference | Numeric extraction |
|---|---|---|
| O'Reilly & Webb (2022) | [10.1002/mrm.29009](https://doi.org/10.1002/mrm.29009) | Abstract and Table 1, 50 mT T1/T2 |
| Jordanova et al. (2023) | [10.1007/s10334-023-01095-x](https://doi.org/10.1007/s10334-023-01095-x) | NIST abstract manual ROI means; journal discussion on CSF bias |
| Rooney et al. (2007) | [10.1002/mrm.21122](https://doi.org/10.1002/mrm.21122) | Table 1, direct 0.2/1.5 T; Fig. 6 fits; pooled CSF |
| Campbell-Washburn et al. (2019) | [10.1148/radiol.2019190452](https://doi.org/10.1148/radiol.2019190452) | Table 1 primary 0.55 T; secondary 1.5 T T2* ranges |
| Campbell-Washburn et al. (2021) | [10.1016/j.mri.2021.06.002](https://doi.org/10.1016/j.mri.2021.06.002) | Table 1 MRF, alternative 0.55 T values |
| West et al. (2013) | [10.1371/journal.pone.0074795](https://doi.org/10.1371/journal.pone.0074795) | Table 1, R1/R2 and PD at 1.5/3 T |
| Warntjes et al. (2008) | [10.1002/mrm.21635](https://doi.org/10.1002/mrm.21635) | Table 1, putamen and CSF regional source |
| Helenius et al. (2002) | [PMID 11847041](https://pubmed.ncbi.nlm.nih.gov/11847041/) | Abstract/Table 2, 1.5 T ADC |
| Pfirrmann et al. (2025) | [10.1111/jon.70074](https://doi.org/10.1111/jon.70074) | PubMed abstract, 3 T ADC/T1/T2* |
| Tofts et al. (2008) | [10.1002/mrm.21456](https://doi.org/10.1002/mrm.21456) | Discussion, secondary in-vivo CSF diffusion estimate; no cadaver values used |
| Halder et al. (2024) | [10.58530/2024/2683](https://doi.org/10.58530/2024/2683) | ISMRM abstract, 0.5 T T2*; conference evidence only |

## Important scientific choices

- **64 mT CSF:** Jordanova manual ROI measurements were 1723 ms T1 and 1166 ms T2. Their paper explicitly warns these are potentially biased downward. The LUT retains them as alternatives and provisionally uses 3695/1584 ms from the dedicated 50 mT CSF acquisition. This is particularly important for FLAIR. Test both, and ideally obtain a local CSF relaxometry measurement.
- **0.55 T:** Two verified methods give different T2 estimates. Conventional 2019 values are 89/112 ms (WM/GM), whereas 2021 MRF reports 48/77 ms. The former are selected as first candidates for spin-echo simulation, with alternatives retained. MRF CSF values (2625/485 ms) are also retained as alternatives and not promoted to default.
- **0.2 T and 0.3 T:** Rooney's 0.2 T T1 observations are direct. Interpolations on log field are project assumptions between measured anchors; their accuracy is unknown. Rooney's published internal GM and blood power-law fits are used only within their reported 0.2–7 T domain; the internal GM fit represents putamen, not cortex.
- **PD:** West reported percent PD; this LUT divides tissue PD by the same study's CSF value to establish a common relative scale. At 1.5 T, 64.51/103.76 = 0.6217 for WM and 88.06/103.76 = 0.8487 for GM. Lower fields use those ratios as provisional proxies. PD is not equilibrium magnetization, coil sensitivity or a scanner-specific intensity scale.
- **ADC:** Stored in mm²/s, not in units of 10⁻³ mm²/s. 1.5 T and 3 T parenchymal values are measured, but all other fields transfer the 1.5 T value as a baseline approximation. Diffusion time, b-values, temperature, perfusion, tissue anisotropy and noise can change ADC. CSF ADC is secondary evidence with field unconfirmed; it should be tested for sensitivity to pulsatile flow and partial volume. Do not infer a tensor from ADC.
- **T2*:** Only selected values with traceable evidence are supplied. Missing low-field T2* values remain null. If a simulation explicitly models ΔB0 and susceptibility, avoid incorporating the same dephasing through a second empirical T2* model. For single-compartment simulations, reject inconsistent T2* > T2.
- **Regional classes:** Deep GM, cerebellar WM/GM, hippocampus/amygdala and brainstem are included to match Part A. Many entries are anatomical proxies, not regional normative values. The brainstem surrogate is WM and does not model its mixed tissue composition. All unknown labels must be reviewed.
- **Missing quantities:** FA and susceptibility are explicit null fields for future evidence. No assumptions about absolute reference susceptibility or fiber orientation are made. Blood T1 is available at some fields, while blood T2, PD and ADC remain missing. No disease-specific, pediatric or phantom constants are implied.

## Validation and release

Every selected numeric entry has one or more links to its source observations, except the intentionally zero background PD. The generator validates referential integrity, field/property completeness, nonnegative finite values, compatible selected T2/T2* and the YAML round trip. This checks data structure and selected arithmetic, not tissue-property accuracy. The literature audit was performed by an AI assistant and remains subject to human scientific review, especially secondary reports, cross-protocol interpolation and surrogate entries. Further work should extract direct ADC and PD at low field, region-specific relaxometry, age/pathology stratification, and uncertainty ranges for estimates.

Version the exact LUT file and its checksum with every MRZero experiment, record all selected overrides and their origin, and keep spatial scanner maps separate. For a quantitative manuscript verify all final citations and values against accessible original publications and independently reviewed evidence. No automatic approval of proxies.
