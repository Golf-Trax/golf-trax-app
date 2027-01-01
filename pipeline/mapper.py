"""Build one compact map file per golf course from USGS 3DEP 1 m heights and drawn outlines.

Output (JSON, one per course), all lengths in integer decimetres in a local frame:
  x east / y north of `o` (UTM zone + easting/northing of the origin, NAD83).
  greens[]: {p: ring, c:[x,y], g:{x,y,w,h,z}} where z is heights in cm as
  base64 int8 deltas (see encode), 1 m cells, row 0 = north, g.b = height of the top-left cell.
Slope everywhere = gradient of the least-squares plane in a 5 x 5 m window, in percent.
"""
import base64, json, math, os, sys
os.environ.setdefault('GDAL_DISABLE_READDIR_ON_OPEN', 'EMPTY_DIR')
os.environ.setdefault('CPL_VSIL_CURL_ALLOWED_EXTENSIONS', '.tif')
os.environ.setdefault('GDAL_HTTP_MAX_RETRY', '6')
os.environ.setdefault('GDAL_HTTP_RETRY_DELAY', '1')
os.environ.setdefault('GDAL_HTTP_MULTIPLEX', 'NO')
os.environ.setdefault('GDAL_CACHEMAX', '256')
import numpy as np
import rasterio, shapely
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.windows import Window
from pyproj import Transformer
from scipy.ndimage import correlate, distance_transform_edt

D = os.environ.get('GOLFMAP_DATA', '/workspace/golfmap/data')
ND = np.nan


def plane_slope(z):
    """Percent slope and downhill direction (deg clockwise from grid north) at 1 m cells."""
    k = np.tile(np.arange(-2, 3) / 50.0, (5, 1))      # sum(x^2) over 5x5 = 50
    gx = correlate(z, k, mode='constant', cval=ND)
    gy = correlate(z, -k.T, mode='constant', cval=ND)  # rows run south
    return np.hypot(gx, gy) * 100, np.degrees(np.arctan2(-gx, -gy)) % 360


_tiles = None
def tiles():
    global _tiles
    if _tiles is None:
        import pyarrow.parquet as pq
        _tiles = {}
        t = pq.read_table(f'{D}/tiles.parquet', columns=['zone', 'x', 'y', 'project', 'url']).to_pydict()
        for z, x, y, p, u in zip(*t.values()):
            _tiles.setdefault(p, {})[(z, x, y)] = u
    return _tiles


def zones_of(project):
    return {k[0] for k in tiles().get(project, {})}


