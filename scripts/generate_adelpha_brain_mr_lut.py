import collections
import csv
import math
import sys
from pathlib import Path

import yaml

out = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
out.mkdir(parents=True, exist_ok=True)
sources = {}
obs = {}


def source(id, title, authors, year, url, doi, locator, methods):
    sources[id] = {
        "title": title,
        "authors": authors,
        "year": year,
        "url": url,
        "doi": doi,
        "locator": locator,
        "methods": methods,
    }


source(
    "oreilly_webb_2022",
    "In vivo T1 and T2 relaxation time maps of brain tissue, skeletal muscle, and lipid measured in healthy volunteers at 50 mT",
    "O'Reilly T; Webb AG",
    2022,
    "https://pmc.ncbi.nlm.nih.gov/articles/PMC9292835/",
    "10.1002/mrm.29009",
    "Abstract, Table 1, methods 2.3",
    "3 healthy volunteers; IR and multi-echo 3D TSE; separate long-TR CSF scans; pooled parenchymal T2 cannot distinguish WM and GM.",
)
source(
    "jordanova_2023",
    "In vivo quantitative MRI: T1 and T2 measurements of the human brain at 0.064 T",
    "Jordanova KV; Martin MN; Ogier SE; Poorman ME; Keenan KE",
    2023,
    "https://www.nist.gov/publications/vivo-quantitative-mri-t1-and-t2-measurements-human-brain-0064-t",
    "10.1007/s10334-023-01095-x",
    "NIST abstract: manual ROI values; full text discussion https://pmc.ncbi.nlm.nih.gov/articles/PMC10386946/",
    "10 adult volunteers; inversion recovery and multi-echo FSE, manual ROI means; CSF partial volume and long-T2 underestimation.",
)
source(
    "rooney_2007",
    "Magnetic field and tissue dependencies of human brain longitudinal 1H2O relaxation in vivo",
    "Rooney WD et al.",
    2007,
    "https://www.mriquestions.com/uploads/3/4/5/7/34572113/field_dependence_relaxation.pdf",
    "10.1002/mrm.21122",
    "Table 1 p313 and Fig 6; PMID 17260370",
    "3 healthy men; modified Look-Locker; field strengths 0.2, 1, 1.5, 4, 7 T; putamen fit is internal GM, not cortex.",
)
source(
    "campbell_2021",
    "Feasibility of MR fingerprinting using a high-performance 0.55 T MRI system",
    "Campbell-Washburn AE; Jiang Y; Körzdörfer G; Nittka M; Griswold MA",
    2021,
    "https://pmc.ncbi.nlm.nih.gov/articles/PMC8749356/",
    "10.1016/j.mri.2021.06.002",
    "Table 1; PMID 34116134",
    "19 healthy adults; 3D FISP MRF; 5 mm slices; dictionary T2 limit 1200 ms; phantom T2 bias about 5 ms; no spatial B1 correction.",
)
source(
    "campbell_2019",
    "Opportunities in Interventional and Diagnostic Imaging by Using High-Performance Low-Field-Strength MRI",
    "Campbell-Washburn AE et al.",
    2019,
    "https://pmc.ncbi.nlm.nih.gov/articles/PMC6823617/",
    "10.1148/radiol.2019190452",
    "Table 1 p389; checked full article table text at https://www.researchgate.net/publication/336201989_Opportunities_in_Interventional_and_Diagnostic_Imaging_by_Using_High-Performance_Low-Field-Strength_MRI",
    "9 healthy participants for brain ROI, mean and SD; 0.55 T T1/T2/T2star measured. 1.5 T ranges quoted from prior literature, not own measurements.",
)
source(
    "west_2013",
    "Application of Quantitative MRI for Brain Tissue Segmentation at 1.5 T and 3.0 T Field Strengths",
    "West J et al.",
    2013,
    "https://pmc.ncbi.nlm.nih.gov/articles/PMC3774721/",
    "10.1371/journal.pone.0074795",
    "Table 1, PMID 24066153",
    "10 healthy subjects; QRAPMASTER; average WM, frontal cortex, CSF; reported R1/R2 and PD (%).",
)
source(
    "warntjes_2008",
    "Rapid magnetic resonance quantification on the brain: Optimization for clinical usage",
    "Warntjes JBM; Dahlqvist Leinhard O; West J; Lundberg P",
    2008,
    "https://mriquestions.com/uploads/3/4/5/7/34572113/warntjes_et_al-2008-magnetic_resonance_in_medicine.pdf",
    "10.1002/mrm.21635",
    "Table 1, p325; PMID 18666127",
    "10 healthy adults at 1.5 T; PD pure water at 37 C = 1000; putamen regional representative only.",
)
source(
    "helenius_2002",
    "Diffusion-weighted MR imaging in normal human brains in various age groups",
    "Helenius J et al.",
    2002,
    "https://pmc.ncbi.nlm.nih.gov/articles/PMC7975251/",
    None,
    "Abstract and Table 2; PMID 11847041",
    "80 healthy adults; 1.5 T, three orthogonal directions, b=0 and 1000 s/mm2; scalar averaged ADC.",
)
source(
    "pfirrmann_2025",
    "Multimodal Quantitative MRI Atlas of the Human Brain in Healthy Young Adults",
    "Pfirrmann J et al.",
    2025,
    "https://pubmed.ncbi.nlm.nih.gov/40714992/",
    "10.1111/jon.70074",
    "Abstract results",
    "40 healthy young adults; 3 T mean ADC, T1 and T2*.",
)
source(
    "tofts_2008",
    "Imaging cadavers: cold FLAIR and noninvasive brain thermometry using CSF diffusion",
    "Tofts PS et al.",
    2008,
    "https://pmc.ncbi.nlm.nih.gov/articles/PMC2478723/",
    "10.1002/mrm.21456",
    "Discussion, in-vivo observations cited as reference 14 (Annet et al.)",
    "Secondary extraction only: earlier in-vivo CSF diffusion mean 3.18e-3 mm2/s, range 2.98–3.37e-3; field strength not confirmed. Cadaver values not used.",
)
source(
    "halder_2024",
    "T2* Relaxation Time Measurements of Various Brain Regions at 0.5 T",
    "Halder A; Harris CT; Wiens CN; Soddu A; Chronik BA",
    2024,
    "https://archive.ismrm.org/2024/2683.html",
    "10.58530/2024/2683",
    "ISMRM abstract 2683, synopsis results",
    "Conference abstract; 5 healthy volunteers, 2 mm isotropic 3D multi-echo GRE. Independent of T2 data, so not a jointly fitted model.",
)


