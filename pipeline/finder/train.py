"""Train the U-Net.  train.py NAME STEPS [INIT]   (OMP threads from the environment)"""
import json, os, sys, time, queue, threading
import numpy as np, torch, torch.nn.functional as Fn
import pandas as pd
from model import UNet, to_input
from features import photo_feats
F = os.environ.get("FINDER_DATA", "/workspace/golfmap/data/finder") + "/"
N, B, PER = 256, 8, 12
WC = torch.tensor([3., 1., 1.5, 1., .7]).view(1, 5, 1, 1)


def course_patches(cid, rng):
    d = np.load(next(p for p in (f'{F}feat/{cid}.npz', f'{F}featp/{cid}.npz') if os.path.exists(p))); X, Y, M, dr = d['X'], d['Y'], d['M'], d['drawn']
    ph = np.load(f'{F}pho/{cid}.npz')['P']; pf = [photo_feats(a, X[-1] > 128) for a in ph]; X = np.concatenate(pf + [X])
    C, H, W = X.shape; p = N // 2
    X = np.pad(X, ((0, 0), (p, p), (p, p)), constant_values=128); Y = np.pad(Y, ((0, 0), (p, p), (p, p))); M = np.pad(M, p)
    obj = [np.argwhere(Y[c, p:-p:4, p:-p:4] > 128) * 4 for c in range(5)]; any_ = np.argwhere(M[p:-p:8, p:-p:8] > 0) * 8
    for _ in range(PER):
        u = rng.random(); src = obj[0] if u < .5 else obj[rng.integers(1, 5)] if u < .65 else any_
        if not len(src): src = any_
        r, c = src[rng.integers(len(src))] + rng.integers(-70, 71, 2)
        r, c = int(np.clip(r, 0, H)), int(np.clip(c, 0, W))
        s = np.s_[..., r:r + N, c:c + N]
        x, y, m = X[s], Y[s], M[s]
        j = rng.integers(len(pf)); x = np.concatenate([x[4 * j:4 * j + 4], x[4 * len(pf):]])       # one photo year at random
        k = rng.integers(4); x, y, m = (np.rot90(q, k, (-2, -1)) for q in (x, y, m))
        if rng.random() < .5: x, y, m = x[..., ::-1], y[..., ::-1], m[..., ::-1]
        yield x.copy(), y.copy(), m.copy(), dr


def feeder(q, ids, seed):
    rng = np.random.default_rng(seed); buf = []
    while True:
        have = [i for i in ids if (os.path.exists(f'{F}feat/{i}.npz') or os.path.exists(f'{F}featp/{i}.npz')) and os.path.exists(f'{F}pho/{i}.npz')]
        if seed is not None: print('training on', len(have), 'courses', flush=True)
        for i in rng.permutation(have):
            buf += course_patches(i, rng)
            while len(buf) > 250:
                j = rng.integers(len(buf)); buf[j], buf[-1] = buf[-1], buf[j]; q.put(buf.pop())


def augment(x):
    # photo: brightness, contrast, blur of colour; then the laser part
    b = len(x); p = x[:, :4]; l = x[:, 4:]
    p = p * torch.empty(b, 4, 1, 1).uniform_(.75, 1.3) + torch.empty(b, 4, 1, 1).uniform_(-.35, .35) + torch.empty(b, 1, 1, 1).uniform_(-.4, .4)
    sh = torch.rand(b) < .3
    if sh.any(): p[sh] = torch.roll(p[sh], tuple(np.random.randint(-3, 4, 2).tolist()), (2, 3))       # photos may sit a few metres off
    p = p + torch.randn_like(p) * .08; l = augment_laser(l); u = torch.rand(b)
    p[u < .12] = 0; l[u > .82, :-1] = 0; l[u > .91] = 0
    return torch.cat([p, l], 1)


