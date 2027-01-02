"""Probabilities at 0.6 m -> candidate greens with measurements, and tee / fairway / bunker / water shapes."""
import numpy as np, shapely
from rasterio.features import rasterize, shapes
from rasterio.transform import from_origin
from scipy import ndimage as ndi
from skimage import measure
from shapely.geometry import Polygon, shape
R = .6
TEE = 80           # tees are narrow and a missed one costs more than an extra one
MIN = {'fairway': 400, 'bunker': 12, 'tee': 18, 'water': 80}


def greens(p, g):
    """p uint8 [5,h,w]. Components are taken from a low threshold, so weak greens still come out as candidates."""
    G = ndi.gaussian_filter(p[0].astype('f4') / 255, .7); res = []; lab, n = ndi.label(G > .22)
    for i, sl in enumerate(ndi.find_objects(lab), 1):
        r0, r1, c0, c1 = max(sl[0].start - 4, 0), sl[0].stop + 4, max(sl[1].start - 4, 0), sl[1].stop + 4
        l = lab[r0:r1, c0:c1]; q = np.where((l == i) | (l == 0), G[r0:r1, c0:c1], 0); mx = q.max()
        if mx < .28 or (l == i).sum() < 90: continue
        levels = [.5] if mx > .7 else [mx * .62]
        if mx > .7 and (q > .5).sum() * R * R > 1100: levels.append(.8)       # two greens run together come apart at a higher level
        sets = []
        for t in levels:
            out = []
            for k in measure.find_contours(np.pad(q, 1), t):
                if len(k) < 16: continue
                s = Polygon(np.stack([g.x0 + (c0 - 1 + k[:, 1] + .5) * R, g.y1 - (r0 - 1 + k[:, 0] + .5) * R], 1)).buffer(0).buffer(-1.8).buffer(3.6).buffer(-1.8)
                out += [Polygon(x.exterior) for x in getattr(s, 'geoms', [s]) if x.area > 60]
            sets.append([x for k, x in enumerate(out) if not any(x.within(y) for y in out[:k] + out[k + 1:])])
        use = sets[0]
        if len(sets) > 1 and len([x for x in sets[1] if x.area > 180]) > len(use): use = [x.buffer(1.2) for x in sets[1] if x.area > 180]
        res += [dict(poly=x, **stats(x, p, g)) for x in use if 60 < x.area < 3500]
    return res


def stats(s, p, g):
    b = s.bounds; x0, y1 = g.x0 + int((b[0] - 12 - g.x0) / R) * R, g.y1 - int((g.y1 - b[3] - 12) / R) * R; w, h = int((b[2] + 12 - x0) / R), int((y1 - b[1] + 12) / R); tr = from_origin(x0, y1, R, R)
    m = rasterize([s], (h, w), transform=tr) > 0; ring = (rasterize([s.buffer(7)], (h, w), transform=tr) > 0) & (rasterize([s.buffer(1)], (h, w), transform=tr) == 0)
    r, c = round((g.y1 - y1) / R), round((x0 - g.x0) / R); v = np.zeros((5, h, w), 'f4'); a, d = max(r, 0), max(c, 0); q = p[:, a:max(r + h, 0), d:max(c + w, 0)]; v[:, a - r:a - r + q.shape[1], d - c:d - c + q.shape[2]] = q / 255.
    if not m.any(): m[h // 2, w // 2] = True
    if not ring.any(): ring = ~m
    i = v[0][m]; mr = s.minimum_rotated_rectangle.exterior.coords; e = sorted(np.hypot(mr[k][0] - mr[k + 1][0], mr[k][1] - mr[k + 1][1]) for k in (0, 1))
    return dict(area=s.area, mean=float(i.mean()), max=float(np.percentile(i, 98)), low=float(np.percentile(i, 15)), edge=float(i.mean() - v[0][ring].mean()), compact=4 * np.pi * s.area / s.length ** 2, long=e[1] / max(e[0], 1), solid=s.area / s.convex_hull.area,
                fair_in=float(v[1][m].mean()), fair=float(v[1][ring].mean()), bunk=float(v[2][ring].mean()), tee=float(v[3][m].mean()), water=float(v[4][m].mean()))


def regions(a, g, min_area, thr=128):
    u = a > thr
    o = [shape(k).simplify(.45).buffer(.5, quad_segs=2).buffer(-.5, quad_segs=2) for k, _ in shapes(u.astype('u1'), mask=u, transform=from_origin(g.x0, g.y1, R, R))]
    return [q for x in o for q in getattr(x, 'geoms', [x]) if q.area >= min_area]


def others(p, g):
    return {k: regions(p[i], g, MIN[k], TEE if k == 'tee' else 128) for i, k in enumerate(('fairway', 'bunker', 'tee', 'water'), 1)}