def add(s, f, t, p, v, sd=None, unit=None, note=None):
    id = f"{s}:{f if f is not None else 'unknown'}:{t}:{p}"
    assert id not in obs
    obs[id] = {
        "source": s,
        "field_mT": f,
        "tissue": t,
        "property": p,
        "reported_value": v,
        "reported_unit": unit or props[p],
        "reported_plus_minus": sd,
        "note": note,
    }
    return id


props = {
    "T1": "ms",
    "T2": "ms",
    "T2star": "ms",
    "PD": "relative_to_CSF",
    "ADC": "mm2/s",
    "susceptibility": "ppm_relative_to_reference",
    "FA": "dimensionless",
}
WM = "cerebral_white_matter"
GM = "cortical_gray_matter"
CSF = "csf"
DG = "deep_gray_matter"
BLOOD = "blood"


def direct(id, note=None):
    o = obs[id]
    return {
        "value": o["reported_value"],
        "status": "measured",
        "evidence": [id],
        "note": note,
    }


def e(v, status, ids, note, formula=None):
    return dict(
        value=v,
        status=status,
        evidence=ids,
        note=note,
        **({"formula": formula} if formula else {}),
    )


def missing(note="No verified property value selected."):
    return e(None, "missing", [], note)


def ref(s, f, t, p):
    return f"{s}:{f if f is not None else 'unknown'}:{t}:{p}"


# measured values and uncertainty as reported
for tissue, t1, sd1, t2, sd2 in [
    (WM, 275, 5, 102, 6),
    (GM, 327, 10, 102, 6),
    (CSF, 3695, 287, 1584, 124),
]:
    add(
        "oreilly_webb_2022",
        50,
        tissue,
        "T1",
        t1,
        sd1,
        note="Gray matter measurement is broadly GM, not isolated cortical ROI."
        if tissue == GM
        else None,
    )
    add(
        "oreilly_webb_2022",
        50,
        tissue,
        "T2",
        t2,
        sd2,
        note="Pooled WM/GM measurement, same value for both."
        if tissue != CSF
        else None,
    )
