"""Train the 0.6 m photo + heights model.  train2.py NAME MINUTES [INIT] ; env COARSE=1 blurs photos to 1.2 m (test), LR, SEED"""
import json, math, os, queue, sys, threading, time
import numpy as np, pandas as pd, torch, torch.nn.functional as Fn
from scipy import ndimage as ndi
from net2 import Net, warm
from prep import F, norm_photo, unjpg
N, B, PER = 256, 8, 8
COARSE = bool(os.environ.get('COARSE')); WC = torch.tensor([3., 1., 1.5, 2.5, .5]).view(1, 5, 1, 1)


def load(cid, rng, fix):
    c = np.load(f'{F}crs/{cid}.npz'); X = c['dem']; Y = c['Y']; d = (X[5].astype('f4') - 128) / 31 * 15
    P = norm_photo(unjpg(c, rng.integers(len(c['years']))), d)
    if fix: Y = np.roll(Y, (round(-fix[1] / .6), round(fix[0] / .6)), (1, 2))       # east, north metres to add to the drawings
    return P, X, Y, c['M'], c['drawn']


def patches(cid, rng, fix):
    P, X, Y, M, dr = load(cid, rng, fix); p = N // 2; H, W = M.shape
    lab, n = ndi.label(Y[0, ::4, ::4] > 128); gc = [np.array(q) * 2 for q in ndi.center_of_mass(lab > 0, lab, range(1, n + 1))]
    ob = [np.argwhere(Y[c, ::8, ::8] > 128) * 4 for c in range(1, 5)]; an = np.argwhere(M[::8, ::8] > 0) * 8
    P = np.pad(P, ((0, 0), (2 * p, 2 * p), (2 * p, 2 * p)), constant_values=128); X = np.pad(X, ((0, 0), (p, p), (p, p)), constant_values=128); X[5][X[5] == 128] = 35
    Y = np.pad(Y, ((0, 0), (2 * p, 2 * p), (2 * p, 2 * p))); M = np.pad(M, p)
    for _ in range(PER):
        u = rng.random(); s = gc if u < .5 and gc else ob[2] if u < .68 else ob[rng.integers(4)] if u < .78 else an
        if not len(s): s = an
        r, c = (np.asarray(s[rng.integers(len(s))]) + rng.integers(-80, 81, 2)).astype(int); r, c = int(np.clip(r, 0, H)), int(np.clip(c, 0, W))
        a, b = np.s_[:, 2 * r:2 * (r + N), 2 * c:2 * (c + N)], np.s_[:, r:r + N, c:c + N]
        q = [P[a], X[b], Y[a], M[b[1:]]]; k = rng.integers(4); q = [np.rot90(v, k, (-2, -1)) for v in q]
        if rng.random() < .5: q = [v[..., ::-1] for v in q]
        yield [v.copy() for v in q] + [dr]


def feeder(q, ids, seed):
    rng = np.random.default_rng(seed); buf = []
    while True:
        fix = json.load(open(F + 'shifts.json')) if os.path.exists(F + 'shifts.json') else {}
        have = [i for i in ids if os.path.exists(f'{F}crs/{i}.npz') and fix.get(i, [0, 0, 1])[2]]; print('courses', len(have), 'with fixes', len(fix), flush=True)
        for n, i in enumerate(rng.permutation(have)):
            if n == 250: break                                     # look again for new courses and label fixes
            try: buf += patches(i, rng, fix.get(i))
            except Exception as e: print('skip', i, type(e).__name__, str(e)[:80], flush=True); continue
            while len(buf) > 120:
                j = rng.integers(len(buf)); buf[j], buf[-1] = buf[-1], buf[j]; q.put(buf.pop())


def augment(p, d):
    b = len(p); r = lambda lo, hi, c=1: torch.empty(b, c, 1, 1).uniform_(lo, hi); pa = lambda q: torch.rand(b) < q
    p = p * r(.7, 1.35) * r(.85, 1.15, 4) + r(-.5, .5) + r(-.35, .35, 4)
    w = pa(.25)                                                     # dormant or brown turf: pull the colours together, weaken the infrared
    if w.any():
        g = p[w][:, :3].mean(1, keepdim=True); k = torch.empty(int(w.sum()), 1, 1, 1).uniform_(.2, .8); q = p[w].clone()
        q[:, :3] = q[:, :3] * (1 - k) + g * k; q[:, 3:] *= 1 - .7 * k; p[w] = q
    s = pa(.2)
    if s.any(): p[s] = Fn.avg_pool2d(p[s], 3, 1, 1)
    p = p + torch.randn_like(p) * .07; p[pa(.08), 3] = 0
    d = d.clone(); d[:, :5] *= r(.75, 1.3); d[:, 4] += r(-.5, .5)[:, :, 0]; d[pa(.12), :5] = 0; d[pa(.1), 5] = 0
    return p, d


