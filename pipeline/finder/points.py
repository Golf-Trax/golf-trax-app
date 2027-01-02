"""Read raw laser points for a polygon from the public USGS EPT store and turn them into 1 m rasters.

Nothing but a lon/lat polygon is needed. Only octree nodes touching the buffered polygon are fetched.
"""
import io, json, math, os, re, time
from concurrent.futures import ThreadPoolExecutor
import laspy, numpy as np, pandas as pd, requests, shapely
from pyproj import Transformer
from scipy import ndimage as ndi
from shapely.ops import transform as shp_transform

B = 'https://s3-us-west-2.amazonaws.com/usgs-lidar-public/'
DATA = os.environ.get('FINDER_DATA', '/workspace/golfmap/data/finder')
_s = None


def get(url):
    global _s
    if _s is None or _s[0] != os.getpid():
        s = requests.Session()
        s.mount('https://', requests.adapters.HTTPAdapter(pool_maxsize=32, max_retries=6))
        _s = (os.getpid(), s)
    for k in range(5):
        try:
            r = _s[1].get(url, timeout=60)
            if r.status_code in (403, 404):
                return None
            r.raise_for_status()
            return r.content
        except requests.RequestException:
            if k == 4:
                raise
            time.sleep(1 + 2 * k)


def year_of(name):
    """Survey year from a project name: 2019, or the D22 / B22 / A23 style suffix."""
    y = [int(v) for v in re.findall(r'(?<!\d)(20[0-2]\d)(?!\d)', name)]
    y += [2000 + int(v) for v in re.findall(r'_[A-D](\d\d)(?!\d)', name)]
    return max(y) if y else 2010


_ept = None
def ept():
    global _ept
    if _ept is None:
        _ept = pd.read_parquet(DATA + '/ept.parquet')
        _ept['year'] = _ept.project.map(year_of)
    return _ept


GRID = 40      # metres on the Mercator map
MAX_DENSITY = 10        # points per real m2; more adds cost, not accuracy
MAX_POINTS = 8e6       # keeps one course under about 3 GB