for tissue, t1, s1, t2, s2 in [
    (WM, 259, 31.5, 81.3, 3.5),
    (GM, 393, 21.7, 108, 22.3),
    (CSF, 1723, 584, 1166, 338),
]:
    for p, val, sd in [("T1", t1, s1), ("T2", t2, s2)]:
        add(
            "jordanova_2023",
            64,
            tissue,
            p,
            val,
            sd,
            note="Source in seconds converted to ms; GM is broad GM. CSF likely underestimated."
            if tissue == CSF
            else "Source in seconds converted to ms; manual ROI, GM is broad GM.",
        )
for f, values in [
    (
        200,
        [
            (WM, 361, 17),
            (GM, 635, 54),
            ("putamen", 524, 19),
            (CSF, 4408, 187),
            (BLOOD, 776, 22),
        ],
    ),
    (
        1500,
        [
            (WM, 656, 16),
            (GM, 1188, 69),
            ("putamen", 981, 13),
            (CSF, 4070, 65),
            (BLOOD, 1540, 23),
        ],
    ),
]:
    for tissue, val, sd in values:
        add("rooney_2007", f, tissue, "T1", val, sd)
# pooled CSF statistic across multiple fields
add(
    "rooney_2007",
    None,
    CSF,
    "T1",
    4300,
    200,
    note="Pooled 0.2–7 T; abstract reports no field dependence.",
)
for tissue, t1, s1, t2, s2 in [
    (WM, 492, 14, 48, 2),
    (GM, 881, 41, 77, 8),
    (CSF, 2625, 131, 485, 73),
]:
    add("campbell_2021", 550, tissue, "T1", t1, s1)
    add(
        "campbell_2021",
        550,
        tissue,
        "T2",
        t2,
        s2,
        note="Method-specific MRF T2. CSF may be limited by dictionary range."
        if tissue == CSF
        else "Method-specific MRF T2.",
    )
for t, t1, s1, t2, s2, t2s, s3 in [
    (WM, 493, 33, 89, 9, 72, 12),
    (GM, 717, 82, 112, 7, 86, 9),
]:
    for p, v, sd in [("T1", t1, s1), ("T2", t2, s2), ("T2star", t2s, s3)]:
        add("campbell_2019", 550, t, p, v, sd)
for t, limits in [(WM, [48, 60]), (GM, [67, 79])]:
    oid = add(
        "campbell_2019",
        1500,
        t,
        "T2star_range",
        sum(limits) / 2,
        unit="ms",
        note="Secondary literature range reported in Table 1; midpoint calculated, not measured mean.",
    )
    obs[oid]["reported_range"] = limits
    obs[oid]["reported_value"] = None
for f, rows in [
    (
        1500,
        [
            (WM, 1.62, 0.14, 12.84, 1.09, 64.51, 3.77),
            (GM, 0.81, 0.08, 10.29, 0.59, 88.06, 3.76),
            (CSF, 0.24, 0.01, 0.87, 0.55, 103.76, 3.54),
        ],
    ),
    (
        3000,
        [
            (WM, 1.38, 0.08, 13.76, 1.10, 65.60, 2.84),
            (GM, 0.77, 0.08, 10.69, 0.76, 86.88, 2.86),
            (CSF, 0.32, 0.09, 0.79, 0.59, 94.40, 6.59),
        ],
    ),
]:
    for t, r1, s1, r2, s2, pd, sp in rows:
        add(
            "west_2013",
            f,
            t,
            "R1",
            r1,
            s1,
            "1/s",
            note="Frontal cortex" if t == GM else None,
        )
        add(
            "west_2013",
            f,
            t,
            "R2",
            r2,
            s2,
            "1/s",
            note="Frontal cortex" if t == GM else None,
        )
        add("west_2013", f, t, "PD_percent", pd, sp, "percent")
for t, t1, sd1, t2, sd2, pd, sp in [
    ("putamen", 832, 25, 75, 3, 884, 34),
    (CSF, 3940, 340, 1910, 520, 1029, 26),
]:
    add("warntjes_2008", 1500, t, "T1", t1, sd1)
    add("warntjes_2008", 1500, t, "T2", t2, sd2)
    add("warntjes_2008", 1500, t, "PD_per_1000", pd, sp, "per_1000_water")
