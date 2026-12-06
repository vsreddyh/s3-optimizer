"""s3-optimizer core — 4 inputs, numbered tiers, our own logic.

0 is fastest, bigger is slower. No AWS/Azure smart tiering.
Mirrors packages/s3-optimizer/src/index.js; error strings are identical
so test vectors are shared literally with the JS suite.
"""

import math
import re

_TIER_RE = re.compile(r"^(0|[1-9]\d*)$")

# Python has no `undefined`: explicit None must behave like JS explicit
# null (throw), while an omitted argument behaves like JS undefined
# (default). _MISSING marks "not given".
_MISSING = object()


def _is_int(value):
    # bool is an int subclass in Python; JS Number.isInteger(true) is
    # false, so bools are rejected to match.
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, float) and math.isfinite(value) and value.is_integer()


def _is_num(value):
    if isinstance(value, bool):
        return False
    return isinstance(value, (int, float)) and math.isfinite(value)


# Input 1: env vars — no defaults. Must have buckets, keys, regions.
def validate_env(env=None):
    env = env or {}
    missing = []
    if not env.get("bucket"):
        missing.append("bucket")
    if not env.get("accessKeyId"):
        missing.append("accessKeyId")
    if not env.get("secretAccessKey"):
        missing.append("secretAccessKey")
    if not env.get("region"):
        missing.append("region")
    return missing


# Input 2: tiers — default 2, preset 3, more = custom.
def resolve_tiers(tiers=_MISSING):
    if tiers is _MISSING:
        return [{"id": 0}, {"id": 1}]  # default 2
    if isinstance(tiers, bool) or not _is_int(tiers):
        if isinstance(tiers, list):
            if len(tiers) < 1:
                raise ValueError("tiers array must not be empty")
            for i, entry in enumerate(tiers):
                if not isinstance(entry, dict) or entry.get("id") != i:
                    raise ValueError(f"bad tier entry at index {i}")
            return tiers
        raise ValueError(f"bad tiers {tiers}")
    if tiers < 1:
        raise ValueError(f"bad tier count {tiers}")
    return [{"id": i} for i in range(tiers)]


def _valid_config(config):
    if not isinstance(config, dict):
        raise ValueError("bad config")
    return config


def pick_tier(file, config=None):
    if config is None:
        config = {}
    _valid_config(config)
    if not isinstance(file, dict):
        raise ValueError("bad file entry")
    valid_key(file.get("key"))
    tiering_function = config.get("tieringFunction")
    if tiering_function is not None and not callable(tiering_function):
        raise ValueError("bad tieringFunction")
    if callable(tiering_function):
        return _clamp_tier(tiering_function(file, config), config)
    return _clamp_tier(_default_check(file, config), config)


def _num_var(key, name, value):
    if value is None:
        return 0  # missing reads as 0 (documented default)
    if not _is_num(value):
        raise ValueError(f"bad {name} for {key}")
    return value


def _num_thr(kind, value):
    if value is _MISSING:
        return 30  # missing threshold defaults to 30
    # explicit None throws (JS null throws; only *missing* defaults)
    if not _is_num(value):
        raise ValueError(f"bad threshold for {kind}")
    return value


def _age_check(file, threshold):
    return 1 if _num_var(file.get("key"), "age", file.get("age")) > _num_thr("age", threshold) else 0


def _last_read_check(file, threshold):
    return 1 if _num_var(file.get("key"), "lastRead", file.get("lastRead")) > _num_thr("lastRead", threshold) else 0


def _last_edited_check(file, threshold):
    return 1 if _num_var(file.get("key"), "lastEdited", file.get("lastEdited")) > _num_thr("lastEdited", threshold) else 0


default_functions = {
    "age": _age_check,
    "lastRead": _last_read_check,
    "lastEdited": _last_edited_check,
}


