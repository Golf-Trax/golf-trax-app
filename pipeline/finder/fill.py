"""Greens that volunteers left out of a drawn course.  The finished finder's file for the whole course goes in, only the greens to add come out.
  fill.py run  FINDER_FOLDER OUT IDS.json [NEWEST]     OUT/<id>.geojson holds added greens only; drawn outlines are never touched. Resumable.
  fill.py newest FINDER_FOLDER NEWEST IDS.json MODEL.pt    how green each add looks in the newest photo alone, one small file per course. Resumable. Run it before run.
                                                IDS.json as a plain list [id, ...] means courses nobody drew: every shown green is looked at.
  fill.py prune FINDER_FOLDER NEWEST OUT    courses nobody drew: writes the files that lose a find. One goes when the newest photo hardly shows it and the finder was unsure as well,
                                                or when 3 or more sure finds (and a quarter of all) have gone: the course was rebuilt.
  fill.py hide FINDER_FOLDER IDS.txt OUT.pkl    test: hides drawn greens of fully drawn courses and keeps what is needed to score any cut-off
A find is dropped when it meets or touches a drawn green (holes.merge_found, and a 2 m gap) or mostly lies on a drawn tee, bunker, water or another class of drawn shape.
A find the newest photo does not show as a green is dropped: the finder averages three photo years, so on a rebuilt course it also reports the greens that are gone. With 3 or more such finds
(and a quarter of all) the course is marked rebuilt and nothing is added: its drawings are probably old as well.
It is added from confidence CUT, or from CUT_LINE when a drawn hole line ends at it and that line has no green."""
import glob, hashlib, json, os, pickle, sys
import numpy as np, shapely
from shapely.geometry import mapping, shape
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import holes as H
CUT, CUT_LINE, REACH = .8, .1, 25          # r3: 93% of hidden greens came back, about 0.1 to 0.2 wrong ones per course by eye


NOW_UNDRAWN, SURE = .2, .5               # 120 drawn courses: no course lost its last missing green, undrawn finds fell from 1.70 to 1.43 a course
NOW = .25                                # r3: 9 of 11 vanished greens fall under it, and 4 of 880 finds on normal courses


def finds(path):
    """Every green in a finder file, held back or not -> [(class, id, lon/lat shape, tags)] with ids as holes.read_found makes them."""
    j = json.load(open(path)); out = []
    for f in j.get('features', []):
        p = f['properties']
        if p['class'] != 'green': continue
        g = shapely.make_valid(shape(f['geometry'])); g = max(getattr(g, 'geoms', [g]), key=lambda q: q.area)
        out.append(('green', 'x' + hashlib.sha1(f'green {g.centroid.x:.5f} {g.centroid.y:.5f}'.encode()).hexdigest()[:7], g, dict(confidence=p['confidence'], kind=p['kind'], held_back=p['held_back'])))
    return out


def new(drawn, lines, cand):
    """Finds that no drawing covers. drawn: [(class, id, lon/lat shape, tags)], lines: [lon/lat line] -> the same tuples with tags line (m to the end of a hole line that has no green, or None) and near (m to the closest drawn green)."""
    add = [f for f in H.merge_found(drawn, cand) if (f[3] or {}).get('found')]
    if not add: return []
    F = H.Frame(add[0][2].centroid.x, add[0][2].centroid.y); fix = lambda g: shapely.make_valid(F.to(g)); G = np.array([fix(g) for k, _, g, _ in drawn if k == 'green'], object); O = np.array([fix(g) for k, _, g, _ in drawn if k in ('tee', 'bunker', 'water', 'water_hazard', 'lateral_water_hazard')], object); E = []
    for l in lines:
        l = F.to(l); a, b = shapely.Point(l.coords[0]), shapely.Point(l.coords[-1])
        if l.length > 60 and (not len(G) or min(shapely.distance(G, a).min(), shapely.distance(G, b).min()) > REACH): E.append(b)
    out = []
    for k, i, g, t in add:
        q = fix(g)
        if len(G) and shapely.distance(G, q).min() < 2: continue            # merge_found lets a small overlap through; here it would be a second copy of part of a drawn green
        if len(O) and shapely.area(shapely.intersection(O, q)).max() > .4 * q.area: continue
        out.append((k, i, g, dict(t, line=min((q.distance(e) for e in E), default=None), near=float(shapely.distance(G, q).min()) if len(G) else None)))
    return out


