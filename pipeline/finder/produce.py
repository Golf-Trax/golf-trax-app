"""Production run: course polygons -> /out/found/<id>.geojson, resumable.
  produce.py fetch SELECTION OUT NTHREADS PART/PARTS      downloads photos and heights into a small queue folder
  produce.py find  SELECTION OUT MODEL.pt                 reads the queue, writes one file per course (atomic), deletes the download
  produce.py one   course.geojson out.geojson MODEL.pt    a single course from its polygon alone
Round 3: give a folder (model.pt, context.pkl, settings.json) in place of MODEL.pt, and set YEARS=3 and FINDER_QUEUE=<a folder of its own> for every step.
SELECTION: 'undrawn' (every open laser course with fewer than 9 drawn greens, never a test course) or a text file of course ids."""
import hashlib, json, os, sys, time
import numpy as np, shapely
from shapely.geometry import mapping, shape
import prep as P
F, D = P.F, P.D
Q = os.environ.get('FINDER_QUEUE', F + 'queue').rstrip('/') + '/'
YEARS = int(os.environ.get('YEARS', 2))      # newest photo years to read; round 3 was fitted with 3
BIG = float(os.environ.get('FINDER_MAX_MB', 'inf')) * 1e6      # a second finder leaves bigger downloads to the first: two big courses at once run out of memory
SHOW = .25           # confidence from which a green is shown; the rest come marked held_back


def selection(name):
    import pandas as pd
    c = pd.read_parquet(D + 'courses.parquet', columns=['course_id', 'polygon', 'set', 'has_laser', 'n_greens_drawn', 'state'])
    if name == 'undrawn':
        u = set(json.load(open(D + 'undrawn40.json'))['course_ids']); c = c[(c.set == 'open') & c.has_laser & (c.n_greens_drawn.fillna(99) < 9) & ~c.course_id.isin(u)]
        c = c.sort_values(['n_greens_drawn', 'course_id'])
    else: c = c.set_index('course_id').loc[open(name).read().split()].reset_index()
    return list(zip(c.course_id, c.polygon))


def read(poly, project, years=2):
    g = P.Grid(poly, project)
    if g.H * g.W > 14e6: return g, None, None, [], 'too spread out'
    ph = P.retry(lambda: P.photos(g, poly, years))
    with P.GATE: X, has = P.retry(lambda: P.dem_feats(g))
    return g, [a for _, a in ph], X, [int(y) for y, _ in ph], None if ph else 'no photo'


def find(net, g, photos, dem, years, meta):
    if isinstance(net, tuple): return find3(net, g, photos, dem, years, meta)
    import context, infer2, outline2
    p = infer2.predict(net, photos, dem); o = outline2.others(p, g)
    r = dict(cand=outline2.greens(p, g), zone=g.zone, poly=g.poly, tees=o['tee'], fw=o['fairway'], bk=o['bunker'], wt=o['water']); r['cand'] = [q for q in r['cand'] if q['poly'].distance(g.poly) < 15]
    context.judge(r); return collect(r, o, context.pick(r, .12), g, years, meta, SHOW)


def load(path):
    import infer2, pickle
    if not os.path.isdir(path): return infer2.load_model(path), [path, F + 'context.pkl']
    f = [f'{path}/{x}' for x in ('model.pt', 'context.pkl', 'settings.json')]; return (infer2.load_model(f[0]), pickle.load(open(f[1], 'rb')), json.load(open(f[2]))), f


def find3(M, g, photos, dem, years, meta):
    import context3, infer2, outline3
    net, ctx, z = M; Y = [infer2.predict(net, [a], dem) for a in photos]; o = outline3.others(np.mean(Y, 0), g); d = (dem[5].astype('f4') - 128) / 31 * 15
    r = dict(cand=outline3.greens(Y, g, [P.norm_photo(a, d) for a in photos], dem), zone=g.zone, poly=g.poly, tees=o['tee'], fw=o['fairway'], bk=o['bunker'], wt=o['water']); r['cand'] = [q for q in r['cand'] if q['poly'].distance(g.poly) < 15]
    context3.judge(r, ctx)
    for q in r['cand']: q['poly'] = max(getattr(b := q['poly'].buffer(z.get('grow', 0)), 'geoms', [b]), key=lambda p: p.area)
    return collect(r, o, context3.pick(r, z['keep']), g, years, meta, z['show'])


