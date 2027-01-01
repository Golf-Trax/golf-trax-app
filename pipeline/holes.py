"""Work out the holes of each course: which green is which number, its tees and its line of play.

Three sources, best first, mixed within a course when one is incomplete:
  line      a drawn OSM golf=hole line (see osm_holes.py)
  ref       a hole number tagged on the green or tee polygon
  inferred  geometry alone (polygons in, holes out): a learned tee/green matcher, then a walking-order solver
Holes get a number from geometry only when the order is clear (see NUMBER_MARGIN).

  holes.py train            fit the matcher on two thirds of the open courses that have lines
  holes.py refit MODEL_OUT  then the matcher and the practice check again, with damaged copies, for finder outlines
  holes.py run [OUT] [N] [FOUND]  write data/holes.parquet; FOUND = folder of finder files <course_id>.geojson to merge in
  holes.py eval [MODEL]     hide the lines on the remaining open courses and score
The models are derived from OSM, so they live with the data, not in the repo.
"""
import ctypes, hashlib, json, math, os, pickle, re, subprocess, sys, tempfile, time
os.environ.setdefault('OMP_NUM_THREADS', '1')        # the trees run inside forked workers
import numpy as np
import shapely
from scipy.optimize import linear_sum_assignment
from scipy.cluster.hierarchy import fcluster, linkage

D = os.environ.get('GOLFMAP_DATA', '/workspace/golfmap/data')
YD = 0.9144
MODEL = f'{D}/holes_model.pkl'           # first fit; the finder's second stage (finder/context.py) was fitted on its answers
FINAL = f'{D}/holes_model2.pkl'          # refitted with damaged copies; for courses with finder outlines
NUMBER_MARGIN = 0.80          # chance the whole order is right needed before an inferred number is given
CLASSES = ('green', 'tee', 'fairway', 'driving_range', 'water_hazard', 'lateral_water_hazard')


# ---------------------------------------------------------------- local metres
class Frame:
    """Flat metres around a point; WGS84 radii, so lengths hold to about 1 in 10,000 across a course."""
    def __init__(self, lon, lat):
        s = math.sin(math.radians(lat)); w = 1 - 0.00669437999 * s * s
        self.o = np.array([lon, lat])
        self.k = np.array([6378137 / math.sqrt(w) * math.cos(math.radians(lat)),
                           6378137 * (1 - 0.00669437999) / w ** 1.5]) * math.pi / 180

    def to(self, g):
        return shapely.transform(g, lambda c: (c - self.o) * self.k)

    def back(self, g):
        return shapely.transform(g, lambda c: c / self.k + self.o)


def fmb(line, green, at=None):
    """Yards to (front, middle, back) of a green along the play line, or None when they do not fit together.

    line, green: shapely shapes in the same flat metric frame, line running tee -> green.
    at: (x, y) of the ball; None = the tee. It is taken as the start, then the remaining bends, then the green.
    The last leg always aims at the green's centroid: front = where it enters the outline,
    middle = the centroid, back = where it finally leaves.
    """
    c = np.asarray(line.coords)[:, :2]
    m = np.array([green.centroid.x, green.centroid.y])
    if at is not None:
        at = np.asarray(at, float)
        s = line.project(shapely.Point(at))
        along = np.r_[0, np.cumsum(np.hypot(*np.diff(c, axis=0).T))]
        c = np.vstack([at, c[along > s + 1]])
    keep = [c[0]]
    for p in c[1:]:                                     # bends short of the green only
        if green.distance(shapely.Point(p)) < 5 or np.hypot(*(p - m)) < 30:
            break
        keep.append(p)
    c = np.array(keep)
    lead = float(np.hypot(*np.diff(c, axis=0).T).sum()) if len(c) > 1 else 0.0
    p = c[-1]
    d = float(np.hypot(*(m - p)))
    if d < 1:
        return None
    u = (m - p) / d
    hit = shapely.intersection(shapely.LineString([p, m + u * 200]), green)
    if hit.is_empty:
        return None
    t = (shapely.get_coordinates(hit) - p) @ u
    # a crescent's centroid can lie off the green; keep front <= middle <= back
    return tuple(round(float(lead + v) / YD, 1) for v in (min(d, max(0.0, t.min())), d, max(d, t.max())))


# ---------------------------------------------------------------- reading tags
def numbers(s):
    """Hole numbers in a ref-like string, with any words left over as a loop name: 'Legends 8' -> ([8], 'Legends')."""
    s = str(s or '')
    ns = [int(x) for x in re.findall(r'(?<![\d.])\d{1,2}(?![\d.])', s)]
    ns = [n for n in ns if 1 <= n <= 36]
    w = re.sub(r'\b(hole|green|tee|no|number|par|the)\b', ' ', re.sub(r'[\d#;:,.()/&+-]+', ' ', s), flags=re.I)
    return ns, ' '.join(w.split())


def poly_number(tags):
    """Number tagged on a green or tee polygon, or None."""
    for k in ('ref', 'hole', 'hole_num', 'golf:hole'):
        if tags.get(k):
            ns, w = numbers(tags[k])
            if ns:
                return ns, w
    for k in ('description', 'name'):
        m = re.search(r'(?:hole|#|green|tee|no\.?)\s*#?\s*(\d{1,2})\b|^\s*(\d{1,2})(?:st|nd|rd|th)?\s*(?:green|tee|hole)', str(tags.get(k) or ''), re.I)
        if m and 1 <= int(m[1] or m[2]) <= 18:
            return [int(m[1] or m[2])], ''
    return None


PRACTICE = re.compile(r'practi[cs]e|putting|chipping|warm.?up', re.I)
def says_practice(tags):
    return any(PRACTICE.search(f'{v}') or PRACTICE.search(k) and v != 'no' for k, v in tags.items() if k not in ('source', 'note'))


LOOPKEYS = ('golf:loop', 'course_name', 'golf:course:name', 'golf:course', 'course:name', 'course', 'golf_course', 'loop', 'layout')
def line_loop(tags):
    """Name of the nine or course a hole line says it belongs to, or ''."""
    for k in LOOPKEYS:
        v = str(tags.get(k) or '')
        if v and not v.replace('_', ' ').strip().isdigit() and v not in ('yes', 'no') and not re.fullmatch(r'\d+.?holes?', v.replace('_', ' ')):
            return tidy(numbers(v)[1] if re.search(r'#?\s*\d+$', v) else v)
    return tidy(numbers(tags.get('ref'))[1])


def tidy(v):
    v = ' '.join(str(v).replace('_', ' ').split()).strip(' -')
    return v.title() if v.islower() or (v.isupper() and len(v) > 4) else v


def par_of(tags):
    m = re.match(r'\s*([3-6])\b', str(tags.get('par') or ''))
    return int(m[1]) if m else None


# ---------------------------------------------------------------- one course in metres
class Course:
    """feats: iterable of (class, feature_id, lon/lat shape, tags dict). Nothing else is needed for inference."""
    def __init__(self, feats, lon=None, lat=None):
        feats = [(k, i, g if g.is_valid else g.buffer(0), t or {}) for k, i, g, t in feats
                 if k in CLASSES and g is not None and g.geom_type in ('Polygon', 'MultiPolygon')]
        if lon is None:
            lon, lat = np.mean([[g.centroid.x, g.centroid.y] for _, _, g, _ in feats], 0)
        self.f = Frame(lon, lat)
        self.by = {k: [] for k in CLASSES}
        for k, i, g, t in feats:
            g = self.f.to(g)
            if not g.is_empty and g.area > (40 if k == 'green' else 4):
                self.by[k].append((i, g, t))
        gs = self.by['green']
        # one green drawn twice: keep the larger drawing
        order = sorted(range(len(gs)), key=lambda a: -gs[a][1].area)
        keep = []
        for a in order:
            if all(not gs[a][1].intersects(gs[b][1]) or gs[a][1].intersection(gs[b][1]).area < 0.5 * gs[a][1].area for b in keep):
                keep.append(a)
        self.G = [gs[a] for a in sorted(keep)]
        self.T = self.by['tee']
        self.gp = np.array([g[1] for g in self.G], object)
        self.tp = np.array([g[1] for g in self.T], object)
        self.gc = centers(self.gp); self.tc = centers(self.tp)
        self.fw = np.array([g[1] for g in self.by['fairway']], object)


def centers(a):
    return shapely.get_coordinates(shapely.centroid(a)).reshape(-1, 2) if len(a) else np.zeros((0, 2))


def dist(a, b):
    return np.hypot(a[:, None, 0] - b[None, :, 0], a[:, None, 1] - b[None, :, 1])


