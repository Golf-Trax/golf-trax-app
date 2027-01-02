"""evaluate.py MODEL.pt [NAME]  -> predictions for the validation split and the sealed test's scores on it"""
import json, os, pickle, sys, time
import numpy as np, pandas as pd, shapely, torch
import infer as I, score as S, features as FE, points as P
from make_feats import utm
from photos import grid
D, F = '/workspace/golfmap/data/', P.DATA + '/'


def main(model, mode='both', tta=1):
    net = I.load_model(model); s = pd.read_parquet(F + 'split.parquet'); s = s[s.split == 'val']
    if os.environ.get('LIMIT'): s = s.head(int(os.environ['LIMIT']))
    f = pd.read_parquet(D + 'features.parquet', columns=['course_id', 'class', 'geometry', 'duplicate'], filters=[('course_id', 'in', list(s.course_id)), ('class', 'in', ['green', 'fairway', 'tee'])])
    out, t = [], time.time()
    for r in s.itertuples():
        a = f'{F}pho/{r.course_id}.npz'; fe = f'{F}feat/{r.course_id}.npz'
        g = f[f.course_id == r.course_id]; rec = dict(id=r.course_id, state=r.state, N=r.n_greens_drawn, cand=[])
        zone = int((shapely.from_wkb(r.polygon).centroid.x + 180) // 6) + 1; T = utm(zone); rec['poly'] = T(shapely.from_wkb(r.polygon))
        if os.path.exists(fe):
            X = np.load(fe)['X']; b = grid(shapely.from_wkb(r.polygon))[1]; ph = np.load(a) if os.path.exists(a) else None; rec['years'] = ph['years'].tolist() if ph else []
            rec['cand'] = I.outlines(I.predict_years(net, ph['P'] if ph else None, X, laser=mode != 'photo', photo=mode != 'laser', tta=tta), b)
        for k in ('green', 'fairway', 'tee'): rec[k] = [q for q in (T(shapely.from_wkb(w)) for w in g[g['class'] == k].geometry) if q.area > 0]
        out.append(rec)
    print('sec/course', round((time.time() - t) / len(out), 2)); pickle.dump(out, open(model[:-3] + f'.{mode}.pkl', 'wb'))
    table(out)


def table(out, key=lambda c: c['mean']):
    for thr in (.35, .45, .5, .55, .6, .65, .7, .75):
        rs = [S.course(r['green'], [c['poly'] for c in r['cand'] if key(c) > thr], r['fairway'], r['tee']) for r in out]
        print(thr, json.dumps(S.summary(rs)), flush=True)


if __name__ == '__main__':
    for mode in (sys.argv[2].split(',') if len(sys.argv) > 2 else ['both']):
        print(mode); main(sys.argv[1], mode)
