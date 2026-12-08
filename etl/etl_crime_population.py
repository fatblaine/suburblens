#!/usr/bin/env python3
"""Build local SAL population estimates from the June 2025 SA1 ERP release."""

from __future__ import annotations

import argparse
from datetime import date
from hashlib import file_digest
import json
from math import fsum, isclose
from pathlib import Path
from tempfile import TemporaryDirectory

import pandas as pd

from etl import build_sal_geography, read_sa2_geography


ERP_FILE = "SA1_ERP_Australia_2011-2025p_ASGS2021.xlsx"
MB_FILE = "MB_2021_AUST.xlsx"
SAL_FILE = "SAL_2021_AUST.xlsx"
CENSUS_FILE = "Mesh Block Counts, 2021.xlsx"
CENSUS_SHEETS = ["Table 1", "Table 1.1", "Table 2", "Table 2.1"]
SPECIAL_SAL_CODES = {"19494", "19797", "29494", "29797"}
MIN_RESIDENTS = 2_000


def sha256(path: Path) -> str:
    with path.open("rb") as source:
        return file_digest(source, "sha256").hexdigest()


def verify_sources(input_dir: Path, population_date: date) -> list[dict]:
    manifest = json.loads((input_dir.parent / "sources.json").read_text(encoding="utf-8"))
    if manifest["populationReferenceDate"] != population_date.isoformat():
        raise ValueError("The requested population date does not match sources.json")

    sources = manifest["sources"]
    by_name = {source["filename"]: source for source in sources}
    if len(sources) != 4 or set(by_name) != {ERP_FILE, MB_FILE, SAL_FILE, CENSUS_FILE}:
        raise ValueError("sources.json must describe the four expected workbooks")
    for filename, source in by_name.items():
        if sha256(input_dir / filename) != source["sha256"].lower():
            raise ValueError(f"Source checksum mismatch: {filename}")
    return sources


def read_source(
    path: Path, sheets: str | list[str], header: int, columns: dict[str, str]
) -> pd.DataFrame:
    print(f"Reading {path.name} ...", flush=True)
    workbook = pd.read_excel(
        path,
        sheet_name=sheets,
        header=header,
        usecols=lambda column: str(column).strip() in columns,
        dtype="string",
    )
    frame = pd.concat(workbook.values(), ignore_index=True) if isinstance(workbook, dict) else workbook
    frame.columns = frame.columns.map(lambda column: str(column).strip())
    if missing := set(columns).difference(frame.columns):
        raise ValueError(f"{path.name} is missing expected columns: {sorted(missing)}")
    frame = frame.rename(columns=columns)
    key = next(iter(columns.values()))
    frame[key] = frame[key].str.strip()
    # The Census and ERP sheets also contain legends, notes and aggregate rows.
    frame = frame.loc[frame[key].str.fullmatch(r"[12]\d{10}", na=False)].copy()
    if frame.empty or frame[key].duplicated().any():
        raise ValueError(f"{path.name} has no NSW/VIC records or has duplicate {key} values")
    return frame


def read_inputs(input_dir: Path) -> tuple[pd.DataFrame, pd.DataFrame, dict]:
    hierarchy = read_source(
        input_dir / MB_FILE, "MB_2021_AUST", 0,
        {"MB_CODE_2021": "mb_code", "SA1_CODE_2021": "sa1_code", "MB_CATEGORY_2021": "category"},
    )
    if not hierarchy["sa1_code"].str.fullmatch(r"[12]\d{10}", na=False).all():
        raise ValueError("The NSW/VIC Mesh Block hierarchy contains invalid SA1 codes")
    mapping = read_source(
        input_dir / SAL_FILE, "SAL_2021_AUST", 0,
        {"MB_CODE_2021": "mb_code", "SAL_CODE_2021": "sal_code"},
    )
    census = read_source(
        input_dir / CENSUS_FILE, CENSUS_SHEETS, 6,
        {"MB_CODE_2021": "mb_code", "Person": "census_persons", "Dwelling": "census_dwellings"},
    )
    erp = read_source(
        input_dir / ERP_FILE, "ASGS2021 ERP", 6,
        {"SA1": "sa1_code", "2021": "erp_2021", "2025p": "erp"},
    )
    invalid_population = {}
    for frame, column in (
        (census, "census_persons"), (census, "census_dwellings"),
        (erp, "erp_2021"), (erp, "erp"),
    ):
        counts = pd.to_numeric(frame[column], errors="coerce")
        invalid = frame[column].notna() & ~(counts.ge(0) & counts.mod(1).eq(0)).fillna(False)
        invalid_population[column] = int(invalid.sum())
        frame[column] = counts.mask(invalid)

    mesh = hierarchy.merge(mapping, on="mb_code", how="left", validate="one_to_one")
    mesh = mesh.merge(census, on="mb_code", how="left", validate="one_to_one")
    codes = mesh["sal_code"].str.strip()
    mesh["sal_code"] = codes.where(codes.str.fullmatch(r"[12]\d{4}", na=False), "")
    mesh["residential_evidence"] = (
        mesh["category"].str.strip().str.casefold().eq("residential").fillna(False)
        | mesh["census_dwellings"].gt(0).fillna(False)
    )
    counts = {
        "mesh_blocks": len(hierarchy),
        "sal_mappings": len(mapping),
        "census_mesh_blocks": len(census),
        "erp_sa1s": len(erp),
        "mesh_blocks_without_sal": int(mesh["sal_code"].eq("").sum()),
        "mesh_blocks_without_census_count": int(mesh["census_persons"].isna().sum()),
        "census_codes_outside_hierarchy": int((~census["mb_code"].isin(hierarchy["mb_code"])).sum()),
        "invalid_population_values": invalid_population,
    }
    return mesh, erp.set_index("sa1_code"), counts


