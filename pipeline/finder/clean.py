"""Compare each training course's drawings with what the model sees at them.  clean.py MODEL -> shifts.json {id: [east m, north m, use]} and clean.json
A steady offset is removed; courses whose drawings disagree with plainly visible greens are left out; courses where the model sees nothing are kept (hard, not wrong) and listed for a look."""
import json, os, sys, time
import numpy as np, pandas as pd, torch
from scipy import ndimage as ndi
import infer2 as I
from prep import F, norm_photo, unjpg


LIST, O = os.environ.get('LIST', 'split2.parquet'), F + os.environ.get('OUTDIR', '') + ('/' if os.environ.get('OUTDIR') else '')      # round 3: LIST=split3.parquet OUTDIR=r3
DROP = set(json.load(open(F + 'drops.json'))) if os.path.exists(F + 'drops.json') else set()      # courses seen by eye to be closed


@torch.no_grad()
def check(net, cid, S=128):
    c = np.load(f'{F}crs/{cid}.npz'); X = c['dem']; Y = c['Y'][0]; P = norm_photo(unjpg(c, 0), (X[5].astype('f4') - 128) / 31 * 15); p = S // 2
    lab, n = ndi.label(Y > 128); cs = np.array(ndi.center_of_mass(lab > 0, lab, range(1, n + 1))).reshape(-1, 2); cs = cs[np.random.default_rng(0).permutation(len(cs))[:12]] // 2
    P = np.pad(P, ((0, 0), (S, S), (S, S)), constant_values=128); X = np.pad(X, ((0, 0), (p, p), (p, p)), constant_values=128); X[5][X[5] == 128] = 35; Yp = np.pad(Y, S); lp = np.pad(lab, S)
    a = [P[:, 2 * r:2 * (r + S), 2 * q:2 * (q + S)] for r, q in cs.astype(int)]; b = [X[:, r:r + S, q:q + S] for r, q in cs.astype(int)]; res = []
    with torch.autocast('cpu', torch.bfloat16): o = net((torch.from_numpy(np.stack(a)).float() - 128) / 31, (torch.from_numpy(np.stack(b)).float() - 128) / 31)
    o = torch.sigmoid(o[:, 0].float()).numpy()
    for (r, q), g in zip(cs.astype(int), o):
        l = lp[2 * r:2 * (r + S), 2 * q:2 * (q + S)]; y = l == (l[S, S] or np.bincount(l[l > 0]).argmax() if (l > 0).any() else -1)
        L2, n2 = ndi.label(g > .5); best = (0, 0, 0, 0)
        k = [i for i in np.unique(L2[ndi.binary_dilation(y, iterations=10)]) if i]
        if not k: res.append([0, 0, 0, 0, float(g[y].mean()) if y.any() else 0]); continue
        k = max(k, key=lambda i: (L2 == i).sum()); m = L2 == k; iou0 = (m & y).sum() / max((m | y).sum(), 1)
        C = np.fft.irfft2(np.fft.rfft2(m.astype('f4')) * np.conj(np.fft.rfft2(y.astype('f4'))), m.shape); C = np.fft.fftshift(C); h = 14; w = C[S - h:S + h + 1, S - h:S + h + 1]
        t = w >= w.max() - 2; dy, dx = np.argwhere(t).mean(0) - h; ov = w.max()
        res.append([1, dx * .6, -dy * .6, ov / (m.sum() + y.sum() - ov), iou0])
    return res


def main(model):
    torch.set_num_threads(int(os.environ.get('OMP_NUM_THREADS', 2))); net = I.load_model(model); s = pd.read_parquet(F + LIST); p = O + 'clean.json'; R = json.load(open(p)) if os.path.exists(p) and '--more' in sys.argv else {}; t = time.time()
    for cid in s[s.split == 'train'].course_id:
        if cid in R or not os.path.exists(f'{F}crs/{cid}.npz'): continue
        try: R[cid] = check(net, cid)
        except Exception as e: print(cid, type(e).__name__, e)
        if len(R) % 50 == 0: json.dump(R, open(p, 'w')); save(R, t)
    json.dump(R, open(p, 'w')); save(R, t)


def save(R, t):
    fix = {}; st = []
    for cid, r in R.items():
        a = np.array(r, float).reshape(-1, 5); seen = a[:, 0] > 0; good = seen & (a[:, 3] > .55); dx = dy = 0.
        if good.sum() >= 4:
            d = a[good][:, 1:3]; md = np.median(d, 0); spread = np.median(np.hypot(*(d - md).T))
            if np.hypot(*md) > .7 and spread < 1.6: dx, dy = md
        wrong = 1. if cid in DROP else (seen & (a[:, 3] <= .5)).mean(); none = (~seen).mean(); use = int(wrong < .34)
        fix[cid] = [round(float(dx), 2), round(float(dy), 2), use]; st.append((np.hypot(dx, dy), wrong, none, cid))
    json.dump(fix, open(O + 'shifts.json.tmp', 'w')); os.replace(O + 'shifts.json.tmp', O + 'shifts.json')
    q = np.array([x[:3] for x in st], float); print(len(st), 'courses', round(time.time() - t), 's; shifted', (q[:, 0] > 0).mean().round(3), 'median shift of those', np.median(q[q[:, 0] > 0, 0]).round(2), 'over 2 m', (q[:, 0] > 2).mean().round(3), 'left out', 1 - np.mean([v[2] for v in fix.values()]).round(3), 'model blind on most greens', (q[:, 2] > .5).mean().round(3))
    json.dump([x[3] for x in st if x[2] > .5], open(O + 'blind.json', 'w'))


if __name__ == '__main__': main(sys.argv[1])
