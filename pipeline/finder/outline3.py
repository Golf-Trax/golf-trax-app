"""Round 3 candidates. Probabilities per photo year -> every outline that could be a green, with measurements:
  src 0  the green layer (years averaged), as in round 2
  src 1  seen in one year only (shade or dry turf in the other)
  src 2  the net said "tee", or split its vote between tee and green: practice greens by the clubhouse look like tees
The second stage (context3.py) decides which are greens."""
import numpy as np, shapely
from rasterio.features import rasterize
from rasterio.transform import from_origin
from scipy import ndimage as ndi
from skimage import measure
from shapely.geometry import Polygon
from outline2 import R, others, regions                                                     # noqa: F401 (others is used by callers)
PIX = ['mean', 'max', 'low', 'edge', 'ymin', 'ymax', 'tee', 'tee_ring', 'fair_in', 'fair', 'bunk', 'water', 'sum', 'sum_edge'] + [f'{a}_{b}' for a in ('in', 'd') for b in ('red', 'green', 'blue', 'nir', 'z8', 'z30', 'slope', 'curv', 'rough')] + ['tex', 'tex_ring']
SHAPE = ['src', 'area', 'compact', 'long', 'solid', 'width']


def trace(G, g, lab_lo, peak, min_px=90, split=True):
    res = []; lab, n = ndi.label(G > lab_lo)
    for i, sl in enumerate(ndi.find_objects(lab), 1):
        r0, r1, c0, c1 = max(sl[0].start - 4, 0), sl[0].stop + 4, max(sl[1].start - 4, 0), sl[1].stop + 4
        l = lab[r0:r1, c0:c1]; q = np.where((l == i) | (l == 0), G[r0:r1, c0:c1], 0); mx = q.max()
        if mx < peak or (l == i).sum() < min_px: continue
        def at(t):
            out = []
            for k in measure.find_contours(np.pad(q, 1), t):
                if len(k) < 16: continue
                s = Polygon(np.stack([g.x0 + (c0 - 1 + k[:, 1] + .5) * R, g.y1 - (r0 - 1 + k[:, 0] + .5) * R], 1)).buffer(0).buffer(-1.8).buffer(3.6).buffer(-1.8)
                out += [Polygon(x.exterior) for x in getattr(s, 'geoms', [s]) if x.area > 60]
            return [x for k, x in enumerate(out) if not any(x.within(y) for y in out[:k] + out[k + 1:])]
        use = at(.5 if mx > .7 else mx * .62)
        if split and mx > .7 and (q > .5).sum() * R * R > 1100:
            s2 = [x for x in at(.8) if x.area > 180]
            if len(s2) > len(use): use = [x.buffer(1.2) for x in s2]
        res += [x for x in use if 60 < x.area < 3500]
    return res


def greens(Y, g, photo, dem):
    """Y: list of uint8 [5,h,w], one per year; photo uint8 [k][4,h,w] already centred (prep.norm_photo) ; dem uint8 [6,h/2,w/2]."""
    f = lambda a: ndi.gaussian_filter(a.astype('f4') / 255, .7); gy = [f(y[0]) for y in Y]; G = np.mean(gy, 0); T = np.mean([f(y[3]) for y in Y], 0); res = [(x, 0) for x in trace(G, g, .22, .28)]
    def add(L, src):
        have = shapely.STRtree([x for x, _ in res]) if res else None; allp = [x for x, _ in res]
        for x in L:
            k = have.query(x) if have is not None else []
            if sum(allp[i].intersection(x).area for i in k) < .25 * x.area: res.append((x, src))
    if len(gy) > 1: add(trace(np.maximum.reduce(gy), g, .35, .55), 1)
    C = np.maximum(T, np.minimum(T + G, 1)); add([x for x in trace(C, g, .3, .4, split=False) if 75 < x.area < 2200], 2)
    V = np.stack([G, T] + [np.mean([y[k] for y in Y], 0).astype('f4') / 255 for k in (1, 2, 4)])
    ph = photo[0].astype('f4')                                      # in place: a 5 km property would otherwise need over 8 GB
    for p in photo[1:]: ph += p
    ph /= len(photo); ph -= 128; ph /= 31
    return [dict(poly=x, src=s, **stats(x, V, gy, ph, dem, g)) for x, s in res]


def stats(s, V, gy, ph, dem, g):
    b = s.bounds; h, w = V.shape[1:]; c0, c1 = max(int((b[0] - 11 - g.x0) / R), 0), min(int((b[2] + 11 - g.x0) / R) + 1, w); r0, r1 = max(int((g.y1 - b[3] - 11) / R), 0), min(int((g.y1 - b[1] + 11) / R) + 1, h)
    c0, c1, r0, r1 = c0 // 2 * 2, max(c1 // 2 * 2, c0 // 2 * 2 + 4), r0 // 2 * 2, max(r1 // 2 * 2, r0 // 2 * 2 + 4); W = (r1 - r0, c1 - c0); tr = from_origin(g.x0 + c0 * R, g.y1 - r0 * R, R, R)
    m = rasterize([s], W, transform=tr) > 0; ring = (rasterize([s.buffer(8)], W, transform=tr) > 0) & (rasterize([s.buffer(1.2)], W, transform=tr) == 0)
    v = V[:, r0:r1, c0:c1]; m = m[:v.shape[1], :v.shape[2]]; ring = ring[:v.shape[1], :v.shape[2]]
    if not m.any(): m = np.ones_like(m)
    if not ring.any(): ring = ~m if (~m).any() else m
    G, T, F_, B, Wt = v; i = G[m]; yr = [a[r0:r1, c0:c1][m].mean() for a in gy]; S = np.minimum(G + T, 1)
    p = ph[:, r0:r1, c0:c1]; d = (dem[:5, r0 // 2:(r1 + 1) // 2, c0 // 2:(c1 + 1) // 2].astype('f4') - 128) / 31; d = d.repeat(2, 1).repeat(2, 2)[:, :m.shape[0], :m.shape[1]]
    if d.shape[1:] != m.shape: d = np.zeros((5,) + m.shape, 'f4')
    q = np.concatenate([p, d]); a, e = q[:, m].mean(1), q[:, ring].mean(1); mr = s.minimum_rotated_rectangle.exterior.coords; ed = sorted(np.hypot(mr[k][0] - mr[k + 1][0], mr[k][1] - mr[k + 1][1]) for k in (0, 1))
    x = [i.mean(), np.percentile(i, 98), np.percentile(i, 15), i.mean() - G[ring].mean(), min(yr), max(yr), T[m].mean(), T[ring].mean(), F_[m].mean(), F_[ring].mean(), B[ring].mean(), Wt[m].mean(), S[m].mean(), S[m].mean() - S[ring].mean(), *a, *(a - e), p[1][m].std(), p[1][ring].std()]
    return dict(zip(PIX, map(float, x)), area=s.area, compact=4 * np.pi * s.area / s.length ** 2, long=ed[1] / max(ed[0], 1), solid=s.area / s.convex_hull.area, width=2 * s.area / s.length)
