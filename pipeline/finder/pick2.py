"""Round 2 course lists: train, cal (second stage), val2 (fresh, scored once at the end). Old val stays as a development set."""
import json, pickle, sys
import numpy as np, pandas as pd
from pyproj import Transformer
from scipy.spatial import cKDTree
sys.path.insert(0, '..'); import holes
from prep import D, F, CLASS_OF
c = pd.read_parquet(D + 'courses.parquet'); c['x'], c['y'] = Transformer.from_crs(4326, 5070, always_xy=True).transform(c.lon.values, c.lat.values)
und = set(json.load(open(D + 'undrawn40.json'))['course_ids']); bad = (c.set != 'open') | c.course_id.isin(und)
d = cKDTree(c.loc[bad, ['x', 'y']].values).query(c[['x', 'y']].values)[0]
o = c[~bad & c.has_laser & ~c.features_withheld & (d > 3000) & c.n_greens_drawn.isin([9, 10, 18, 19, 20, 27, 28, 36, 37, 38]) & c.area_ha.between(10, 350)].copy()
f = pd.read_parquet(D + 'features.parquet', columns=['course_id', 'class', 'geometry', 'duplicate'], filters=[('course_id', 'in', list(o.course_id)), ('class', 'in', list(CLASS_OF))]); f = f[~f.duplicate]
n = f.groupby(['course_id', 'class']).size().unstack(fill_value=0)
for k in ('fairway', 'tee', 'bunker'): o['n_' + k] = o.course_id.map(n[k]).fillna(0)
o['blk'] = np.floor(o.lon).astype(int) * 1000 + np.floor(o.lat).astype(int)
s1 = pd.read_parquet(F + 'split.parquet'); b1 = np.floor(s1.lon).astype(int) * 1000 + np.floor(s1.lat).astype(int)
trb, vab = set(b1[s1.split == 'train']), set(b1[s1.split == 'val'])
rng = np.random.default_rng(11); o['r'] = rng.random(len(o)); free = [b for b in o.blk.unique() if b not in trb and b not in vab]; free = list(rng.permutation(free)); print('free blocks', len(free), 'courses', o.blk.isin(free).sum())
v2b = set(free[:int(len(free) * .65)])
o['split'] = np.where(o.blk.isin(v2b), 'val2', np.where(o.blk.isin(vab), 'cal', 'train'))
o.loc[o.course_id.isin(s1[s1.split == 'val'].course_id), 'split'] = 'val'
o['rank'] = o.sort_values('r').groupby(['split', 'state']).cumcount() / np.sqrt(o.groupby(['split', 'state']).r.transform('size'))
o['have'] = o.course_id.isin(s1.course_id)
q = (o.n_fairway >= .6 * o.n_greens_drawn) & (o.n_tee >= o.n_greens_drawn)
try: hf = o.course_id.map(holes.fold)
except Exception as e: hf = None; print(e)
print('holes fold', None if hf is None else hf.value_counts().to_dict())
v = o[o.split == 'val2'].sort_values('rank').head(120); cal = o[o.split == 'cal'].sort_values('rank').head(110)
tr = o[(o.split == 'train') & q].sort_values(['rank']).head(2000); dev = o[o.split == 'val']
# order of download: a first slice of training, then dev, cal, val2, then the rest of training
L = pd.concat([tr.head(350), dev, cal, v, tr.iloc[350:]]).drop(columns=['x', 'y', 'r'])
L.to_parquet(F + 'split2.parquet'); print(L.groupby('split').agg(n=('state', 'size'), st=('state', 'nunique'), g=('n_greens_drawn', 'sum')))
f = f[f.course_id.isin(L.course_id)]; pickle.dump({k: (list(g['class']), list(g.geometry)) for k, g in f.groupby('course_id')}, open(F + 'split2.outlines.pkl', 'wb'))
