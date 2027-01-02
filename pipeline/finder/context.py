"""Second stage: judge each candidate green by its shape, its surroundings and the holes of the course.
  context.py fit A.pkl B.pkl ...     trees fitted on courses the first stage never trained on; prints cross-fitted scores (by course)
  context.py score X.pkl             score with the stored fit"""
import json, os, pickle, sys, warnings
warnings.filterwarnings('ignore')
import numpy as np, shapely
from scipy.spatial import cKDTree
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import holes
F = os.environ.get('FINDER_DATA', '/workspace/golfmap/data/finder') + '/'
OWN = ['mean', 'max', 'low', 'edge', 'area', 'compact', 'long', 'solid', 'fair_in', 'fair', 'bunk', 'tee', 'water']
CTX = ['d_fair', 'd_tee', 'n_tee_500', 'd_bunk', 'n_bunk', 'd_next', 'd_strong', 'strong', 'strong9', 'rank', 'rel_area', 'rel_mean', 'sharp', 'inside', 'hole', 'hole_conf', 'hole_tees', 'practice', 'orphan_tees', 'lonely']


def flat_infer(r, cand, zone):
    """Holes as the numbering step sees them. Needs lon/lat shapes, which are made here from UTM."""
    from pyproj import Transformer
    t = Transformer.from_crs(26900 + zone, 4326, always_xy=True); ll = lambda g: shapely.transform(g, lambda c: np.stack(t.transform(c[:, 0], c[:, 1]), 1))
    fs = [('green', str(i), ll(c['poly']), {}) for i, c in cand] + [('tee', f't{i}', ll(q), {}) for i, q in enumerate(r['tees'])] + [('fairway', f'f{i}', ll(q), {}) for i, q in enumerate(r['fw'])]
    if not r['tees'] or not cand: return {}
    try: rows = holes.infer(fs)
    except Exception: return {}
    return {int(h['green_feature_id']): (h['kind'], h['confidence'], len(h['tees']), h.get('number')) for h in rows if h['green_feature_id'] is not None}


def rows(r):
    c = r['cand']; n = len(c); r = dict(r, tees=[q.simplify(.5) for q in r['tees']], fw=[q.simplify(1.5) for q in r['fw']], bk=[q.simplify(.5) for q in r['bk']])       # raster outlines have thousands of corners
    full, c = c, [dict(q, poly=q['poly'].simplify(.3)) for q in c]; r['cand'] = full
    if not n: return np.zeros((0, len(OWN) + len(CTX)))
    P = np.array([q['poly'] for q in c], object); ct = shapely.get_coordinates(shapely.centroid(P)); m = np.array([q['mean'] for q in c]); A = np.array([q['area'] for q in c]); st = m > .6; X = np.zeros((n, len(CTX))); k = {v: i for i, v in enumerate(CTX)}
    near = lambda L, d=600: np.array([min(d, shapely.distance(np.array(L, object), p).min()) for p in P]) if len(L) else np.full(n, d)
    X[:, k['d_fair']] = near(r['fw']); X[:, k['d_tee']] = near(r['tees']); X[:, k['d_bunk']] = near(r['bk'])
    tc = shapely.get_coordinates(shapely.centroid(np.array(r['tees'], object))) if r['tees'] else np.zeros((0, 2)); D = np.hypot(*(ct[:, None] - ct[None]).transpose(2, 0, 1)); np.fill_diagonal(D, 999)
    if len(tc): dt = np.hypot(*(ct[:, None] - tc[None]).transpose(2, 0, 1)); X[:, k['n_tee_500']] = ((dt > 80) & (dt < 520)).sum(1)
    if r['bk']: db = np.array([shapely.distance(np.array(r['bk'], object), p) for p in P]); X[:, k['n_bunk']] = (db < 15).sum(1)
    X[:, k['d_next']] = D.min(1); X[:, k['d_strong']] = np.where(st[None], D, 999).min(1); X[:, k['strong']] = st.sum(); X[:, k['strong9']] = st.sum() % 9
    rk = np.argsort(np.argsort(-m)); N = st.sum(); X[:, k['rank']] = rk - max(9 * round(N / 9), 9); ma, mm = (np.median(A[st]), np.median(m[st])) if N > 2 else (450, .8)
    X[:, k['rel_area']] = np.log(A / ma); X[:, k['rel_mean']] = m - mm; X[:, k['sharp']] = [q['edge'] / max(q['mean'], .05) for q in c]; X[:, k['inside']] = [-min(q['poly'].distance(r['poly']), 50) if q['poly'].distance(r['poly']) > 0 else min(r['poly'].exterior.distance(q['poly']) if r['poly'].geom_type == 'Polygon' else r['poly'].boundary.distance(q['poly']), 50) for q in c]
    h = flat_infer(r, [(i, q) for i, q in enumerate(c) if q['mean'] > .3], r['zone']); hs = flat_infer(r, [(i, q) for i, q in enumerate(c) if st[i]], r['zone'])
    for i in range(n):
        kind, cf, nt, num = h.get(i, ('', 0, 0, None)); X[i, k['hole']] = kind == 'hole'; X[i, k['hole_conf']] = cf if kind == 'hole' else 0; X[i, k['hole_tees']] = nt; X[i, k['practice']] = kind == 'practice'
        r['cand'][i]['practice'] = bool((hs.get(i) or h.get(i, ('',)))[0] == 'practice')
    if len(tc) and st.any():                                       # tees with no sure green in front of them
        good = {i for i, v in hs.items() if v[0] == 'hole' and v[1] > .4}; lone = [i for i in np.where(st)[0] if i in good]
        dg = np.hypot(*(tc[:, None] - ct[lone][None]).transpose(2, 0, 1)).min(1) if lone else np.full(len(tc), 999); X[:, k['orphan_tees']] = ((dt > 80) & (dt < 520) & (dg[None] > 330)).sum(1)
    X[:, k['lonely']] = (X[:, k['d_strong']] > 90) & ~st
    return np.concatenate([[[q[v] for v in OWN] for q in c], X], 1)


