from __future__ import annotations

import torch

from delove_model import segment_log_softmax


def soft_targets(prior_logits: torch.Tensor, q: torch.Tensor, seg: torch.Tensor, n: int, c: float, scale: float | None = None):
    prior_logits = prior_logits.float()
    q = q.float()
    ev = torch.isfinite(q)
    cnt = torch.zeros(n, device=q.device).index_add_(0, seg, ev.float())
    soft = cnt >= 2
    inf = torch.full((n,), float("inf"), device=q.device)
    qmin = inf.scatter_reduce(0, seg, torch.where(ev, q, float("inf")), reduce="amin", include_self=True)
    qmax = (-inf).scatter_reduce(0, seg, torch.where(ev, q, float("-inf")), reduce="amax", include_self=True)
    if scale is not None:
        qn = ((q - qmin[seg]) / scale).clamp(0.0, 1.0)
    else:
        span = (qmax - qmin)[seg]
        qn = torch.where(ev & (span > 0), (q - qmin[seg]) / torch.where(span > 0, span, 1.0), torch.full_like(q, 0.5))
    qn = torch.where(ev, qn, torch.zeros_like(q))
    pi = segment_log_softmax(prior_logits, seg, n).exp()
    num = torch.zeros(n, device=q.device).index_add_(0, seg, torch.where(ev, pi * qn, torch.zeros_like(q)))
    den = torch.zeros(n, device=q.device).index_add_(0, seg, torch.where(ev, pi, torch.zeros_like(q)))
    v = num / den.clamp(min=1e-12)
    q_done = torch.where(ev, qn, v[seg])
    target = segment_log_softmax(prior_logits + c * q_done, seg, n).exp()
    return target, soft


def policy_losses(logp: torch.Tensor, hard: torch.Tensor, seg: torch.Tensor, n: int, target: torch.Tensor | None = None,
                  soft: torch.Tensor | None = None) -> torch.Tensor:
    loss = -logp[hard]
    if target is None:
        return loss
    ce = torch.zeros(n, device=logp.device, dtype=logp.dtype).index_add_(0, seg, -(target * logp))
    return torch.where(soft, ce, loss)
