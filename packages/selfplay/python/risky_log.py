import glob
import gzip
import json
import os
import sys

SUPPORTED_VERSIONS = (1, 2)


def load_meta(log_dir):
    with open(os.path.join(log_dir, "meta.json")) as f:
        meta = json.load(f)
    if meta["v"] not in SUPPORTED_VERSIONS:
        raise ValueError(f"unsupported log version {meta['v']}")
    return meta


def _open(path):
    return gzip.open(path, "rt") if path.endswith(".gz") else open(path)


def iter_decisions(log_dir):
    for path in sorted(glob.glob(os.path.join(log_dir, "decisions-*.jsonl*"))):
        with _open(path) as f:
            for line in f:
                rec = json.loads(line)
                if rec["v"] not in SUPPORTED_VERSIONS:
                    raise ValueError(f"{path}: unsupported record version {rec['v']}")
                yield rec


def iter_games(log_dir):
    for path in sorted(glob.glob(os.path.join(log_dir, "games-*.jsonl"))):
        with open(path) as f:
            for line in f:
                yield json.loads(line)


def main(log_dir):
    meta = load_meta(log_dir)
    n = off = 0
    kinds = {}
    for rec in iter_decisions(log_dir):
        n += 1
        if rec["choice"] < 0:
            off += 1
        else:
            kind = rec["cands"][rec["choice"]][0]
            kinds[kind] = kinds.get(kind, 0) + 1
        t = len(meta["maps"][rec["map"]]["territoryIds"])
        assert len(rec["state"]["owner"]) == t and len(rec["state"]["armies"]) == t
        assert len(rec["traits"]) == len(meta["traitKeys"])
    games = list(iter_games(log_dir))
    print(json.dumps({"games": len(games), "decisions": n, "offList": off, "chosenKinds": kinds}, indent=2))


if __name__ == "__main__":
    main(sys.argv[1])