def _default_check(file, config):
    # NOTE: default functions are binary — they only ever return tier 0 or 1.
    kind = config.get("defaultFunction", "age")
    if kind is None:
        kind = "age"
    fn = default_functions.get(kind)
    if fn is None:
        raise ValueError(f"unknown defaultFunction {kind}")
    thresholds = config.get("thresholds")
    if thresholds is not None:
        if not isinstance(thresholds, dict):
            raise ValueError("bad thresholds")
    threshold = _num_thr(kind, (thresholds or {}).get(kind, _MISSING))
    max_tier = tier_count(config) - 1
    wanted = fn(file, threshold)
    return 0 if wanted == 0 else min(1, max_tier)


def tier_count(config):
    if "tiers" not in config:
        return 2
    t = config.get("tiers")
    if isinstance(t, list):
        if len(t) < 1:
            raise ValueError("tiers array must not be empty")
        for i, entry in enumerate(t):
            if not isinstance(entry, dict) or entry.get("id") != i:
                raise ValueError(f"bad tier entry at index {i}")
        return len(t)
    if not _is_int(t) or t < 1:
        raise ValueError(f"bad tier count {t}")
    return t


def valid_tier(key, value):
    if not _is_int(value) or value < 0:
        raise ValueError(f"bad tier for {key}")
    return value


def valid_bytes(key, value):
    if not _is_int(value) or value < 0:
        raise ValueError(f"bad bytes for {key}")
    return value


def valid_key(value):
    if not isinstance(value, str) or len(value) == 0:
        raise ValueError("bad key")
    return value


def _clamp_tier(tier, config):
    # Garbage from a custom function throws — silently landing in tier 0
    # (most expensive) would be the opposite of intended savings.
    if not _is_int(tier):
        raise ValueError("bad tier from tieringFunction")
    if tier < 0:
        raise ValueError("negative tier from tieringFunction")
    return min(int(tier), tier_count(config) - 1)


# plan(): pure — list of { key, bytes, from, to }.
# NOTE: missing currentTier means tier 0 (new/untiered file) — but pooled
# files are NOT new/untiered residents: anything with staged:true belongs to
# triage_staged() and is rejected here.
# minBytes pins cold-bound moves for files under the floor; warming moves
# are never pinned (warming serves reads, it never pays back on storage).
def plan(files, config=None):
    if config is None:
        config = {}
    _valid_config(config)
    min_bytes = config.get("minBytes", 0)
    if min_bytes is None:
        min_bytes = 0
    if not _is_int(min_bytes) or min_bytes < 0:
        raise ValueError("bad minBytes")
    if not isinstance(files, list):
        raise ValueError("bad files")
    seen = set()
    out = []
    for f in files:
        if not isinstance(f, dict):
            raise ValueError("bad file entry")
        valid_key(f.get("key"))
        if f.get("staged"):
            raise ValueError(f"staged file {f.get('key')}: use triageStaged")
        if f.get("key") in seen:
            raise ValueError(f"duplicate file {f.get('key')}")
        seen.add(f.get("key"))
        frm = valid_tier(f.get("key"), f.get("currentTier", 0) if f.get("currentTier") is not None else 0)
        size = valid_bytes(f.get("key"), f.get("bytes"))
        to = pick_tier(f, config)
        if to > frm and size < min_bytes:
            to = frm
        out.append({"key": f.get("key"), "bytes": size, "from": frm, "to": to})
    return [p for p in out if p["from"] != p["to"]]


# analyze(): pure bucket stats — no network.
def analyze(files):
    if not isinstance(files, list):
        raise ValueError("bad files")
    total = {"count": 0, "bytes": 0, "byTier": {}}
    seen = set()
    for f in files:
        if not isinstance(f, dict):
            raise ValueError("bad file entry")
        valid_key(f.get("key"))
        if f.get("staged"):
            raise ValueError(f"staged file {f.get('key')}: bucket stats exclude the pool")
        if f.get("key") in seen:
            raise ValueError(f"duplicate file {f.get('key')}")
        seen.add(f.get("key"))
        size = valid_bytes(f.get("key"), f.get("bytes"))
        total["count"] += 1
        total["bytes"] += size
        t = valid_tier(f.get("key"), f.get("currentTier", 0) if f.get("currentTier") is not None else 0)
        total["byTier"][t] = total["byTier"].get(t, 0) + size
    return total


