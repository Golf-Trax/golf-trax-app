"""Round 3 training: more courses, older photo years, more weight on practice greens, dry-state and sand-green courses, and added shade.
  train3.py NAME MINUTES [INIT]     can be stopped and started again with the same command: it goes on from r3/NAME.state (saved every 5 minutes)"""
import json, math, os, queue, sys, threading, time
import numpy as np, pandas as pd, torch, torch.nn.functional as Fn
from scipy import ndimage as ndi
from net2 import Net
from prep import F, norm_photo, unjpg
from train2 import B, N, loss_fn
O = F + 'r3/'; PER = 8


def load(cid, rng, fix):
    c = np.load(f'{F}crs/{cid}.npz'); X = c['dem']; Y = c['Y']; d = (X[5].astype('f4') - 128) / 31 * 15; n = len(c['years']); o = f'{F}old/{cid}.npz'; k = rng.integers(n); im = None
    if os.path.exists(o) and rng.random() < .25:
        z = np.load(o)
        if len(z['years']): im = unjpg(z, rng.integers(len(z['years'])))
    P = norm_photo(unjpg(c, k) if im is None else im, d)
    if fix: Y = np.roll(Y, (round(-fix[1] / .6), round(fix[0] / .6)), (1, 2))
    return P, X, Y, c['M'], c['drawn']


# By eye, most finds that no drawing matches are real greens (273 of 378 on the tuning courses), so from .7 up they are left out of the loss.
def patches(cid, rng, fix, per):
    P, X, Y, M, dr = load(cid, rng, fix); p = N // 2; H, W = M.shape
    lab, n = ndi.label(Y[0, ::4, ::4] > 128); gc = [np.array(q) * 2 for q in ndi.center_of_mass(lab > 0, lab, range(1, n + 1))]; gw = np.ones(n)
    if n and dr[1]:                                                 # greens with no fairway near them are mostly practice greens, the kind round 2 took for tees
        d = ndi.distance_transform_edt(Y[1, ::4, ::4] < 128) * 2.4; gw = np.where(ndi.minimum(d, lab, range(1, n + 1)) > 25, 3., 1.)
    gw = gw / max(gw.sum(), 1); ob = [np.argwhere(Y[c, ::8, ::8] > 128) * 4 for c in range(1, 5)]; an = np.argwhere(M[::8, ::8] > 0) * 8
    P = np.pad(P, ((0, 0), (2 * p, 2 * p), (2 * p, 2 * p)), constant_values=128); X = np.pad(X, ((0, 0), (p, p), (p, p)), constant_values=128); X[5][X[5] == 128] = 35
    Y = np.pad(Y, ((0, 0), (2 * p, 2 * p), (2 * p, 2 * p))); M = np.pad(M, p)
    for _ in range(per):
        u = rng.random(); i = None
        if u < .52 and gc: s = gc[rng.choice(n, p=gw)]
        else:
            s = ob[2] if u < .66 else ob[rng.integers(4)] if u < .76 else an
            if not len(s): s = an
            s = s[rng.integers(len(s))]
        r, c = (np.asarray(s) + rng.integers(-80, 81, 2)).astype(int); r, c = int(np.clip(r, 0, H)), int(np.clip(c, 0, W))
        a, b = np.s_[:, 2 * r:2 * (r + N), 2 * c:2 * (c + N)], np.s_[:, r:r + N, c:c + N]
        q = [P[a], X[b], Y[a], M[b[1:]]]; k = rng.integers(4); q = [np.rot90(v, k, (-2, -1)) for v in q]
        if rng.random() < .5: q = [v[..., ::-1] for v in q]
        yield [v.copy() for v in q] + [dr]


def feeder(q, W, seed):
    rng = np.random.default_rng(seed); buf = []; rd = lambda p: json.load(open(p)) if os.path.exists(p) else {}
    while True:
        fix = {**rd(F + 'shifts.json'), **rd(O + 'shifts.json')}; have = [i for i in W if os.path.exists(f'{F}crs/{i}.npz') and fix.get(i, [0, 0, 1])[2]]; print('courses', len(have), 'with fixes', len(fix), flush=True)
        w = np.array([W[i] for i in have]); key = rng.random(len(have)) ** (1 / w)
        for i in [have[j] for j in np.argsort(-key)[:250]]:
            try: buf += patches(i, rng, fix.get(i), PER)
            except Exception as e: print('skip', i, type(e).__name__, str(e)[:80], flush=True); continue
            while len(buf) > 120:
                j = rng.integers(len(buf)); buf[j], buf[-1] = buf[-1], buf[j]; q.put(buf.pop())