# ---------------------------------------------------------------- holes from lines
def from_lines(C, lines):
    """lines: [(osm_id, lon/lat line, tags)] -> hole dicts with g (index or None), line (metres), nums, loop name."""
    out = []
    # 'South 16' or 'South Course' on many lines is a course name; 'Petrified' on one line is a nickname
    said = {}
    for oid, _, tags in lines:
        said.setdefault(tidy(numbers(tags.get('name'))[1]), []).append(oid)
    byname = {o: n for n, v in said.items() if n and len(v) >= 5 for o in v}
    for oid, ln, tags in lines:
        ln = C.f.to(ln)
        if ln.length < 35 or ln.length > 900:
            continue
        a, b = shapely.Point(ln.coords[0]), shapely.Point(ln.coords[-1])
        dg = lambda p: min(60.0, shapely.distance(C.gp, p).min()) if len(C.gp) else 60.0
        dt = lambda p: min(60.0, shapely.distance(C.tp, p).min()) if len(C.tp) else 60.0
        if (dg(b) - dg(a)) + (dt(a) - dt(b)) > 30:       # drawn green -> tee
            ln, a, b = shapely.reverse(ln), b, a
        g = None
        if len(C.gp):
            d = shapely.distance(C.gp, b)
            j = int(np.argmin(d + 0.01 * np.hypot(*(C.gc - np.array(b.coords[0])).T)))
            if d[j] <= 30:
                g = j
        ns, w = numbers(tags.get('ref'))
        if PRACTICE.search(w):
            continue
        ns = ns or numbers(tags.get('hole'))[0]
        if not ns:
            ns = numbers(tags.get('name'))[0] if re.search(r'hole|#|^\s*\d+\s*$', str(tags.get('name') or ''), re.I) else []
        out.append(dict(g=g, line=ln, nums=ns or [None], loop=line_loop(tags) or byname.get(oid, ''), par=par_of(tags), osm=oid, tags=tags, method='line', conf=0.97 if g is not None else 0.6, starts=[]))
    # the same hole drawn more than once (a line per tee): keep the longest
    out.sort(key=lambda h: -h['line'].length)
    res = []
    for h in out:
        for k in res:
            if h['g'] is not None and k['g'] == h['g'] and k['loop'] == h['loop'] and (k['nums'] == h['nums'] or h['nums'] == [None]):
                k['starts'].append(h['line'].coords[0]); k['par'] = k['par'] or h['par']
                break
        else:
            res.append(h)
    holes = []
    for h in res:
        for n in h['nums']:
            holes.append({**h, 'n': n, 'starts': list(h['starts'])})
    return holes


def hole_tees(C, holes, free=None, tee_nums=True):
    """Give each tee polygon to the hole whose line it sits on: beside the first part of the line or just behind it."""
    for h in holes:
        h['tees'] = []
    hl = [h for h in holes if h.get('line') is not None]
    if not hl or not len(C.T):
        return
    L = np.array([h['line'] for h in hl], object)
    S = np.array([start_of(h) for h in hl])
    U = np.array([first_leg(h['line']) for h in hl])
    P3 = np.array([h.get('par') == 3 or (h.get('par') is None and h['line'].length < 210) for h in hl])
    for t, (fid, p, tags) in enumerate(C.T):
        if free is not None and t not in free:
            continue
        pt = shapely.Point(C.tc[t])
        along = shapely.line_locate_point(L, pt)
        off = shapely.distance(L, pt)
        ln = shapely.length(L)
        behind = along < 0.5
        ok = np.where(behind, off < 110, (off < 30 + 0.06 * along) & (along < np.minimum(0.55 * ln, 260)) & (ln - along > 50))
        ref = poly_number(tags) if tee_nums else None
        cost = np.where(behind, off * 0.9, off + 0.05 * along)
        v = C.tc[t] - S                                     # a back tee sits in line; one well to the side is a neighbour's
        back, side = -(v * U).sum(1), np.abs(v[:, 0] * U[:, 1] - v[:, 1] * U[:, 0])
        wide = P3 & (np.hypot(back, side) < 60) & (side < 55)   # par 3 boxes fan out around the green
        near_in_line = (side < 20) & (back < 70) if tags.get('found') else (side < 27) | (back < 14) | wide
        ok &= ~behind | near_in_line
        if ref:
            hit = np.array([h['n'] in ref[0] for h in hl])
            ok |= hit & (off < 150) & (along < 0.7 * ln)
            cost = cost + np.where(hit, 0, 60)
        if ok.any():
            j = int(np.argmin(np.where(ok, cost, 1e9)))
            # a line shared by two numbers (9 greens played as 18) gives both the tee unless the tee says which
            for h in hl:
                if h is hl[j] or (h.get('osm') is not None and h.get('osm') == hl[j].get('osm') and not (ref and h['n'] not in ref[0])):
                    h['tees'].append(t)


# ---------------------------------------------------------------- separating courses that share a property
def split_loops(C, holes):
    """Set h['loop'] so that each (loop, number) is used once. Named loops stay; unnamed repeats are chained by the walk."""
    num = [h for h in holes if h['n'] is not None]
    names = {h['loop'] for h in num if h['loop']}
    groups = {}
    for h in num:
        groups.setdefault(h['loop'], []).append(h)
    for name, hs in groups.items():
        cnt = {}
        for h in hs:
            cnt.setdefault(h['n'], []).append(h)
        if max(map(len, cnt.values())) == 1:
            continue
        chain = {}
        chains = []
        for n in sorted(cnt):
            new = cnt[n]
            old = [c for c in chains if c[-1]['n'] < n]
            used = set()
            if old:
                W = np.array([[walk(c[-1], h) + 150 * (h['n'] - c[-1]['n'] - 1) for h in new] for c in old])
                # a club's second nine may start at 10 or at 1; do not glue far apart holes together
                r, q = linear_sum_assignment(np.minimum(W, 900))
                for a, b in zip(r, q):
                    if W[a, b] < 700 or len(new) <= len(old):
                        old[a].append(new[b]); used.add(b)
            for b, h in enumerate(new):
                if b not in used:
                    chains.append([h])
        chains.sort(key=lambda c: (-len(c), c[0]['n']))
        for k, c in enumerate(chains):
            for h in c:
                h['loop'] = (f'{name} ' if name else '') + f'{"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[min(k, 25)]}'
                h['guessed_loop'] = True
                h['conf'] = min(h['conf'], 0.85)
    return names


def start_of(h):
    return np.asarray(h['line'].coords[0])[:2] if h.get('line') is not None else None


def first_leg(line):
    """Unit vector of the opening shot."""
    c = np.asarray(line.coords)[:, :2]
    k = next((i for i in range(1, len(c)) if np.hypot(*(c[i] - c[0])) > 20), len(c) - 1)
    return (c[k] - c[0]) / max(np.hypot(*(c[k] - c[0])), 1e-6)


def length_from(C, h, p):
    """Metres along the play line from p to the middle of the green."""
    if h['g'] is None:
        return float(np.hypot(*(end_of(h) - p)))
    v = fmb(h['line'], C.gp[h['g']], at=p) if h.get('line') is not None else None
    return v[1] * YD if v else float(np.hypot(*(C.gc[h['g']] - p)))


# Where the back markers stand on the rearmost box: share of the way from its centre to its back edge, by number of
# boxes on the hole. Few boxes means one box holds several sets of markers. Fitted on OSM distance tags (half 0 of
# data/dev_cards.json), checked on the other half.
BACK = {1: 0.8, 2: 0.7, 3: 0.5, 4: 0.3}
LENGTHS = {3: (80, 255), 4: (240, 500), 5: (430, 660)}          # plausible yards from the back tee, by par


def tee_spots(C, h):
    """[(tee index or None, (x, y))], longest first. Boxes are taken at their centre, except the rearmost: see BACK.
    A drawn line that starts behind every box marks a back tee nobody outlined, or the back of a long box.
    Boxes from the photo finder are added around the drawn ones and never change where those are measured from."""
    drawn = [t for t in h['tees'] if not C.T[t][2].get('found')]
    if not drawn or len(drawn) == len(h['tees']):
        return _spots(C, h, h['tees'])
    out = _spots(C, h, drawn)
    for t in h['tees']:
        if t not in drawn:
            # the finder has the box that the line start stood in for
            out = [(k, p) for k, p in out if k is not None or np.hypot(*(p - C.tc[t])) > 15]
            out.append((t, C.tc[t]))
    first = _spots(C, h, h['tees'])[0]                          # a found box at the back gets the back-marker rule too
    if first[0] is not None and first[0] not in drawn:
        out = [first if t == first[0] else (t, p) for t, p in out]
    return sorted(out, key=lambda q: -length_from(C, h, np.asarray(q[1])))


def start_is_tee(C, h, back):
    """Can the start of a drawn line stand in for a missing back tee? Not when it is far behind the last box, on
    another green (a line drawn from the walk), or makes the hole longer than its par allows."""
    s = shapely.Point(start_of(h))
    if back > 110 or length_from(C, h, start_of(h)) / YD > LENGTHS.get(h.get('par'), (0, 660))[1]:
        return False
    return all(C.gp[g].distance(s) > 8 for g in range(len(C.gp)) if g != h['g'])