# report(): before/after bytes + projected monthly cost, NET of one
# transition request fee per move (not full cost truth: retrieval fees,
# minimum durations, and minimum-billable-size uplift are not modeled).
def report(before, moves, prices=_MISSING, request_cost_per_move=0.000005):
    if prices is _MISSING:
        prices = {0: 0.023, 1: 0.004}
    if not _is_num(request_cost_per_move) or request_cost_per_move < 0:
        raise ValueError("bad requestCostPerMove")
    if not isinstance(before, dict) or not isinstance(before.get("byTier"), dict):
        raise ValueError("bad before.byTier")
    if before.get("count") is not None and (not _is_int(before.get("count")) or before.get("count") < 0):
        raise ValueError("bad before.count")
    if not isinstance(moves, list):
        raise ValueError("bad moves")
    if not isinstance(prices, dict):
        raise ValueError("bad prices")
    norm_prices = {}
    for t, p in prices.items():
        if isinstance(t, bool) or not _TIER_RE.match(str(t)):
            raise ValueError(f"bad price tier {t}")
        if not _is_num(p) or p < 0:
            raise ValueError(f"bad price for tier {t}")
        norm_prices[int(t)] = p
    norm_by_tier = {}
    for t, b in before["byTier"].items():
        if isinstance(t, bool) or not _TIER_RE.match(str(t)):
            raise ValueError(f"bad tier {t}")
        valid_bytes(f"before tier {t}", b)
        norm_by_tier[int(t)] = norm_by_tier.get(int(t), 0) + b
    tier_sum = sum(norm_by_tier.values())
    if before.get("bytes") is None:
        raise ValueError("missing before.bytes")
    if before.get("bytes") != tier_sum:
        raise ValueError("before.bytes disagrees with byTier")

    def gb(b):
        return b / 1000**3  # decimal GB to match $/GB billing

    def price_of(t):
        if t not in norm_prices:
            raise ValueError(f"no price for tier {t}")
        return norm_prices[t]

    def cost_of(by_tier):
        return sum(gb(b) * price_of(t) for t, b in by_tier.items())

    after = dict(norm_by_tier)
    seen = set()
    for m in moves:
        if not isinstance(m, dict):
            raise ValueError("bad move entry")
        valid_key(m.get("key"))
        if m.get("key") in seen:
            raise ValueError(f"duplicate move for {m.get('key')}")
        seen.add(m.get("key"))
        if m.get("bytes") is None:
            raise ValueError(f"missing bytes for {m.get('key')}")
        size = valid_bytes(m.get("key"), m.get("bytes"))
        valid_tier(f"{m.get('key')} from-tier", m.get("from"))
        valid_tier(f"{m.get('key')} to-tier", m.get("to"))
        if m.get("from") not in after:
            raise ValueError(f"unknown from-tier {m.get('from')}")
        if m.get("to") not in norm_prices and m.get("to") not in after:
            raise ValueError(f"unknown to-tier {m.get('to')}")
        if after.get(m.get("from"), 0) < size:
            raise ValueError(f"over-move from tier {m.get('from')}")
        after[m.get("from")] -= size
        after[m.get("to")] = after.get(m.get("to"), 0) + size
    before_cost = cost_of(norm_by_tier)
    after_cost = cost_of(after)
    request_cost = len(moves) * request_cost_per_move
    return {
        "before": dict(norm_by_tier),
        "after": after,
        "beforeCost": before_cost,
        "afterCost": after_cost,
        "requestCost": request_cost,
        "savings": before_cost - after_cost - request_cost,
    }
