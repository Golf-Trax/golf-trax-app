"""apply.py fit   : fit on every labelled course, check the threshold by cross-validation, save out/closed/model.pkl
apply.py        : score every measured course -> data/closed.parquet (course_id, score, closed, year, source, n_greens, note, by_eye: what a look by eye at the photo said, where there was one; closed is the check's own answer). Run it again whenever measure.py has done more."""
import os, sys, pickle, numpy as np, pandas as pd, model
from test import labels, cv
R = os.environ.get('GOLFMAP', '/workspace/golfmap') + '/'; K = R + 'out/closed/model.pkl'
# Score 0. Chosen on out-of-fold scores weighted back to all 9+ green found_maps: about 0.3% of live courses reach 0, about 1% reach -0.1.
T = 0.

def fit():
    G, M = model.table(); L = labels(G); p = cv(G, L.y, L.y * 2 + (L['set'] == 'random')); t = T
    pickle.dump({'model': model.fit(G, L.y), 'threshold': t, 'cols': model.COLS, 'n_closed': int(L.y.sum()), 'n_live': int((L.y == 0).sum())}, open(K, 'wb'))
    print('threshold', round(t, 3), 'closed/live labels', L.y.sum(), (L.y == 0).sum(), 'found in cross-validation', round((p[L.y == 1] >= t).mean(), 3)); return p, L, t

def apply():
    k = pickle.load(open(K, 'rb')); assert k['cols'] == model.COLS
    G, M = model.table(); s = model.score(k['model'], G); M['score'] = s.reindex(M.index)
    D = pd.DataFrame({'course_id': M.index, 'score': M.score.round(3).values, 'closed': (M.score >= k['threshold']).values, 'year': M.year.astype('Int64').values, 'source': M.src.values, 'n_greens': M.n.values,
                      'note': np.where(M.year.isna(), 'no photo', np.where(M.score.isna(), 'no green could be judged', ''))})
    E = pd.read_csv(R + 'data/closed_labels.csv').drop_duplicates('id', keep='last').set_index('id').lab
    D['by_eye'] = D.course_id.map(E).map({'a': 'not a course', 'b': 'closed', 'c': 'live', 'd': 'live', 'e': 'live', 'g': 'unclear'}).fillna('')
    gone = (D.closed & (D.by_eye != 'live')) | D.by_eye.isin(['closed', 'not a course'])          # a look by eye beats the check
    open(R + 'data/closed_ids.txt', 'w').write('\n'.join(D.course_id[gone]))
    D.to_parquet(R + 'data/closed.parquet', index=False); D['nine'] = (M.n_good >= 9).values
    print(D.groupby(['source', 'nine']).closed.agg(['size', 'sum', 'mean']).round(4), D.note.value_counts().to_dict(), sep='\n')

if __name__ == '__main__':
    if sys.argv[1:] == ['fit']: fit()
    apply()
