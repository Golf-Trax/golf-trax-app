"""Everything the finder reads for one course: aerial photos at 0.6 m (several years) and 1 m USGS heights, on one UTM grid.

Grid: bounds are multiples of 6 m, photo pixels 0.6 m, height features 1.2 m (one cell = 2 x 2 photo pixels).
  prep.py LIST.parquet NTHREADS [YEARS]   -> crs/<id>.npz (photos as JPEG, height features, labels); YEARS is for training courses, the others get 2
  prep.py --older LIST.parquet SPLITS NTHREADS [N]   -> old/<id>.npz, N more years older than those already there"""
import io, json, math, os, sys, threading, time
from concurrent.futures import ThreadPoolExecutor
os.environ.setdefault('GDAL_CACHEMAX', '200'); os.environ.setdefault('OMP_NUM_THREADS', '1')
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import numpy as np, rasterio, rasterio.features, shapely
from PIL import Image
from pyproj import Transformer
from rasterio.transform import from_origin
from rasterio.vrt import WarpedVRT
from scipy import ndimage as ndi
import mapper, naip
D = '/workspace/golfmap/data/'
F = os.environ.get('FINDER_DATA', D + 'finder') + '/'
DEM = ['z8', 'z30', 'slope', 'curv', 'rough', 'inside']
CLASSES = ['green', 'fairway', 'bunker', 'tee', 'water']
CLASS_OF = {'green': 0, 'fairway': 1, 'bunker': 2, 'tee': 3, 'water_hazard': 4, 'lateral_water_hazard': 4}


