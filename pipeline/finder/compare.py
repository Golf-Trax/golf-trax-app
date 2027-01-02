"""compare.py OLD.judged.pkl CUT NEW.judged.pkl CUT GROW    the same courses scored with two versions, with 95% ranges from resampling courses"""
import pickle, sys
import numpy as np
import score as S
from context import pick
a = sys.argv; A = {r['id']: r for r in pickle.load(open(a[1], 'rb'))}; B = {r['id']: r for r in pickle.load(open(a[3], 'rb'))}; ids = sorted(set(A) & set(B)); print(len(ids), 'courses,', len(A), len(B)); g = float(a[5]); R = []
for D, t, b in ((A, float(a[2]), 0), (B, float(a[4]), g)): R.append([S.course(D[i]['green'], [q['poly'].buffer(b) for q in pick(D[i], t)], D[i]['fairway'], D[i]['tee']) for i in ids])
def stats(rs):
    E = np.abs(np.array([e for r in rs for e in r['err']])); N = sum(r['N'] for r in rs); P = np.median(E, 0); Q = np.percentile(E, 90, 0)
    return np.array([100 * np.mean([r['full'] for r in rs]), 100 * np.mean([r['full9'] for r in rs]), 100 * np.mean([r['p90'] for r in rs]), 100 * sum(r['found'] for r in rs) / N, np.mean([r['false'] for r in rs]), np.median([r['false'] for r in rs]), *P, *Q, 100 * (E.max(1) < 2).sum() / N, 100 * (E.max(1) < 2).mean()])
names = ['every green %', 'every green bar practice %', '90% of greens %', 'greens found %', 'undrawn finds per course', 'median of that', 'front yd', 'middle yd', 'back yd', 'front p90', 'middle p90', 'back p90', 'all three within 2 yd, % of drawn', 'same, % of found']
rng = np.random.default_rng(0); X = [rng.integers(len(ids), size=len(ids)) for _ in range(1000)]; o, n = stats(R[0]), stats(R[1]); bo, bn = (np.array([stats([rs[i] for i in x]) for x in X]) for rs in R); pc = lambda b, k: '%.2f to %.2f' % tuple(np.percentile(b[:, k], [2.5, 97.5]))
for k, m in enumerate(names): print(f'{m:36s} old {o[k]:6.2f} ({pc(bo, k)})   new {n[k]:6.2f} ({pc(bn, k)})   change {n[k] - o[k]:+.2f} ({pc(bn - bo, k)})')