def nodes_for(row, poly):
    """Octree nodes of one project touching poly (EPSG:3857): [(key, points)], and a map of points per map m2 on GRID cells."""
    b = row.b
    size = b[3] - b[0]
    shapely.prepare(poly)
    out = []
    x0, y0, x1, y1 = poly.bounds
    nx, ny = int((x1 - x0) // GRID) + 1, int((y1 - y0) // GRID) + 1
    cx, cy = x0 + (np.arange(nx) + .5) * GRID, y0 + (np.arange(ny) + .5) * GRID
    dens = {}

    def load(k):
        c = get(f'{B}{row.project}/ept-hierarchy/{k}.json')
        return json.loads(c) if c else {}

    front, h = ['0-0-0-0'], load('0-0-0-0')
    while front:
        nxt, ext = [], []
        for k in front:
            n = h.get(k)
            if n is None:
                continue
            d, x, y, z = map(int, k.split('-'))
            s = size / 2 ** d
            bx = shapely.box(b[0] + x * s, b[1] + y * s, b[0] + (x + 1) * s, b[1] + (y + 1) * s)
            if not poly.intersects(bx):
                continue
            if n == -1:
                ext.append(k)
                continue
            if n > 0:
                out.append((k, n))
                m = dens.setdefault(d, np.zeros((ny, nx), 'f4'))
                X0, Y0, X1, Y1 = bx.bounds
                m[np.ix_((cy >= Y0) & (cy < Y1), (cx >= X0) & (cx < X1))] += n / s ** 2
            nxt += [f'{d+1}-{2*x+i}-{2*y+j}-{2*z+l}' for i in (0, 1) for j in (0, 1) for l in (0, 1)]
        if ext:
            with ThreadPoolExecutor(8) as ex:
                for m in ex.map(load, ext):
                    h.update(m)
            nxt += [k for k in ext if h.get(k, -1) != -1]
        front = nxt
    return out, dens, shapely.contains_xy(poly, *np.meshgrid(cx, cy))


def choose(poly3857, lat, only=None, min_density=1.2, avoid=()):
    """Candidate projects, best first: dense enough, then newest. Density is per real square metre."""
    e = ept()
    x0, y0, x1, y1 = poly3857.bounds
    bc = np.stack(e.bc.values)
    hit = e[(bc[:, 0] < x1) & (bc[:, 3] > x0) & (bc[:, 1] < y1) & (bc[:, 4] > y0)]
    if only:
        hit = hit[hit.project.isin(only)]
    hit = hit[~hit.project.isin(list(avoid))]
    k = 1 / math.cos(math.radians(lat)) ** 2
    cap = min(MAX_DENSITY, MAX_POINTS / (poly3857.area / k))
    c = []
    with ThreadPoolExecutor(6) as ex:
        for r, (n, dens, inside) in zip(hit.itertuples(), ex.map(lambda r: nodes_for(r, poly3857), hit.itertuples())):
            if not n or not inside.any():
                continue
            tot, deepest, keep = 0, max(dens), 1.0
            for d in sorted(dens):                      # stop descending once there are plenty of points
                was = np.median(tot[inside]) if d != min(dens) else 0
                tot = tot + dens[d] * k
                now = np.median(tot[inside])
                if now > cap:                   # and thin the last level down to the limit
                    deepest, keep = d, float((cap - was) / (now - was))
                    break
            cov = (tot > min_density * .5) & inside
            if not cov.any():
                continue
            c.append(dict(row=r, nodes=[q for q in n if int(q[0].split('-')[0]) <= deepest], deepest=deepest, keep=keep, density=float(np.median(tot[cov])),
                          cov=cov, frac=float(cov.sum() / inside.sum()), year=r.year))
    # whole coverage first, then density, then newest
    c.sort(key=lambda q: (min(round(q['frac'], 1), .9), q['density'] >= min_density, q['year'], q['density']), reverse=True)
    return c


def choose_set(cands, limit=3):
    """First candidate plus others only where the earlier ones leave gaps."""
    if not cands:
        return []
    out, cov = [cands[0]], cands[0]['cov'].copy()
    for q in sorted(cands[1:], key=lambda q: -(q['cov'] & ~cov).sum()):
        new = q['cov'] & ~cov
        if new.sum() >= 3 and len(out) < limit:
            out.append(dict(q, only=new)); cov |= q['cov']
    return out


def fetch(cand, poly, threads=6):
    """Points inside poly (3857). dict of arrays plus byte count."""
    row = cand['row']
    shapely.prepare(poly)
    bx = poly.bounds
    nb = [0]

    def one(k):
        raw = get(f'{B}{row.project}/ept-data/{k}.laz')
        if not raw:
            return None
        nb[0] += len(raw)
        l = laspy.read(io.BytesIO(raw))
        x, y = np.asarray(l.x), np.asarray(l.y)
        m = (x > bx[0]) & (x < bx[2]) & (y > bx[1]) & (y < bx[3])
        cl = np.asarray(l.classification)
        m &= ~np.isin(cl, (7, 18))
        if cand['keep'] < 1 and int(k.split('-')[0]) == cand['deepest']:
            m &= np.random.default_rng(0).random(len(x)) < cand['keep']
        m[m] = shapely.contains_xy(poly, x[m], y[m])
        if not m.any():
            return None
        g = lambda a, t: np.asarray(a)[m].astype(t)
        return (x[m], y[m], g(l.z, 'f4'), g(l.intensity, 'f4'), g(l.return_number, 'u1'), g(l.number_of_returns, 'u1'),
                cl[m].astype('u1'), g(l.point_source_id, 'u2'))
    with ThreadPoolExecutor(threads) as ex:
        p = [q for q in ex.map(one, [k for k, _ in cand['nodes']]) if q]
    if not p:
        return None, nb[0]
    return dict(zip('x y z i rn nr cl src'.split(), [np.concatenate(c) for c in zip(*p)])), nb[0]


def utm_fit(x, y, zone):
    """Fast 3857 -> UTM: a cubic fitted on a grid (sub-millimetre over a few km)."""
    t = Transformer.from_crs(3857, 26900 + zone, always_xy=True)
    cx, cy, s = x.mean(), y.mean(), max(np.ptp(x), np.ptp(y)) / 2 + 1
    def basis(u, v):
        return [u ** i * v ** j for i in range(4) for j in range(4 - i)]
    g = np.linspace(-1, 1, 12)
    u, v = (a.ravel() for a in np.meshgrid(g, g))
    X, Y = t.transform(cx + u * s, cy + v * s)
    A = np.stack(basis(u, v), 1)
    (ca, cb) = (np.linalg.lstsq(A, q, rcond=None)[0] for q in (X, Y))
    u, v = (x - cx) / s, (y - cy) / s
    X = np.zeros(len(x)); Y = np.zeros(len(x))
    for f, a, b in zip(basis(u, v), ca, cb):
        X += a * f; Y += b * f
    return X, Y


def fill(a, bad=None):
    bad = np.isnan(a) if bad is None else bad
    if not bad.any() or bad.all():
        return np.nan_to_num(a)
    i = ndi.distance_transform_edt(bad, return_distances=False, return_indices=True)
    return a[tuple(i)]


def nsmooth(a, w, s):
    """Gaussian mean of a with weights w (holes have w = 0)."""
    n = ndi.gaussian_filter(np.where(w > 0, a, 0) * w, s, truncate=3)
    d = ndi.gaussian_filter(w.astype('f4'), s, truncate=3)
    return np.where(d > 1e-3, n / np.maximum(d, 1e-3), np.nan)


def level_lines(I, X, Y, src, cell=12):
    """Even out brightness between flight lines: one log-gain per line from cells that several lines share."""
    ids, k = np.unique(src, return_inverse=True)
    if len(ids) < 2 or len(ids) > 60:
        return I, len(ids)
    gx, gy = (X // cell).astype(int), (Y // cell).astype(int)
    gx -= gx.min(); gy -= gy.min()
    n = (gx.max() + 1) * (gy.max() + 1)
    c = gx * (gy.max() + 1) + gy
    L = np.log(np.maximum(I, 1))
    j = c * len(ids) + k
    cnt = np.bincount(j, minlength=n * len(ids)).reshape(n, -1)
    m = np.bincount(j, L, minlength=n * len(ids)).reshape(n, -1) / np.maximum(cnt, 1)
    ok = cnt >= 8
    rows, rhs = [], []
    for a in range(len(ids)):
        for b in range(a + 1, len(ids)):
            q = ok[:, a] & ok[:, b]
            if q.sum() >= 15:
                r = np.zeros(len(ids)); w = min(q.sum(), 400) ** .5
                r[a], r[b] = w, -w
                rows.append(r); rhs.append(w * np.median(m[q, a] - m[q, b]))
    if not rows:
        return I, len(ids)
    rows.append(np.full(len(ids), 1e-2)); rhs.append(0)
    A = np.array(rows + list(np.eye(len(ids)) * .3)); r = np.r_[rhs, np.zeros(len(ids))]
    g = np.linalg.lstsq(A, r, rcond=None)[0]
    return I * np.exp(-g[k]).astype('f4'), len(ids)


CH = ['z', 'inten', 'inten_sd', 'rough', 'canopy', 'dens', 'multi', 'water', 'miss']


def rasterise(p, zone, bounds):
    """Base rasters at 1 m. bounds = integer UTM (x0,y0,x1,y1). Row 0 = north."""
    x0, y0, x1, y1 = bounds
    H, W = y1 - y0, x1 - x0
    X, Y = utm_fit(p['x'], p['y'], zone)
    m = (X >= x0) & (X < x1) & (Y > y0) & (Y <= y1)
    X, Y = X[m], Y[m]
    p = {k: v[m] for k, v in p.items()}
    c = (np.minimum((y1 - Y).astype(int), H - 1) * W + (X - x0).astype(int))
    N = H * W
    grd = np.isin(p['cl'], (2, 9, 8, 20)) 
    if grd.mean() < .05:
        grd = p['rn'] == p['nr']
    def mean(v, sel):
        n = np.bincount(c[sel], minlength=N)
        return (np.bincount(c[sel], v[sel], minlength=N) / np.maximum(n, 1)).reshape(H, W), n.reshape(H, W)
    z, n = mean(p['z'].astype('f8'), grd)
    zf = fill(np.where(n > 0, z, np.nan)).astype('f4')
    # second pass removes the bias from where points fall inside a cell
    zs = np.nan_to_num(nsmooth(zf, np.where(n > 0, 1., .05), 1.0))
    hag = p['z'] - zs.ravel()[c]
    low = (np.abs(hag) < .4) & (p['nr'] == 1)
    I, lines = level_lines(p['i'], X, Y, np.where(low, p['src'], 0)) if low.sum() > 1000 else (p['i'], 0)
    I = np.log(np.maximum(I, 1))
    ref = np.percentile(I[low], [10, 50, 90]) if low.any() else [0, 1, 2]
    I -= ref[1]                              # log units; scaling is done with the other features
    im, ni = mean(I, low)
    im2, _ = mean(I * I, low)
    w = ni.astype('f4')
    inten = fill(np.where(ni > 0, im, nsmooth(im, w, 1.2)))
    sm1, sm2 = nsmooth(im, w, 1.5), nsmooth(im2, w, 1.5)
    sd = np.sqrt(np.maximum(sm2 - sm1 ** 2, 0))
    # roughness: spread of single returns about a local plane
    gy, gx = np.gradient(ndi.gaussian_filter(zs, 1.0))
    fx, fy = X - x0 - (c % W) - .5, (y1 - Y) - (c // W) - .5
    res = p['z'] - (zs.ravel()[c] + gx.ravel()[c] * fx + gy.ravel()[c] * fy)
    r1, _ = mean(res, low); r2, _ = mean(res * res, low)
    a, b = nsmooth(r1, w, 1.5), nsmooth(r2, w, 1.5)
    rough = np.sqrt(np.maximum(b - a * a, 0))
    can = np.zeros(N, 'f4'); np.maximum.at(can, c, np.clip(hag, 0, 40))
    nall = np.bincount(c[p['rn'] == 1], minlength=N).reshape(H, W).astype('f4')
    mul, _ = mean((p['nr'] > 1).astype('f4'), np.ones(len(c), bool))
    wat, _ = mean((p['cl'] == 9).astype('f4'), np.ones(len(c), bool))
    out = np.stack([zs, inten, np.nan_to_num(sd), np.nan_to_num(rough, nan=.3), can.reshape(H, W), nall, mul, wat, (w == 0)]).astype('f4')
    return out, dict(lines=lines, ref=[round(float(v), 3) for v in ref])


def course_rasters(polygon, buffer=40, only=None, max_side=6000, with_info=True):
    """lon/lat shapely polygon -> (rasters [C,H,W], meta)."""
    t0 = time.time()
    c = polygon.centroid
    zone = int((c.x + 180) // 6) + 1
    k = 1 / math.cos(math.radians(c.y))
    P = shp_transform(Transformer.from_crs(4326, 3857, always_xy=True).transform, polygon).buffer(buffer * k)
    U = shp_transform(Transformer.from_crs(4326, 26900 + zone, always_xy=True).transform, polygon).buffer(buffer)
    b = U.bounds
    bounds = (math.floor(b[0]), math.floor(b[1]), math.ceil(b[2]), math.ceil(b[3]))
    if max(bounds[2] - bounds[0], bounds[3] - bounds[1]) > max_side:
        return None, dict(err='too spread out')
    cs = choose(P, c.y, only)
    t1 = time.time()
    if not cs:
        return None, dict(err='no point cloud')
    use, parts, nb, x0, y0 = choose_set(cs), [], 0, *P.bounds[:2]
    for j, cand in enumerate(use):
        q, n = fetch(cand, P)
        nb += n
        if q is None:
            continue
        if 'only' in cand:
            o = cand['only']
            m = o[np.minimum(((q['y'] - y0) // GRID).astype(int), o.shape[0] - 1), np.minimum(((q['x'] - x0) // GRID).astype(int), o.shape[1] - 1)]
            q = {k: v[m] for k, v in q.items()}
        q['src'] = q['src'].astype('i4') + j * 100000
        parts.append(q)
    if not parts:
        return None, dict(err='no points')
    p = {k: np.concatenate([q[k] for q in parts]) for k in parts[0]}
    if len(p['x']) < 1000:
        return None, dict(err='no points')
    t2 = time.time()
    r, info = rasterise(p, zone, bounds)
    cand = use[0]
    meta = dict(project=cand['row'].project, year=int(cand['year']), used=[(q['row'].project, int(q['year']), round(q['frac'], 2)) for q in use], density=round(cand['density'], 2), zone=zone, bounds=bounds,
                mb=round(nb / 1e6, 1), npts=len(p['x']), nodes=len(cand['nodes']), t_index=round(t1 - t0, 1), t_fetch=round(t2 - t1, 1), t_raster=round(time.time() - t2, 1),
                alternatives=[(q['row'].project, int(q['year']), round(q['density'], 1), round(q['frac'], 2)) for q in cs], **info)
    return r, meta


def save(path, r, meta):
    """Compact integers: cm for heights, 1/1000 for the rest."""
    z0 = float(np.median(r[0]))
    a = [np.clip(np.round((r[0] - z0) * 100), -32000, 32000)] + [np.clip(np.round(x * 1000), -32000, 32000) for x in (r[1], r[2], r[3], r[4] / 2, r[5] / 2, r[6], r[7], r[8])]
    np.savez_compressed(path, a=np.stack(a).astype('i2'), meta=json.dumps(dict(meta, z0=z0)))


def load(path):
    f = np.load(path)
    a, m = f['a'].astype('f4'), json.loads(str(f['meta']))
    a[0] = a[0] / 100
    a[1:] /= 1000
    a[4:6] *= 2
    return a, m
