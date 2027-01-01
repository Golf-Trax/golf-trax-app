"""Round 3 second stage: which candidates of outline3 are greens, from their pixels, shape, surroundings and the holes of the course.
  context3.py fit OUT.pkl A.pkl [B.pkl ...]     prints scores cross-fitted by course, then stores the fit
  context3.py score FIT.pkl X.pkl [CUT ...]      scores with a stored fit; writes X.judged.pkl"""
import json, os, pickle, sys, warnings
warnings.filterwarnings('ignore')
import numpy as np, shapely
from multiprocessing import get_context
import context as C
from context import fit_model, pick, prob                                                   # noqa: F401
from outline3 import PIX, SHAPE
CTX = ['d_fair', 'd_tee', 'on_tee', 'n_tee_150', 'n_tee_500', 'd_bunk', 'n_bunk', 'd_next', 'd_strong', 'n_strong_150', 'strong', 'strong9', 'rank', 'rel_area', 'rel_mean', 'sharp', 'inside', 'hole', 'hole_conf', 'hole_tees', 'practice', 'orphan_tees', 'lonely'] + ['rel_' + a for a in ('red', 'green', 'blue', 'nir', 'rough', 'tex')]
NAMES = PIX + SHAPE + CTX; NC = int(os.environ.get('NPROC', 3))


def rows(r):
    full = r['cand']; n = len(full); r = dict(r, tees=[q.simplify(.5) for q in r['tees']], fw=[q.simplify(1.5) for q in r['fw']], bk=[q.simplify(.5) for q in r['bk']]); c = [dict(q, poly=q['poly'].simplify(.3)) for q in full]
    if not n: return np.zeros((0, len(NAMES)))
    P = np.array([q['poly'] for q in c], object); ct = shapely.get_coordinates(shapely.centroid(P)); m = np.array([q['mean'] for q in c]); A = np.array([q['area'] for q in c]); st = (m > .6) & (np.array([q['src'] for q in c]) < 2); X = np.zeros((n, len(CTX))); k = {v: i for i, v in enumerate(CTX)}
    dist = lambda L: np.array([shapely.distance(np.array(L, object), p) for p in P]) if len(L) else np.full((n, 1), 600.)
    X[:, k['d_fair']] = np.minimum(dist(r['fw']).min(1), 600); b = dist(r['bk']); X[:, k['d_bunk']] = np.minimum(b.min(1), 600); X[:, k['n_bunk']] = (b < 15).sum(1)
    D = np.hypot(*(ct[:, None] - ct[None]).transpose(2, 0, 1)); np.fill_diagonal(D, 999); T = r['tees']; lone = np.zeros(0, int)
    if T:
        ta = np.array(T, object); on = np.array([shapely.area(shapely.intersection(ta, p)) for p in P]); own = on > .2 * np.minimum(A[:, None], shapely.area(ta)[None]); d = np.where(own, 600, dist(T)); X[:, k['d_tee']] = np.minimum(d.min(1), 600); X[:, k['on_tee']] = on.sum(1) / A
        tc = shapely.get_coordinates(shapely.centroid(ta)); dt = np.hypot(*(ct[:, None] - tc[None]).transpose(2, 0, 1)); X[:, k['n_tee_500']] = ((dt > 80) & (dt < 520)).sum(1); X[:, k['n_tee_150']] = ((dt < 150) & ~own).sum(1)
    else: X[:, k['d_tee']] = 600
    X[:, k['d_next']] = D.min(1); X[:, k['d_strong']] = np.where(st[None], D, 999).min(1); X[:, k['n_strong_150']] = (st[None] & (D < 150)).sum(1); N = st.sum(); X[:, k['strong']] = N; X[:, k['strong9']] = N % 9
    X[:, k['rank']] = np.argsort(np.argsort(-m)) - max(9 * round(N / 9), 9); ref = lambda f: np.median(np.array([q[f] for q in c])[st]) if N > 2 else 0; ma, mm = (np.median(A[st]), np.median(m[st])) if N > 2 else (450, .8)
    X[:, k['rel_area']] = np.log(A / ma); X[:, k['rel_mean']] = m - mm; X[:, k['sharp']] = [q['edge'] / max(q['mean'], .05) for q in c]
    for a, f in zip(('red', 'green', 'blue', 'nir', 'rough', 'tex'), ('in_red', 'in_green', 'in_blue', 'in_nir', 'in_rough', 'tex')): X[:, k['rel_' + a]] = np.array([q[f] for q in c]) - ref(f) if N > 2 else 0
    B = r['poly'].boundary; X[:, k['inside']] = [-min(e, 50) if (e := p.distance(r['poly'])) > 0 else min(B.distance(p), 50) for p in P]
    h = C.flat_infer(r, [(i, q) for i, q in enumerate(c) if q['mean'] > .3 and q['src'] < 2], r['zone']); hs = C.flat_infer(r, [(i, q) for i, q in enumerate(c) if st[i]], r['zone'])
    for i in range(n):
        kind, cf, nt, num = h.get(i, ('', 0, 0, None)); X[i, k['hole']] = kind == 'hole'; X[i, k['hole_conf']] = cf if kind == 'hole' else 0; X[i, k['hole_tees']] = nt; X[i, k['practice']] = kind == 'practice'; full[i]['practice'] = bool((hs.get(i) or h.get(i, ('',)))[0] == 'practice') or (c[i]['src'] == 2 and i not in h)
    if T and st.any():
        good = {i for i, v in hs.items() if v[0] == 'hole' and v[1] > .4}; lone = [i for i in np.where(st)[0] if i in good]
        dg = np.hypot(*(tc[:, None] - ct[lone][None]).transpose(2, 0, 1)).min(1) if lone else np.full(len(tc), 999); X[:, k['orphan_tees']] = ((dt > 80) & (dt < 520) & (dg[None] > 330)).sum(1)
    X[:, k['lonely']] = (X[:, k['d_strong']] > 90) & ~st
    return np.concatenate([[[q[v] for v in PIX + SHAPE] for q in c], X], 1)


