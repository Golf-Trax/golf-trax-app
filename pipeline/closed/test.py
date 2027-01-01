"""Held-out test: fit on 60% of labelled courses, set the threshold by cross-validation inside that 60% (1 live course in 100 over it),
then count on the other 40%, which neither the fit nor the threshold saw."""
import os, numpy as np, pandas as pd, model
from sklearn.model_selection import StratifiedKFold, train_test_split
R = os.environ.get('GOLFMAP', '/workspace/golfmap') + '/'

def labels(G, sets=None):
    L = pd.read_csv(R + 'data/closed_labels.csv').set_index('id')
    L = L[L.index.isin(G.id) & ~L.lab.isin(['g', 'nophoto'])]
    if sets: L = L[L['set'].isin(sets)]
    return L.assign(y=L.lab.isin(['a', 'b']).astype(int))

def cv(G, y, strat, kind='ET', reps=3):
    """Out-of-fold score of each course, averaged over repeats."""
    p = pd.Series(0., index=y.index)
    for s in range(reps):
        for a, b in StratifiedKFold(5, shuffle=True, random_state=s).split(y, strat):
            q = model.score(model.fit(G, y.iloc[a], kind), G[G.id.isin(y.index[b])]); p.loc[q.index] += q / reps
    return p

def cut(live, f=.01):
    """Smallest score that at most a share f of these live courses reaches."""
    t = np.sort(np.asarray(live))[::-1]; return float(t[int(len(t) * f)]) + 1e-6

def wilson(k, n, z=1.96):
    if not n: return (np.nan, np.nan)
    p = k / n; d = 1 + z * z / n; c = p + z * z / 2 / n; h = z * np.sqrt(p * (1 - p) / n + z * z / 4 / n / n); return round((c - h) / d * 100, 1), round((c + h) / d * 100, 1)

if __name__ == '__main__':
    G, M = model.table(); L = labels(G); st = L.y * 2 + (L['set'] == 'random')
    a, b = train_test_split(np.arange(len(L)), test_size=.4, random_state=7, stratify=st); tr, te = L.iloc[a], L.iloc[b]
    for kind in ('ET', 'LR'):
        p = cv(G, tr.y, st.iloc[a], kind); m = model.fit(G, tr.y, kind); q = model.score(m, G[G.id.isin(te.index)]).loc[te.index]
        for f in (.01, .02, .03):
            t = cut(p[tr.y == 0], f); h = q >= t
            for nm, k in (('all', te.y >= 0), ('9+', M.loc[te.index].n_good >= 9), ('random', te['set'] == 'random')):
                tp, fp, c, l = (h & k & (te.y == 1)).sum(), (h & k & (te.y == 0)).sum(), (k & (te.y == 1)).sum(), (k & (te.y == 0)).sum()
                print(kind, f, round(t, 2), nm, f'closed found {tp}/{c} {wilson(tp, c)}  live hidden {fp}/{l} {wilson(fp, l)}')
