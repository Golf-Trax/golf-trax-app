"""The check itself. Each green gets a chance of being 'not kept up' from 13 signals; a course's score is the mean of the log-odds over its greens.

table()  reads out/closed/feat/*.json into one row per green.
fit()/score() train and apply. Labels: data/closed_labels.csv (id, src, lab, set): a = not a course, b = closed, c/d/e = live, g = unclear (not used)."""
import json, os, numpy as np, pandas as pd
from sklearn.ensemble import ExtraTreesClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.impute import SimpleImputer
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
R = os.environ.get('GOLFMAP', '/workspace/golfmap') + '/'; O = R + 'out/closed/feat/'
COLS = ['edge', 'rough_in', 'sep', 'rough_ratio', 'ndvi_in', 'dred', 'dndvi', 'a_dbright', 'rough_ring', 'c_dred', 'c_dndvi', 'tree', 'red_in']

def table(ids=None):
    rows, meta = [], []
    for f in sorted(os.listdir(O)):
        if not f.endswith('.json') or (ids is not None and f[:-5] not in ids): continue
        d = json.load(open(O + f)); g = d.get('greens') or []
        meta.append({'id': d['id'], 'src': d['src'], 'state': d.get('state'), 'year': d.get('year'), 'n': len(g), **(d.get('course') or {})})
        rows += [dict(x, id=d['id']) for x in g]
    G = pd.DataFrame(rows)
    for c in ('rough_in', 'rough_ratio', 'sep', 'edge', 'rough_ring'): G[c] = np.log(G[c] + .05)
    G['a_dbright'] = G.dbright.abs()
    for c in ('dred', 'dndvi'): G['c_' + c] = G[c] - G['o_' + c]
    return G, pd.DataFrame(meta).set_index('id')

def make(kind='ET'):
    m = ExtraTreesClassifier(400, min_samples_leaf=8, max_features=.4, random_state=0, n_jobs=1) if kind == 'ET' else make_pipeline(StandardScaler(), LogisticRegression(C=.3, max_iter=500))
    return make_pipeline(SimpleImputer(strategy='median'), m)

def fit(G, y, kind='ET'):
    """y: Series id -> 0/1. Every course counts the same however many greens it has; closed ones together count half as much as live ones."""
    g = G[G.id.isin(y.index)]; t = y.loc[g.id].values
    w = (1 / g.groupby('id').id.transform('size')).values * np.where(t == 1, (y == 0).sum() / y.sum() / 2, 1)
    m = make(kind); last = m.steps[-1][0]
    return m.fit(g[COLS], t, **({last + '__sample_weight': w} if kind == 'ET' else {'pipeline__logisticregression__sample_weight': w}))

def score(m, G):
    p = m.predict_proba(G[COLS])[:, 1]
    return pd.Series(np.log((p + 1e-3) / (1 - p + 1e-3)), index=G.id.values).groupby(level=0).mean()
