"""The independent test: 126 courses drawn by score band from courses never labelled before the model and threshold were fixed, then judged by eye with scores hidden.
Counts for finder maps with 9+ good greens are weighted back to the whole pool. Draws come from Beta posteriors."""
import os, numpy as np, pandas as pd
from test import wilson
R = os.environ.get('GOLFMAP', '/workspace/golfmap') + '/'; O = R + 'out/closed/'
q = pd.read_csv(O + 'final.csv'); p = pd.read_csv(O + 'final_pool.csv'); L = pd.read_csv(R + 'data/closed_labels.csv').set_index('id').lab
q['c'] = q.id.map(L).isin(['a', 'b']); q['l'] = q.id.map(L) == 'd'; q['nine'] = q.n_good >= 9
for (s, n), g in q[q.b == 'flag'].groupby(['src', 'nine']): print('hidden maps', s, '9+' if n else '<9', 'closed', g.c.sum(), 'live', g.l.sum(), 'unclear', len(g) - g.c.sum() - g.l.sum(), wilson(g.c.sum(), (g.c | g.l).sum()))
n = p[(p.src == 'found_maps') & p.nine].groupby('b').size(); g = q[(q.src == 'found_maps') & q.nine]; rng = np.random.default_rng(0)
band = {b: (x.c.sum(), x.l.sum()) for b, x in g.groupby('b')}; band['lo'] = (1, 88)  # lowest band: 1 closed among 89 random-sample courses scored out of fold below -1.5
C = {b: n[b] * rng.beta(c + .5, l + .5, 20000) for b, (c, l) in band.items()}; tot = sum(C.values()); live = n.sum() - tot
pt = {b: n[b] * c / (c + l) for b, (c, l) in band.items()}; T = sum(pt.values())
f = lambda a: np.round(np.percentile(a, [2.5, 97.5]) * 100, 1)
print('closed found', round(pt['flag'] / T * 100), f(C['flag'] / tot), ' live hidden %', round((n['flag'] - pt['flag']) / (n.sum() - T) * 100, 2), f((n['flag'] - C['flag']) / live), ' closed share %', round(T / n.sum() * 100, 1), f(tot / n.sum()))
