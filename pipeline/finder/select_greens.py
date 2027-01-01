"""Turn candidate outlines into greens with a confidence. The weights are a plain logistic fit stored in select.json.
  select_greens.py PRED.pkl      fit on validation candidates; scores printed are cross-fitted by course (never scored on the course it was fitted on)"""
import json, os, pickle, sys
import numpy as np
F = os.environ.get('FINDER_DATA', '/workspace/golfmap/data/finder') + '/'


def table(c):
    """One row per candidate; includes how it compares with the strongest candidates of the same course."""
    if not c: return np.zeros((0, 12))
    lo = lambda v: np.log(np.clip(v, .01, .99) / (1 - np.clip(v, .01, .99)))
    m = np.array([q['mean'] for q in c]); A = np.log(np.array([q['area'] for q in c])); top = np.argsort(-m)[:18]
    med = np.median(A[top]); rank = np.argsort(np.argsort(-m))
    return np.stack([lo(m), lo(np.array([q['max'] for q in c])), A - 6, np.abs(A - med), np.maximum(med - A, 0), [q['compact'] for q in c], [q['edge'] for q in c], [q['fair'] for q in c],
                     [q['tee'] for q in c], [q['bunk'] for q in c], np.minimum(rank, 40) / 18, np.maximum(rank - 18, 0) / 9], 1)


def choose(c, w=None, show=None):
    w = w or json.load(open(F + 'select.json')); X = (table(c) - w['mu']) / w['sd']; p = 1 / (1 + np.exp(-(X @ np.array(w['w']) + w['b'])))
    for q, v in zip(c, p): q['conf'] = float(v); q['held'] = v < (show or w['show'])
    return sorted((q for q in c if q['conf'] > .05), key=lambda q: -q['conf'])


def fit(rows, ys):
    from sklearn.linear_model import LogisticRegression
    X, y = np.concatenate(rows), np.concatenate(ys); mu, sd = X.mean(0), X.std(0) + 1e-6; l = LogisticRegression(alpha=1 / .3, max_iter=2000).fit((X - mu) / sd, y)
    return dict(mu=mu.tolist(), sd=sd.tolist(), w=l.coef_[0].tolist(), b=float(l.intercept_[0]), show=.5)


def main(path):
    import score as S
    out = pickle.load(open(path, 'rb')); R, Y = [], []
    for r in out:
        t = S.dedupe(r['green']); m, _ = S.match(t, [q['poly'] for q in r['cand']]); good = {j for _, j, iou, ok in m if ok or iou > .3}
        R.append(table(r['cand'])); Y.append(np.array([j in good for j in range(len(r['cand']))], int))
    fold = np.random.default_rng(0).permutation(len(out)) % 8
    for k in range(8):
        w = fit([R[i] for i in range(len(out)) if fold[i] != k], [Y[i] for i in range(len(out)) if fold[i] != k])
        for i in np.where(fold == k)[0]: choose(out[i]['cand'], w)
    best = None
    for thr in (.15, .25, .35, .45, .55, .65):
        s = S.summary([S.course(r['green'], [q['poly'] for q in r['cand'] if q['conf'] > thr], r['fairway'], r['tee']) for r in out]); print(thr, json.dumps(s))
    w = fit(R, Y); w['show'] = .35; json.dump(w, open(F + 'select.json', 'w')); print('weights', np.round(w['w'], 2))


if __name__ == '__main__':
    main(sys.argv[1])