for t, value, sd in [
    (WM, 0.00070, 0.00003),
    (GM, 0.00089, 0.00004),
    (DG, 0.00075, 0.00003),
]:
    add(
        "helenius_2002",
        1500,
        t,
        "ADC",
        value,
        sd,
        note="Deep GM is basal ganglia aggregate." if t == DG else None,
    )
for t, t1, s1, t2s, s2, adc, sa in [
    (WM, 968.47, 48.35, 53.62, 8.06, 0.00079, 0.00002),
    (GM, 1338.04, 46.29, 63.39, 2.94, 0.00095, 0.00003),
    (DG, 1087.24, 39.77, 54.53, 7.15, 0.00085, 0.00004),
]:
    for p, v, sd in [("T1", t1, s1), ("T2star", t2s, s2), ("ADC", adc, sa)]:
        add("pfirrmann_2025", 3000, t, p, v, sd)
add(
    "tofts_2008",
    None,
    CSF,
    "ADC",
    0.00318,
    note="Secondary cited in-vivo mean; range .00298–.00337 mm2/s; field unverified.",
)
for t, v, sd in [(WM, 78, 5), (GM, 86, 8)]:
    add("halder_2024", 500, t, "T2star", v, sd)


def rounded(v, p):
    return round(v, 6 if p == "ADC" else 4 if p == "PD" else 1)


def get(s, f, t, p):
    return ref(s, f, t, p)


def measured(s, f, t, p, note=None):
    return direct(get(s, f, t, p), note)


def proxy(id, p, note, status="field_proxy"):
    return e(rounded(obs[id]["reported_value"], p), status, [id], note)


def interpolate(f, a, b, p, note):
    oa, ob = obs[a], obs[b]
    x = math.log(f / oa["field_mT"]) / math.log(ob["field_mT"] / oa["field_mT"])
    return e(
        rounded(
            oa["reported_value"] + x * (ob["reported_value"] - oa["reported_value"]), p
        ),
        "interpolated",
        [a, b],
        note,
        "v=a+(b-a)*ln(B/Ba)/ln(Bb/Ba)",
    )


def reciprocal(f, t, p):
    id = get("west_2013", f, t, "R" + p[-1])
    return e(
        round(1000 / obs[id]["reported_value"], 1),
        "derived_measurement",
        [id],
        "Reciprocal of mean relaxation rate, not mean of individual relaxation times. Original variability retained in observation.",
        "T_ms=1000/R_s^-1",
    )


def pd(f, t):
    ff = 3000 if f == 3000 else 1500
    ids = [
        get("west_2013", ff, t, "PD_percent"),
        get("west_2013", ff, CSF, "PD_percent"),
    ]
    return e(
        round(obs[ids[0]]["reported_value"] / obs[ids[1]]["reported_value"], 4),
        "derived_measurement" if f == ff else "field_proxy",
        ids,
        "Normalized to same-study CSF. Lower fields reuse the 1.5 T ratio as an assumption; not a low-field PD measurement.",
        "PD=PD_tissue_percent/PD_CSF_percent",
    )