def read_heights(project, zone, x0, y0, x1, y1):
    """Mosaic the project's 1 m heights over [x0,x1]x[y0,y1] (integer metres). Row 0 is the north edge."""
    H, W = y1 - y0, x1 - x0
    out = np.full((H, W), ND, 'float32')
    for tx in range(x0 // 10000, x1 // 10000 + 1):
        for ty in range(y0 // 10000, y1 // 10000 + 2):      # ty = north edge / 10 km
            u = tiles()[project].get((zone, tx, ty))
            if not u:
                continue
            with rasterio.open('/vsicurl/' + u) as s:
                c0, r0 = round(x0 - s.bounds.left), round(s.bounds.top - y1)
                a, b = max(c0, 0), max(r0, 0)
                c, d = min(c0 + W, s.width), min(r0 + H, s.height)
                if c <= a or d <= b:
                    continue
                z = s.read(1, window=Window(a, b, c - a, d - b), masked=True).filled(ND).astype('float32')
                z[(z < -1000) | (z > 9000)] = ND
                v = out[b - r0:d - r0, a - c0:c - c0]
                np.copyto(v, z, where=np.isnan(v))
    return out


def to_utm(tr, g):
    return shapely.transform(g, lambda a: np.column_stack(tr(a[:, 0], a[:, 1])))


def dm(v):
    return int(round(v * 10))


def ring(geom, ox, oy, tol=0.25):
    g = geom.simplify(tol)
    if g.geom_type != 'Polygon':
        g = max(g.geoms, key=lambda q: q.area)
    return [n for x, y in list(g.exterior.coords)[:-1] for n in (dm(x - ox), dm(y - oy))]


def encode(p):
    """Heights in cm as base64 int8 deltas: cell minus its west neighbour (first column: minus the cell to
    the north; top left: 0, its height is the base). Steps clip at +-127 cm and the error is carried on."""
    if np.isnan(p).any():
        i = distance_transform_edt(np.isnan(p), return_distances=False, return_indices=True)
        p = p[tuple(i)]
    c = np.round(p * 100).astype(int)
    base, out = int(c[0, 0]), np.zeros(c.shape, 'i1')
    first = base
    for r in range(c.shape[0]):
        d = max(-127, min(127, int(c[r, 0]) - first))
        out[r, 0], first = d, first + d
        cur = first
        for k, v in enumerate(c[r, 1:].tolist(), 1):
            d = max(-127, min(127, v - cur))
            out[r, k] = d
            cur += d
    return base, base64.b64encode(out.tobytes()).decode()


def measure_green(z, x0, y1, poly):
    """Stats plus the encoded height patch for one green. Returns None when the survey has no heights there."""
    a, b, c, d = poly.bounds
    m = 4
    gx0, gy1 = math.floor(a) - m, math.ceil(d) + m
    w, h = math.ceil(c) + m - gx0, gy1 - (math.floor(b) - m)
    r, q = y1 - gy1, gx0 - x0
    if r < 0 or q < 0 or r + h > z.shape[0] or q + w > z.shape[1]:
        return None
    p = z[r:r + h, q:q + w]
    mask = rasterize([poly], (h, w), transform=from_origin(gx0, gy1, 1, 1)).astype(bool)
    if mask.sum() < 20 or np.isnan(p[mask]).mean() > 0.02:
        return None
    s, _ = plane_slope(p)
    inner = poly.buffer(-3)
    core = rasterize([inner], (h, w), transform=from_origin(gx0, gy1, 1, 1)).astype(bool) if inner.area > 30 else mask
    v = s[core & ~np.isnan(s)]
    if not v.size:
        return None
    base, enc = encode(p)
    return {'g': {'x': dm(gx0), 'y': dm(gy1), 'w': w, 'h': h, 'b': base, 'z': enc},
            's': [round(float(x), 2) for x in np.percentile(v, [50, 90])],
            'f': round(float((v <= 3).mean()), 2),
            'r': round(float(np.nanmax(p[mask]) - np.nanmin(p[mask])), 2)}


def outline_doubt(g):
    """Reason a green should be held back: real greens are gentle. Steep or tall ones mean the outline misses the green."""
    if g['s'][0] > 8 or g['s'][1] > 16:
        return 'steep'
    if g['r'] > 4:
        return 'tall'


LAYER = {'fairway': 'f', 'bunker': 'b', 'tee': 't', 'water_hazard': 'w', 'lateral_water_hazard': 'w'}


def build(course, feats, project, year):
    """course: dict(course_id,name,state,lon,lat). feats: list of (class, feature_id, shapely lon/lat geometry, tags)."""
    zs = zones_of(project)
    z0 = int((course['lon'] + 180) // 6) + 1
    zone = min(zs, key=lambda q: abs(q - z0))
    tr = Transformer.from_crs(4326, 26900 + zone, always_xy=True).transform
    fs = [(c, i, to_utm(tr, g), t) for c, i, g, t in feats if g.geom_type in ('Polygon', 'MultiPolygon')]
    fs = [(c, i, g if g.is_valid else g.buffer(0), t) for c, i, g, t in fs]
    gr = [f for f in fs if f[0] == 'green' and f[2].area > 40]
    if not gr:
        return {'id': course['course_id'], 'held': 'no outlines'}
    use = [f for f in fs if f[0] in LAYER or f[0] == 'green']
    b = shapely.total_bounds(np.array([f[2] for f in gr]))
    if max(b[2] - b[0], b[3] - b[1]) > 9000:
        return {'id': course['course_id'], 'held': 'too spread out'}
    x0, y0, x1, y1 = int(b[0]) - 20, int(b[1]) - 20, int(b[2]) + 21, int(b[3]) + 21
    ox, oy = (x0 + x1) // 2, (y0 + y1) // 2
    z = read_heights(project, zone, x0, y0, x1, y1)
    greens, held = [], 0
    for c, i, g, t in gr:
        m = measure_green(z, x0, y1, g)
        if not m:
            held += 1
            continue
        m['g']['x'] -= dm(ox)
        m['g']['y'] -= dm(oy)
        m['d'] = outline_doubt(m)
        if not m['d']:
            del m['d']
        m.update(i=i[:8], p=ring(g, ox, oy), c=[dm(g.centroid.x - ox), dm(g.centroid.y - oy)], a=round(g.area))
        greens.append(m)
    doubt = sum('d' in g for g in greens)
    out = {'v': 1, 'id': course['course_id'], 'name': course['name'], 'state': course['state'],
           'lon': round(course['lon'], 5), 'lat': round(course['lat'], 5),
           'o': [zone, ox, oy], 'laser': [project, int(year or 0)], 'greens': greens, 'nodata': held}
    if not greens:
        out['held'] = 'no laser heights'
    elif doubt > 0.25 * len(greens):
        out['held'] = 'outlines do not fit the survey'
    for c, i, g, t in use:
        if c in LAYER:
            k = {'k': ring(g, ox, oy, 0.5)}
            try:
                r, q = int(y1 - g.centroid.y), int(g.centroid.x - x0)
                if c == 'tee' and 0 <= r < z.shape[0] and 0 <= q < z.shape[1] and z[r, q] == z[r, q]:
                    k['z'] = dm(float(z[r, q]))
            except (ValueError, IndexError):
                pass
            out.setdefault(LAYER[c], []).append(k)
    return out


def load(ids=None):
    import pyarrow.parquet as pq, pyarrow.compute as pc
    cs = {c['course_id']: c for c in pq.read_table(f'{D}/courses.parquet', columns=['course_id', 'name', 'state', 'lon', 'lat', 'set', 'n_greens_drawn', 'has_laser']).to_pylist()}
    flt = pc.field('class').isin(list(LAYER) + ['green']) & (pc.field('duplicate') == False)
    if ids is not None:
        flt &= pc.field('course_id').isin(list(ids))
    t = pq.read_table(f'{D}/features.parquet', columns=['course_id', 'class', 'feature_id', 'geometry', 'source_tags'], filters=flt)
    F = {}
    for c, k, i, g, s in zip(*(t.column(n).to_pylist() for n in ['course_id', 'class', 'feature_id', 'geometry', 'source_tags'])):
        if c:
            F.setdefault(c, []).append((k, i, g, s))
    best = {}
    for r in pq.read_table(f'{D}/coverage.parquet').to_pylist():
        key = (r['frac'] >= 0.95, r['year'] or 0, r['frac'])
        if r['course_id'] not in best or key > best[r['course_id']][0]:
            best[r['course_id']] = (key, r['project'], r['year'])
    two = json.load(open(f'{D}/two_survey_builder.json'))
    for i, p in two.items():
        best[i] = (None, p if isinstance(p, str) else p.get('project'), best.get(i, (0, 0, 0))[2])
    return cs, F, best


def run_one(a):
    c, fs, proj, year, outdir = a
    try:
        m = build(c, [(k, i, shapely.from_wkb(g), json.loads(s or '{}')) for k, i, g, s in fs], proj, year)
    except Exception as e:
        m = {'id': c['course_id'], 'held': 'error', 'err': f'{type(e).__name__}: {e}'[:200]}
    path = f"{outdir}/{c['course_id']}.json"
    with open(path + '.part', 'w') as f:
        json.dump(m, f, separators=(',', ':'))
    os.replace(path + '.part', path)            # a killed run never leaves half a file
    return m['id'], m.get('held'), len(m.get('greens', [])), sum('d' in g for g in m.get('greens', [])), m.get('err')


if __name__ == '__main__':
    import multiprocessing as mp, time
    outdir, n = sys.argv[1], int(sys.argv[2])
    ids = sys.argv[3:] or None
    os.makedirs(outdir, exist_ok=True)
    if ids is None:                              # resume: load only what is left, to save memory
        import pyarrow.parquet as pq
        done = {f[:-5] for f in os.listdir(outdir)}
        ids = [i for i in pq.read_table(f'{D}/courses.parquet', columns=['course_id'])['course_id'].to_pylist() if i not in done]
    cs, F, best = load(ids)
    jobs = [(cs[i], fs, best[i][1], best[i][2], outdir) for i, fs in F.items()
            if i in best and any(f[0] == 'green' for f in fs)]
    del F
    t = time.time()
    with mp.get_context('fork').Pool(n, maxtasksperchild=200) as p, open(outdir.rstrip('/') + '.log', 'a') as log:
        for k, r in enumerate(p.imap_unordered(run_one, jobs), 1):
            print(*r, sep='\t', file=log, flush=True)
            if k % 250 == 0 or k == len(jobs):
                print(k, len(jobs), round(time.time() - t), r, flush=True)
