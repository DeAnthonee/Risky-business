import math

import torch

from soft import policy_losses, soft_targets

NAN = float("nan")


def close(a, b, tol=1e-6):
    return all(abs(x - y) <= tol for x, y in zip(torch.as_tensor(a).flatten().tolist(), torch.as_tensor(b).flatten().tolist()))


def test_uniform_prior_two_compared():
    prior = torch.zeros(4)
    q = torch.tensor([0.2, NAN, 0.6, NAN])
    seg = torch.zeros(4, dtype=torch.long)
    t, soft = soft_targets(prior, q, seg, 1, 2.0)
    assert soft.tolist() == [True]
    logits = torch.tensor([0.0, 1.0, 2.0, 1.0])
    assert close(t, torch.softmax(logits, 0))
    assert close(t.sum(), 1.0)


def test_uncompared_keep_prior_order():
    prior = torch.tensor([0.0, 3.0, 1.0, -1.0, 0.5])
    q = torch.tensor([0.1, NAN, 0.4, NAN, NAN])
    seg = torch.zeros(5, dtype=torch.long)
    t, _ = soft_targets(prior, q, seg, 1, 5.0)
    assert math.isclose(t[1].item() / t[3].item(), math.exp(4.0), rel_tol=1e-5)
    assert math.isclose(t[4].item() / t[3].item(), math.exp(1.5), rel_tol=1e-5)
    assert math.isclose(t[2].item() / t[0].item(), math.exp(1.0 + 5.0), rel_tol=1e-5)


def test_hard_where_fewer_than_two_or_equal_scores():
    prior = torch.tensor([0.0, 0.0, 1.0, 0.0, 2.0])
    q = torch.tensor([0.3, NAN, 0.5, 0.5, NAN])
    seg = torch.tensor([0, 0, 1, 1, 1])
    t, soft = soft_targets(prior, q, seg, 2, 3.0)
    assert soft.tolist() == [False, True]
    assert close(t[2:], torch.softmax(prior[2:], 0))


def test_scale_free_and_c_zero_is_prior():
    prior = torch.tensor([0.5, -0.5, 0.0])
    seg = torch.zeros(3, dtype=torch.long)
    a, _ = soft_targets(prior, torch.tensor([0.1, 0.2, NAN]), seg, 1, 4.0)
    b, _ = soft_targets(prior, torch.tensor([10.0, 20.0, NAN]), seg, 1, 4.0)
    assert close(a, b)
    z, _ = soft_targets(prior, torch.tensor([0.1, 0.2, NAN]), seg, 1, 0.0)
    assert close(z, torch.softmax(prior, 0))


def test_absolute_scale_keeps_small_gaps_soft():
    prior = torch.zeros(3)
    q = torch.tensor([0.500, 0.502, NAN])
    seg = torch.zeros(3, dtype=torch.long)
    mm, _ = soft_targets(prior, q, seg, 1, 5.0)
    ab, soft = soft_targets(prior, q, seg, 1, 5.0, scale=0.05)
    assert soft.tolist() == [True]
    assert math.isclose(mm[1].item() / mm[0].item(), math.exp(5.0), rel_tol=1e-4)
    assert math.isclose(ab[1].item() / ab[0].item(), math.exp(5.0 * 0.002 / 0.05), rel_tol=1e-3)
    big, _ = soft_targets(prior, torch.tensor([0.1, 0.4, NAN]), seg, 1, 5.0, scale=0.05)
    assert math.isclose(big[1].item() / big[0].item(), math.exp(5.0), rel_tol=1e-4)
    eq, _ = soft_targets(prior, torch.tensor([0.3, 0.3, NAN]), seg, 1, 5.0, scale=0.05)
    assert close(eq[0], eq[1])


def test_policy_losses():
    logp = torch.log(torch.tensor([0.5, 0.25, 0.25, 0.9, 0.1]))
    seg = torch.tensor([0, 0, 0, 1, 1])
    hard = torch.tensor([1, 3])
    plain = policy_losses(logp, hard, seg, 2)
    assert close(plain, [-math.log(0.25), -math.log(0.9)])
    target = torch.tensor([0.0, 1.0, 0.0, 0.5, 0.5])
    soft = torch.tensor([True, False])
    mixed = policy_losses(logp, hard, seg, 2, target, soft)
    assert close(mixed, [-math.log(0.25), -math.log(0.9)])
    soft2 = torch.tensor([True, True])
    ce = policy_losses(logp, hard, seg, 2, target, soft2)
    assert close(ce[1], -(0.5 * math.log(0.9) + 0.5 * math.log(0.1)))


def test_gradient_moves_toward_better_option():
    torch.manual_seed(0)
    logits = torch.zeros(3, requires_grad=True)
    seg = torch.zeros(3, dtype=torch.long)
    t, soft = soft_targets(torch.zeros(3), torch.tensor([0.2, 0.9, NAN]), seg, 1, 3.0)
    from delove_model import segment_log_softmax

    loss = policy_losses(segment_log_softmax(logits, seg, 1), torch.tensor([0]), seg, 1, t, soft).sum()
    loss.backward()
    assert logits.grad[1] < 0 < logits.grad[0]


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
