import json
import os
import tempfile
from types import SimpleNamespace

import numpy as np

from targets import RANGES, alive_counts, last_decision, next_decision, placement_points, range_target, threat_deflection

S = 10
TF = [f"owner_slot{i}" for i in range(S)] + ["owner_neutral", "owner_none", "armies_log"]
GF = [f"slot{i}_{k}" for i in range(S) for k in ("present", "alive", "territory_share", "army_share")]


def position(owners, armies, alive, strength):
    terr = np.zeros((4, len(TF)), dtype=np.float32)
    for t, (o, a) in enumerate(zip(owners, armies)):
        terr[t, o] = 1
        terr[t, TF.index("armies_log")] = np.log1p(a) / 5
    glob = np.zeros(len(GF), dtype=np.float32)
    for s in range(len(strength)):
        glob[GF.index(f"slot{s}_present")] = 1
        glob[GF.index(f"slot{s}_alive")] = 1 if s in alive else 0
        glob[GF.index(f"slot{s}_army_share")] = strength[s]
    return terr, glob


def dataset(rows, arrays):
    folder = tempfile.mkdtemp()
    for k, v in arrays.items():
        np.save(os.path.join(folder, k + ".npy"), np.asarray(v))
    info = dict(territoryFeatures=TF, globalFeatures=GF, territoryIds=["a", "b", "c", "d"], adjacency=[[1], [0, 2], [1, 3], [2]])
    with open(os.path.join(folder, "features.json"), "w") as f:
        json.dump(info, f)
    adj = np.zeros((4, 4), dtype=np.float32)
    for i, ns in enumerate(info["adjacency"]):
        adj[i, ns] = 1
    territory = np.stack([r[0] for r in rows])
    glob = np.stack([r[1] for r in rows])
    return SimpleNamespace(name=folder, info=info, territory=territory, glob=glob, adj=adj, game=np.asarray(arrays["game"]),
                           z=np.asarray(arrays["z"], dtype=np.float32), alive=alive_counts(glob, GF))


def test_placement_points():
    assert placement_points(np.arange(1, 7), 6).tolist() == [3, 2, 1, -1, -2, -3]
    assert placement_points(np.arange(1, 4), 3).tolist() == [1, 0, -1]
    assert placement_points(np.arange(1, 3), 2).tolist() == [1, -1]


def test_next_decision():
    game = np.array([0, 1, 0, 0, 1, 0])
    seat = np.array([0, 0, 1, 0, 0, 0])
    assert next_decision(game, seat).tolist() == [3, 4, -1, 5, -1, -1]
    assert last_decision(game, seat).tolist() == [5, 4, 2, 5, 4, 5]


def test_threat_deflection():
    rows = [position([0, 1, 2, 1], [3, 10, 4, 5], alive={0, 1, 2}, strength=[0.2, 0.6, 0.2]),
            position([0, 1, 2, 1], [3, 10, 4, 5], alive={0, 1, 2}, strength=[0.2, 0.3, 0.5]),
            position([0, 10, 1, 1], [3, 3, 4, 5], alive={0, 1, 2}, strength=[0.2, 0.6, 0.2])]
    d = dataset(rows, dict(game=[0, 0, 0], seat=[0, 0, 0], z=[0, 0, 0]))
    got = threat_deflection(d, np.arange(3)).tolist()
    assert np.allclose(got, [0.6, 1.0, 0.5]), got


def test_targets_differ():
    pos = position([0, 1, 2, 1], [3, 10, 4, 5], alive={0, 1, 2}, strength=[0.2, 0.6, 0.2, 0, 0, 0])
    duel = position([0, 1, 1, 1], [3, 10, 4, 5], alive={0, 1}, strength=[0.2, 0.6, 0, 0, 0, 0])
    rows = [duel, pos, pos, pos]
    lo, hi = -3, 3 + 5
    points = np.array([2, 2, 3, 8], dtype=np.float32)
    placement = np.array([2, 3, 1, 1], dtype=np.int32)
    arrays = dict(game=[0, 1, 2, 3], seat=[0, 0, 0, 0], z=[0, 0, 1, 1], points=points, points01=(points - lo) / (hi - lo),
                  placement=placement)
    d = dataset(rows, arrays)
    long, name, _ = range_target(d, "points")
    assert name == "points" and np.allclose(long, (points - lo) / (hi - lo))
    mid, name, note = range_target(d, "top2")
    assert name == "top2" and note == "" and mid.tolist() == [1, 0, 1, 1]
    close, name, _ = range_target(d, "win")
    assert close.tolist() == [0, 0, 1, 1]
    os.remove(os.path.join(d.name, "placement.npy"))
    approx, _, note = range_target(d, "top2")
    assert approx.tolist() == [1, 0, 1, 1] and "estimated" in note
    os.remove(os.path.join(d.name, "seat.npy"))
    approx, _, note = range_target(d, "top2")
    assert approx.tolist() == [1, 1, 1, 1] and "approximate" in note


def test_turn_limit_and_mid_credit():
    a = position([0, 1, 2, 1], [3, 10, 4, 5], alive={0, 1, 2}, strength=[0.2, 0.6, 0.2])
    b = position([0, 1, 2, 2], [3, 10, 4, 5], alive={0, 1, 2}, strength=[0.2, 0.6, 0.2])
    two = position([0, 1, 1, 1], [3, 10, 4, 5], alive={0, 1}, strength=[0.2, 0.8, 0])
    rows = [a, b, two, a]
    arrays = dict(game=[0, 0, 0, 1], seat=[0, 0, 0, 0], z=[0, 0, 0, 0.5], points=[0, 0, 0, -1], points01=[0.4, 0.4, 0.4, 0],
                  placement=[2, 2, 2, 1])
    d = dataset(rows, arrays)
    top2, _, _ = range_target(d, "top2")
    assert top2.tolist() == [1, 1, 1, 0]
    mixed, _, note = range_target(d, "top2", threat=0.5)
    assert np.allclose(mixed, [0.75, 1.0, 1.0, 0.0]), mixed
    assert "threat credit" in note


def test_presets():
    assert RANGES["long"]["alive"] == "4-10" and RANGES["mid"]["alive"] == "3-3" and RANGES["close"]["alive"] == "2-2"
    assert {r["value_target"] for r in RANGES.values()} == {"points", "top2", "win"}


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
