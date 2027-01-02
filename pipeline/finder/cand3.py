"""cand3.py PROBDIR SPLITFILE SPLITS OUT.pkl [NPROC] [r2]  -> candidates, other shapes and drawn truth per course, from cached probabilities ('r2': by the round 2 rules, for comparison)."""
import os, pickle, sys
import numpy as np, pandas as pd, shapely
from multiprocessing import get_context
import outline2, outline3 as O
from prep import F, Grid, best_project, norm_photo, unjpg
bp = {}; G = {}; PD = ''; OLD = 'r2' in sys.argv; YEARS = int(os.environ.get('YEARS', 2))          # 3: one older photo year as well


def one(a):
    cid, state, w = a; poly = shapely.from_wkb(w); g = Grid(poly, bp.get(cid)); cl, ge = G.get(cid, ([], [])); U = [shapely.make_valid(g.utm(shapely.from_wkb(x))) for x in ge]
    r = dict(id=cid, state=state, zone=g.zone, poly=g.poly, cand=[], tees=[], fw=[], bk=[], wt=[], years=[], **{k: [u for u, c in zip(U, cl) if c == k and u.area > 0] for k in ('green', 'fairway', 'tee', 'bunker')}); f = f'{PD}/{cid}.npz'
    if os.path.exists(f):
        z = np.load(f); c = np.load(f'{F}crs/{cid}.npz'); d = (c['dem'][5].astype('f4') - 128) / 31 * 15; Y = [z[f'p{k}'] for k in range(min(2, len(c['years'])))]; ph = [norm_photo(unjpg(c, k), d) for k in range(len(Y))]
        if YEARS == 3 and 'p2' in z: Y.append(z['p2']); ph.append(norm_photo(unjpg(np.load(f'{F}old/{cid}.npz'), 0), d))
        r['years'] = c['years'].tolist()[:2]; r['cand'] = [q for q in (outline2.greens(np.mean(Y, 0).astype('u1'), g) if OLD else O.greens(Y, g, ph, c['dem'])) if q['poly'].distance(g.poly) < 15]; o = O.others(np.mean(Y, 0), g); r.update(tees=o['tee'], fw=o['fairway'], bk=o['bunker'], wt=o['water'])
    return r


if __name__ == '__main__':
    PD = sys.argv[1]; s = pd.read_parquet(F + sys.argv[2]); s = s[s.split.isin(sys.argv[3].split(','))]; G = pickle.load(open(F + sys.argv[2][:-8] + '.outlines.pkl', 'rb')); bp = best_project(); import prep; prep.mapper.tiles()
    with get_context('fork').Pool(int(sys.argv[5]) if len(sys.argv) > 5 else 2) as p: out = p.map(one, list(zip(s.course_id, s.state, s.polygon)), chunksize=3)
    pickle.dump(out, open(sys.argv[4], 'wb')); print(len(out), 'courses', sum(len(r['cand']) for r in out), 'candidates', sum(not r['years'] for r in out), 'without photos')
