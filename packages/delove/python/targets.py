import os

import numpy as np

TARGETS = ("z", "points", "top2", "win")

RANGES = {
    "long": dict(alive="4-10", value_target="points", threat_credit=0.0, credit_beta=0.5),
    "mid": dict(alive="3-3", value_target="top2", threat_credit=0.3, credit_beta=0.5),
    "close": dict(alive="2-2", value_target="win", threat_credit=0.0, credit_beta=0.5),
}


def placement_points(placement, players):
    centered = (np.asarray(players, dtype=np.float64) + 1) / 2 - placement
    return np.sign(centered) * np.ceil(np.abs(centered))


def _slot_cols(names, suffix):
    return [names.index(f"slot{i}_{suffix}") for i in range(10) if f"slot{i}_{suffix}" in names]


def alive_counts(glob, names, chunk=1 << 20):
    cols = _slot_cols(names, "alive")
    out = np.zeros(len(glob), dtype=np.int8)
    for i in range(0, len(glob), chunk):
        out[i : i + chunk] = np.rint(np.asarray(glob[i : i + chunk][:, cols]).sum(1))
    return out


def _present_counts(glob, names, chunk=1 << 20):
    cols = _slot_cols(names, "present")
    out = np.zeros(len(glob), dtype=np.int8)
    for i in range(0, len(glob), chunk):
        out[i : i + chunk] = np.rint(np.asarray(glob[i : i + chunk][:, cols]).sum(1))
    return out


def _load(d, name):
    path = os.path.join(d.name, name + ".npy")
    return np.asarray(np.load(path, mmap_mode="r")) if os.path.exists(path) else None


def top2_target(d):
    p01 = _load(d, "points01")
    decided = np.isfinite(p01) & (p01 > 0) if p01 is not None else np.ones(len(d.z), dtype=bool)
    placement = _load(d, "placement")
    if placement is not None:
        return ((placement >= 1) & (placement <= 2) & decided).astype(np.float32), ""
    seat = _load(d, "seat")
    if seat is not None:
        place = np.where(d.z >= 1 - 1e-6, 1, d.alive[last_decision(d.game, seat)])
        return ((place <= 2) & decided).astype(np.float32), "estimated top2 (no placement.npy): alive at the seat's last decision"
    points = _load(d, "points")
    if points is None or not np.isfinite(points).any():
        return d.z.astype(np.float32), "no points or placement: z"
    n = _present_counts(d.glob, d.info["globalFeatures"])
    second = placement_points(2, np.maximum(n, 2))
    approx = np.where(np.isfinite(points), (points >= second) & decided, d.z >= 1)
    return approx.astype(np.float32), "approximate top2 (no placement.npy): points >= 2nd place's"


def threat_deflection(d, rows, chunk=4096):
    tf, gf = d.info["territoryFeatures"], d.info["globalFeatures"]
    S = sum(1 for f in tf if f.startswith("owner_slot"))
    owner_cols = [tf.index(f"owner_slot{i}") for i in range(S)]
    arm_col = tf.index("armies_log")
    alive_cols, army_cols, terr_cols = _slot_cols(gf, "alive"), _slot_cols(gf, "army_share"), _slot_cols(gf, "territory_share")
    out = np.zeros(len(rows), dtype=np.float32)
    rows = np.asarray(rows)
    for i in range(0, len(rows), chunk):
        ks = rows[i : i + chunk]
        terr = np.asarray(d.territory[ks], dtype=np.float32)
        g = np.asarray(d.glob[ks], dtype=np.float32)
        own = terr[:, :, owner_cols]
        armies = np.expm1(terr[:, :, arm_col] * 5)
        rival = g[:, alive_cols] > 0.5
        rival[:, 0] = False
        strength = np.where(rival, g[:, army_cols] + g[:, terr_cols], -np.inf)
        r = np.arange(len(ks))
        lead = strength.argmax(1)
        third_mask = rival.copy()
        third_mask[r, lead] = False
        third = third_mask.argmax(1)
        touches = np.einsum("tu,rus->rts", d.adj, own) > 0
        lead_armies = own[r, :, lead] * armies
        on_me = (lead_armies * touches[:, :, 0]).sum(1)
        on_third = (lead_armies * touches[r, :, third]).sum(1)
        tot = on_me + on_third
        out[i : i + chunk] = np.where(tot > 0, on_third / np.maximum(tot, 1e-9), 0.5)
    return out


def next_decision(game, seat):
    n = len(game)
    order = np.lexsort((np.arange(n), seat, game))
    nxt = np.full(n, -1, dtype=np.int64)
    a, b = order[:-1], order[1:]
    same = (game[a] == game[b]) & (seat[a] == seat[b])
    nxt[a[same]] = b[same]
    return nxt


def last_decision(game, seat):
    n = len(game)
    order = np.lexsort((np.arange(n), seat, game))
    g, s = game[order], seat[order]
    end = np.ones(n, dtype=bool)
    end[:-1] = (g[:-1] != g[1:]) | (s[:-1] != s[1:])
    group = np.cumsum(np.concatenate([[0], end[:-1]]))
    out = np.empty(n, dtype=np.int64)
    out[order] = order[np.nonzero(end)[0]][group]
    return out


def mid_credit(d, top2):
    seat = _load(d, "seat")
    credit = top2.copy()
    if seat is None:
        return credit
    nxt = next_decision(d.game, seat)
    rows = np.nonzero(d.alive == 3)[0]
    j = nxt[rows]
    has = j >= 0
    measure = np.unique(j[has & (d.alive[np.maximum(j, 0)] == 3)])
    defl = np.zeros(len(d.z), dtype=np.float32)
    if len(measure):
        defl[measure] = threat_deflection(d, measure)
    jj = np.maximum(j, 0)
    credit[rows] = np.where(~has, top2[rows], np.where(d.alive[jj] < 3, 1.0, defl[jj]))
    return credit


def range_target(d, target, threat=0.0):
    z = np.asarray(d.z, dtype=np.float32)
    if target == "z":
        return z, "z", ""
    if target == "win":
        return (z >= 1 - 1e-6).astype(np.float32), "win", ""
    if target == "points":
        p01 = _load(d, "points01")
        if p01 is None or not np.isfinite(p01).any():
            return z, "z", "no points01.npy: z"
        return np.where(np.isfinite(p01), p01, z).astype(np.float32), "points", ""
    if target == "top2":
        top2, note = top2_target(d)
        if threat > 0:
            top2 = ((1 - threat) * top2 + threat * mid_credit(d, top2)).astype(np.float32)
            note = (note + "; " if note else "") + f"threat credit {threat}"
        return top2, "top2", note
    raise SystemExit(f"unknown value target {target!r} ({', '.join(TARGETS)})")