def allocate_sa1(
    parts: pd.DataFrame, estimate: float | None, previous_erp: float | None
) -> tuple[list[float | None], float | None, str, list[str]]:
    """Split one SA1, keeping population on unmapped or special SALs unassigned."""
    assignable = parts["sal_code"].ne("") & ~parts["sal_code"].isin(SPECIAL_SAL_CODES)
    method = "direct" if len(parts) == 1 else "census_weighted"
    reasons = []
    if not assignable.all():
        reasons.append("unmapped_or_special_sal")
    if estimate is None:
        return [None] * len(parts), None, method, reasons + ["missing_sa1_erp"]
    if estimate == 0:
        return [0.0] * len(parts), 0.0, method, reasons
    if len(parts) == 1:
        return ([estimate], 0.0, method, reasons) if assignable.iloc[0] else (
            [0.0], estimate, method, reasons
        )
    if (parts["census_rows"] < parts["mesh_blocks"]).any():
        return [None] * len(parts), estimate, method, reasons + ["missing_census_weights"]

    weights = parts["census_persons"]
    total = weights.sum()
    if total == 0:
        return [None] * len(parts), estimate, method, reasons + ["zero_census_weights"]
    zero_weight = assignable & weights.eq(0)
    if zero_weight.any() and (previous_erp is None or estimate > previous_erp):
        has_residential_evidence = (zero_weight & parts["residential_evidence"]).any()
        reasons.append(
            "growth_with_zero_weight_residential_sal" if has_residential_evidence
            else "growth_with_zero_weight_nonresidential_sal"
        )
    shares = estimate * weights / total
    return shares.where(assignable, 0.0).tolist(), float(shares[~assignable].sum()), method, reasons


def build_allocations(mesh: pd.DataFrame, erp: pd.DataFrame) -> tuple[pd.DataFrame, list[dict]]:
    grouped = mesh.groupby(["sa1_code", "sal_code"], as_index=False).agg(
        census_persons=("census_persons", "sum"),
        census_rows=("census_persons", "count"),
        mesh_blocks=("mb_code", "size"),
        residential_evidence=("residential_evidence", "any"),
    )
    # Keep source SA1s with no hierarchy rows in the reconciliation.
    missing = erp.index.difference(grouped["sa1_code"])
    if not missing.empty:
        grouped = pd.concat([grouped, pd.DataFrame({
            "sa1_code": missing, "sal_code": "", "census_persons": 0,
            "census_rows": 0, "mesh_blocks": 0, "residential_evidence": False,
        })], ignore_index=True)

    allocation_rows, reconciliation = [], []
    informational = {"unmapped_or_special_sal", "growth_with_zero_weight_nonresidential_sal"}
    for sa1_code, parts in grouped.groupby("sa1_code"):
        estimates = erp.loc[sa1_code] if sa1_code in erp.index else None
        current, previous = (
            (None if pd.isna(value) else float(value) for value in (estimates["erp"], estimates["erp_2021"]))
            if estimates is not None else (None, None)
        )
        amounts, unassigned, method, reasons = allocate_sa1(parts, current, previous)
        allocated = fsum(value for value in amounts if value is not None)
        if current is not None and not isclose(allocated + unassigned, current, rel_tol=0, abs_tol=1e-8):
            raise ValueError(f"Population failed to reconcile for SA1 {sa1_code}")
        review_required = bool(set(reasons) - informational) or bool(unassigned)
        if not parts["mesh_blocks"].any():
            reasons.append("missing_mesh_block_hierarchy")
        reconciliation.append({
            "sa1_code": sa1_code, "source_erp": current, "allocated": allocated,
            "unassigned": unassigned,
        })
        reason_text = ";".join((["cross_sal"] if method == "census_weighted" else []) + reasons)
        for row, amount in zip(parts.itertuples(index=False), amounts, strict=True):
            allocation_rows.append({
                "sa1_code": sa1_code, "sal_code": row.sal_code, "mesh_blocks": row.mesh_blocks,
                "census_persons": row.census_persons, "census_rows": row.census_rows,
                "residential_evidence": row.residential_evidence,
                "sa1_erp": current, "allocated_residents": amount, "sa1_unassigned": unassigned,
                "method": method, "review_required": review_required, "reasons": reason_text,
            })
    return pd.DataFrame(allocation_rows), reconciliation