def collect(r, o, G, g, years, meta, show):
    fs = []
    ll = lambda s, tol: mapping(shapely.set_precision(g.lonlat(s.simplify(tol)), 1e-7))
    for i, q in enumerate(G, 1): fs.append(dict(type='Feature', geometry=ll(q['poly'], .12), properties={'class': 'green', 'green_id': f'g{i}', 'confidence': round(q['conf'], 3), 'kind': 'practice' if q.get('practice') else 'hole', 'held_back': bool(q['conf'] < show), 'area_m2': round(q['area'])}))
    for k, L in o.items(): fs += [dict(type='Feature', geometry=ll(s, .3), properties={'class': k, 'area_m2': round(s.area)}) for s in L if s.distance(g.poly) < 15]
    return dict(type='FeatureCollection', held_back=False, meta=dict(meta, photo_years=years, heights=g.project, shown=sum(q['conf'] >= show for q in G)), features=fs)


def write(path, j):
    with open(path + '.tmp', 'w') as f: json.dump(j, f, separators=(',', ':'))
    os.replace(path + '.tmp', path)


def fetch(sel, out, n, part):
    from concurrent.futures import ThreadPoolExecutor
    a, b = map(int, part.split('/')); os.makedirs(Q, exist_ok=True); os.makedirs(out, exist_ok=True); bp = P.best_project(); P.mapper.tiles()
    def one(j):
        cid, w = j; path = f'{out}/{cid}.geojson'; q = f'{Q}{cid}.npz'
        if os.path.exists(path) or os.path.exists(q): return
        while len(os.listdir(Q)) > 60: time.sleep(3)
        try:
            g, ph, X, yrs, err = read(shapely.from_wkb(w), bp.get(cid), YEARS)
            if err: return write(path, dict(type='FeatureCollection', held_back=True, meta=dict(reason=err), features=[]))
            np.savez(q[:-4] + '.part.npz', photos=np.stack(ph), dem=X, years=yrs); os.replace(q[:-4] + '.part.npz', q)
        except Exception as e: print(cid, type(e).__name__, str(e)[:100].split('?')[0], flush=True)       # tried again on the next pass
    jobs = selection(sel)[a::b]
    for k in range(3):
        todo = [j for j in jobs if not os.path.exists(f'{out}/{j[0]}.geojson')]; print('pass', k, 'to do', len(todo), flush=True)
        with ThreadPoolExecutor(n) as ex: list(ex.map(one, todo))
    open(Q.rstrip('/') + f'_done_{a}', 'w').write('1')


def run(sel, out, model):
    net, files = load(model); h = hashlib.sha256(b''.join(open(x, 'rb').read() for x in files)).hexdigest()[:12]; poly = dict(selection(sel)); bp = P.best_project(); n, t = 0, time.time(); os.makedirs(out, exist_ok=True)
    while True:
        fs = sorted((f for f in os.listdir(Q) if f.endswith('.npz') and not f.endswith('.part.npz') and os.path.getsize(Q + f) < BIG), key=lambda f: os.path.getmtime(Q + f)) if os.path.isdir(Q) else []
        if not fs:
            if all(os.path.exists(f'{out}/{i}.geojson') for i in poly) or not os.popen('pgrep -f "[p]roduce.py fetch"').read(): break
            time.sleep(3); continue
        for f in fs:
            cid = f[:-4]; mine = f'{Q}{cid}.work{os.getpid()}'
            try: os.rename(Q + f, mine)          # several finders can share the queue: whoever renames the file has it
            except FileNotFoundError: continue
            if cid in poly:
                try:
                    c = np.load(mine); j = find(net, P.Grid(shapely.from_wkb(poly[cid]), bp.get(cid)), list(c['photos']), c['dem'], c['years'].tolist(), dict(course_id=cid, version=h)); write(f'{out}/{cid}.geojson', j); n += 1
                except Exception as e: print(cid, type(e).__name__, str(e)[:150], flush=True); write(f'{out}/{cid}.geojson.err', dict(err=str(e)[:200]))
            os.remove(mine)
            if n % 50 == 0 and n: print(n, 'done', round(time.time() - t), 's', flush=True)
    print('finished', n, flush=True)


if __name__ == '__main__':
    a = sys.argv
    if a[1] == 'fetch': fetch(a[2], a[3], int(a[4]), a[5])
    elif a[1] == 'find': run(a[2], a[3], a[4])
    else:
        j = json.load(open(a[2])); q = [f['geometry'] for f in j['features']] if j['type'] == 'FeatureCollection' else [j.get('geometry', j)]; s = shapely.union_all([shape(x) for x in q]); best = None
        g, ph, X, y, err = read(s, a[5] if len(a) > 5 else None, YEARS); write(a[3], find(load(a[4])[0], g, ph, X, y, {}) if not err else dict(type='FeatureCollection', held_back=True, meta=dict(reason=err), features=[]))