def _spots(C, h, tees):
    ts = sorted(tees, key=lambda t: -length_from(C, h, C.tc[t]))
    if h.get('line') is None:
        return [(t, C.tc[t]) for t in ts]
    s = start_of(h)
    if not ts:
        return [(None, s)] if h['method'] == 'line' else []
    k, u = ts[0], first_leg(h['line'])
    half = float(((C.tc[k] - shapely.get_coordinates(C.tp[k])) @ u).max())
    a = BACK.get(len(ts), 0.1)
    if half > 11 and len(ts) < 5:
        a = max(a, 0.7)
    shift = a * half
    out = [(t, C.tc[t]) for t in ts]
    if h['method'] == 'line':
        d = C.tc[k] - s
        back, side = float(d @ u), abs(float(d[0] * u[1] - d[1] * u[0]))
        if back > half + 4 and back > 8:
            if start_is_tee(C, h, back):
                return [(None, s)] + out
        elif side < 30:
            shift = max(shift, min(back, half))
    out[0] = (k, C.tc[k] - u * shift)
    return out


def end_of(h):
    return np.asarray(h['line'].coords[-1])[:2]


def walk(a, b):
    """Green of hole a to tee of hole b, metres."""
    return float(np.hypot(*(end_of(a) - start_of(b)))) if a.get('line') is not None and b.get('line') is not None else 300.0


# ---------------------------------------------------------------- inference: which tee plays to which green
FEATS = ['d', 'rank', 'd_over_min', 'cov', 'cov_far', 'own_cov', 'tee_to_fw', 'fw_share', 'between', 'between_clear', 'angle', 'elong',
         'tees_on_line', 'back_green', 'area_t', 'area_g', 'range_g', 'n_ratio', 'fw_g', 'ahead', 'd_fwstart']


def pair_features(C):
    """(tees, greens, features) for every tee/green pair from polygons only."""
    T, G = len(C.T), len(C.G)
    d = dist(C.tc, C.gc)
    X = np.zeros((T, G, len(FEATS)), np.float32)
    k = {n: i for i, n in enumerate(FEATS)}
    X[..., k['d']] = d
    far = np.where(d < 60, 9999, d)
    X[..., k['rank']] = np.argsort(np.argsort(far, 1), 1)
    X[..., k['d_over_min']] = d / np.maximum(far.min(1, keepdims=True), 1)
    s = np.linspace(0.05, 0.95, 19)
    P = C.tc[:, None, None] * (1 - s[None, None, :, None]) + C.gc[None, :, None] * s[None, None, :, None]
    u = C.gc[None] - C.tc[:, None]
    unit = u / np.maximum(d, 1)[..., None]
    if len(C.fw):
        tree = shapely.STRtree(C.fw)
        near = d < 650
        pts = shapely.points(P[near].reshape(-1, 2))
        a, b = tree.query(pts, predicate='intersects')
        own = np.full((near.sum() * 19,), -1); own[a] = b
        inside = np.zeros((T, G, 19), np.float32); which = np.full((T, G, 19), -1)
        inside[near] = (own >= 0).reshape(-1, 19); which[near] = own.reshape(-1, 19)
        m = (P - C.tc[:, None, None]); m = np.hypot(m[..., 0], m[..., 1]) > 120
        X[..., k['cov']] = inside.mean(2)
        X[..., k['cov_far']] = (inside * m).sum(2) / np.maximum(m.sum(2), 1)
        gf = np.array([shapely.distance(C.fw, g) for g in C.gp])           # greens x fairways
        gi = gf.argmin(1)
        tf = np.array([shapely.distance(C.fw, t) for t in C.tp])
        X[..., k['own_cov']] = (which == gi[None, :, None]).mean(2)
        X[..., k['tee_to_fw']] = np.minimum(tf[:, gi], 999)
        X[..., k['fw_g']] = np.minimum(gf.min(1), 999)[None]
        X[..., k['fw_share']] = np.array([(gf[:, j] < 40).sum() for j in gi])[None]
        fc = centers(C.fw)[gi]
        X[..., k['d_fwstart']] = np.minimum(np.abs(((fc[None] - C.tc[:, None]) * np.stack([-unit[..., 1], unit[..., 0]], -1)).sum(-1)), 999)
    else:
        X[..., [k['tee_to_fw'], k['fw_g'], k['d_fwstart']]] = np.nan
    # other greens and tees beside the straight line
    def beside(c, skip=None):
        v = c[None] - C.tc[:, None]                                         # T x M
        al = np.einsum('tgk,tmk->tgm', unit, v)
        of = np.abs(np.einsum('tgk,tmk->tgm', np.stack([-unit[..., 1], unit[..., 0]], -1), v))
        return al, of
    al, of = beside(C.gc)
    mid = (al > 40) & (al < d[..., None] - 30)
    X[..., k['between']] = (mid & (of < 25)).sum(2)
    X[..., k['between_clear']] = np.where(mid, of, 200).min(2, initial=200)
    al, of = beside(C.tc)
    X[..., k['tees_on_line']] = ((al > 5) & (al < 150) & (of < 20)).sum(2)
    X[..., k['ahead']] = ((al > 160) & (al < d[..., None] - 20) & (of < 20)).sum(2)
    # tee boxes are usually longer along the play
    ang, el = [], []
    for t in C.tp:
        q = shapely.get_coordinates(shapely.minimum_rotated_rectangle(t))
        if len(q) < 4:
            ang.append(0); el.append(1); continue
        e = q[1:3] - q[0:2]; l = np.hypot(*e.T); i = int(l.argmax())
        ang.append(math.atan2(e[i, 1], e[i, 0])); el.append(l[i] / max(l[1 - i], 1))
    ang = np.array(ang)[:, None]; w = np.arctan2(u[..., 1], u[..., 0])
    X[..., k['angle']] = np.degrees(np.abs(np.arcsin(np.sin(w - ang))))
    X[..., k['elong']] = np.array(el)[:, None]
    X[..., k['back_green']] = np.minimum(shapely.distance(C.tp[:, None], C.gp[None]).min(1), 500)[:, None]
    X[..., k['area_t']] = shapely.area(C.tp)[:, None]
    X[..., k['area_g']] = shapely.area(C.gp)[None]
    X[..., k['range_g']] = range_dist(C)[None]
    X[..., k['n_ratio']] = T / max(G, 1)
    return X


def range_dist(C):
    r = [g[1] for g in C.by['driving_range']]
    return np.minimum([min((g.distance(x) for x in r), default=999) for g in C.gp], 999)


def tee_groups(C):
    if len(C.tc) < 2:
        return np.zeros(len(C.tc), int)
    return fcluster(linkage(C.tc, 'single'), 22, 'distance') - 1


def match(C, M, free_g=None, free_t=None):
    """Pair tees to greens. Returns {green: ([tees], chance)} and every green's best tee score."""
    nG, nT = len(C.G), len(C.T)
    if not nG or not nT:
        return {}, np.full(nG, 0.0), None
    X = pair_features(C)
    ok = (X[..., 0] > 45) & (X[..., 0] < 640)
    p = np.zeros((nT, nG))
    if ok.any():
        p[ok] = M['pair'].predict_proba(X[ok])[:, 1]
    full = p.copy()
    if free_g is not None:
        p[:, [g for g in range(nG) if g not in free_g]] = 0
    if free_t is not None:
        p[[t for t in range(nT) if t not in free_t]] = 0
    L = np.log(np.clip(p, 1e-4, 1 - 1e-4)); L = L - np.log(1 - np.exp(L))
    # every tee picks its green; neighbours in a tee complex that pick the same green form one candidate
    grp = tee_groups(C)
    cand = {}
    for t in range(nT):
        for g in np.argsort(-p[t])[:3]:
            if p[t, g] > 0.03:
                cand.setdefault((grp[t], int(g)), []).append(t)
    # column per tee: a green takes one seed tee, and every tee seeds at most one green
    S = np.where(p > 0.03, np.log1p(p * 20), 0)
    r, q = linear_sum_assignment(-S)
    seed = {int(g): int(t) for t, g in zip(r, q) if p[t, g] > 0.03}
    out = {g: [t] for g, t in seed.items()}
    used = set(seed.values())
    for t in range(nT):
        if t in used:
            continue
        g = int(np.argmax(p[t]))
        if p[t, g] > 0.3 and g in out:
            out[g].append(t); used.add(t)
    res = {}
    for g, ts in out.items():
        ts.sort(key=lambda t: -p[t, g])
        best = p[ts[0], g]
        # a seed that liked another green better is a forced match
        res[g] = ([t for t in ts if p[t, g] > min(0.25, best)  or t == ts[0]], float(best))
    return res, full.max(0), full