def augment(p, d):
    b = len(p); r = lambda lo, hi, c=1: torch.empty(b, c, 1, 1).uniform_(lo, hi); pa = lambda q: torch.rand(b) < q
    p = p * r(.7, 1.35) * r(.85, 1.15, 4) + r(-.5, .5) + r(-.35, .35, 4)
    w = pa(.3)                                                      # brown or dormant turf
    if w.any():
        n = int(w.sum()); u = lambda lo, hi, c=1: torch.empty(n, c, 1, 1).uniform_(lo, hi); g = p[w][:, :3].mean(1, keepdim=True); k = u(.2, .95); q = p[w].clone()
        q[:, :3] = (q[:, :3] * (1 - k) + g * k) * u(.5, 1); q[:, 3:] *= 1 - .8 * k; p[w] = q
    for i in torch.where(pa(.3))[0]:                                # tree shade: soft-edged dark blotches, a little blue, over part of the patch
        n = 2 * N; s = int(torch.randint(5, 14, (1,))); z = Fn.interpolate(torch.randn(1, 1, s, s), (n, n), mode='bicubic', align_corners=False)[0, 0]; z = torch.sigmoid((z - torch.empty(1).uniform_(.1, .9)) * 12)
        deep = torch.empty(1).uniform_(.8, 2.2); p[i] = p[i] * (1 - .55 * z) - z * deep * torch.tensor([1.1, 1., .8, 1.1]).view(4, 1, 1)
    s = pa(.2)
    if s.any(): p[s] = Fn.avg_pool2d(p[s], 3, 1, 1)
    p = p + torch.randn_like(p) * .07; p[pa(.08), 3] = 0
    d = d.clone(); d[:, :5] *= r(.75, 1.3); d[:, 4] += r(-.5, .5)[:, :, 0]; d[pa(.12), :5] = 0; d[pa(.1), 5] = 0
    return p, d


def weights():
    a, b = pd.read_parquet(F + 'split2.parquet'), pd.read_parquet(F + 'split3.parquet'); t = pd.concat([a[a.split == 'train'], b[b.split == 'train']]).drop_duplicates('course_id'); dry = set('NM AZ NV UT KS NE SD ND OK TX MT WY CO ID CA'.split())
    f = pd.read_parquet(F + '../features.parquet', columns=['course_id', 'source_tags'], filters=[('class', '=', 'green')]); sand = set(f.course_id[f.source_tags.str.contains('"surface": "(?:sand|dirt|gravel|compacted|ground|fine_gravel|unpaved)', case=False, na=False)])
    return {i: 5. if i in sand else 1.6 if s in dry or n < 12 else 1. for i, s, n in zip(t.course_id, t.state, t.n_greens_drawn)}


def main(name, minutes, init=None):
    st = f'{O}{name}.state'; old = torch.load(st) if os.path.exists(st) else None; seed = int(os.environ.get('SEED', 0)) + (old['step'] if old else 0)
    q = queue.Queue(24); threading.Thread(target=feeder, args=(q, weights(), seed), daemon=True).start()
    torch.manual_seed(seed); net = Net().to(memory_format=torch.channels_last); lr = float(os.environ.get('LR', 8e-4)); opt = torch.optim.AdamW(net.parameters(), lr, weight_decay=1e-2)
    if old: net.load_state_dict(old['raw']); opt.load_state_dict(old['opt']); ema, i, used = old['net'], old['step'], old['used']
    else: net.load_state_dict(torch.load(init)['net']); ema = {k: v.clone() for k, v in net.state_dict().items()}; i, used = 0, 0.
    T = minutes * 60; last = saved = t = time.time(); acc = []; print('from step', i, 'used min', round(used / 60), flush=True)
    def save():
        torch.save(dict(kind='net2', net=ema, raw=net.state_dict(), opt=opt.state_dict(), step=i, used=used), st + '.tmp'); os.replace(st + '.tmp', st); torch.save(dict(kind='net2', net=ema, step=i), f'{O}{name}.tmp'); os.replace(f'{O}{name}.tmp', f'{O}{name}.pt')
    while used < T:
        batch = [q.get() for _ in range(B)]; i += 1; f = used / T; z = lr * min(1, i / 100) * (.02 + .98 * .5 * (1 + math.cos(math.pi * f)))
        for g in opt.param_groups: g['lr'] = z
        p, d, y, m, dr = (torch.from_numpy(np.stack(v)) for v in zip(*batch)); p, d = augment((p.float() - 128) / 31, (d.float() - 128) / 31); y, m = y.float() / 255, m.float()
        with torch.autocast('cpu', torch.bfloat16): o = net(p.to(memory_format=torch.channels_last), d.to(memory_format=torch.channels_last))
        o = o.float(); l = loss_fn(o, y, m, dr.float(), True, .7); opt.zero_grad(); l.backward(); torch.nn.utils.clip_grad_norm_(net.parameters(), 2.); opt.step(); a = min(.998, i / (i + 20))
        for k, v in net.state_dict().items(): ema[k] = ema[k] * a + v * (1 - a) if v.is_floating_point() else v.clone()
        with torch.no_grad(): mm = m.repeat_interleave(2, 1).repeat_interleave(2, 2) > 0; g, h = (o[:, 0] > 0) & mm, (y[:, 0] > .5) & mm; acc.append((l.item(), (g & h).sum().item(), (g | h).sum().item()))
        now = time.time(); used += min(now - last, 60); last = now   # a pause of the machine does not use up the schedule
        if i % 50 == 0:
            if os.path.exists(O + 'threads'): torch.set_num_threads(int(open(O + 'threads').read()))
            a = np.array(acc); print(i, f'{f:.2f}', 'loss', round(a[:, 0].mean(), 4), 'IoU', round(a[:, 1].sum() / max(a[:, 2].sum(), 1), 3), 'patch/s', round(50 * B / (now - t), 1), 'q', q.qsize(), flush=True); t = now; acc = []
        if now - saved > 300: save(); saved = now
    save(); print('done', i, flush=True)


if __name__ == '__main__': main(sys.argv[1], float(sys.argv[2]), sys.argv[3] if len(sys.argv) > 3 else None)
