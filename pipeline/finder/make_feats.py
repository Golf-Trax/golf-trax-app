"""ras/*.npz + drawn outlines -> feat/*.npz (inputs X, labels Y, loss mask M).  make_feats.py"""
import json, os, pickle, sys, time
import numpy as np, pandas as pd, shapely
from pyproj import Transformer
import points as P, features as FE
from photos import grid
D, F = '/workspace/golfmap/data/', P.DATA + '/'


def utm(zone):
    t = Transformer.from_crs(4326, 26900 + zone, always_xy=True)
    return lambda g: shapely.make_valid(shapely.transform(g, lambda c: np.stack(t.transform(c[:, 0], c[:, 1]), 1)))


def cache_outlines(s, gp):
    f = pd.read_parquet(D + 'features.parquet', columns=['course_id', 'class', 'geometry', 'duplicate'], filters=[('course_id', 'in', list(s.course_id)), ('class', 'in', list(FE.CLASS_OF))])
    f = f[~f.duplicate]; G = {k: (list(g['class']), list(g.geometry)) for k, g in f.groupby('course_id')}
    pickle.dump(G, open(gp, 'wb'))


def main():
    """Keeps going until dataset.py has finished; a course whose laser build failed gets blank laser channels."""
    s = pd.read_parquet(F + 'split.parquet').sort_values('split', ascending=False, kind='stable')
    gp = F + 'outlines.pkl'                     # cached: reading the big file takes 2 GB
    if not os.path.exists(gp):
        if os.fork() == 0:
            cache_outlines(s, gp); os._exit(0)
        os.wait()
    G = pickle.load(open(gp, 'rb'))
    os.makedirs(F + 'feat', exist_ok=True); os.makedirs(F + 'featp', exist_ok=True)
    while True:
        busy = bool(os.popen('pgrep -f "[d]ataset.py build"').read()); new = 0
        bad = {json.loads(l)[0] for l in open(F + 'build.log') if '{' not in l and 'Memory' not in l and '"have"' not in l}
        for r in s.itertuples():
            a, b = f'{F}ras/{r.course_id}.npz', f'{F}feat/{r.course_id}.npz'
            if os.path.exists(b): continue
            if not (os.path.exists(a) or r.course_id in bad):       # laser not read yet: photo-only stand-in for training
                b = b.replace('/feat/', '/featp/')
                if os.path.exists(b) or not os.path.exists(f'{F}pho/{r.course_id}.npz'): continue
            zone, bounds, _ = grid(shapely.from_wkb(r.polygon)); T = utm(zone); pg = T(shapely.from_wkb(r.polygon))
            cl, ge = G.get(r.course_id, ([], []))
            X = FE.feats(P.load(a)[0], bounds, pg) if os.path.exists(a) else FE.blank(bounds, pg)
            Y, M, d = FE.labels([T(shapely.from_wkb(g)) for g in ge], cl, bounds, pg)
            np.savez_compressed(b[:-4] + '.tmp.npz', X=X, Y=Y, M=M, drawn=d); os.replace(b[:-4] + '.tmp.npz', b); new += 1
        if not busy: break
        time.sleep(10)


if __name__ == '__main__':
    main()