GFEATS = ['best', 'second', 'n_tees', 'area', 'range', 'fw', 'near_green', 'extra', 'nG', 'near_tee', 'fw_len', 'round', 'tees_per_green']
def green_features(C, m, best, P):
    """Features for 'is this a hole's green or a practice green'."""
    n = len(C.G)
    d = dist(C.gc, C.gc) + np.eye(n) * 9999
    fw = np.array([shapely.distance(C.fw, g).min() for g in C.gp]) if len(C.fw) else np.full(n, 999)
    nt = np.minimum(dist(C.gc, C.tc).min(1), 999) if len(C.T) else np.full(n, 999)
    good = sum(1 for g in m if m[g][1] > 0.5)
    X = np.zeros((n, len(GFEATS)), np.float32)
    for g in range(n):
        ts, p = m.get(g, ([], 0))
        col = np.sort(P[:, g])[::-1] if P is not None else [0, 0]
        X[g] = [p, col[1] if len(col) > 1 else 0, len(ts), C.gp[g].area, 0, fw[g], min(d[g].min(), 999), n % 9, n, nt[g], best[g], good % 9, len(C.T) / n]
    X[:, 4] = range_dist(C) if n else 0
    return X


def play_line(C, tee, g):
    """Tee centre -> bend in the fairway if the straight line misses it -> green centre."""
    a, b = C.tc[tee] if np.isscalar(tee) else np.asarray(tee), C.gc[g]
    d = float(np.hypot(*(b - a)))
    straight = shapely.LineString([a, b])
    if d < 230 or not len(C.fw):
        return straight
    gd = shapely.distance(C.fw, C.gp[g])
    F = [f for f, q in zip(C.fw, gd) if q < 60 and f.area > 1500]
    if not F:
        return straight
    F = shapely.union_all(F)
    u = (b - a) / d; n = np.array([-u[1], u[0]])
    s = np.linspace(0.02, 0.98, 33)[:, None]
    shapely.prepare(F)

    def score(pts):
        seg = [q + (r - q) * s for q, r in zip(pts[:-1], pts[1:])]
        P = np.vstack(seg); w = np.concatenate([np.full(33, np.hypot(*(r - q)) / 33) for q, r in zip(pts[:-1], pts[1:])])
        far = (np.hypot(*(P - a).T) > 130) & (np.hypot(*(P - b).T) > 25)
        out = ~shapely.contains_xy(F, P[:, 0], P[:, 1]) & far
        return float((w * out).sum() + 0.8 * (w.sum() - d))       # metres off the fairway + metres of detour
    best, bs = None, score([a, b]) - 5                           # a bend has to earn its place
    for t in np.arange(0.3, 0.86, 0.06):
        for o in np.arange(-130, 131, 13.0):
            p = a + u * d * t + n * o
            if o and F.contains(shapely.Point(p)):
                v = score([a, p, b])
                if v < bs:
                    best, bs = p, v
    return straight if best is None else shapely.LineString([a, best, b])


# ---------------------------------------------------------------- inference: playing order
_SRC = r'''
#include <stdlib.h>
#include <string.h>
/* Cheapest closed tour through n<=18 holes. w[i*n+j] = cost of leaving green i for tee j. Returns cost, fills order. */
double tour(const double *w, int n, int *ord) {
    int full = 1 << (n - 1), m = n - 1; float *c = malloc(sizeof(float) * full * m); signed char *p = malloc(full * m);
    for (long i = 0; i < (long)full * m; i++) c[i] = 1e18f;
    for (int j = 0; j < m; j++) c[(1 << j) * (long)m + j] = w[(n - 1) * n + j];
    for (int s = 1; s < full; s++) for (int j = 0; j < m; j++) {
        float b = c[s * (long)m + j]; if (!(s >> j & 1) || b > 1e17f) continue;
        for (int k = 0; k < m; k++) if (!(s >> k & 1)) { float v = b + (float)w[j * n + k]; long q = (s | 1 << k) * (long)m + k; if (v < c[q]) { c[q] = v; p[q] = j; } }
    }
    int s = full - 1, e = 0; double best = 1e18;
    for (int j = 0; j < m; j++) { double v = c[s * (long)m + j] + w[j * n + n - 1]; if (v < best) { best = v; e = j; } }
    ord[0] = n - 1;
    for (int k = n - 1; k > 0; k--) { ord[k] = e; int t = s ^ (1 << e); if (k > 1) e = p[s * (long)m + e]; s = t; }
    free(c); free(p); return best;
}
'''
_tour = None


def tour(W):
    global _tour
    if _tour is None:
        d = tempfile.mkdtemp()
        open(f'{d}/t.c', 'w').write(_SRC)
        subprocess.check_call(['gcc', '-O2', '-shared', '-fPIC', '-o', f'{d}/t.so', f'{d}/t.c'])
        _tour = ctypes.CDLL(f'{d}/t.so').tour
        _tour.restype = ctypes.c_double
        _tour.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
    W = np.ascontiguousarray(W, float)
    o = np.zeros(len(W), np.int32)
    c = _tour(W.ctypes.data, len(W), o.ctypes.data)
    return c, o.tolist()


def walk_matrix(C, hs):
    """hs: [(tees, green)] -> walking cost, short walks cheap, long ones growing slower than distance."""
    n = len(hs)
    W = np.zeros((n, n))
    for j, (ts, _) in enumerate(hs):
        d = np.hypot(*(C.gc[[g for _, g in hs]][:, None] - C.tc[ts][None]).transpose(2, 0, 1)).min(1)
        W[:, j] = d
    return W


WF = ['d', 'row_rank', 'col_rank', 'over_row', 'over_col', 'len_i', 'len_j', 'cross', 'back', 'd_first', 'n', 'col2']
def walk_features(C, hs, W):
    """Features for 'hole j is played right after hole i'."""
    n = len(hs)
    t = np.array([C.tc[ts].mean(0) for ts, _ in hs]); g = C.gc[[q for _, q in hs]]
    V = W + np.eye(n) * 1e5
    L = np.hypot(*(t - g).T)
    rs, cs = np.sort(V, 1), np.sort(V, 0)
    X = np.zeros((n, n, len(WF)), np.float32)
    lines = shapely.linestrings(np.stack([t, g], 1))
    i, j = np.meshgrid(range(n), range(n), indexing='ij')
    steps = shapely.linestrings(np.stack([g[i] + 0.1 * (t[j] - g[i]), g[i] + 0.9 * (t[j] - g[i])], 2))
    for k, v in enumerate([W, np.argsort(np.argsort(V, 1), 1), np.argsort(np.argsort(V, 0), 0), W - rs[:, :1], W - cs[:1], L[i], L[j],
                           shapely.crosses(steps[..., None], lines[None, None]).sum(2), W.T, np.hypot(*(g[i] - t[j]).transpose(2, 0, 1)), n, cs[1][None]]):
        X[..., k] = v
    return X


def walk_cost(C, hs, W, M):
    """-log chance of each step, or plain distance before that model exists."""
    if 'walk' not in M:
        return W
    n = len(hs)
    p = M['walk'].predict_proba(walk_features(C, hs, W).reshape(n * n, -1))[:, 1].reshape(n, n)
    return -np.log(np.clip(p, 1e-3, 1)) + W * 1e-4


SF = ['close', 'close9', 't1_t10', 'g9_g18', 't1_prac', 't10_prac', 't1_range', 'len1', 'len9', 'len18', 'len10', 'min_tees', 'rank_close', 'g18_prac', 'rank_prac', 'others_close']
def start_features(C, hs, order, W, prac):
    """One row per rotation: does the round plausibly start here?"""
    n = len(order)
    L = np.array([np.hypot(*(C.tc[ts].mean(0) - C.gc[g])) for ts, g in hs])
    t = np.array([C.tc[ts].mean(0) for ts, g in hs])
    pr = C.gc[prac] if len(prac) else np.zeros((0, 2))
    near = lambda p: float(np.hypot(*(pr - p).T).min()) if len(pr) else np.nan
    rg = [g[1] for g in C.by['driving_range']]
    rd = lambda p: min((x.distance(shapely.Point(p)) for x in rg), default=np.nan)
    X = []
    for r in range(n):
        o = order[r:] + order[:r]
        h = n // 2
        X.append([W[o[-1], o[0]], W[o[h - 1], o[h]], np.hypot(*(t[o[0]] - t[o[h]])), np.hypot(*(C.gc[hs[o[h - 1]][1]] - C.gc[hs[o[-1]][1]])),
                  near(t[o[0]]), near(t[o[h]]), rd(t[o[0]]), L[o[0]], L[o[h - 1]], L[o[-1]], L[o[h]], len(hs[o[0]][0]), 0, near(C.gc[hs[o[-1]][1]]), 0, 0])
    X = np.array(X, np.float32)
    X[:, 12] = np.argsort(np.argsort(-X[:, 0]))
    X[:, 14] = np.argsort(np.argsort(np.nan_to_num(X[:, 4], nan=9e3)))
    X[:, 15] = np.sort(X[:, 0])[-2] if n > 1 else 0
    return X


