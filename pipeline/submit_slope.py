"""Slope rasters for the two-survey test: python submit_slope.py <submission folder>"""
import sys, os, json, math, hashlib, datetime
from multiprocessing import Pool
import numpy as np, rasterio, shapely
from rasterio.features import rasterize
from rasterio.transform import from_origin
import mapper as M


def one(a):
    out, c, feats, proj = a
    z0 = int((c['lon'] + 180) // 6) + 1
    zone = min(M.zones_of(proj), key=lambda q: abs(q - z0))
    tr = M.Transformer.from_crs(4326, 26900 + zone, always_xy=True).transform
    g = [M.to_utm(tr, shapely.from_wkb(f[2])) for f in feats if f[0] == 'green']
    b = shapely.total_bounds(np.array(g))
    x0, y0, x1, y1 = (math.floor(b[0]) - 8, math.floor(b[1]) - 8, math.ceil(b[2]) + 8, math.ceil(b[3]) + 8)
    s, d = M.plane_slope(M.read_heights(proj, zone, x0, y0, x1, y1))
    t = from_origin(x0, y1, 1, 1)
    m = rasterize([q.buffer(2) for q in g], s.shape, transform=t).astype(bool)
    o = np.stack([np.where(m, s, -9999), np.where(m, d, -9999)]).astype('float32')
    o[~np.isfinite(o)] = -9999
    with rasterio.open(f"{out}/slope/{c['course_id']}.tif", 'w', driver='GTiff', width=s.shape[1], height=s.shape[0], count=2,
                       dtype='float32', crs=26900 + zone, transform=t, nodata=-9999, compress='deflate', tiled=True) as w:
        w.write(o)
    return c['course_id'], len(g)


if __name__ == '__main__':
    out = sys.argv[1]; os.makedirs(out + '/slope', exist_ok=True)
    two = json.load(open(f'{M.D}/two_survey_builder.json'))
    cs, F, best = M.load(two)
    with Pool(2) as p:
        for r in p.imap_unordered(one, [(out, cs[i], F[i], best[i][1]) for i in two]):
            print(*r)
    h = hashlib.sha256(open(M.__file__, 'rb').read() + open(__file__, 'rb').read()).hexdigest()
    json.dump({'method': 'mapper.py plane_slope 5x5 m, no smoothing', 'time': datetime.datetime.now(datetime.UTC).isoformat(), 'code_sha256': h}, open(out + '/manifest.json', 'w'))