def loss_fn(o, y, m, dr, boot, lim=.93):
    m = m[:, None].repeat_interleave(2, 2).repeat_interleave(2, 3); w = m * dr[:, :, None, None] * WC
    if boot:                                                        # a very sure green where nothing is drawn: leave it out rather than teach "no"
        sure = (torch.sigmoid(o[:, 0].detach()) > lim) & (y[:, 0] < .05) & (y[:, 2:].max(1)[0] < .3); w = w.clone(); w[:, 0] *= ~sure
    pos = torch.tensor([3., 1., 2., 3., 1.]).view(1, 5, 1, 1)
    bce = (Fn.binary_cross_entropy_with_logits(o, y, reduction='none', pos_weight=pos) * w).sum() / w.sum().clamp(min=1)
    k = (w[:, 0] > 0).float(); p = torch.sigmoid(o[:, 0]) * k; t = y[:, 0] * k
    return bce + .5 * (1 - (2 * (p * t).sum() + 50) / ((p * p).sum() + (t * t).sum() + 50))


def main(name, minutes, init=None):
    s = pd.read_parquet(F + 'split2.parquet'); ids = list(s[s.split == 'train'].course_id); seed = int(os.environ.get('SEED', 0))
    q = queue.Queue(24); threading.Thread(target=feeder, args=(q, ids, seed), daemon=True).start()
    torch.manual_seed(seed); net = Net().to(memory_format=torch.channels_last); boot = False
    if init:
        sd = torch.load(init)
        if sd.get('kind') == 'net2': net.load_state_dict(sd['net']); boot = True
        else: print('warm layers', warm(net, sd['net']))
    ema = {k: v.clone() for k, v in net.state_dict().items()}; lr = float(os.environ.get('LR', 2e-3)); opt = torch.optim.AdamW(net.parameters(), lr, weight_decay=1e-2)
    print('params', sum(p.numel() for p in net.parameters()), flush=True); t0 = t = time.time(); acc = []; i = 0; T = minutes * 60
    while time.time() - t0 < T:
        i += 1; f = (time.time() - t0) / T; z = lr * min(1, i / 100) * (.02 + .98 * .5 * (1 + math.cos(math.pi * f)))
        for g in opt.param_groups: g['lr'] = z
        p, d, y, m, dr = (torch.from_numpy(np.stack(v)) for v in zip(*[q.get() for _ in range(B)]))
        p, d = augment((p.float() - 128) / 31, (d.float() - 128) / 31)
        if COARSE: p = Fn.avg_pool2d(p, 2).repeat_interleave(2, 2).repeat_interleave(2, 3)
        y, m = y.float() / 255, m.float()
        with torch.autocast('cpu', torch.bfloat16): o = net(p.to(memory_format=torch.channels_last), d.to(memory_format=torch.channels_last))
        o = o.float(); l = loss_fn(o, y, m, dr.float(), boot or f > .5); opt.zero_grad(); l.backward(); torch.nn.utils.clip_grad_norm_(net.parameters(), 2.); opt.step()
        a = min(.998, i / (i + 20))
        for k, v in net.state_dict().items(): ema[k] = ema[k] * a + v * (1 - a) if v.is_floating_point() else v.clone()
        with torch.no_grad(): mm = m.repeat_interleave(2, 1).repeat_interleave(2, 2) > 0; g, h = (o[:, 0] > 0) & mm, (y[:, 0] > .5) & mm; acc.append((l.item(), (g & h).sum().item(), (g | h).sum().item()))
        if i % 50 == 0:
            if os.path.exists(F + 'threads'): torch.set_num_threads(int(open(F + 'threads').read()))
            a = np.array(acc); print(i, f'{f:.2f}', 'loss', round(a[:, 0].mean(), 4), 'IoU', round(a[:, 1].sum() / max(a[:, 2].sum(), 1), 3), 'patch/s', round(50 * B / (time.time() - t), 1), 'q', q.qsize(), flush=True); t = time.time(); acc = []
        if i % 200 == 0: torch.save(dict(kind='net2', net=ema, step=i), F + name + '.tmp'); os.replace(F + name + '.tmp', F + name + '.pt')
    torch.save(dict(kind='net2', net=ema, step=i), F + name + '.tmp'); os.replace(F + name + '.tmp', F + name + '.pt'); print('done', i, flush=True)


if __name__ == '__main__': main(sys.argv[1], float(sys.argv[2]), sys.argv[3] if len(sys.argv) > 3 else None)