OF = ['n', 'per_hole', 'max_walk', 'second_walk', 'gap', 'gap_rel', 'start_p', 'start_gap', 'min_pair', 'mean_pair', 'nG', 'nprac']
def order_holes(C, hs, pair_p, prac, M):
    """hs: [(tees, green)] for exactly 9 or 18 holes -> (order, chance that every number is right)."""
    W = walk_matrix(C, hs)
    n = len(hs)
    K = walk_cost(C, hs, W, M)
    c, o = tour(K)
    # runner-up tour: forbid each step in turn
    alt = 1e9
    for i in range(n):
        V = K.copy(); V[o[i], o[(i + 1) % n]] = 1e6
        alt = min(alt, tour(V)[0]) if n <= 9 or i % 3 == 0 else alt
    SX = start_features(C, hs, o, W, prac)
    ps = M['start'].predict_proba(SX)[:, 1] if 'start' in M else np.ones(n) / n
    ps = ps / max(ps.sum(), 1e-6)
    r = int(ps.argmax())
    st = np.sort([W[o[i], o[(i + 1) % n]] for i in range(n)])
    top = np.sort(ps)
    f = [n, c / n, st[-1], st[-2], alt - c, (alt - c) / max(c, 1), top[-1], top[-1] - top[-2], min(pair_p), float(np.mean(pair_p)), len(C.G), len(prac)]
    conf = float(M['order'].predict_proba([f])[0, 1]) if 'order' in M else 0.0
    return o[r:] + o[:r], conf, f, (o, SX)


# ---------------------------------------------------------------- a whole course
def holes_of(C, lines, M, want_order=True):
    """All holes and practice greens of a course, as dicts in local metres."""
    H = from_lines(C, lines)
    hole_tees(C, H)
    covered = {h['g'] for h in H if h['g'] is not None}
    used = {t for h in H for t in h['tees']}
    free_g = [g for g in range(len(C.G)) if g not in covered]
    for h in H:
        if not h['tees']:
            h['tees'] = []
    free_t = {t for t in range(len(C.T)) if t not in used}
    m, best, P = match(C, M, set(free_g), free_t)
    tn = {t: poly_number(C.T[t][2]) for t in range(len(C.T))}
    gx = green_features(C, m, best, P) if len(C.G) else None
    hp = M['green'].predict_proba(gx[:, :M['green'].n_features_in_])[:, 1] if gx is not None and 'green' in M else np.ones(len(C.G))
    gnums = {g: poly_number(C.G[g][2]) for g in free_g}
    prac, new = [], []
    for g in free_g:
        tags = C.G[g][2]
        num = gnums[g]
        ts, p = m.get(g, ([], 0.0))
        how = 'inferred'
        nums, loop = (num if num else ([None], ''))
        if num:
            how = 'ref'
            same = [t for t in free_t if tn[t] and set(tn[t][0]) & set(nums) and 45 < np.hypot(*(C.tc[t] - C.gc[g])) < 640]
            if same:
                q = P[same, g] if P is not None else np.zeros(len(same))
                if len(same) > 1:                       # the number may repeat on the property: stay with the best one's neighbours
                    c = C.tc[same[int(np.argmax(q))]]
                    same = [t for t in same if np.hypot(*(C.tc[t] - c)) < 200]
                ts, p = same, 0.95
        elif ts:
            votes = [n for t in ts if tn[t] for n in tn[t][0][:1]]
            if votes and p > 0.3:
                nums, how = [max(set(votes), key=votes.count)], 'ref'
        if says_practice(tags) and not num or (how == 'inferred' and hp[g] < 0.5):
            prac.append(g); continue
        for n in nums:
            new.append(dict(g=g, n=n, loop=loop, par=par_of(tags) if num else None, method=how, tees=list(ts), line=None,
                            conf=round(float((0.9 if how == 'ref' else 0.9 * min(1, hp[g])) * (p if ts else 0.3)), 3), osm=None, pair_p=p))
    for h in new:
        if h['tees']:
            far = max(h['tees'], key=lambda t: np.hypot(*(C.tc[t] - C.gc[h['g']])))
            h['line'] = play_line(C, far, h['g'])
    everything = H + new
    info = {}
    unn = [h for h in new if h['n'] is None]
    numbered = [h for h in everything if h['n'] is not None]
    if want_order and not numbered and not [h for h in H if h['n'] is None] and len(unn) in (9, 18) and all(h['tees'] for h in unn):
        o, conf, f, raw = order_holes(C, [(h['tees'], h['g']) for h in unn], [h['pair_p'] for h in unn], prac, M)
        info = dict(order=[unn[i]['g'] for i in o], conf=conf, f=f, raw=raw)
        if conf >= NUMBER_MARGIN:
            for k, i in enumerate(o):
                unn[i]['n'] = k + 1; unn[i]['conf'] = round(min(unn[i]['conf'], conf), 3)
    split_loops(C, everything)
    fill_gaps(C, everything)
    return everything, prac, info


def fill_gaps(C, hs):
    """A loop with exactly one number missing between 1 and 9/18, and one unnumbered hole that fits the walk, gets it."""
    loops = {}
    for h in hs:
        if h['n'] is not None:
            loops.setdefault(h['loop'], {})[h['n']] = h
    spare = [h for h in hs if h['n'] is None and h['line'] is not None]
    for name, k in loops.items():
        top = 9 if max(k) <= 9 else 18
        miss = [n for n in range(1, top + 1) if n not in k]
        if max(k) > 18 or len(miss) > top // 3 or not spare:
            continue
        for n in miss:
            a, b = k.get(n - 1), k.get(n + 1)
            if not (a or b):
                continue
            c = [((walk(a, h) if a else 150) + (walk(h, b) if b else 150), i) for i, h in enumerate(spare) if h['n'] is None]
            c.sort()
            if c and c[0][0] < 400 and (len(c) == 1 or c[1][0] > c[0][0] + 150):
                h = spare[c[0][1]]
                h['n'], h['loop'] = n, name
                h['conf'] = round(h['conf'] * 0.9, 3)


def doubt_of(C, h, spots):
    """Why the yardage of a hole may be badly off, or None. It catches only a minority of the bad ones: most are
    back tees nobody outlined, which leave no trace."""
    if h['g'] is None:
        return 'no green'
    if not spots:
        return 'no tee'
    y = length_from(C, h, np.asarray(spots[0][1])) / YD
    lo, hi = LENGTHS.get(h['par'], (60, 700))
    if not lo <= y <= hi:
        return 'length'
    if h['method'] == 'line' and y - h['line'].length / YD > 60:
        return 'far tee'
    if h['method'] != 'line' and h['conf'] < 0.6:
        return 'guess'
    return None


def rows_of(cid, C, hs, prac):
    out = []
    for h in hs:
        ln = h['line']
        tl = []
        spots = tee_spots(C, h)
        for t, p in spots:
            q = C.f.back(shapely.Point(p))
            tags = C.T[t][2] if t is not None else {}
            tl.append({'feature_id': C.T[t][0] if t is not None else None, 'lon': q.x, 'lat': q.y, 'colour': tags.get('tee') or tags.get('colour')})
        out.append(dict(course_id=cid, kind='hole', loop=h['loop'] or None, loop_guessed=bool(h.get('guessed_loop')), number=h['n'], par=h['par'],
                        green_feature_id=C.G[h['g']][0] if h['g'] is not None else None, tees=tl,
                        line=C.f.back(ln).wkb if ln is not None else None, length_m=round(ln.length, 1) if ln is not None else None,
                        method=h['method'], confidence=float(h['conf']), osm_id=h['osm'], doubt=doubt_of(C, h, spots)))
    for g in prac:
        out.append(dict(course_id=cid, kind='practice', loop=None, loop_guessed=False, number=None, par=None, green_feature_id=C.G[g][0], tees=[],
                        line=None, length_m=None, method='inferred', confidence=0.8 if says_practice(C.G[g][2]) else 0.6, osm_id=None, doubt=None))
    return out


def infer(feats, final=False):
    """Polygons only: [(class, feature_id, lon/lat shape, tags)] -> rows like holes.parquet. For courses that only our
    own finder has seen: read_found(path) gives the input. Use final=True for the hole lists that ship."""
    feats = [f for f in feats if f[0] in CLASSES and f[2] is not None and not f[2].is_empty]
    if not any(f[0] == 'green' for f in feats):
        return []
    C = Course(feats)
    if not len(C.G):
        return []
    hs, prac, _ = holes_of(C, [], final_model() if final else model())
    return rows_of(None, C, hs, prac)


# ---------------------------------------------------------------- outlines from the photo finder
FOUND_SIZE = {'green': (60, 3500), 'tee': (18, 1500), 'fairway': (300, 1e9)}     # square metres