def fit_model(X, y, w=None):
    from sklearn.ensemble import HistGradientBoostingClassifier as H
    from sklearn.linear_model import LogisticRegression as L
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler
    g = [H(max_iter=120, learning_rate=.06, max_leaf_nodes=8, min_samples_leaf=25, l2_regularization=5, max_features=.4, random_state=i).fit(X, y) for i in range(4)]
    l = make_pipeline(StandardScaler(), L(alpha=10, max_iter=3000)).fit(X, y); return g, l


def prob(M, X):
    if not len(X): return np.zeros(0)
    g, l = M; X = np.nan_to_num(X); return .6 * np.mean([q.predict_proba(X)[:, 1] for q in g], 0) + .4 * l.predict_proba(X)[:, 1]


def judge(r, M=None, X=None):
    """Sets conf and practice on every candidate of one course."""
    M = M or model(); X = rows(r) if X is None else X
    for q, v in zip(r['cand'], prob(M, X)): q['conf'] = float(v)
    return r


_m = None
def model():
    global _m
    if _m is None: _m = pickle.load(open(F + 'context.pkl', 'rb'))
    return _m


def pick(r, t):
    """Keep by confidence; of two overlapping outlines keep the surer one."""
    out = []
    for q in sorted(r['cand'], key=lambda q: -q['conf']):
        if q['conf'] > t and not any(q['poly'].intersects(o['poly']) and q['poly'].intersection(o['poly']).area > .3 * min(q['area'], o['area']) for o in out): out.append(q)
    return out


def show(out, thr=(.15, .25, .4, .6)):
    import score as S
    for t in thr: print(t, json.dumps(S.summary([S.course(r['green'], [c['poly'] for c in pick(r, t)], r['fairway'], r['tee']) for r in out])), flush=True)


def main():
    import score as S
    out = [r for p in sys.argv[2:] for r in pickle.load(open(p, 'rb'))]
    if sys.argv[1] == 'score':
        from multiprocessing import get_context
        with get_context('fork').Pool(4) as p: out = p.map(judge, out, chunksize=4)
        show(out); pickle.dump(out, open(sys.argv[2][:-4] + '.judged.pkl', 'wb')); return
    from multiprocessing import get_context
    XX, YY, KK = [], [], []
    with get_context('fork').Pool(4) as p: RW = p.map(rows, out, chunksize=4)
    for r, x in zip(out, RW):
        t = S.dedupe(r['green']); m, f = S.match(t, [q['poly'] for q in r['cand']]); io = {j: (iou, ok) for _, j, iou, ok in m}; f = set(f)
        XX.append(x); YY.append(np.array([j in io and (io[j][1] or io[j][0] > .3) for j in range(len(r['cand']))], int)); KK.append(np.array([YY[-1][j] == 1 or j in f for j in range(len(r['cand']))], bool))
    fold = np.random.default_rng(0).permutation(len(out)) % 6
    for k in range(6):
        i = np.where(fold != k)[0]; M = fit_model(np.concatenate([XX[j][KK[j]] for j in i]), np.concatenate([YY[j][KK[j]] for j in i]))
        for j in np.where(fold == k)[0]:
            for q, v in zip(out[j]['cand'], prob(M, XX[j])): q['conf'] = float(v)
    print('cross-fitted on', len(out), 'courses,', sum(map(len, XX)), 'candidates'); show(out)
    X, y = np.concatenate([x[k] for x, k in zip(XX, KK)]), np.concatenate([x[k] for x, k in zip(YY, KK)]); M = fit_model(X, y); pickle.dump(M, open(F + 'context.pkl', 'wb'))
    w = M[1][-1].coef_[0]; print('strongest', [(n, round(float(w[i]), 2)) for i in np.argsort(-abs(w))[:12] for n in [(OWN + CTX)[i]]])


if __name__ == '__main__': main()