fields = [47, 48, 50, 64, 200, 300, 500, 550, 1500, 3000]
table = {}
for f in fields:
    cells = {}
    for t in [WM, GM, CSF]:
        d = {p: missing() for p in props}
        if f <= 50:
            for p in ["T1", "T2"]:
                id = get("oreilly_webb_2022", 50, t, p)
                d[p] = (
                    direct(id)
                    if f == 50
                    else proxy(
                        id,
                        p,
                        "Nearest verified 50 mT measurement copied to target field; not an exact-field measurement.",
                    )
                )
        elif f == 64:
            for p in ["T1", "T2"]:
                id = get("jordanova_2023", 64, t, p)
                if t == CSF:
                    d[p] = proxy(
                        get("oreilly_webb_2022", 50, t, p),
                        p,
                        "Prefer dedicated long-TR 50 mT CSF measurement as provisional 64 mT proxy; 64 mT measured value retained as alternative due to known bias.",
                    )
                    d[p]["alternative_evidence"] = [id]
                else:
                    d[p] = direct(id, "Manual ROI; GM broadly defined.")
        elif f == 200:
            d["T1"] = measured("rooney_2007", f, t, "T1")
        elif f in (300, 500):
            if t != CSF:
                d["T1"] = interpolate(
                    f,
                    get("rooney_2007", 200, t, "T1"),
                    get("campbell_2019", 550, t, "T1"),
                    "T1",
                    "Exploratory log-field interpolation between different protocols and cohorts; not a validated tissue model.",
                )
        elif f == 550:
            if t != CSF:
                for p in ["T1", "T2", "T2star"]:
                    d[p] = measured("campbell_2019", f, t, p)
                    if p != "T2star":
                        d[p]["alternative_evidence"] = [get("campbell_2021", f, t, p)]
        elif f == 1500:
            d["T1"] = measured("rooney_2007", f, t, "T1")
            d["T2"] = reciprocal(f, t, "T2")
            d["T1"]["alternative_evidence"] = [get("west_2013", f, t, "R1")]
        elif f == 3000:
            d["T1"] = (
                measured("pfirrmann_2025", f, t, "T1")
                if t != CSF
                else proxy(
                    get("rooney_2007", None, t, "T1"),
                    "T1",
                    "Pooled field-independent CSF estimate across 0.2–7 T; no exact 3 T value from that study.",
                    "published_pooled_model",
                )
            )
            d["T2"] = reciprocal(f, t, "T2")
            d["T1"]["alternative_evidence"] = [get("west_2013", f, t, "R1")]
        if t == CSF and f in (300, 500, 550):
            d["T1"] = proxy(
                get("rooney_2007", None, t, "T1"),
                "T1",
                "Published pooled 0.2–7 T mean used as constant.",
                "published_pooled_model",
            )
            if f == 550:
                d["T1"]["alternative_evidence"] = [get("campbell_2021", 550, t, "T1")]
        if f in (200, 300, 500) and t != CSF:
            d["T2"] = interpolate(
                f,
                get("jordanova_2023", 64, t, "T2"),
                get("campbell_2019", 550, t, "T2"),
                "T2",
                "Exploratory log-field interpolation across cohorts and acquisition methods; sensitivity analysis required.",
            )
        if t == CSF and f in (200, 300, 500, 550):
            d["T2"] = proxy(
                get("oreilly_webb_2022", 50, t, "T2"),
                "T2",
                "Dedicated 50 mT CSF measurement reused provisionally. Field dependence is unverified.",
            )
            if f == 550:
                d["T2"]["alternative_evidence"] = [get("campbell_2021", 550, t, "T2")]
        d["PD"] = pd(f, t)
        if t == CSF:
            d["ADC"] = proxy(
                get("tofts_2008", None, t, "ADC"),
                "ADC",
                "Secondary in-vivo diffusion observation, field not confirmed. Scalar diffusion proxy for CSF, not flow model.",
                "secondary_proxy",
            )
        else:
            ff = 3000 if f == 3000 else 1500
            s = "pfirrmann_2025" if f == 3000 else "helenius_2002"
            id = get(s, ff, t, "ADC")
            d["ADC"] = (
                direct(id)
                if f == ff
                else proxy(
                    id,
                    "ADC",
                    "1.5 T scalar ADC transferred assuming comparable diffusion time, b-values and temperature. No target-field measurement.",
                )
            )
        if f == 1500 and t != CSF:
            oid = get("campbell_2019", 1500, t, "T2star_range")
            d["T2star"] = e(
                sum(obs[oid]["reported_range"]) / 2,
                "secondary_proxy",
                [oid],
                "Midpoint of secondary literature range; not an original measurement.",
                "(lower+upper)/2",
            )
        if f == 3000 and t != CSF:
            d["T2star"] = measured("pfirrmann_2025", f, t, "T2star")
        if f == 500 and t != CSF:
            oid = get("halder_2024", 500, t, "T2star")
            v = obs[oid]["reported_value"]
            if v > d["T2"]["value"]:
                d["T2star"] = missing(
                    "Measured conference T2* exceeds selected estimated T2; do not combine incompatible protocols for simulation."
                )
                d["T2star"]["alternative_evidence"] = [oid]
            else:
                d["T2star"] = direct(
                    oid, "Conference abstract only; independent T2 measurement."
                )
        cells[t] = d
    # Deep GM: putamen proxy and published internal-GM fit distinguish from cortex.
    d = {p: missing() for p in props}
    if f == 3000:
        d["T1"] = measured("pfirrmann_2025", 3000, DG, "T1")
    elif f in (200, 1500):
        d["T1"] = proxy(
            get("rooney_2007", f, "putamen", "T1"),
            "T1",
            "Putamen measurement used as representative for heterogeneous deep GM.",
            "anatomical_proxy",
        )
    elif f in (300, 500, 550):
        d["T1"] = e(
            round(857 * (f / 1000) ** 0.376, 1),
            "published_model",
            [
                get("rooney_2007", 200, "putamen", "T1"),
                get("rooney_2007", 1500, "putamen", "T1"),
            ],
            "Rooney Fig 6 internal GM fit (putamen); proxy for heterogeneous deep GM. Valid fit range 0.2–7 T.",
            "T1_ms=857*(B0_T)^0.376",
        )
    else:
        d["T1"] = e(
            cells[GM]["T1"]["value"],
            "anatomical_proxy",
            cells[GM]["T1"]["evidence"],
            "Broad GM used as deep GM proxy; no region-specific low-field measurement selected.",
        )
    d["T2"] = (
        e(
            cells[GM]["T2"]["value"],
            "anatomical_proxy",
            cells[GM]["T2"]["evidence"],
            "Cortical/broad GM T2 copied as provisional deep GM proxy.",
        )
        if f != 1500
        else proxy(
            get("warntjes_2008", 1500, "putamen", "T2"),
            "T2",
            "Putamen used as deep GM proxy.",
            "anatomical_proxy",
        )
    )
    ids = [
        get("warntjes_2008", 1500, "putamen", "PD_per_1000"),
        get("warntjes_2008", 1500, CSF, "PD_per_1000"),
    ]
    d["PD"] = e(
        round(884 / 1029, 4),
        "anatomical_proxy",
        ids,
        "Putamen relative to CSF at 1.5 T; transferred to other field strengths.",
        "884/1029",
    )
    aid = (
        get("pfirrmann_2025", 3000, DG, "ADC")
        if f == 3000
        else get("helenius_2002", 1500, DG, "ADC")
    )
    d["ADC"] = (
        direct(aid)
        if f in [1500, 3000]
        else proxy(
            aid, "ADC", "1.5 T basal ganglia ADC transferred as deep GM scalar proxy."
        )
    )
    if f == 3000:
        d["T2star"] = measured("pfirrmann_2025", 3000, DG, "T2star")
    cells[DG] = d
    # Additional SynthSeg classes explicit surrogate policies, no unsupported numeric claims.
    for t, base in [
        ("cerebellar_white_matter", WM),
        ("cerebellar_gray_matter", GM),
        ("hippocampus_amygdala", GM),
        ("brainstem", WM),
    ]:
        cells[t] = {
            p: e(
                v["value"],
                "anatomical_proxy",
                v["evidence"],
                f"{base} surrogate; no verified regional estimate. Underlying status: {v['status']}. Explicit opt-in required.",
            )
            if v["value"] is not None and p in ["T1", "T2", "PD", "ADC"]
            else missing("Region-specific measurement not selected.")
            for p, v in cells[base].items()
        }
    d = {p: missing() for p in props}
    if f in (200, 1500):
        d["T1"] = measured("rooney_2007", f, BLOOD, "T1")
    elif f >= 200:
        d["T1"] = e(
            round(1350 * (f / 1000) ** 0.34, 1),
            "published_model",
            [
                get("rooney_2007", 200, BLOOD, "T1"),
                get("rooney_2007", 1500, BLOOD, "T1"),
            ],
            "Sagittal sinus blood fit, 0.2–7 T; oxygenation and hematocrit not individualized.",
            "T1_ms=1350*(B0_T)^0.340",
        )
    cells[BLOOD] = d
    cells["background"] = {
        p: missing("Outside simulated tissue; mask out before simulation.")
        for p in props
    }
    cells["background"]["PD"] = e(
        0,
        "mask_convention",
        [],
        "No MR-visible spins by design; not anatomical characterization.",
    )
    cells["unmapped"] = {
        p: missing("Unknown label; fail mapping or require user classification.")
        for p in props
    }
    table[f] = cells
