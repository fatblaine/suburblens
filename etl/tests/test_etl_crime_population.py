"""Regression checks for the population available to each side of a split SA1."""

from datetime import date
from pathlib import Path
import sys
import unittest

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from etl_crime_population import build_allocations, summarize_suburbs


class PopulationAllocationTests(unittest.TestCase):
    def allocate(self, parts, current=400, previous=200):
        mesh = pd.DataFrame(parts, columns=["sal_code", "census_persons", "residential_evidence"])
        mesh["mb_code"] = list(range(len(mesh)))
        mesh["sa1_code"] = "10101010101"
        erp = pd.DataFrame({"erp": [current], "erp_2021": [previous]}, index=["10101010101"])
        return build_allocations(mesh, erp)

    def test_split_uses_census_population_and_keeps_special_area_share_unassigned(self):
        rows, balance = self.allocate([("10001", 150, True), ("19797", 50, False)])
        self.assertEqual(rows["allocated_residents"].tolist(), [300, 0])
        self.assertEqual(balance[0]["unassigned"], 100)
        self.assertTrue(rows["review_required"].all())

    def test_single_suburb_does_not_need_census_weights(self):
        rows, balance = self.allocate([("10001", None, True)])
        self.assertEqual(rows["allocated_residents"].tolist(), [400])
        self.assertEqual(balance[0]["unassigned"], 0)

    def test_missing_weight_is_not_treated_as_zero(self):
        rows, balance = self.allocate([("10001", 150, True), ("10002", None, True)])
        self.assertTrue(rows["allocated_residents"].isna().all())
        self.assertEqual(balance[0]["unassigned"], 400)

    def test_growth_with_a_zero_weight_residential_side_requires_review(self):
        for residential in (False, True):
            with self.subTest(residential=residential):
                rows, _ = self.allocate([("10001", 150, True), ("10002", 0, residential)])
                self.assertEqual(rows["allocated_residents"].tolist(), [400, 0])
                self.assertEqual(rows["review_required"].all(), residential)
                self.assertIn("growth_with_zero_weight", rows.iloc[0]["reasons"])

    def test_threshold_is_based_on_the_unrounded_population(self):
        geography = pd.DataFrame({
            "sal_code": ["10001", "10002"], "sal_name": ["A", "B"], "gccsa_code": ["1GSYD", "1GSYD"]
        })
        allocations = pd.DataFrame({
            "sal_code": ["10001", "10002"], "sa1_code": ["10101010101", "10101010102"],
            "allocated_residents": [1999.9, 2000], "method": ["direct", "direct"],
            "review_required": [False, False],
        })
        result = summarize_suburbs(allocations, geography, date(2025, 6, 30), "test")
        self.assertEqual(result["meets_population_threshold"].tolist(), [False, True])