def augment_laser(x):
    b = len(x); r = lambda lo, hi: torch.empty(b, 1, 1, 1).uniform_(lo, hi)
    x[:, 4:7] = x[:, 4:7] * r(.7, 1.35) + torch.cat([r(-.5, .5), r(-.2, .2), torch.zeros(b, 1, 1, 1)], 1)
    x[:, 0:4] *= r(.8, 1.25)
    drop = torch.rand(b) < .04; x[drop, 4:8] = 0
    x[:, 7:9] += r(-.4, .4); x[:, 10:11] += r(-.6, .6)
    x[:, :10] += torch.randn(b, 10, 1, 1) * .05 + torch.randn_like(x[:, :10]) * r(0, .15)
    return x


def loss_fn(o, y, m, dr):
    w = m[:, None] * dr[:, :, None, None] * WC
    pos = torch.tensor([3., 1., 2., 2., 1.]).view(1, 5, 1, 1)
    bce = (Fn.binary_cross_entropy_with_logits(o, y, reduction='none', pos_weight=pos) * w).sum() / w.sum().clamp(min=1)
    p = torch.sigmoid(o[:, 0]) * m; t = y[:, 0] * m
    return bce + .5 * (1 - (2 * (p * t).sum() + 50) / ((p * p).sum() + (t * t).sum() + 50))


def main(name, steps, init=None):
    s = pd.read_parquet(F + 'split.parquet'); ids = list(s[s.split == 'train'].course_id)
    extra = F + 'split_extra.parquet'
    if os.path.exists(extra): ids += list(pd.read_parquet(extra).course_id)
    q = queue.Queue(60); threading.Thread(target=feeder, args=(q, ids, int(time.time())), daemon=True).start()
    torch.manual_seed(0); net = UNet().to(memory_format=torch.channels_last)
    if init: net.load_state_dict(torch.load(init)['net'])
    ema = {k: v.clone() for k, v in net.state_dict().items()}
    opt = torch.optim.AdamW(net.parameters(), 2e-3 if not init else 1e-3, weight_decay=1e-2)
    sch = torch.optim.lr_scheduler.OneCycleLR(opt, opt.param_groups[0]['lr'], total_steps=steps, pct_start=.1)
    print('params', sum(p.numel() for p in net.parameters()), flush=True); t, acc, tp, fp, fn = time.time(), 0, 0, 0, 0
    for i in range(1, steps + 1):
        x, y, m, dr = (torch.from_numpy(np.stack(v)) for v in zip(*[q.get() for _ in range(B)]))
        x = augment(to_input(x)).to(memory_format=torch.channels_last); y = y.float() / 255; m = m.float()
        with torch.autocast('cpu', torch.bfloat16): o = net(x)
        l = loss_fn(o.float(), y, m, dr.float()); opt.zero_grad(); l.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 2.); opt.step(); sch.step()
        a = min(.998, i / (i + 20))
        for k, v in net.state_dict().items():
            ema[k] = ema[k] * a + v * (1 - a) if v.is_floating_point() else v.clone()
        acc += l.item(); g, h = (o[:, 0] > 0) & (m > 0), (y[:, 0] > .5) & (m > 0)
        tp += (g & h).sum().item(); fp += (g & ~h).sum().item(); fn += (h & ~g).sum().item()
        if i % 50 == 0:
            if os.path.exists(F + 'threads'): torch.set_num_threads(int(open(F + 'threads').read()))      # can be changed while running
            print(i, round(acc / 50, 4), 'pixel IoU', round(tp / max(tp + fp + fn, 1), 3), 'patch/s', round(50 * B / (time.time() - t), 1), 'queue', q.qsize(), flush=True); t, acc, tp, fp, fn = time.time(), 0, 0, 0, 0
        if i % 250 == 0 or i == steps:
            torch.save(dict(net=ema, step=i), f'{F}{name}.pt')


if __name__ == '__main__':
    main(sys.argv[1], int(sys.argv[2]), sys.argv[3] if len(sys.argv) > 3 else None)
