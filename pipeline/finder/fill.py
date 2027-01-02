"""Greens that volunteers left out of a drawn course.  The finished finder's file for the whole course goes in, only the greens to add come out.
  fill.py run  FINDER_FOLDER OUT [IDS.json]     OUT/<id>.geojson holds added greens only; drawn outlines are never touched. Resumable.
  fill.py hide FINDER_FOLDER IDS.txt OUT.pkl    test: hides drawn greens of fully drawn courses and keeps what is needed to score any cut-off
A find is dropped when it meets or touches a drawn green (holes.merge_found, and a 2 m gap) or mostly lies on a drawn tee, bunker, water or another class of drawn shape.
It is added from confidence CUT, or from CUT_LINE when a drawn hole line ends at it and that line has no green."""
import glob, hashlib, json, os, pickle, sys
import numpy as np, shapely
from shapely.geometry import mapping, shape
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import holes as H
CUT, CUT_LINE, REACH = .8, .1, 25          # r3: 93% of hidden greens came back, about 0.1 to 0.2 wrong ones per course by eye


def finds(path):
    """Every green in a finder file, held back or not -> [(class, id, lon/lat shape, tags)] with ids as holes.read_found makes them."""
    j = json.load(open(path)); out = []
    for f in j.get('features', []):
        p = f['properties']
        if p['class'] != 'green': continue
        g = shapely.make_valid(shape(f['geometry'])); g = max(getattr(g, 'geoms', [g]), key=lambda q: q.area)
        out.append(('green', 'x' + hashlib.sha1(f'green {g.centroid.x:.5f} {g.centroid.y:.5f}'.encode()).hexdigest()[:7], g, dict(confidence=p['confidence'], kind=p['kind'])))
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


def run(src, out, listed):
    ids = json.load(open(listed)); os.makedirs(out, exist_ok=True); todo = [i for i in ids if os.path.exists(f'{src}/{i}.geojson') and not os.path.exists(f'{out}/{i}.geojson')]; D, L = drawings(todo) if todo else ({}, {}); n = 0
    for i in todo:
        a = [f for f in new(D[i], L.get(i, []), finds(f'{src}/{i}.geojson')) if keep(f[3])]; n += len(a); m = json.load(open(f'{src}/{i}.geojson'))['meta']
        j = dict(type='FeatureCollection', held_back=False, meta=dict(m, course_id=i, fill=True, shown=len(a), why=ids[i]), features=[dict(type='Feature', geometry=mapping(g), properties={'class': 'green', 'green_id': k, 'confidence': t['confidence'], 'kind': t['kind'], 'held_back': False, 'at_line': t['line'] is not None and t['line'] <= REACH}) for _, k, g, t in a])
        with open(f'{out}/{i}.part', 'w') as f: json.dump(j, f, separators=(',', ':'))
        os.replace(f'{out}/{i}.part', f'{out}/{i}.geojson')
    print(len(todo), 'courses,', n, 'greens added;', len(glob.glob(out + '/*.geojson')), 'of', len(ids), 'done')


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
    if a[1] == 'run': run(a[2], a[3], a[4] if len(a) > 4 else f'{H.D}/finder/r3/fill_ids.json')
    else:
        R = hide(a[2], a[3], a[4]); N = sum(len(r['hidden']) for r in R); print(len(R), 'courses,', N, 'hidden')
        for c in (.1, .25, .4, .5, .6, .7, .8, .9, .95): g = [x for r in R for x in r['hidden'] if x and keep(x[0], c)]; e = [t for r in R for *_, t in r['extra'] if keep(t, c)]; print(c, 'back %.1f%%' % (100 * sum(x[1] for x in g) / N), 'back, poor shape %.1f%%' % (100 * sum(not x[1] for x in g) / N), 'finds beyond the drawings per course %.2f' % (len(e) / len(R)))
