"""pull.py list.csv : photos for the maps listed (id, src). One process, 6 threads, resumable."""
import sys, os, json, time, pandas as pd, numpy as np
from concurrent.futures import ThreadPoolExecutor
import shots
R = os.environ.get('GOLFMAP', '/workspace/golfmap') + '/'; D = R + 'out/closed/shots/'; os.makedirs(D, exist_ok=True)
def one(r):
    f = D + r.id + '.npz'
    if os.path.exists(f): return
    t = time.time()
    try:
        o = shots.grab(json.load(open(f'{R}out/{r.src}/{r.id}.json')))
        if o is None: print(r.id, 'no photo', flush=True); return
        np.savez(f + '.tmp.npz', **o); os.rename(f + '.tmp.npz', f); print(r.id, round(time.time() - t, 1), o['year'], o.get('year_old'), o['wide'].shape, flush=True)
    except Exception as e: print(r.id, 'ERR', str(e)[:200].split('?')[0], flush=True)
if __name__ == '__main__':
    with ThreadPoolExecutor(6) as p: list(p.map(one, pd.read_csv(sys.argv[1]).itertuples()))
