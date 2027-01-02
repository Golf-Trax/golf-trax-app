"""Choose open courses for training / validation and build their rasters.  dataset.py pick | build SPLIT NPROC"""
import json, os, resource, sys, time, multiprocessing as mp
os.environ.setdefault('OMP_NUM_THREADS', '1')
import numpy as np, pandas as pd, shapely
from pyproj import Transformer
import points as P
D, F = '/workspace/golfmap/data/', P.DATA + '/'


def pick(n_train=700, n_val=80, seed=7):
    c = pd.read_parquet(D + 'courses.parquet')
    t = Transformer.from_crs(4326, 5070, always_xy=True)
    c['x'], c['y'] = t.transform(c.lon.values, c.lat.values)
    # stay well away (3 km centre to centre) from every test course
    from scipy.spatial import cKDTree
    d = cKDTree(c.loc[c.set != 'open', ['x', 'y']].values).query(c[['x', 'y']].values)[0]
    o = c[(c.set == 'open') & c.has_laser & ~c.features_withheld & (d > 3000) & c.n_greens_drawn.isin([9, 10, 18, 19, 20, 27, 28, 36]) & c.area_ha.between(12, 320)].copy()
    feats = pd.read_parquet(D + 'features.parquet', columns=['course_id', 'class', 'duplicate'], filters=[('course_id', 'in', list(o.course_id))])
    n = feats[~feats.duplicate].groupby(['course_id', 'class']).size().unstack(fill_value=0)
    o = o.join(n[['fairway', 'bunker', 'tee']].add_prefix('n_'), on='course_id').fillna({'n_fairway': 0, 'n_bunker': 0, 'n_tee': 0})
    # split by 1 degree block, so that no validation course has a training neighbour next door
    blk = (np.floor(o.lon).astype(int) * 1000 + np.floor(o.lat).astype(int))
    rng = np.random.default_rng(seed)
    u = np.sort(blk.unique()); val = set(rng.permutation(u)[:len(u) // 7])
    o['split'] = np.where(blk.isin(val), 'val', 'train')
    # spread over states: at most a square-root share each
    o['r'] = rng.random(len(o))
    o['rank'] = o.sort_values('r').groupby(['split', 'state']).cumcount() / np.sqrt(o.groupby(['split', 'state']).r.transform('size'))
    full = (o.n_fairway >= .7 * o.n_greens_drawn) & (o.n_tee >= o.n_greens_drawn)     # training wants well drawn courses
    tr = o[(o.split == 'train') & full].sort_values('rank').head(n_train)
    va = o[o.split == 'val'].sort_values('rank').head(n_val)                          # validation: no quality filter
    s = pd.concat([tr, va])
    und = set(json.load(open(D + 'undrawn40.json'))['course_ids']); s = s[~s.course_id.isin(und)]      # never used for anything here
    s.drop(columns=['x', 'y', 'r']).to_parquet(F + 'split.parquet')
    print(len(o), s.groupby('split').agg(n=('state', 'size'), states=('state', 'nunique'), greens=('n_greens_drawn', 'sum'), ha=('area_ha', 'mean')))


def one(a):
    cid, poly = a
    resource.setrlimit(resource.RLIMIT_AS, (5 << 30, 5 << 30))      # fail one course rather than the machine
    path = f'{F}ras/{cid}.npz'
    if os.path.exists(path):
        return cid, 'have'
    try:
        r, m = P.course_rasters(shapely.from_wkb(poly))
        if r is None:
            return cid, m['err']
        P.save(path[:-4] + '.tmp.npz', r, m); os.replace(path[:-4] + '.tmp.npz', path)
        return cid, {k: m[k] for k in ('project', 'year', 'density', 'mb', 't_index', 't_fetch', 't_raster', 'used')}
    except Exception as e:
        return cid, f'{type(e).__name__}: {e}'[:200]


if __name__ == '__main__':
    if sys.argv[1] == 'pick':
        pick()
    else:
        s = pd.read_parquet(F + 'split.parquet'); s = s[s.split == sys.argv[2]]
        os.makedirs(F + 'ras', exist_ok=True); t = time.time()
        with mp.get_context('fork').Pool(int(sys.argv[3]), maxtasksperchild=8) as p, open(F + 'build.log', 'a') as log:
            for k, r in enumerate(p.imap_unordered(one, list(zip(s.course_id, s.polygon))), 1):
                print(json.dumps(r), file=log, flush=True)
                if k % 20 == 0: print(k, len(s), round(time.time() - t), flush=True)
