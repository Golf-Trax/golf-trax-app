"""Which drawn courses probably lack some greens -> r3/fill_ids.json {course id: [reasons]}.  Open courses only, never closed or test ones.
  line    a drawn hole line ends where no green is drawn
  number  the hole lines or green labels skip a number that the course must have
  count   the number of drawn greens is not 9, 18, 27 ... plus 0 to 2 (3 from 18 up)
  ground  a drawn tee and fairway lead nowhere: a fairway with no green near it and no hole line over it"""
import json, os, sys
import numpy as np, pandas as pd, shapely
from collections import Counter
from multiprocessing import Pool
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import found, holes as H
D = H.D + '/'; NAT = os.environ.get('NAT', '/workspace/golfmap/out/nat'); C = {}


def odd(n):
    return n >= 9 and not any(m <= n <= m + (2 if m == 9 else 3) for m in range(9, 200, 9))


def check(a):
    cid, n, fs, ls = a; why = []; op = shapely.from_wkb; G = [op(g) for k, _, g, _ in fs if k == 'green']; F = H.Frame(*np.array(G[0].centroid.coords[0])); g = np.array([shapely.make_valid(F.to(x)) for x in G], object)
    ends, refs, used = 0, [], set()
    for o, w, s in ls:
        l = F.to(op(w)); t = json.loads(s or '{}'); p = shapely.Point(l.coords[-1]); q = shapely.Point(l.coords[0])
        if l.length < 60: continue
        d = shapely.distance(g, p); e = shapely.distance(g, q); r = str(t.get('ref') or '').strip()
        refs += [int(r)] if r.isdigit() and 0 < int(r) < 19 else []
        if min(d.min(), e.min()) > 25: ends += 1            # lines are sometimes drawn from green to tee
    if ends: why.append(['line', ends])
    u = Counter(refs); top = max(u, default=0); full = 9 if top <= 9 else 18
    if len(u) >= 6:
        gap = [i for i in range(1, full + 1) if i not in u]
        if gap and len(G) < full: why.append(['number', len(gap)])
    if odd(n): why.append(['count', n])
    fw = [shapely.make_valid(F.to(op(x))) for k, _, x, _ in fs if k == 'fairway']; te = [F.to(op(x)).centroid for k, _, x, _ in fs if k == 'tee']
    if len(fw) >= 6 and te:
        te = np.array(te, object); ln = [F.to(op(w)).buffer(15) for _, w, _ in ls]; far = 70 if len(ln) >= 6 else 150      # without hole lines, a long hole's first fairway looks the same, so be stricter
        lost = sum(f.area > 2500 and shapely.distance(g, f).min() > far and shapely.distance(te, f).min() < 250 and not any(x.intersects(f) for x in ln) for f in fw)
        if lost: why.append(['ground', int(lost)])
    return cid, why


if __name__ == '__main__':
    c = pd.read_parquet(D + 'courses.parquet', columns=['course_id', 'state', 'set', 'has_laser', 'n_greens_drawn', 'features_withheld']); k = pd.read_parquet(D + 'closed.parquet'); shut = set(k.course_id[k.closed])
    hid = set(json.load(open(D + 'undrawn40.json'))['course_ids']); nat = {x[:-5] for x in os.listdir(NAT) if x.endswith('.json')}
    o = c[(c.set == 'open') & c.has_laser & ~c.features_withheld & (c.n_greens_drawn >= 9) & c.course_id.isin(nat) & ~c.course_id.isin(hid) & (c.state != 'HI')]; print(len(nat), 'in nat;', len(o), 'open, 9 or more drawn;', o.course_id.isin(shut).sum(), 'of them closed'); o = o[~o.course_id.isin(shut)]
    ids = set(o.course_id); import mapper
    f = pd.read_parquet(D + 'features.parquet', columns=['course_id', 'class', 'feature_id', 'geometry', 'source_tags', 'duplicate'], filters=[('class', 'in', ['green', 'fairway', 'tee'])]); f = f[~f.duplicate & f.course_id.isin(ids)]; fs = {i: list(zip(x['class'], x.feature_id, x.geometry, x.source_tags)) for i, x in f.groupby('course_id')}; L = found.course_lines(ids)
    with Pool(2) as p: R = p.map(check, [(i, sum(x[0] == 'green' for x in fs[i]), fs[i], L.get(i, [])) for i in ids if i in fs], chunksize=50)
    out = {i: w for i, w in R if w}; json.dump(dict(sorted(out.items())), open(D + 'finder/r3/fill_ids.json', 'w')); n = Counter(x[0] for w in out.values() for x in w); only = Counter(w[0][0] for w in out.values() if len(w) == 1)
    print(len(R), 'checked,', len(out), 'listed; by reason', dict(n), 'as the only reason', dict(only), '; with hole lines', sum(bool(L.get(i)) for i in ids))