def summarize_suburbs(
    allocations: pd.DataFrame, geography: pd.DataFrame, population_date: date, version: str
) -> pd.DataFrame:
    contributions = allocations[allocations["sal_code"].isin(geography["sal_code"])]
    totals = contributions.groupby("sal_code").agg(
        estimated_residents=("allocated_residents", lambda values: values.sum(min_count=1)),
        contributing_sa1s=("sa1_code", "size"),
        allocation_methods=("method", "nunique"),
        allocation_method=("method", "first"),
        review_required=("review_required", "any"),
    )
    result = geography.merge(totals, on="sal_code", how="left", validate="one_to_one")
    result.loc[result["allocation_methods"].gt(1), "allocation_method"] = "mixed"
    result["contributing_sa1s"] = result["contributing_sa1s"].fillna(0).astype(int)
    result["population_quality"] = "estimated"
    result.loc[result["estimated_residents"].isna(), "population_quality"] = "missing_population"
    result.loc[result["review_required"].eq(True), "population_quality"] = "review_required"
    result["meets_population_threshold"] = (
        result["population_quality"].eq("estimated") & result["estimated_residents"].ge(MIN_RESIDENTS)
    )
    result["population_date"] = population_date.isoformat()
    result["source_version"] = version
    return result.drop(columns=["allocation_methods", "review_required"]).sort_values("sal_code")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument("--population-date", type=date.fromisoformat, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    if args.population_date != date(2025, 6, 30):
        parser.error("This workbook layout supports the June 2025 ERP release")

    sources = verify_sources(args.input_dir, args.population_date)
    erp_source = next(source for source in sources if source["filename"] == ERP_FILE)
    mesh, erp, counts = read_inputs(args.input_dir)
    print("Allocating and reconciling NSW/VIC SA1 population ...", flush=True)
    allocations, reconciliation = build_allocations(mesh, erp)
    geo_rows, _ = build_sal_geography(*read_sa2_geography())
    geography = pd.DataFrame(
        [(row[0], row[1], row[4]) for row in geo_rows],
        columns=["sal_code", "sal_name", "gccsa_code"],
    )
    version = f"qgso-{erp_source['released']}-2025p"
    suburbs = summarize_suburbs(allocations, geography, args.population_date, version)
    review = allocations[allocations["reasons"].ne("")].merge(
        geography, on="sal_code", how="left", validate="many_to_one"
    )

    checked = [row for row in reconciliation if row["source_erp"] is not None]
    validation = {
        "population_date": args.population_date.isoformat(),
        "source_version": version,
        "sources": sources,
        "inputs": counts,
        "reconciliation": {
            "sa1s_checked": len(checked),
            "sa1s_without_erp": len(reconciliation) - len(checked),
            "source_erp": fsum(row["source_erp"] for row in checked),
            "allocated": fsum(row["allocated"] for row in checked),
            "unassigned": fsum(row["unassigned"] for row in checked),
            "max_absolute_error": max(
                abs(row["source_erp"] - row["allocated"] - row["unassigned"]) for row in checked
            ),
        },
        "cities": {
            city: {
                "suburbs": len(rows),
                "with_erp": int(rows["estimated_residents"].notna().sum()),
                "review_required": int(rows["population_quality"].eq("review_required").sum()),
                "below_threshold": int(
                    (rows["population_quality"].eq("estimated") & rows["estimated_residents"].lt(MIN_RESIDENTS)).sum()
                ),
                "meets_population_threshold": int(rows["meets_population_threshold"].sum()),
            }
            for city, rows in suburbs.groupby("gccsa_code")
        },
        "allocation_review_rows": len(review),
    }
    args.output_dir.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.output_dir) as temporary:
        staging = Path(temporary)
        suburbs.to_csv(staging / "sal_population.csv", index=False)
        review.to_csv(staging / "allocation_review.csv", index=False)
        outputs = ["sal_population.csv", "allocation_review.csv"]
        validation["output_sha256"] = {name: sha256(staging / name) for name in outputs}
        (staging / "validation.json").write_text(json.dumps(validation, indent=2) + "\n", encoding="utf-8")
        for name in [*outputs, "validation.json"]:
            (staging / name).replace(args.output_dir / name)
    print(json.dumps(validation["cities"], indent=2))
    print(f"Results saved to {args.output_dir.resolve()}")


if __name__ == "__main__":
    main()