lut = {
    "schema_version": "0.1.0",
    "title": "Adelpha human brain MRI tissue property research LUT",
    "date": "2026-12-11",
    "scope": "Healthy adult in vivo reference candidates; no pediatric, disease, stroke or phantom claims. Draft for review and simulation sensitivity analysis.",
    "field_axis_unit": "mT",
    "fields_mT": fields,
    "properties": props,
    "policy": {
        "direct_values": "Measured at source field; anatomy and method limitations remain. Derived measurement is a unit transform or normalization. Evidence stores source variability without inventing uncertainty.",
        "assumptions": "field_proxy, anatomical_proxy, interpolated, secondary_proxy, published_model and published_pooled_model require explicit opt-in and provenance in simulation.",
        "missing": "null means unavailable, never zero or inferred silently. Reject unknown labels and missing sequence-critical values.",
        "T2star": "Do not combine T2star and independently modeled off-resonance dephasing without checking double counting. Reject T2star > T2 for a single-compartment model; retain incompatible observations for review.",
        "PD": "Dimensionless CSF-normalized relative mobile proton density. Do not encode magnetization B0 scaling or coil sensitivity here.",
        "ADC": "Scalar apparent diffusivity proxy; not directional tensor or guaranteed molecular diffusion coefficient. MRzero D units must be checked at integration.",
        "uncertainty": "reported_plus_minus is the source-reported spread; no uncertainty invented for interpolated or proxy entries. Source variability does not include inter-study bias.",
        "review": "Do not use as clinical normative ranges. Validate against matched qMRI before publication or use in quantitative claims.",
    },
    "synthseg_group_map": {
        0: "background",
        1: WM,
        2: GM,
        3: CSF,
        4: DG,
        5: "cerebellar_white_matter",
        6: "cerebellar_gray_matter",
        7: "brainstem",
        8: "hippocampus_amygdala",
        9: "unmapped",
    },
    "sources": sources,
    "observations": obs,
    "fields": table,
}
# verify every non-null record has a traceable source except intentional mask convention
for f, cells in table.items():
    for t, ps in cells.items():
        assert set(ps) == set(props)
        for p, v in ps.items():
            assert all(
                id in obs for id in v["evidence"] + v.get("alternative_evidence", [])
            )
            if v["value"] is not None:
                assert math.isfinite(v["value"]) and v["value"] >= 0
                assert v["evidence"] or v["status"] == "mask_convention"
        assert (
            ps["T2star"]["value"] is None
            or ps["T2"]["value"] is None
            or ps["T2star"]["value"] <= ps["T2"]["value"]
        ), (f, t)
