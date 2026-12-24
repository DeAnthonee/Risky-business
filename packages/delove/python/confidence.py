from __future__ import annotations

import numpy as np


def decision_gaps(q: np.ndarray, offset: np.ndarray, chunk: int = 1 << 20) -> np.ndarray:
    n = len(offset) - 1
    out = np.full(n, np.nan, dtype=np.float32)
    for d0 in range(0, n, chunk):
        d1 = min(n, d0 + chunk)
        r0, r1 = int(offset[d0]), int(offset[d1])
        if r1 == r0:
            continue
        v = np.asarray(q[r0:r1], dtype=np.float64)
        counts = np.diff(np.asarray(offset[d0 : d1 + 1], dtype=np.int64))
        seg = np.repeat(np.arange(d1 - d0), counts)
        finite = np.isfinite(v)
        nfin = np.bincount(seg[finite], minlength=d1 - d0)
        w = np.where(finite, v, -np.inf)
        best = np.full(d1 - d0, -np.inf)
        np.maximum.at(best, seg, w)
        is_best = finite & (w == best[seg])
        first = np.zeros_like(is_best)
        idx = np.flatnonzero(is_best)
        if len(idx):
            _, keep = np.unique(seg[idx], return_index=True)
            first[idx[keep]] = True
        w2 = np.where(first, -np.inf, w)
        second = np.full(d1 - d0, -np.inf)
        np.maximum.at(second, seg, w2)
        with np.errstate(invalid="ignore"):
            gap = np.where(nfin >= 2, best - second, np.nan)
        out[d0:d1] = gap.astype(np.float32)
    return out


def confidence_weights(gaps: np.ndarray, tau: float, floor: float = 0.0) -> np.ndarray:
    if tau <= 0:
        raise ValueError("--confidence: TAU must be > 0")
    if not 0 <= floor <= 1:
        raise ValueError("--confidence: FLOOR must be in [0, 1]")
    w = np.clip(np.nan_to_num(gaps, nan=np.inf) / tau, floor, 1.0)
    return w.astype(np.float32)