def read_found(path, min_conf=0.0):
    """A finder file (GeoJSON, lon/lat) -> [(class, id, shape, tags)], the shape mapper.build and Course also take.

    Skips shapes the finder marked held_back (it sets that bar) and any under min_conf. Ids are 8 characters, 'x' first, made from the place, so they do
    not depend on the order in the file. Use these same tuples for the mapper so greens[].i matches.
    """
    j = json.load(open(path))
    out, seen = [], set()
    if j.get('held_back'):
        return out
    for f in j.get('features', []):
        p = f.get('properties') or {}
        k = p.get('class', 'green' if 'green_id' in p else None)
        if k == 'water':
            k = 'water_hazard'
        if k not in CLASSES or p.get('held_back') or float(p.get('confidence') or 1) < min_conf or not f.get('geometry'):
            continue
        g = shapely.make_valid(shapely.geometry.shape(f['geometry']))
        for q in getattr(g, 'geoms', [g]):
            if q.geom_type != 'Polygon' or q.is_empty:
                continue
            i = 'x' + hashlib.sha1(f'{k} {q.centroid.x:.5f} {q.centroid.y:.5f}'.encode()).hexdigest()[:7]
            if i not in seen:
                seen.add(i)
                out.append((k, i, q, {'found': 1, 'confidence': p.get('confidence')}))
    return out


def merge_found(drawn, found):
    """Drawn outlines plus what only the finder saw. A drawn outline is never moved, changed or dropped.

    Both are [(class, id, lon/lat shape, tags)]. A found shape is left out when it is the wrong size, when it covers a
    drawn one of its class (or its centre is within 6 m of one: a tee; 15 m: a green), when it repeats an earlier found
    one, and, for tees, when it lies on a green.
    """
    drawn = list(drawn)
    found = [f for f in found if f[0] in FOUND_SIZE]
    if not found:
        return drawn
    F = Frame(found[0][2].centroid.x, found[0][2].centroid.y)
    have = {k: [F.to(g if g.is_valid else g.buffer(0)) for c, _, g, _ in drawn if c == k and g.geom_type in ('Polygon', 'MultiPolygon')] for k in FOUND_SIZE}
    gap = {'green': 15, 'tee': 6, 'fairway': 0}
    out = []
    for k in ('green', 'fairway', 'tee'):
        for f in sorted((f for f in found if f[0] == k), key=lambda f: -((f[3] or {}).get('confidence') or 1)):
            g = F.to(f[2] if f[2].is_valid else f[2].buffer(0))
            lo, hi = FOUND_SIZE[k]
            if not lo <= g.area <= hi:
                continue
            old = np.array(have[k], object)
            if len(old):
                over = shapely.area(shapely.intersection(old, g)) / np.minimum(shapely.area(old), g.area).clip(1)
                if over.max() > 0.2 or (shapely.distance(shapely.centroid(old), g.centroid) < gap[k]).any():
                    continue
            if k == 'tee' and have['green'] and shapely.area(shapely.intersection(np.array(have['green'], object), g)).max() > 0.3 * g.area:
                continue
            have[k].append(g)
            out.append((f[0], f[1], f[2], {**(f[3] or {}), 'found': 1}))
    return drawn + out


_M = None
def model(path=None):
    """Load a fit once per process; a path replaces whatever is loaded."""
    global _M
    if path or _M is None:
        _M = pickle.load(open(path or MODEL, 'rb'))
    return _M


_final = None
def final_model():
    global _final
    if _final is None:
        _final = pickle.load(open(FINAL, 'rb'))
    return _final


# ---------------------------------------------------------------- into the app's course file
def add_holes(course, rows):
    """Add course['holes'] = [{n, loop?, par?, g, t:[{x,y,z?}] longest first, l:[x,y,...], m?, d?}] in the file's decimetre frame.

    course: a file from mapper.py. rows: that course's rows of holes.parquet. Holes whose green is not in the file are left out.
    """
    from pyproj import Transformer
    zone, ox, oy = course['o']
    tr = Transformer.from_crs(4326, 26900 + zone, always_xy=True).transform
    at = {g['i']: k for k, g in enumerate(course.get('greens', []))}
    dm = lambda x, y: (int(round((x - ox) * 10)), int(round((y - oy) * 10)))
    tz = [(_mid(t['k']), t['z']) for t in course.get('t', []) if 'z' in t]
    out = []
    for r in rows:
        g = at.get((r['green_feature_id'] or '')[:8])
        if g is None:
            continue
        if r['kind'] == 'practice':
            course['greens'][g]['practice'] = 1
            continue
        h = {'n': None if r['number'] is None or r['number'] != r['number'] else int(r['number']), 'g': g}
        if r['loop']:
            h['loop'] = r['loop']
        if r['par'] and r['par'] == r['par']:
            h['par'] = int(r['par'])
        if r['method'] != 'line':
            h['m'] = r['method']
        if r.get('doubt'):
            h['d'] = r['doubt']
        h['t'] = []
        for t in r['tees'] if r['tees'] is not None else []:
            x, y = dm(*tr(t['lon'], t['lat']))
            q = {'x': x, 'y': y}
            z = min(((math.hypot(a[0] - x, a[1] - y), v) for a, v in tz), default=(1e9, 0))
            if z[0] < (250 if t['feature_id'] else 60):        # same box (the back tee stands behind its box's centre)
                q['z'] = z[1]
            h['t'].append(q)
        h['l'] = []
        if r['line'] is not None:
            for a, b in shapely.from_wkb(r['line']).coords:
                h['l'] += dm(*tr(a, b))
        out.append(h)
    out.sort(key=lambda h: (h.get('loop') or '', h['n'] or 99))
    course['holes'] = out
    return course


def _mid(k):
    if len(k) < 6:
        return k[0], k[1]
    c = shapely.Polygon(np.array(k).reshape(-1, 2)).centroid
    return c.x, c.y


# ---------------------------------------------------------------- batch: load, train, score, run
def load():
    """{course_id: (lon, lat, [(class, id, wkb, tags json)], [(osm id, wkb, tags json)], set)}"""
    import pyarrow.parquet as pq, pyarrow.compute as pc
    cs = pq.read_table(f'{D}/courses.parquet', columns=['course_id', 'lon', 'lat', 'polygon', 'set'])
    ids = cs['course_id'].to_pylist(); sets = cs['set'].to_pylist()
    poly = shapely.from_wkb(cs['polygon'].to_numpy(zero_copy_only=False))
    F = {i: [] for i, s in zip(ids, sets) if s != 'sealed_outline'}
    t = pq.read_table(f'{D}/features.parquet', columns=['course_id', 'class', 'feature_id', 'geometry', 'source_tags'],
                      filters=pc.field('class').isin(CLASSES) & (pc.field('duplicate') == False))
    gid, gcourse = [], []
    for c, k, i, g, s in zip(*(t.column(n).to_pylist() for n in ['course_id', 'class', 'feature_id', 'geometry', 'source_tags'])):
        if c in F:
            F[c].append((k, i, g, s))
            if k == 'green':
                gid.append(g); gcourse.append(c)
    del t
    L = {i: [] for i in F}
    lt = pq.read_table(f'{D}/osm_holes.parquet')
    ln = shapely.from_wkb(lt['geometry'].to_numpy(zero_copy_only=False))
    gt = shapely.STRtree(shapely.from_wkb(np.array(gid, object)))
    vote = {}
    for e in (0, -1):
        a, b = gt.query(shapely.get_point(ln, e), predicate='dwithin', distance=0.0002)
        for x, y in zip(a.tolist(), b.tolist()):
            vote.setdefault(x, []).append(gcourse[y])
    ct = shapely.STRtree(poly)
    over = {}
    a, b = ct.query(ln, predicate='intersects')
    ov = shapely.length(shapely.intersection(ln[a], shapely.make_valid(poly[b])))
    for x, y, v in zip(a.tolist(), b.tolist(), ov.tolist()):
        over.setdefault(x, {})[ids[y]] = v
    lost = 0
    for x, (oid, g, s) in enumerate(zip(lt['osm_id'].to_pylist(), lt['geometry'].to_pylist(), lt['tags'].to_pylist())):
        o = over.get(x, {})
        v = [c for c in vote.get(x, [])]
        c = max(set(v) | set(o), key=lambda c: (v.count(c) * 1e-3 + o.get(c, 0)), default=None)
        if c in L:
            L[c].append((oid, g, s))
        else:
            lost += 1
    print(f'{len(ln)} lines, {lost} not on a listed course', flush=True)
    return {i: (lo, la, F[i], L[i], s) for i, lo, la, s in zip(ids, cs['lon'].to_pylist(), cs['lat'].to_pylist(), sets) if i in F}


def open_up(rec, hide=False, found=None):
    lo, la, fs, ls, _ = rec
    fs = [(k, i, shapely.from_wkb(g), {} if hide else json.loads(s or '{}')) for k, i, g, s in fs]
    C = Course(merge_found(fs, found) if found else fs, lo, la)
    return C, [(o, shapely.from_wkb(g), json.loads(s or '{}')) for o, g, s in ls]


