"""Aerial photos (NAIP, red green blue near-infrared) on the same 1 m UTM grid as the laser rasters.
photos.py SPLIT NTHREADS [YEARS]  -> pho/<id>.npz with P [k,4,H,W] uint8, years"""
import json, math, os, sys, time
from concurrent.futures import ThreadPoolExecutor
os.environ.setdefault('GDAL_CACHEMAX', '128'); os.environ.setdefault('GDAL_HTTP_MERGE_CONSECUTIVE_RANGES', 'YES'); os.environ.setdefault('GDAL_NUM_THREADS', '1')
import numpy as np, pandas as pd, rasterio, shapely
from rasterio.transform import from_origin
from rasterio.vrt import WarpedVRT
from pyproj import Transformer
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import naip
F = os.environ.get('FINDER_DATA', '/workspace/golfmap/data/finder') + '/'


def grid(polygon, buffer=40):
    """Same zone and integer bounds as points.course_rasters."""
    zone = int((polygon.centroid.x + 180) // 6) + 1
    t = Transformer.from_crs(4326, 26900 + zone, always_xy=True)
    U = shapely.transform(polygon, lambda c: np.stack(t.transform(c[:, 0], c[:, 1]), 1)).buffer(buffer)
    b = U.bounds
    return zone, (math.floor(b[0]), math.floor(b[1]), math.ceil(b[2]), math.ceil(b[3])), U


def course_photos(polygon, years=2, res=1.0):
    """-> (uint8 [k,4,H,W], [year,...]) newest first. Each layer is one survey year, holes filled from the other years."""
    zone, (x0, y0, x1, y1), U = grid(polygon)
    W, H = round((x1 - x0) / res), round((y1 - y0) / res); ll = polygon.buffer(.0006).bounds
    sc = naip.scenes(*ll); by = {}
    for s in sc: by.setdefault(s[0], []).append(s)
    inside = rasterio.features.rasterize([U], (H, W), transform=from_origin(x0, y1, res, res)) > 0
    out, got = [], []
    for yr in sorted(by, reverse=True):
        a = np.zeros((4, H, W), 'u1')
        for _, gsd, _, u, bb in by[yr]:
            gap = inside & ~a.any(0)
            if gap.sum() < .002 * inside.sum(): break
            if not shapely.box(*bb).intersects(polygon): continue
            try:
                with rasterio.open(f'/vsicurl/{u}?{naip.token()}') as src:
                    if src.count < 4: break
                    with WarpedVRT(src, crs=26900 + zone, transform=from_origin(x0, y1, res, res), width=W, height=H, resampling=rasterio.enums.Resampling.bilinear) as v:
                        q = v.read(indexes=[1, 2, 3, 4])
            except rasterio.errors.RasterioError:
                continue
            m = gap & q.any(0); a[:, m] = q[:, m]
        cov = (a.any(0) & inside).sum() / inside.sum()
        if cov > .9: out.append(a); got.append(yr)
        if len(out) == years: break
    return (np.stack(out) * inside if out else None), got


def one(r):
    p = f'{F}pho/{r.course_id}.npz'
    if os.path.exists(p): return r.course_id, 'have', 0
    t = time.time()
    for k in range(3):
        try:
            a, y = course_photos(shapely.from_wkb(r.polygon), int(sys.argv[3]) if len(sys.argv) > 3 else 2)
            if a is None: return r.course_id, 'none', 0
            np.savez_compressed(p[:-4] + '.tmp.npz', P=a, years=y); os.replace(p[:-4] + '.tmp.npz', p)
            return r.course_id, y, round(time.time() - t, 1)
        except Exception as e:
            err = f'{type(e).__name__}: {str(e)[:120]}'.split('?')[0]; time.sleep(3)
    return r.course_id, err, 0


if __name__ == '__main__':
    import rasterio.features
    s = pd.read_parquet(F + 'split.parquet'); s = s[s.split == sys.argv[1]]; os.makedirs(F + 'pho', exist_ok=True); t = time.time()
    with ThreadPoolExecutor(int(sys.argv[2])) as ex, open(F + 'photo.log', 'a') as log:
        for k, r in enumerate(ex.map(one, list(s.itertuples())), 1):
            print(json.dumps(r), file=log, flush=True)
            if k % 20 == 0: print(k, len(s), round(time.time() - t), flush=True)
else:
    import rasterio.features
