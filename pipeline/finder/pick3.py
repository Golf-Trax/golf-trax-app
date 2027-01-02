"""Round 3 course lists (fixed seed): more training courses, and two fresh validation sets in map blocks no training course has ever been in.
  val3   scored for old against new     final3  opened once, at the very end"""
import json, pickle, sys
import numpy as np, pandas as pd
from pyproj import Transformer
from scipy.spatial import cKDTree
from prep import D, F, CLASS_OF
c = pd.read_parquet(D + 'courses.parquet'); c['x'], c['y'] = Transformer.from_crs(4326, 5070, always_xy=True).transform(c.lon.values, c.lat.values)
und = set(json.load(open(D + 'undrawn40.json'))['course_ids']); bad = (c.set != 'open') | c.course_id.isin(und); seen = set()
d = cKDTree(c.loc[bad, ['x', 'y']].values).query(c[['x', 'y']].values)[0]
o = c[~bad & c.has_laser & ~c.features_withheld & (d > 3000) & ~c.state.isin(['HI']) & (c.n_greens_drawn >= 7) & c.area_ha.between(10, 350)].copy()
f = pd.read_parquet(D + 'features.parquet', columns=['course_id', 'class', 'geometry', 'duplicate', 'source_tags'], filters=[('class', 'in', list(CLASS_OF))]); f = f[~f.duplicate & f.course_id.isin(o.course_id)]
n = f.groupby(['course_id', 'class']).size().unstack(fill_value=0)
for k in ('fairway', 'tee', 'bunker'): o['n_' + k] = o.course_id.map(n[k]).fillna(0)
g = f[f['class'] == 'green']; odd = set(g.course_id[g.source_tags.str.contains('"surface": "(?:sand|dirt|gravel|compacted|ground|fine_gravel|unpaved)', case=False, na=False)])
blk = lambda t: np.floor(t.lon).astype(int) * 1000 + np.floor(t.lat).astype(int)
o['blk'] = blk(o); s1, s2 = pd.read_parquet(F + 'split.parquet'), pd.read_parquet(F + 'split2.parquet'); tuned = s2[s2.split != 'train']
trained = set(blk(s1[s1.split == 'train'])) | set(blk(s2[s2.split == 'train'])); fresh = set(blk(s2[s2.split == 'val2'])) - trained
used = set(s1.course_id) | set(s2.course_id); rng = np.random.default_rng(33); o['r'] = rng.random(len(o))
v = o[o.blk.isin(fresh) & ~o.course_id.isin(used) & o.n_greens_drawn.isin([9, 10, 18, 19, 20, 27, 28, 36, 37, 38])].copy(); v['rank'] = v.sort_values('r').groupby('state').cumcount() / np.sqrt(v.groupby('state').r.transform('size')); v = v.sort_values('rank').head(240)
pick = rng.permutation(len(v)) < 120; v['split'] = np.where(pick, 'val3', 'final3'); print('fresh pool', o.blk.isin(fresh).sum())
ok = o[~o.blk.isin(fresh | set(blk(tuned))) & ~o.course_id.isin(tuned.course_id)].copy(); ok['split'] = 'train'; old = s2[s2.split == 'train'].course_id
import os; have = {x[:-4] for x in os.listdir(F + 'crs')}; ok = ok[~ok.course_id.isin(have)]
sand = ok[ok.course_id.isin(odd)]; rest = ok[ok.course_id.isin(old)]
plains = ok[~ok.course_id.isin(old) & ok.n_greens_drawn.between(7, 11) & ok.state.isin(['KS', 'NE', 'SD', 'ND', 'IA', 'MO', 'OK', 'TX', 'MT', 'MN', 'WY', 'CO', 'NM', 'AR', 'IL'])].sort_values('r').head(260)
dry = ok[~ok.course_id.isin(old) & ~ok.course_id.isin(plains.course_id) & ok.state.isin(['NM', 'AZ', 'NV', 'UT', 'CA', 'TX', 'ID', 'WA', 'OR', 'CO', 'WY', 'MT', 'OK'])].sort_values('r').head(160)
t = pd.concat([plains, dry]).sample(frac=1, random_state=1); a, b = rest.sample(frac=1, random_state=2), t; k = np.argsort(np.r_[np.arange(len(a)) / len(a), np.arange(len(b)) / len(b)], kind='stable'); t = pd.concat([a, b]).iloc[k]
L = pd.concat([sand, t.head(150), v, t.iloc[150:]]).drop_duplicates('course_id').drop(columns=['x', 'y', 'r']); assert not set(L[L.split != 'train'].course_id) & used
L.to_parquet(F + 'split3.parquet'); print(L.groupby('split').agg(n=('state', 'size'), st=('state', 'nunique'), g=('n_greens_drawn', 'sum')), 'sand tagged', len(sand), 'plains', len(plains), 'dry', len(dry))
f = f[f.course_id.isin(L.course_id)]; pickle.dump({k: (list(g['class']), list(g.geometry)) for k, g in f.groupby('course_id')}, open(F + 'split3.outlines.pkl', 'wb'))