with (out / "adelpha_brain_mr_lut_v0.1.yaml").open("w") as file:
    yaml.safe_dump(lut, file, sort_keys=False, allow_unicode=True, width=100)
assert yaml.safe_load((out / "adelpha_brain_mr_lut_v0.1.yaml").read_text()) == lut
with (out / "adelpha_brain_mr_lut_v0.1.csv").open("w", newline="") as file:
    w = csv.writer(file)
    w.writerow(
        [
            "field_mT",
            "tissue",
            "property",
            "value",
            "unit",
            "status",
            "source_ids",
            "evidence_ids",
            "doi_or_url",
            "alternative_evidence",
            "formula",
            "note",
        ]
    )
    for f, cells in table.items():
        for t, ps in cells.items():
            for p, v in ps.items():
                ss = list(dict.fromkeys(obs[id]["source"] for id in v["evidence"]))
                w.writerow(
                    [
                        f,
                        t,
                        p,
                        v["value"],
                        props[p],
                        v["status"],
                        ";".join(ss),
                        ";".join(v["evidence"]),
                        ";".join(
                            (
                                ("https://doi.org/" + sources[s]["doi"])
                                if sources[s]["doi"]
                                else sources[s]["url"]
                            )
                            for s in ss
                        ),
                        ";".join(v.get("alternative_evidence", [])),
                        v.get("formula", ""),
                        v["note"],
                    ]
                )
print(
    len(sources),
    len(obs),
    len(fields),
    len(table[47]),
    len(props),
    collections.Counter(
        v["status"] for c in table.values() for ps in c.values() for v in ps.values()
    ),
)
for f, c in table.items():
    print(
        f,
        [
            (
                t,
                c[t]["T1"]["value"],
                c[t]["T2"]["value"],
                c[t]["PD"]["value"],
                c[t]["ADC"]["value"],
            )
            for t in [WM, GM, CSF]
        ],
    )