class Grid:
    def __init__(s, polygon, project=None, buffer=40):
        z = int((polygon.centroid.x + 180) // 6) + 1
        zs = mapper.zones_of(project) if project else set()
        s.project = project if zs else None
        s.zone = min(zs, key=lambda q: abs(q - z)) if zs else z
        s.t = Transformer.from_crs(4326, 26900 + s.zone, always_xy=True)
        s.poly = shapely.make_valid(s.utm(polygon)); b = s.poly.buffer(buffer).bounds
        s.x0, s.y0, s.x1, s.y1 = math.floor(b[0] / 6) * 6, math.floor(b[1] / 6) * 6, math.ceil(b[2] / 6) * 6, math.ceil(b[3] / 6) * 6
        s.H, s.W = (s.y1 - s.y0) * 5 // 6, (s.x1 - s.x0) * 5 // 6          # 1.2 m cells

    def utm(s, g):
        return shapely.transform(g, lambda c: np.stack(s.t.transform(c[:, 0], c[:, 1]), 1))

    def lonlat(s, g):
        return shapely.transform(g, lambda c: np.stack(s.t.transform(c[:, 0], c[:, 1], direction='INVERSE'), 1))

    def tr(s, res):
        return from_origin(s.x0, s.y1, res, res)

    def dist(s):
        m = rasterio.features.rasterize([s.poly], (s.H, s.W), transform=s.tr(1.2)) > 0
        return (ndi.distance_transform_edt(m) - ndi.distance_transform_edt(~m)) * 1.2


def photos(g, polygon, years=2, want=None):
    """-> [(year, uint8 [4,2H,2W])] newest first."""
    sc = naip.scenes(*polygon.buffer(.0006).bounds); by = {}
    for s in sc: by.setdefault(s[0], []).append(s)
    H, W = g.H * 2, g.W * 2; inside = (g.dist() > -38).repeat(2, 0).repeat(2, 1); out, weak = [], []
    for yr in sorted(by, reverse=True):
        if want and yr not in want: continue
        a = np.zeros((4, H, W), 'u1')
        for _, gsd, _, u, bb in by[yr]:
            gap = inside & ~a.any(0)
            if gap.sum() < .002 * inside.sum(): break
            if not shapely.box(*bb).intersects(polygon): continue
            with rasterio.open(f'/vsicurl/{u}?{naip.token()}') as src:
                if src.count < 4: continue
                with WarpedVRT(src, crs=26900 + g.zone, transform=g.tr(.6), width=W, height=H, resampling=rasterio.enums.Resampling.bilinear) as v: q = v.read(indexes=[1, 2, 3, 4])
            m = gap & q.any(0); a[:, m] = q[:, m]
        cov = (a.any(0) & inside).sum() / inside.sum()
        (out if cov > .97 else weak).append((yr, a * inside, cov))
        if len(out) == years: break
    if len(out) < years: out += sorted(weak, key=lambda w: -w[2])[:years - len(out)]
    return [(y, a) for y, a, c in out if c > .3]


def wmean(a, w, s):
    return ndi.gaussian_filter(a * w, s, truncate=2.5) / np.maximum(ndi.gaussian_filter(w, s, truncate=2.5), 1e-3)


def dem_feats(g):
    """uint8 [6,H,W] at 1.2 m, and whether heights were there."""
    out = np.full((6, g.H, g.W), 128, 'u1'); d = g.dist()
    out[5] = np.clip(d / 15, -3, 3) * 31 + 128
    if not g.project: return out, False
    z = mapper.read_heights(g.project, g.zone, g.x0, g.y0, g.x1, g.y1); ok = np.isfinite(z)
    if ok.mean() < .2: return out, False
    w = ok.astype('f4'); z = np.where(ok, z, np.nanmedian(z)) - np.nanmedian(z); zs = wmean(z, w, .7)
    k = np.tile(np.arange(-2, 3) / 50., (5, 1)).astype('f4'); m3 = wmean(zs, w, 1.5)
    f = [(zs - wmean(z, w, 8)) / .35, (zs - wmean(z, w, 30)) / 1.2, np.hypot(ndi.correlate(zs, k), ndi.correlate(zs, k.T)) / .05 - 1, ndi.gaussian_laplace(z, 2.) / .03,
         np.log(np.maximum(np.sqrt(np.maximum(wmean((z - m3) ** 2, w, 1.5), 0)), .003) / .02) * 1.2]
    for i, a in enumerate(f):
        a = np.where(ok, np.clip(np.nan_to_num(a), -4, 4), 0)
        out[i] = np.clip(ndi.zoom(a.astype('f4'), (g.H / z.shape[0], g.W / z.shape[1]), order=1, grid_mode=True, mode='nearest') * 31 + 128, 0, 255)
    out[:5, d < -42] = 128
    return out, True


def norm_photo(a, d):
    """uint8 photo [4,2H,2W] -> centred and scaled per band on the course itself (colour balance varies by year)."""
    ok = a.any(0); m = ok & (d > 0).repeat(2, 0).repeat(2, 1); out = np.full(a.shape, 128, 'u1')
    if m.sum() < 1000: return out
    q = np.percentile(a[:, m][:, ::13].astype('f4'), [10, 50, 90], axis=1)
    for b in range(4):
        lut = np.clip((np.arange(256) - q[1][b]) / max(q[2][b] - q[0][b], 12) * 2.5 * 31 + 128, 0, 255).astype('u1'); out[b] = np.where(ok, lut[a[b]], 128)
    return out


def labels(g, geoms, classes):
    """uint8 [5,2H,2W] soft labels at 0.6 m (two samples a pixel), loss mask at 1.2 m, which classes were drawn."""
    Y = np.zeros((5, g.H * 2, g.W * 2), 'u1'); t = g.tr(.3)
    for c in range(5):
        q = [x for x, k in zip(geoms, classes) if CLASS_OF.get(k) == c and x.area > 1]
        if q:
            m = rasterio.features.rasterize(q, (g.H * 4, g.W * 4), transform=t); Y[c] = m.reshape(g.H * 2, 2, g.W * 2, 2).sum((1, 3)) * 63.75
    Y[1] = np.minimum(Y[1], 255 - Y[0])
    M = rasterio.features.rasterize([g.poly.buffer(10)] + [x.buffer(15) for x, k in zip(geoms, classes) if k == 'green'], (g.H, g.W), transform=g.tr(1.2)).astype('u1')
    return Y, M, Y.reshape(5, -1).max(1) > 0


def jpg(a):
    out = []
    for im, kw in ((Image.fromarray(np.moveaxis(a[:3], 0, -1)), dict(subsampling=0)), (Image.fromarray(a[3]), {})):
        b = io.BytesIO(); im.save(b, 'JPEG', quality=90, **kw); out.append(np.frombuffer(b.getvalue(), 'u1'))
    return out


def unjpg(c, n):
    return np.concatenate([np.moveaxis(np.array(Image.open(io.BytesIO(c[f'rgb{n}'].tobytes()))), -1, 0), np.array(Image.open(io.BytesIO(c[f'nir{n}'].tobytes())))[None]])


def best_project():
    import pyarrow.parquet as pq
    b = {}
    for r in pq.read_table(D + 'coverage.parquet').to_pylist():
        k = (r['frac'] >= .95, r['year'] or 0, r['frac'])
        if r['course_id'] not in b or k > b[r['course_id']][0]: b[r['course_id']] = (k, r['project'])
    return {i: v[1] for i, v in b.items()}


def retry(f, n=3):
    for k in range(n):
        try: return f()
        except Exception as e:
            if k == n - 1: raise
            time.sleep(1 + 3 * k)


GATE = threading.Semaphore(2)


def one(a):
    cid, poly, proj, outl, years = a; p = f'{F}crs/{cid}.npz'
    if os.path.exists(p): return cid, 'have'
    t = time.time()
    try:
        poly = shapely.from_wkb(poly); g = Grid(poly, proj)
        if g.H * g.W > 12e6: return cid, 'too spread out'
        ph = retry(lambda: photos(g, poly, years)); t1 = time.time()
        if not ph: return cid, 'no photo'
        with GATE:                                                   # the memory-heavy part, few at a time
            X, has = retry(lambda: dem_feats(g)); cl, ge = outl
            Y, M, dr = labels(g, [shapely.make_valid(g.utm(shapely.from_wkb(w))) for w in ge], cl)
            z = dict(years=[y for y, _ in ph], dem=X, Y=Y, M=M, drawn=dr, zone=g.zone, box=[g.x0, g.y0, g.x1, g.y1])
            for n, (_, im) in enumerate(ph): z[f'rgb{n}'], z[f'nir{n}'] = jpg(im)
            np.savez_compressed(p[:-4] + '.tmp.npz', **z); os.replace(p[:-4] + '.tmp.npz', p)
        return cid, [y for y, _ in ph], has, round(t1 - t, 1), round(time.time() - t1, 1)
    except Exception as e:
        return cid, f'{type(e).__name__}: {str(e)[:100]}'.split('?')[0]


def older(a):
    cid, poly, proj, k = a; p = f'{F}old/{cid}.npz'
    if os.path.exists(p) or not os.path.exists(f'{F}crs/{cid}.npz'): return cid, 'have'
    try:
        poly = shapely.from_wkb(poly); g = Grid(poly, proj); y0 = min(np.load(f'{F}crs/{cid}.npz')['years']); ph = [x for x in retry(lambda: photos(g, poly, k, want=range(2009, int(y0))))]
        z = dict(years=[y for y, _ in ph])
        for n, (_, im) in enumerate(ph): z[f'rgb{n}'], z[f'nir{n}'] = jpg(im)
        np.savez(p[:-4] + '.tmp.npz', **z); os.replace(p[:-4] + '.tmp.npz', p); return cid, [y for y, _ in ph]
    except Exception as e: return cid, f'{type(e).__name__}: {str(e)[:100]}'.split('?')[0]


if __name__ == '__main__' and sys.argv[1] == '--older':
    import pandas as pd
    s = pd.read_parquet(F + sys.argv[2]); s = s[s.split.isin(sys.argv[3].split(','))]; bp = best_project(); mapper.tiles(); os.makedirs(F + 'old', exist_ok=True); t = time.time(); k = int(sys.argv[5]) if len(sys.argv) > 5 else 1
    with ThreadPoolExecutor(int(sys.argv[4])) as ex, open(F + 'old.log', 'a') as log:
        for n, r in enumerate(ex.map(older, [(r.course_id, r.polygon, bp.get(r.course_id), k) for r in s.itertuples()]), 1):
            print(json.dumps(r, default=int), file=log, flush=True)
            if n % 50 == 0: print(n, len(s), round(time.time() - t), flush=True)
elif __name__ == '__main__':
    import pandas as pd, pickle
    s = pd.read_parquet(F + sys.argv[1]); G = pickle.load(open(F + sys.argv[1][:-8] + '.outlines.pkl', 'rb')); bp = best_project(); mapper.tiles(); os.makedirs(F + 'crs', exist_ok=True); t = time.time()
    jobs = [(r.course_id, r.polygon, bp.get(r.course_id), G.get(r.course_id, ([], [])), (int(sys.argv[3]) if len(sys.argv) > 3 and r.split == 'train' else 2)) for r in s.itertuples()]
    with ThreadPoolExecutor(int(sys.argv[2])) as ex, open(F + 'prep.log', 'a') as log:
        for k, r in enumerate(ex.map(one, jobs), 1):
            print(json.dumps(r, default=int), file=log, flush=True)
            if k % 50 == 0: print(k, len(jobs), round(time.time() - t), flush=True)
