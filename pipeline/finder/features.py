"""Base rasters -> model inputs (uint8), and drawn outlines -> soft label rasters.
Add image channels (e.g. aerial photo bands) by appending to NAMES and to the stack in feats()."""
import numpy as np, shapely
from rasterio.features import rasterize
from rasterio.transform import from_origin
from scipy import ndimage as ndi

NAMES = ['z8', 'z30', 'slope', 'curv', 'int_all', 'int_loc', 'int_fine', 'int_sd', 'rough', 'canopy', 'dens', 'multi', 'water', 'miss', 'inside']
CLASSES = ['green', 'fairway', 'bunker', 'tee', 'water']
CLASS_OF = {'green': 0, 'fairway': 1, 'bunker': 2, 'tee': 3, 'water_hazard': 4, 'lateral_water_hazard': 4}


PHOTO = ['red', 'green', 'blue', 'nir']


def photo_feats(a, inside):
    """One photo layer uint8 [4,H,W] -> uint8 inputs, centred and scaled per band on the course itself (colour balance varies by year)."""
    out = np.full(a.shape, 128, 'u1'); ok = a.any(0); m = ok & (inside > 0)
    if m.sum() < 500: return out
    v = a[:, m][:, ::7].astype('f4'); q = np.percentile(v, [10, 50, 90], axis=1)
    for b in range(4):
        sc = max(q[2][b] - q[0][b], 12) / 2.5
        lut = np.clip((np.arange(256) - q[1][b]) / sc * 31 + 128, 0, 255).astype('u1')
        out[b] = np.where(ok, lut[a[b]], 128)
    return out


def wmean(a, w, s):
    return ndi.gaussian_filter(a * w, s, truncate=2.5) / np.maximum(ndi.gaussian_filter(w, s, truncate=2.5), 1e-3)


def feats(a, bounds, poly_utm):
    z, I, isd, rough, can, dens, multi, water, miss = a
    H, W = z.shape
    tr = from_origin(bounds[0], bounds[3], 1, 1)
    near = rasterize([poly_utm.buffer(38)], (H, W), transform=tr).astype('f4')
    ins = rasterize([poly_utm], (H, W), transform=tr).astype(bool)
    dist = ndi.distance_transform_edt(ins) - ndi.distance_transform_edt(~ins)
    w = near * (1 - .999 * miss)
    zs = ndi.gaussian_filter(z, .7)
    k = np.tile(np.arange(-2, 3) / 50., (5, 1)).astype('f4')
    slope = np.hypot(ndi.correlate(zs, k), ndi.correlate(zs, k.T))
    open_ = w * (can < .5) * (rough < .12)                  # mown or bare ground sets the brightness scale
    v = I[(open_ > 0) & ins]
    if v.size < 500: v = I[ins]
    q = np.percentile(v, [10, 50, 90]); sc = max(q[2] - q[0], .05) / 2.5
    J = np.clip((I - q[1]) / sc, -6, 6)
    wo = np.maximum(open_, 1e-3 * near)
    m = wmean(J, wo, 20); sd = np.sqrt(np.maximum(wmean(J * J, wo, 20) - m * m, .02))
    J1 = ndi.gaussian_filter(J, .8)
    out = [(zs - wmean(z, w, 8)) / .35, (zs - wmean(z, w, 30)) / 1.2, slope / .05 - 1, ndi.gaussian_laplace(z, 2.) / .03,
           J1, (J1 - m) / sd, (J1 - wmean(J, wo, 4)) / .5, isd / sc * 2 - 1.5, np.log(np.maximum(rough, .004) / .03) * 1.5,
           np.clip(can, 0, 20) / 4 - .5, np.log1p(ndi.gaussian_filter(dens, 1.5)) * 1.5 - 2, multi * 3, ndi.gaussian_filter(water, 1) * 3, miss * 2, np.clip(dist / 15, -3, 3)]
    f = np.stack([np.clip(np.nan_to_num(o) * 31 + 128, 0, 255) for o in out]).astype('u1')
    return np.where(near > 0, f, 128).astype('u1')


def blank(bounds, poly_utm):
    """Laser inputs for a course without a point cloud: nothing but the distance to the course boundary."""
    H, W = bounds[3] - bounds[1], bounds[2] - bounds[0]
    X = np.full((len(NAMES), H, W), 128, 'u1'); ins = rasterize([poly_utm], (H, W), transform=from_origin(bounds[0], bounds[3], 1, 1)) > 0
    X[-1] = np.clip((ndi.distance_transform_edt(ins) - ndi.distance_transform_edt(~ins)) / 15, -3, 3) * 31 + 128
    return X


def labels(geoms, classes, bounds, poly_utm, ss=3):
    """(soft labels u8 [5,H,W], loss mask u8 [H,W], drawn[5]) from UTM outlines."""
    H, W = bounds[3] - bounds[1], bounds[2] - bounds[0]
    Y = np.zeros((5, H, W), 'u1'); t = from_origin(bounds[0], bounds[3], 1 / ss, 1 / ss)
    for c in range(5):
        g = [q for q, k in zip(geoms, classes) if CLASS_OF.get(k) == c and q.area > 1]
        if g:
            m = rasterize(g, (H * ss, W * ss), transform=t)
            Y[c] = (m.reshape(H, ss, W, ss).mean((1, 3)) * 255).round()
    grn = [q.buffer(15) for q, k in zip(geoms, classes) if k == 'green']
    Y[1] = np.minimum(Y[1], 255 - Y[0])
    mask = rasterize([poly_utm.buffer(10)] + grn, (H, W), transform=from_origin(bounds[0], bounds[3], 1, 1)).astype('u1')
    return Y, mask, Y.reshape(5, -1).max(1) > 0
