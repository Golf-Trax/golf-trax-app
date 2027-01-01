"""cache.py MODEL OUTDIR SPLITFILE SPLITS [old]  -> probability maps per course and photo year (uint8), so that outline rules can be tried without the network."""
import os, sys, time
import numpy as np, pandas as pd
import infer2 as I
from prep import F, unjpg
net = I.load_model(sys.argv[1]); out = sys.argv[2]; os.makedirs(out, exist_ok=True); s = pd.read_parquet(F + sys.argv[3]); s = s[s.split.isin(sys.argv[4].split(','))]; t = time.time(); n = 0
for cid in s.course_id:
    a, b = f'{F}crs/{cid}.npz', f'{out}/{cid}.npz'
    if os.path.exists(b) or not os.path.exists(a): continue
    c = np.load(a); P = [I.predict(net, [unjpg(c, k)], c['dem']) for k in range(min(2, len(c['years'])))]; z = {f'p{k}': p for k, p in enumerate(P)}
    o = f'{F}old/{cid}.npz'
    if 'old' in sys.argv and os.path.exists(o):
        d = np.load(o)
        for k in range(len(d['years'])): z[f'p{k + 2}'] = I.predict(net, [unjpg(d, k)], c['dem'])
    np.savez_compressed(b[:-4] + '.tmp.npz', **{k: v // 4 * 4 for k, v in z.items()}); os.replace(b[:-4] + '.tmp.npz', b); n += 1
    if n % 20 == 0: print(n, round(time.time() - t), flush=True)
print('done', n)