def keep(t, cut=None, cut_line=None):
    return t['confidence'] >= (CUT if cut is None else cut) or t['line'] is not None and t['line'] <= REACH and t['confidence'] >= (CUT_LINE if cut_line is None else cut_line)


def drawings(ids):
    """{id: [(class, id, shape, tags)]} and {id: [line]}"""
    import found, pyarrow.parquet as pq, pyarrow.compute as pc
    t = pq.read_table(f'{H.D}/features.parquet', columns=['course_id', 'class', 'feature_id', 'geometry'], filters=(pc.field('course_id').isin(list(ids))) & (pc.field('duplicate') == False)); D = {}                # noqa: E712
    for c, k, i, g in zip(*(t.column(n).to_pylist() for n in t.column_names)): D.setdefault(c, []).append((k, i, shapely.from_wkb(g), {}))
    return D, {c: [shapely.from_wkb(w) for _, w, _ in v] for c, v in found.course_lines(set(ids)).items()}


def newest(src, out, listed, model):
    import queue, threading
    from concurrent.futures import ThreadPoolExecutor
    from rasterio.features import rasterize
    import infer2, pandas as pd, prep as P
    ids = json.load(open(listed)); undrawn = isinstance(ids, list); os.makedirs(out, exist_ok=True); todo = [i for i in ids if os.path.exists(f'{src}/{i}.geojson') and not os.path.exists(f'{out}/{i}.json')]; D, L = drawings(todo) if todo and not undrawn else ({}, {}); net = infer2.load_model(model)
    poly = pd.read_parquet(P.D + 'courses.parquet', columns=['course_id', 'polygon']).set_index('course_id').polygon; bp = P.best_project(); P.mapper.tiles(); q = queue.Queue(12); gate = threading.Semaphore(20); n = 0

    def get(i):
        a = finds(f'{src}/{i}.geojson'); a = [f for f in a if not f[3]['held_back']] if undrawn else [f for f in new(D[i], L.get(i, []), a) if keep(f[3])]; r = None
        gate.acquire()
        try:
            if a:
                w = shapely.from_wkb(poly[i]); g = P.Grid(w, bp.get(i)); ph = P.retry(lambda: P.photos(g, w, 1))
                with P.GATE: X, _ = P.retry(lambda: P.dem_feats(g))
                r = (g, ph, X) if ph else None
        except Exception as e: print(i, type(e).__name__, str(e)[:80].split('?')[0], flush=True); return q.put((i, None, None))      # tried again on the next run
        q.put((i, a, r))
    ex = ThreadPoolExecutor(8); [ex.submit(get, i) for i in todo]
    for _ in todo:
        i, a, r = q.get(); gate.release(); j = {}
        if a is None: continue
        if r:
            g, ph, X = r; S = [shapely.make_valid(g.utm(f[2])) for f in a]; near = rasterize([s.buffer(30) for s in S], X.shape[1:], transform=g.tr(1.2)) > 0; p = infer2.predict(net, [ph[0][1]], X, only=near)[0]; j['year'] = int(ph[0][0])
            for f, s in zip(a, S): m = rasterize([s], p.shape, transform=g.tr(.6)) > 0; j[f[1]] = round(float(p[m].mean() / 255), 3) if m.any() else None
        with open(f'{out}/{i}.part', 'w') as f: json.dump(j, f)
        os.replace(f'{out}/{i}.part', f'{out}/{i}.json'); n += 1
        if n % 100 == 0: print(n, len(todo), flush=True)
    print('newest: wrote', n, 'of', len(todo))


def run(src, out, listed, now=None):
    ids = json.load(open(listed)); os.makedirs(out, exist_ok=True); todo = [i for i in ids if os.path.exists(f'{src}/{i}.geojson') and not os.path.exists(f'{out}/{i}.geojson') and (not now or os.path.exists(f'{now}/{i}.json'))]; D, L = drawings(todo) if todo else ({}, {}); n = gone = 0; built = []
    for i in todo:
        a = [f for f in new(D[i], L.get(i, []), finds(f'{src}/{i}.geojson')) if keep(f[3])]; m = json.load(open(f'{src}/{i}.geojson'))['meta']; z = json.load(open(f'{now}/{i}.json')) if now else {}
        b = [f for f in a if z.get(f[1]) is None or z[f[1]] >= NOW]; lost = len(a) - len(b); gone += lost; old = lost >= 3 and lost >= .25 * len(a); built += [i] * old; b = [] if old else b; n += len(b)
        j = dict(type='FeatureCollection', held_back=False, meta=dict(m, course_id=i, fill=True, shown=len(b), not_in_newest=lost, rebuilt=old, why=ids[i]), features=[dict(type='Feature', geometry=mapping(g), properties={'class': 'green', 'green_id': k, 'confidence': t['confidence'], 'kind': t['kind'], 'held_back': False, 'at_line': t['line'] is not None and t['line'] <= REACH}) for _, k, g, t in b])
        with open(f'{out}/{i}.part', 'w') as f: json.dump(j, f, separators=(',', ':'))
        os.replace(f'{out}/{i}.part', f'{out}/{i}.geojson')
    print(len(todo), 'courses,', n, 'greens added,', gone, 'not in the newest photo,', len(built), 'rebuilt;', len(glob.glob(out + '/*.geojson')), 'of', len(ids), 'done')


