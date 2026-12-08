#!/usr/bin/env python3
"""Import a verified population batch and bind it to one crime reporting year."""

from __future__ import annotations

import argparse
import csv
from datetime import date
import json
import os
from pathlib import Path

import psycopg2
from psycopg2.extras import execute_values

from etl_crime_population import sha256


def import_batch(connection, directory: Path, year_ending: int, replace_basis: bool = False) -> int:
    report = json.loads((directory / "validation.json").read_text(encoding="utf-8"))
    csv_path = directory / "sal_population.csv"
    population_date = date.fromisoformat(report["population_date"])
    source_version = report["source_version"]
    source, = [item for item in report["sources"] if item.get("referenceDate") == population_date.isoformat()]
    if sha256(csv_path) != report["output_sha256"]["sal_population.csv"]:
        raise ValueError("Population CSV does not match the validation report")
    if population_date > date(year_ending, 6, 30):
        raise ValueError("Population reference date is after the crime reporting period")
    with csv_path.open(encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    if not rows or any(
        row["population_date"] != population_date.isoformat() or row["source_version"] != source_version
        for row in rows
    ):
        raise ValueError("Population rows do not belong to the validated batch")

    key = (population_date, source_version)
    metadata = (source["geographyVersion"], source["sourcePage"])
    with connection, connection.cursor() as cursor:
        cursor.execute("""
            CREATE TEMP TABLE crime_population_stage (
                sal_code text PRIMARY KEY,
                gccsa_code text NOT NULL,
                estimated_residents numeric,
                allocation_method text,
                population_quality text NOT NULL
            ) ON COMMIT DROP
        """)
        execute_values(
            cursor, "INSERT INTO crime_population_stage VALUES %s",
            [(row["sal_code"], row["gccsa_code"], row["estimated_residents"] or None,
              row["allocation_method"] or None, row["population_quality"]) for row in rows],
        )
        cursor.execute("""
            WITH supported_geography AS (
                SELECT sal_code, gccsa_code FROM public.geo_sal WHERE gccsa_code IN ('1GSYD', '2GMEL')
            )
            SELECT count(*)
            FROM crime_population_stage s
            FULL JOIN supported_geography g USING (sal_code)
            WHERE s.gccsa_code IS DISTINCT FROM g.gccsa_code
        """)
        if cursor.fetchone()[0]:
            raise ValueError("Population batch does not match the supported geo_sal codes and cities")

        cursor.execute("""
            INSERT INTO public.crime_population_batch
                (population_date, source_version, geography_version, source_url)
            VALUES (%s, %s, %s, %s)
            ON CONFLICT (population_date, source_version) DO NOTHING
        """, (*key, *metadata))
        cursor.execute("""
            SELECT geography_version, source_url FROM public.crime_population_batch
            WHERE population_date = %s AND source_version = %s
        """, key)
        if cursor.fetchone() != metadata:
            raise ValueError("An existing batch version has different source metadata")

        cursor.execute("""
            INSERT INTO public.crime_suburb_population
                (sal_code, population_date, source_version,
                 estimated_residents, allocation_method, population_quality)
            SELECT sal_code, %s, %s, estimated_residents, allocation_method, population_quality
            FROM crime_population_stage
            ON CONFLICT (population_date, source_version, sal_code) DO NOTHING
        """, key)
        cursor.execute("""
            WITH stored AS (
                SELECT sal_code, estimated_residents, allocation_method, population_quality
                FROM public.crime_suburb_population
                WHERE population_date = %s AND source_version = %s
            )
            SELECT count(*)
            FROM crime_population_stage s
            FULL JOIN stored p USING (sal_code)
            WHERE (s.sal_code, s.estimated_residents, s.allocation_method, s.population_quality)
               IS DISTINCT FROM
                  (p.sal_code, p.estimated_residents, p.allocation_method, p.population_quality)
        """, key)
        if cursor.fetchone()[0]:
            raise ValueError("An existing batch version has different population rows")

        cursor.execute("""
            INSERT INTO public.crime_population_basis AS basis (year_ending, population_date, source_version)
            VALUES (%s, %s, %s)
            ON CONFLICT (year_ending) DO UPDATE
            SET population_date = EXCLUDED.population_date, source_version = EXCLUDED.source_version
            WHERE (basis.population_date, basis.source_version)
                = (EXCLUDED.population_date, EXCLUDED.source_version) OR %s
        """, (year_ending, *key, replace_basis))
        if cursor.rowcount != 1:
            raise ValueError("This crime year already has a different population basis; use --replace-basis to switch it")
    return len(rows)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument("--year-ending", type=int, required=True)
    parser.add_argument("--replace-basis", action="store_true")
    args = parser.parse_args()
    database_url = os.environ.get("CRIME_POPULATION_DB_URL")
    if not database_url:
        parser.error("Set CRIME_POPULATION_DB_URL to the intended PostgreSQL connection string")

    connection = psycopg2.connect(database_url)
    try:
        count = import_batch(connection, args.input_dir, args.year_ending, args.replace_basis)
    finally:
        connection.close()
    print(f"Validated and bound {count:,} population rows to the year ending June {args.year_ending}.")


if __name__ == "__main__":
    main()
