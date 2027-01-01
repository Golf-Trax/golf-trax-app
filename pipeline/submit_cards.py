"""Yardages for the printed-card test: python submit_cards.py <finished courses> <submission folder>"""
import datetime, hashlib, json, os, sys
import numpy as np, pyarrow.parquet as pq, shapely
from shapely.geometry import LineString, Polygon
from pyproj import Transformer
import holes, mapper
xy = lambda p: np.array(p, float).reshape(-1, 2) / 10
src, out = sys.argv[1:3]; os.makedirs(out + '/yardage', exist_ok=True)
ids = [c['course_id'] for c in pq.read_table(f'{mapper.D}/courses.parquet', columns=['course_id', 'set']).to_pylist() if c['set'] == 'card']
for i in ids:
    f = f'{src}/{i}.json'
    if not os.path.exists(f):
        print('no map', i); continue
    m = json.load(open(f)); tr = Transformer.from_crs(26900 + m['o'][0], 4326, always_xy=True).transform; H = []
    for h in m.get('holes', []):
        L = xy(h['l']) if h.get('l') else None
        if L is None or len(L) < 2:
            continue
        green, T = Polygon(xy(m['greens'][h['g']]['p'])).buffer(0), []
        for t in h['t']:
            p = np.array([t['x'], t['y']]) / 10
            r = holes.fmb(LineString(L), green, at=tuple(p))
            lon, lat = tr(*(p + m['o'][1:]))
            T.append({'lon': lon, 'lat': lat, 'front': r[0], 'middle': r[1], 'back': r[2]})
        T.sort(key=lambda t: -t['middle'])
        for k, t in enumerate(T, 1):
            t.update(tee_id=f'{k}', rank=k)
        H.append({'hole': h.get('n'), 'layout': h.get('loop'), 'tees': T})
    json.dump({'holes': H}, open(f'{out}/yardage/{i}.json', 'w'))
    print(i[:8], len(H), sum(h['hole'] is not None for h in H), round(sum(h['tees'][0]['middle'] for h in H if h['tees'])))
code = b''.join(open(x, 'rb').read() for x in (mapper.__file__, holes.__file__, __file__))
json.dump({'method': 'mapper + holes.py, drawn outlines', 'time': datetime.datetime.now(datetime.UTC).isoformat(), 'code_sha256': hashlib.sha256(code).hexdigest()}, open(out + '/manifest.json', 'w'))
