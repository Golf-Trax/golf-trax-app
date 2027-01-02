"""Run the model over a course and turn the green probability into outlines."""
import numpy as np, shapely, torch
from scipy import ndimage as ndi
from skimage import measure
from shapely.geometry import Polygon
from model import UNet, to_input
from features import photo_feats


def load_model(path):
    n = UNet(); n.load_state_dict(torch.load(path, map_location='cpu')['net']); return n.eval().to(memory_format=torch.channels_last)


@torch.no_grad()
def predict_years(net, photos, L, laser=True, photo=True, tta=1):
    """Mean over photo years. photos uint8 [k,4,H,W] or None, L laser inputs or None."""
    ps = [photo_feats(a, L[-1] > 128) for a in photos] if photo and photos is not None else [np.full((4,) + L.shape[1:], 128, 'u1')]
    Z = L
    if not laser: Z = np.full(L.shape, 128, 'u1'); Z[-1] = L[-1]
    near = ndi.binary_dilation(L[-1, ::8, ::8] > 35).repeat(8, 0).repeat(8, 1)[:L.shape[1], :L.shape[2]]
    return np.mean([predict(net, np.concatenate([p, Z]), tta=tta, near=near) for p in ps], 0)


@torch.no_grad()
def predict(net, X, tile=512, pad=64, tta=1, near=None):
    """uint8 inputs -> probabilities [5,H,W]; empty tiles are skipped."""
    C, H, W = X.shape; out = np.zeros((5, H, W), 'f4'); step = tile - 2 * pad
    Xp = np.pad(X, ((0, 0), (pad, pad + tile), (pad, pad + tile)), constant_values=128)
    for r in range(0, H, step):
        for c in range(0, W, step):
            x = Xp[:, r:r + tile, c:c + tile]
            if near is not None and not near[r:r + step, c:c + step].any(): continue
            x = to_input(torch.from_numpy(x.copy()))[None]; p = 0
            for k in range(tta):
                y = torch.rot90(x, k, (2, 3)).contiguous(memory_format=torch.channels_last)
                with torch.autocast('cpu', torch.bfloat16): o = net(y)
                p = p + torch.rot90(torch.sigmoid(o.float()), -k, (2, 3)) / tta
            h, w = min(step, H - r), min(step, W - c)
            out[:, r:r + h, c:c + w] = p[0, :, pad:pad + h, pad:pad + w].numpy()
    return out


def outlines(p, bounds, thr=.5, lo=.25, min_area=80, max_area=3000, split=True):
    """Green probability raster -> list of dict(poly, feats). Components start from a low threshold so weak greens still appear as candidates."""
    g = p[0]; res = []
    lab, n = ndi.label(g > lo)
    for i, sl in enumerate(ndi.find_objects(lab), 1):
        r0, r1, c0, c1 = max(sl[0].start - 3, 0), sl[0].stop + 3, max(sl[1].start - 3, 0), sl[1].stop + 3
        q = np.where((lab[r0:r1, c0:c1] == i) | (lab[r0:r1, c0:c1] == 0), g[r0:r1, c0:c1], 0)
        if q.max() < .3 or (q > lo).sum() < 40: continue
        t = thr if q.max() > thr + .2 else q.max() * .6
        u = ndi.zoom(np.pad(q, 1), 2, order=1, grid_mode=True, mode='nearest')
        for k in measure.find_contours(u, t):
            if len(k) < 12: continue
            pl = Polygon(np.stack([bounds[0] + c0 - 1 + (k[:, 1] + .5) / 2, bounds[3] - (r0 - 1) - (k[:, 0] + .5) / 2], 1)).buffer(0)
            pl = pl.buffer(-2).buffer(4).buffer(-2)               # drop thin necks and spikes
            for s in getattr(pl, 'geoms', [pl]):
                if s.area < min_area or s.area > max_area: continue
                s = Polygon(s.exterior)
                if any(s.within(o['poly']) for o in res): continue
                res.append(dict(poly=s, **stats(s, p, bounds)))
    return res


def stats(s, p, bounds):
    from rasterio.features import rasterize
    from rasterio.transform import from_origin
    b = s.bounds; x0, y1 = int(b[0]) - 8, int(b[3]) + 8; w, h = int(b[2]) + 9 - x0, y1 - int(b[1]) + 9
    r, c = bounds[3] - y1, x0 - bounds[0]; tr = from_origin(x0, y1, 1, 1)
    m = rasterize([s], (h, w), transform=tr) > 0; ring = (rasterize([s.buffer(6)], (h, w), transform=tr) > 0) & ~m
    rr, cc = np.mgrid[r:r + h, c:c + w]; ok = (rr >= 0) & (rr < p.shape[1]) & (cc >= 0) & (cc < p.shape[2])
    v = np.zeros((5, h, w), 'f4'); v[:, ok] = p[:, rr[ok], cc[ok]]
    g = v[0][m] if m.any() else np.zeros(1)
    return dict(area=s.area, mean=float(g.mean()), max=float(g.max()), edge=float(g.mean() - (v[0][ring].mean() if ring.any() else 0)), compact=4 * np.pi * s.area / s.length ** 2,
                tee=float(v[3][m].mean()) if m.any() else 0., fair=float(v[1][ring].mean()) if ring.any() else 0., bunk=float(v[2][ring].max()) if ring.any() else 0.)


def regions(g, bounds, min_area, thr=.5):
    """Plain outlines with holes for the other classes."""
    from rasterio.features import shapes
    from rasterio.transform import from_origin
    from shapely.geometry import shape
    u = ndi.zoom(g, 2, order=1, grid_mode=True, mode='nearest') > thr
    out = [shape(k).buffer(.6).buffer(-.6) for k, v in shapes(u.astype('u1'), mask=u, transform=from_origin(bounds[0], bounds[3], .5, .5))]
    return [p for q in out for p in getattr(q, 'geoms', [q]) if p.area >= min_area]
