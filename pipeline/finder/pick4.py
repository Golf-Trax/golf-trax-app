"""120 fresh, fully drawn open courses (fixed seed) for the fill test: in map blocks with no training course, never used before, no sign of a missing green.  -> split4.parquet"""
import json, pickle
import numpy as np, pandas as pd
from pyproj import Transformer
from scipy.spatial import cKDTree
from prep import D, F, CLASS_OF
c = pd.read_parquet(D + 'courses.parquet'); c['x'], c['y'] = Transformer.from_crs(4326, 5070, always_xy=True).transform(c.lon.values, c.lat.values); k = pd.read_parquet(D + 'closed.parquet')
bad = (c.set != 'open') | c.course_id.isin(json.load(open(D + 'undrawn40.json'))['course_ids']); d = cKDTree(c.loc[bad, ['x', 'y']].values).query(c[['x', 'y']].values)[0]; blk = lambda t: np.floor(t.lon).astype(int) * 1000 + np.floor(t.lat).astype(int)
s1, s2, s3 = (pd.read_parquet(F + f'split{i}.parquet') for i in ('', 2, 3)); tr = set().union(*(blk(s[s.split == 'train']) for s in (s1, s2, s3))); used = set().union(*(s.course_id for s in (s1, s2, s3))); want = json.load(open(F + 'r3/fill_ids.json'))
o = c[~bad & c.has_laser & ~c.features_withheld & (d > 3000) & (c.state != 'HI') & c.area_ha.between(10, 350) & ~c.course_id.isin(used | set(want) | set(k.course_id[k.closed])) & c.n_greens_drawn.isin([9, 10, 18, 19, 20, 27, 28, 29, 36, 37, 38])]
o = o[~blk(o).isin(tr)]; print('pool', len(o)); o = o.sample(120, random_state=44).copy(); o['split'] = np.where(np.arange(120) % 2, 'hideA', 'hideB'); o.drop(columns=['x', 'y']).to_parquet(F + 'split4.parquet'); print(o.state.nunique(), 'states', o.n_greens_drawn.sum(), 'greens')
f = pd.read_parquet(D + 'features.parquet', columns=['course_id', 'class', 'geometry', 'duplicate'], filters=[('class', 'in', list(CLASS_OF))]); f = f[~f.duplicate & f.course_id.isin(o.course_id)]; pickle.dump({i: (list(g['class']), list(g.geometry)) for i, g in f.groupby('course_id')}, open(F + 'split4.outlines.pkl', 'wb'))
