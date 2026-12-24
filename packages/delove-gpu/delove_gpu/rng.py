import torch

M32 = 0xFFFFFFFF
STEP = 0x6D2B79F5


def _imul(a: torch.Tensor, b: torch.Tensor) -> torch.Tensor:
    a_lo = a & 0xFFFF
    a_hi = a >> 16
    return (a_lo * b + (((a_hi * b) & 0xFFFF) << 16)) & M32


def hash32(t: torch.Tensor) -> torch.Tensor:
    t = t & M32
    t = _imul(t ^ (t >> 15), t | 1)
    t = t ^ ((t + _imul(t ^ (t >> 7), t | 61)) & M32)
    return (t ^ (t >> 14)) & M32


def nth(state: torch.Tensor, k) -> torch.Tensor:
    return hash32((state + STEP * k) & M32)


def advance(state: torch.Tensor, k) -> torch.Tensor:
    return (state + STEP * k) & M32


def to_int(u: torch.Tensor, n) -> torch.Tensor:
    return (u * n) >> 32