def prune(src, now, out):
    os.makedirs(out, exist_ok=True); n = k = 0; built = []
    for p in sorted(glob.glob(now + '/*.json')):
        i = os.path.basename(p)[:-5]; z = json.load(open(p)); f = f'{src}/{i}.geojson'; j = json.load(open(f)); shown = [x for x in finds(f) if not x[3]['held_back']]
        low = [x for x in shown if (z.get(x[1]) if z.get(x[1]) is not None else 1) < NOW]; old = sum(x[3]['confidence'] >= SURE for x in low) >= 3 and len(low) >= .25 * len(shown); built += [i] * old
        drop = {json.dumps(mapping(x[2])) for x in low if old or z[x[1]] < NOW_UNDRAWN and x[3]['confidence'] < SURE}
        if not drop: continue
        for q in j['features']:
            if q['properties']['class'] == 'green' and not q['properties']['held_back']:
                g = shapely.make_valid(shape(q['geometry'])); g = max(getattr(g, 'geoms', [g]), key=lambda t: t.area)
                if json.dumps(mapping(g)) in drop: q['properties'].update(held_back=True, not_in_newest=True); k += 1
        json.dump(j, open(f'{out}/{i}.geojson', 'w'), separators=(',', ':')); n += 1
    json.dump(built, open(out.rstrip('/') + '_rebuilt.json', 'w')); print(n, 'courses changed,', k, 'finds dropped;', len(built), 'look rebuilt')


def hide(src, idf, out, share=.25, seed=5):
    """Hides a quarter of each course's greens (at least 2). Records, per course, the finds still new with everything drawn, and for each hidden green the best find that the merge lets through."""
    import score as S
    ids = [i for i in open(idf).read().split() if os.path.exists(f'{src}/{i}.geojson')]; D, L = drawings(ids); rng = np.random.default_rng(seed); R = []
    for i in ids:
        d, l, c = D[i], L.get(i, []), finds(f'{src}/{i}.geojson'); gi = [k for k, f in enumerate(d) if f[0] == 'green']; h = set(rng.choice(gi, max(2, round(share * len(gi))), replace=False).tolist()); F = H.Frame(d[gi[0]][2].centroid.x, d[gi[0]][2].centroid.y); u = lambda g: shapely.make_valid(F.to(g))
        a = new([f for k, f in enumerate(d) if k not in h], l, c); T = [u(d[k][2]) for k in sorted(h)]; m, _ = S.match(T, [u(f[2]) for f in a]); hit = {x: (a[y][3], ok, iou) for x, y, iou, ok in m}
        R.append(dict(id=i, n=len(gi), hidden=[hit.get(x) for x in range(len(T))], extra=[(f[2].centroid.x, f[2].centroid.y, f[3]) for f in new(d, l, c)], lines=len(l)))
    pickle.dump(R, open(out, 'wb')); return R


if __name__ == '__main__':
    a = sys.argv
    if a[1] == 'run': run(*a[2:6])
    elif a[1] == 'newest': newest(*a[2:6])
    elif a[1] == 'prune': prune(*a[2:5])
    else:
        R = hide(a[2], a[3], a[4]); N = sum(len(r['hidden']) for r in R); print(len(R), 'courses,', N, 'hidden')
        for c in (.1, .25, .4, .5, .6, .7, .8, .9, .95): g = [x for r in R for x in r['hidden'] if x and keep(x[0], c)]; e = [t for r in R for *_, t in r['extra'] if keep(t, c)]; print(c, 'back %.1f%%' % (100 * sum(x[1] for x in g) / N), 'back, poor shape %.1f%%' % (100 * sum(not x[1] for x in g) / N), 'finds beyond the drawings per course %.2f' % (len(e) / len(R)))
