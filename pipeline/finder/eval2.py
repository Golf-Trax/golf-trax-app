"""eval2.py MODEL SPLIT[,SPLIT] [photo|heights0]  -> MODEL.SPLIT.pkl with candidates, context shapes and truth; prints the raw score"""
import json, os, pickle, sys, time
import numpy as np, pandas as pd, shapely, torch
import infer2 as I, outline2 as O, score as S
from prep import F, Grid, best_project, unjpg


def main(model, split, mode=''):
    net = I.load_model(model); s = pd.read_parquet(F + 'split2.parquet'); s = s[s.split == split]; G = pickle.load(open(F + 'split2.outlines.pkl', 'rb')); bp = best_project(); out = []; t = time.time(); px = np.zeros((5, 3)); tt = 0
    if os.environ.get('LIMIT'): s = s.head(int(os.environ['LIMIT']))
    for r in s.itertuples():
        poly = shapely.from_wkb(r.polygon); g = Grid(poly, bp.get(r.course_id)); cl, ge = G.get(r.course_id, ([], [])); U = [shapely.make_valid(g.utm(shapely.from_wkb(w))) for w in ge]
        rec = dict(id=r.course_id, state=r.state, zone=g.zone, poly=g.poly, cand=[], tees=[], fw=[], bk=[], years=[], **{k: [u for u, c in zip(U, cl) if c == k and u.area > 0] for k in ('green', 'fairway', 'tee', 'bunker')}); f = f'{F}crs/{r.course_id}.npz'
        if os.path.exists(f):
            c = np.load(f); rec['years'] = c['years'].tolist(); t1 = time.time(); ph = [unjpg(c, n) for n in range(len(rec['years']))]
            p = I.predict(net, ph[:1] if mode == 'one' else ph, c['dem'], no_dem=mode == 'photo'); rec['cand'] = O.greens(p, g); o = O.others(p, g); rec['tees'], rec['fw'], rec['bk'], rec['wt'] = o['tee'], o['fairway'], o['bunker'], o['water']; tt += time.time() - t1
            M = c['M'].repeat(2, 0).repeat(2, 1) > 0
            for k in range(5):
                if c['drawn'][k]: a, b = (p[k] > 128) & M, (c['Y'][k] > 128) & M; px[k] += [(a & b).sum(), a.sum(), b.sum()]
        out.append(rec)
    pickle.dump(out, open(f'{model[:-3]}.{split}{mode}.pkl', 'wb')); print(split, mode, len(out), 'courses; infer+outline s/course', round(tt / len(out), 2), 'no data', sum(not r['years'] for r in out))
    print('pixel precision/recall', {k: [round(v[0] / max(v[1], 1), 2), round(v[0] / max(v[2], 1), 2)] for k, v in zip(('green', 'fairway', 'bunker', 'tee', 'water'), px)})
    a = b = n = 0
    for r in out:
        for x in r['tee']: n += 1; a += any(x.distance(y) < 3 for y in r['tees'])
    print('drawn tees with a predicted tee on them', round(a / max(n, 1), 3)); table(out)


def table(out, key='mean', thr=(.3, .4, .5, .6, .7)):
    for t in thr: print(t, json.dumps(S.summary([S.course(r['green'], [c['poly'] for c in r['cand'] if c[key] > t], r['fairway'], r['tee']) for r in out])), flush=True)


if __name__ == '__main__':
    for k in sys.argv[2].split(','): main(sys.argv[1], k, sys.argv[3] if len(sys.argv) > 3 else '')