def fold(cid):
    return int(hashlib.md5(cid.encode()).hexdigest(), 16) % 6      # 0,1 test; 2,3 and 4,5 the two training halves


def usable(A):
    """Courses for training and scoring: open, not on the keeper's undrawn list, no features withheld."""
    import pyarrow.parquet as pq
    no = set(json.load(open(f'{D}/undrawn40.json'))['course_ids'])
    t = pq.read_table(f'{D}/courses.parquet', columns=['course_id', 'features_withheld'])
    no |= {c for c, w in zip(*(t[k].to_pylist() for k in t.column_names)) if w}
    return [c for c, r in A.items() if r[4] == 'open' and c not in no and len(r[3]) >= 9 and sum(f[0] == 'green' for f in r[2]) >= 9]


def truth(rec):
    """Holes from drawn lines: (Course, holes). Only those whose line reaches a green."""
    C, ln = open_up(rec)
    H = from_lines(C, ln)
    hole_tees(C, H, tee_nums=False)
    return C, H


def complete(H):
    """{green: number} when the lines give exactly one 9 or 18 hole round, else None."""
    k = {h['n']: h['g'] for h in H}
    if len(H) in (9, 18) and None not in k and sorted(k) == list(range(1, len(H) + 1)) and None not in k.values() and len(set(k.values())) == len(H):
        return {g: n for n, g in k.items()}


def _pairs(a):
    cid, rec = a
    C, H = truth(rec)
    if not len(C.T) or not len(C.G):
        return None
    X = pair_features(C)
    own = {}
    for h in H:
        for t in h['tees']:
            own.setdefault(t, set()).add(h['g'])
    xs, ys = [], []
    for t, gs in own.items():
        if None in gs:
            continue
        ok = (X[t, :, 0] > 45) & (X[t, :, 0] < 640)
        xs.append(X[t][ok]); ys.append(np.isin(np.flatnonzero(ok), list(gs)))
    return (np.vstack(xs), np.concatenate(ys)) if xs else None


def _greens(a):
    """Stage 2 rows: green-or-practice, tour and start, with the pair model from the other half."""
    cid, rec = a
    C0, H = truth(rec)
    C, _ = open_up(rec, hide=True)
    if not len(C.T) or not len(C.G):
        return None
    m, best, P = match(C, _M)
    hit = {h['g'] for h in H if h['g'] is not None}
    full = complete(H)
    gx = green_features(C, m, best, P)
    y = np.array([g in hit for g in range(len(C.G))])
    # without a full round of lines an unlined green may just be undrawn, so only complete courses teach "practice"
    nh = len(hit)
    res = dict(g=(gx, y) if nh in (9, 18, 27, 36) else None, cid=cid)
    if full and all(g in m for g in full):
        gs = sorted(full)
        hs = [(m[g][0], g) for g in gs]
        prac = [g for g in range(len(C.G)) if g not in full]
        o, _, f, (o0, SX) = order_holes(C, hs, [m[g][1] for g in gs], prac, _M)
        num = [full[gs[i]] for i in o0]
        n = len(num)
        r = num.index(1)
        y = np.zeros((n, n), bool)
        for i in range(n):
            y[o0[i], [q for q in range(n) if full[gs[q]] == num[i] % n + 1]] = True
        off = ~np.eye(n, dtype=bool)
        res['w'] = (walk_features(C, hs, walk_matrix(C, hs))[off], y[off])
        res['tour_ok'] = num[r:] + num[:r] == list(range(1, n + 1))
        steps = sum((num[(i + 1) % n] - num[i]) % n == 1 for i in range(n))
        if steps >= n - 3:
            res['s'] = (SX, np.arange(n) == r)
        res['f'] = f; res['right'] = [full[gs[i]] for i in o] == list(range(1, n + 1))
    return res


def pool(fn, jobs, n=int(os.environ.get('WORKERS', 2))):
    import multiprocessing as mp
    tour(np.ones((3, 3)))                               # compile once, before forking
    with mp.get_context('fork').Pool(n) as p:
        yield from p.imap_unordered(fn, jobs, chunksize=8)


def boost(X, y, **k):
    from sklearn.ensemble import HistGradientBoostingClassifier as B
    return B(**{'max_iter': 300, 'learning_rate': 0.06, 'max_leaf_nodes': 31, 'l2_regularization': 1.0, 'early_stopping': False, 'random_state': 0, **k}).fit(X, y)


def train(A):
    global _M
    t0 = time.time()
    ids = usable(A)
    halves = [[(c, A[c]) for c in ids if fold(c) in q][:1400] for q in ((2, 3), (4, 5))]
    print('courses to learn from', [len(h) for h in halves], flush=True)
    small = dict(max_iter=120, max_leaf_nodes=12, min_samples_leaf=30)
    pm, S = [], []
    for h in halves:
        r = [x for x in pool(_pairs, h) if x]
        X, y = np.vstack([a for a, _ in r]), np.concatenate([b for _, b in r])
        print('pairs', X.shape, round(y.mean(), 3), round(time.time() - t0), flush=True)
        pm.append((X, y))
    half = [boost(*p) for p in pm]
    def stack(rows, key):
        q = [x[key] for x in rows if x.get(key)]
        return np.vstack([a for a, _ in q]), np.concatenate([b for _, b in q])
    for k, h in enumerate(halves):                      # cross-fitted: each half scored by the other's matcher
        _M = {'pair': half[1 - k]}
        S.append([x for x in pool(_greens, h) if x])
    print('shortest-walk tour right', np.mean([x['tour_ok'] for q in S for x in q if 'f' in x]), round(time.time() - t0), flush=True)
    wm = [boost(*stack(q, 'w'), **small) for q in S]
    wall = boost(*stack(S[0] + S[1], 'w'), **small)
    S = []
    for k, h in enumerate(halves):                      # again, now with a learned step cost
        _M = {'pair': half[1 - k], 'walk': wm[1 - k]}
        S.append([x for x in pool(_greens, h) if x])
    g = [x['g'] for s in S for x in s if x['g']]
    M = {'walk': wall, 'pair': boost(np.vstack([p[0] for p in pm]), np.concatenate([p[1] for p in pm]))}
    M['green'] = boost(np.vstack([a for a, _ in g]), np.concatenate([b for _, b in g]), **small)
    s = [x['s'] for q in S for x in q if 's' in x]
    M['start'] = boost(np.vstack([a for a, _ in s]), np.concatenate([b for _, b in s]), **small)
    # the order model needs honest start scores, so refit the start model on each half for the other
    fx, fy = [], []
    for k, h in enumerate(halves):
        q = [x['s'] for x in S[1 - k] if 's' in x]
        _M = {'pair': half[1 - k], 'walk': wm[1 - k], 'start': boost(np.vstack([a for a, _ in q]), np.concatenate([b for _, b in q]), **small)}
        for x in pool(_greens, h):
            if x and 'f' in x:
                fx.append(x['f']); fy.append(x['right'])
    print('tour right', np.mean([x['tour_ok'] for q in S for x in q if 'f' in x]), 'every number right', np.mean(fy), 'of', len(fy), flush=True)
    from sklearn.ensemble import RandomForestClassifier
    M['order'] = RandomForestClassifier(400, min_samples_leaf=8, random_state=0, n_jobs=1).fit(np.array(fx), np.array(fy))
    _M = M
    pickle.dump(M, open(MODEL, 'wb'))
    print('trained in', round(time.time() - t0), 's', flush=True)


def damage(rec, seed):
    """A copy of a course as the photo finder might see it: tees missing (none to nearly all), some fairways gone, edges off."""
    import random
    q = random.Random(seed)
    lo, la, fs, ls, s = rec
    keep = {'tee': q.uniform(0.02, 1), 'fairway': q.uniform(0.6, 1), 'green': 0.97, 'driving_range': 0}
    f = Frame(lo, la)
    out = []
    for k, i, g, t in fs:
        if q.random() > keep.get(k, 1):
            continue
        g = f.to(shapely.from_wkb(g)).buffer(q.choice((-1, 0, 1)))
        if g.geom_type == 'Polygon' and not g.is_empty:
            out.append((k, i, f.back(g).wkb, t))
    return lo, la, out, ls, s


