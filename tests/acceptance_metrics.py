"""V1.1 offline acceptance. Binary relevance, nearest-rank percentiles."""
from math import ceil, log2
from statistics import mean


def distribution(values):
    items = sorted(values)
    def at(p):
        return round(items[ceil(len(items)*p)-1], 3) if items else None
    return {"n":len(items), "p50":at(.5), "p95":at(.95)}


def ranking(paths, gold, k):
    if len(set(paths)) != len(paths) or k < 1:
        raise ValueError("invalid result list or cutoff")
    ranks = [i for i, item in enumerate(paths[:k], 1) if item in gold]
    ideal = sum(1/log2(i+1) for i in range(1,min(len(gold),k)+1))
    return {
        "recall":len(ranks)/len(gold) if gold else None,
        "mrr":1/ranks[0] if ranks else (0 if gold else None),
        "ndcg":sum(1/log2(i+1) for i in ranks)/ideal if gold else None,
        "unknown":None if gold else not paths,
    }


def regressions(reference, observed):
    if reference.keys() != observed.keys():
        raise ValueError("case mismatch")
    differences = {}
    for case, before in reference.items():
        after = observed[case]
        if before.keys() != after.keys():
            raise ValueError("metric mismatch")
        lower = [key for key, value in before.items()
                 if value is not None and (after[key] is None or after[key] < value)]
        if lower:
            differences[case] = lower
    return differences


def aggregate(rows):
    result = {}
    for key in next(iter(rows.values())):
        values = [row[key] for row in rows.values() if row[key] is not None]
        result[key] = {"n":len(values), "mean":round(mean(values), 4) if values else None}
    return result