def work(r): return rows(r), [q.get('practice', False) for q in r['cand']]


def allrows(out):
    with get_context('fork').Pool(NC) as p: R = p.map(work, out, chunksize=4)
    for r, (_, pr) in zip(out, R):
        for q, v in zip(r['cand'], pr): q['practice'] = v
    return [x for x, _ in R]


def cached(paths):
    """Courses of several candidate files with their measurements, which are kept next to each file."""
    out, RW = [], []
    for p in paths:
        o = [r for r in pickle.load(open(p, 'rb')) if r['years']]; q = p[:-4] + '.rows.pkl'
        if os.path.exists(q) and os.path.getmtime(q) > os.path.getmtime(p):
            x, pr = pickle.load(open(q, 'rb'))
            for r, v in zip(o, pr):
                for c, w in zip(r['cand'], v): c['practice'] = w
        else: x = allrows(o); pickle.dump((x, [[c['practice'] for c in r['cand']] for r in o]), open(q, 'wb'))
        out += o; RW += x
    return out, RW


def eye(out):
    """Labels given by eye to finds that no drawing matches (g green, n not, u unclear), by position -> per course an array of '' g n u."""
    L = {}; p = C.F + 'r3/eye.jsonl'
    for l in open(p) if os.path.exists(p) else []: k = json.loads(l); L.setdefault(k['id'], []).append((k['x'], k['y'], k['lab']))
    res = []
    for r in out:
        v = []
        for q in r['cand']:
            c = q['poly'].centroid; k = min(L.get(r['id'], []), key=lambda a: np.hypot(a[0] - c.x, a[1] - c.y), default=None); v.append(k[2] if k and np.hypot(k[0] - c.x, k[1] - c.y) < 8 else '')
        res.append(v)
    return res


def judge(r, M):
    for q, v in zip(r['cand'], prob(M, rows(r))): q['conf'] = float(v)
    return r


def show(out, thr=(.1, .15, .2, .25, .3, .4)):
    import score as S
    for r, v in zip(out, eye(out)):
        for q, l in zip(r['cand'], v): q['eye'] = l
    for t in thr:
        R, k = [], dict(g=0, n=0, u=0); k[''] = 0
        for r in out:
            G = pick(r, t); c = S.course(r['green'], [q['poly'] for q in G], r['fairway'], r['tee']); R.append(c)
            for j in c['false_ix']: k[G[j]['eye']] += 1
        print(t, json.dumps(S.summary(R)), 'unmatched per course by eye: real green %.2f, not %.2f, unclear %.2f, not looked at %.2f' % tuple(k[a] / len(out) for a in ('g', 'n', 'u', '')), flush=True)


def main():
    import score as S
    if sys.argv[1] == 'score':
        out, RW = cached([sys.argv[3]]); M = pickle.load(open(sys.argv[2], 'rb'))
        for r, x in zip(out, RW):
            for q, v in zip(r['cand'], prob(M, x)): q['conf'] = float(v)
        show(out, [float(t) for t in sys.argv[4:]] or (.1, .15, .2, .25, .3, .4)); pickle.dump(out, open(sys.argv[3][:-4] + '.judged.pkl', 'wb')); return
    out, RW = cached(sys.argv[3:]); YY, KK = [], []
    for r, lab in zip(out, eye(out)):
        t = S.dedupe(r['green']); m, f = S.match(t, [q['poly'] for q in r['cand']]); io = {j: (iou, ok) for _, j, iou, ok in m}; f = set(f); y = np.array([j in io and (io[j][1] or io[j][0] > .3) for j in range(len(r['cand']))], int); k = np.array([y[j] == 1 or j in f for j in range(len(y))], bool)
        for j in f:
            if lab[j] == 'g': y[j] = 1
            elif lab[j] == 'u': k[j] = False
        YY.append(y); KK.append(k)
    fold = np.random.default_rng(0).permutation(len(out)) % 6
    for k in range(6):
        i = np.where(fold != k)[0]; M = fit_model(np.concatenate([RW[j][KK[j]] for j in i]), np.concatenate([YY[j][KK[j]] for j in i]))
        for j in np.where(fold == k)[0]:
            for q, v in zip(out[j]['cand'], prob(M, RW[j])): q['conf'] = float(v)
    print('cross-fitted on', len(out), 'courses,', sum(map(len, RW)), 'candidates'); show(out); pickle.dump(out, open(sys.argv[2][:-4] + '.cross.pkl', 'wb'))
    X, y = np.concatenate([x[k] for x, k in zip(RW, KK)]), np.concatenate([x[k] for x, k in zip(YY, KK)]); M = fit_model(X, y); pickle.dump(M, open(sys.argv[2], 'wb'))
    w = M[1][-1].coef_[0]; print('strongest', [(NAMES[i], round(float(w[i]), 2)) for i in np.argsort(-abs(w))[:14]])


if __name__ == '__main__': main()