def refit(A, out):
    """Refit only the tee matcher and the practice-green check, on drawn courses plus damaged copies. The order models stay."""
    global _M
    old = dict(model())
    t0 = time.time()
    halves = [[(c, A[c]) for c in usable(A) if fold(c) in q][:900] for q in ((2, 3), (4, 5))]
    halves = [h + [(c, damage(r, c)) for c, r in h] for h in halves]
    pm = []
    for h in halves:
        q = [x for x in pool(_pairs, h, 1) if x]
        pm.append((np.vstack([a for a, _ in q]), np.concatenate([b for _, b in q])))
        print('pairs', pm[-1][0].shape, round(time.time() - t0), flush=True)
    half = [boost(*p, max_iter=150) for p in pm]
    print('half models', round(time.time() - t0), flush=True)
    gx, gy = [], []
    for k, h in enumerate(halves):
        _M = {'pair': half[1 - k]}
        more = h + [(c, damage(r, c + 'b')) for c, r in h[:len(h) // 2]]
        for x in pool(_green_rows, more, 1):
            if x:
                gx.append(x[0]); gy.append(x[1])
    M = {**old, 'pair': boost(np.vstack([p[0] for p in pm]), np.concatenate([p[1] for p in pm])),
         'green': boost(np.vstack(gx), np.concatenate(gy), max_iter=160, max_leaf_nodes=12, min_samples_leaf=30)}
    _M = M
    pickle.dump(M, open(out, 'wb'))
    print('refitted in', round(time.time() - t0), 's', flush=True)


def _green_rows(a):
    C0, H = truth(a[1])
    C, _ = open_up(a[1], hide=True)
    hit = {h['g'] for h in H if h['g'] is not None}
    if not len(C.G) or len(H) not in (9, 18, 27, 36):
        return None
    m, best, P = match(C, _M)
    return green_features(C, m, best, P), np.array([g in hit for g in range(len(C.G))])


def _score(a):
    """Hide lines and tags, infer, compare."""
    cid, rec = a
    C0, H = truth(rec)
    C, _ = open_up(rec, hide=True)
    hs, prac, info = holes_of(C, [], _M)
    inf = {h['g']: h for h in hs}
    full = complete(H)
    r = dict(cid=cid, full=bool(full), nG=len(C.G), nT=len(C.T), holes=[], nhole=len({h['g'] for h in H}), numbered=any(h['n'] for h in hs), conf=info.get('conf'))
    hit = {h['g'] for h in H}
    for h in H:
        if h['g'] is None or not h['tees']:
            continue
        i = inf.get(h['g'])
        tr = set(h['tees'])
        r['holes'].append(dict(found=i is not None, pair=bool(i and i['tees'] and sum(t in tr for t in i['tees']) >= 0.5 * len(i['tees'])),
                               any=bool(i and set(i['tees']) & tr), conf=i['conf'] if i else 0,
                               exact=bool(i and set(i['tees']) == tr), tl=h['line'].length, il=i['line'].length if i and i['line'] is not None else None,
                               num=(i['n'] == h['n']) if i and i['n'] else None))
    r['practice_as_hole'] = sum(g not in hit for g in inf) if full else None
    r['npractice'] = len(C.G) - len(hit) if full else None
    if full and info.get('order'):
        r['order_right'] = [full.get(g) for g in info['order']] == list(range(1, len(info['order']) + 1))
    return r


def evaluate(A):
    model(sys.argv[2] if len(sys.argv) > 2 else None)
    t0 = time.time()
    R = list(pool(_score, [(c, A[c]) for c in usable(A) if fold(c) < 2][:1000]))
    h = [x for r in R for x in r['holes']]
    pc = lambda v: f'{100 * np.mean(list(v)):.1f}%' if len(v := list(v)) else 'n/a'
    print(f'{len(R)} held-out courses, {len(h)} holes with a drawn green and tee; lines and tags hidden')
    print('green recognised as a hole', pc(x['found'] for x in h), '| tees paired right', pc(x['pair'] for x in h), '| at least one right tee', pc(x['any'] for x in h), '| exact tee set', pc(x['exact'] for x in h))
    for a, b in ((0, .3), (.3, .6), (.6, .8), (.8, 1)):
        q = [x['pair'] for x in h if a < x['conf'] <= b]
        print(f'  confidence {a}-{b}: {len(q)} holes, paired right {pc(q)}')
    d = np.array([x['il'] - x['tl'] for x in h if x['pair'] and x['il']]) / YD
    print('inferred minus drawn line length, right pairs: median', round(float(np.median(d)), 1), 'yd, median size', round(float(np.median(abs(d))), 1), ', 90th', round(float(np.percentile(abs(d), 90)), 1))
    f = [r for r in R if r['full']]
    print(f'{len(f)} courses with one full 9/18: practice greens {sum(r["npractice"] for r in f)}, called holes {sum(r["practice_as_hole"] for r in f)}; every hole paired right', pc(all(x['pair'] for x in r['holes']) for r in f))
    o = [r for r in f if 'order_right' in r]
    print('order tried on', len(o), ', all numbers right', pc(r['order_right'] for r in o))
    for q in (.5, .6, .7, .8, .9):
        s = [r['order_right'] for r in o if r['conf'] >= q]
        print(f'  bar {q}: {len(s)} courses ({100 * len(s) / max(len(f), 1):.0f}% of full courses), all right {pc(s)}')
    s = [x['num'] for r in R if r['numbered'] for x in r['holes'] if x['num'] is not None]
    print('holes given a number', len(s), 'right', pc(s), f'| {time.time() - t0:.0f} s')
    return R


FOUND = None                    # folder of finder files to merge in; set by the command line


def _run(a):
    cid, rec = a
    try:
        p = f'{FOUND}/{cid}.geojson' if FOUND else None
        new = read_found(p) if p and os.path.exists(p) else None
        C, ln = open_up(rec, found=new)
        if not len(C.G) and not ln:
            return cid, [], None
        hs, prac, _ = holes_of(C, ln, final_model() if new else _M)
        return cid, rows_of(cid, C, hs, prac), None
    except Exception as e:
        return cid, [], f'{type(e).__name__}: {e}'


def run(A, out, n=2):
    import pyarrow as pa, pyarrow.parquet as pq
    model()
    if FOUND:
        final_model()
    t0 = time.time()
    tee = pa.struct([('feature_id', pa.string()), ('lon', pa.float64()), ('lat', pa.float64()), ('colour', pa.string())])
    sch = pa.schema([('course_id', pa.string()), ('kind', pa.string()), ('loop', pa.string()), ('loop_guessed', pa.bool_()), ('number', pa.int16()), ('par', pa.int8()),
                     ('green_feature_id', pa.string()), ('tees', pa.list_(tee)), ('line', pa.binary()), ('length_m', pa.float32()),
                     ('method', pa.string()), ('confidence', pa.float32()), ('osm_id', pa.int64()), ('doubt', pa.string())])
    rows, bad = [], []
    for k, (cid, r, e) in enumerate(pool(_run, list(A.items()), n), 1):
        rows += r
        if e:
            bad.append((cid, e))
        if k % 2000 == 0:
            print(k, len(A), round(time.time() - t0), 's', flush=True)
    rows.sort(key=lambda r: (r['course_id'], r['kind'], r['loop'] or '', r['number'] or 99))
    pq.write_table(pa.Table.from_pylist(rows, schema=sch), out)
    expected_greens(rows, os.path.join(os.path.dirname(os.path.abspath(out)), 'expected_greens.parquet'))
    print(len(rows), 'rows', len(bad), 'courses failed', bad[:5], round(time.time() - t0), 's')


def expected_greens(rows, out):
    """Where a drawn hole line ends and no green is outlined: a place for the photo finder to look.
    The keeper's undrawn test courses are left out, so the finder is scored there without this help."""
    import pyarrow as pa, pyarrow.parquet as pq
    no = set(json.load(open(f'{D}/undrawn40.json'))['course_ids'])
    e = []
    for r in rows:
        if r['kind'] == 'hole' and r['method'] == 'line' and r['green_feature_id'] is None and r['course_id'] not in no:
            x, y = shapely.from_wkb(r['line']).coords[-1]
            e.append(dict(course_id=r['course_id'], lon=x, lat=y, loop=r['loop'], n=r['number'], par=r['par'], osm_id=r['osm_id']))
    pq.write_table(pa.Table.from_pylist(e, schema=pa.schema([('course_id', pa.string()), ('lon', pa.float64()), ('lat', pa.float64()), ('loop', pa.string()),
                                                              ('n', pa.int16()), ('par', pa.int8()), ('osm_id', pa.int64())])), out)
    print(len(e), 'greens expected where none is drawn, on', len({x['course_id'] for x in e}), 'courses')


if __name__ == '__main__':
    what = sys.argv[1] if len(sys.argv) > 1 else ''
    if what not in ('train', 'refit', 'eval', 'run'):
        sys.exit(__doc__)
    A = load()
    if what == 'train':
        train(A); evaluate(A)
    elif what == 'refit':
        refit(A, sys.argv[2])
    elif what == 'eval':
        evaluate(A)
    elif what == 'run':
        FOUND = sys.argv[4] if len(sys.argv) > 4 else None
        run(A, sys.argv[2] if len(sys.argv) > 2 else f'{D}/holes.parquet', int(sys.argv[3]) if len(sys.argv) > 3 else 2)
