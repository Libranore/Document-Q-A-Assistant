import unittest
from acceptance_metrics import ranking, distribution, regressions


class AcceptanceMetricsTest(unittest.TestCase):
    def test_cutoff_order_and_missing(self):
        row = ranking(["x","a","b"], {"a","b"}, 2)
        self.assertEqual(row["recall"], .5)
        self.assertEqual(row["mrr"], .5)
        self.assertAlmostEqual(row["ndcg"], .38685, places=4)
        self.assertEqual(ranking([], {"a"}, 3)["ndcg"], 0)
        self.assertEqual(ranking([], set(), 3)["unknown"], True)
        self.assertIsNone(ranking(["x"], set(), 3)["recall"])
        with self.assertRaises(ValueError):
            ranking(["a","a"], {"a"}, 3)

    def test_tail_and_per_case_regressions(self):
        self.assertIsNone(distribution([])["p95"])
        self.assertEqual(distribution([4, 2, 1, 3]), {"n":4,"p50":2,"p95":4})
        old = {"a":{"mrr":1}, "b":{"mrr":0}}
        new = {"a":{"mrr":0}, "b":{"mrr":1}}
        self.assertEqual(regressions(old,new), {"a":["mrr"]})
        with self.assertRaises(ValueError):
            regressions(old, {"a":{"mrr":1}})
