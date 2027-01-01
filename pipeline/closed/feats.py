"""Cheap signals of upkeep for one finished map from its photos (shots.grab). All are medians or shares over up to 9 greens, so they
mean the same for a 9-hole and a 36-hole course. Each is taken inside the green against the ring 3-10 m outside it, in the same photo,
so haze, season and camera mostly cancel."""
import numpy as np
from scipy import ndimage as nd
from skimage.draw import polygon as poly
import shots
F = shots.FINE; C = shots.CHIP

def ring_mask(xy, cx, cy):
    m = np.zeros((C, C), bool)
    r, c = poly((cy - xy[:, 1]) / F + C / 2, (xy[:, 0] - cx) / F + C / 2, (C, C)); m[r, c] = True
    return m

def one_green(chip, mask):
    a = chip.astype('float32')
    if not chip.any(): return None
    d_in, d_out = nd.distance_transform_edt(mask) * F, nd.distance_transform_edt(~mask) * F
    core, ring = d_in > 1.5, (d_out > 3) & (d_out < 10)
    if core.sum() < 60: core = d_in > .6
    if core.sum() < 30: return None
    lum = a[:3].mean(0); nir = a[3]; ndvi = (nir - a[0]) / (nir + a[0] + 1)
    gr = a[1] / (a[:3].sum(0) + 1)
    hp = lum - nd.gaussian_filter(lum, 2.5); loc = np.sqrt(nd.uniform_filter(hp ** 2, 5))
    # open turf only in the ring: drop shadow and trees (dark) and sand or paths (very bright)
    L = np.median(lum[core]) + 1
    turf = ring & (lum > .55 * L) & (lum < 1.45 * L)
    if turf.sum() < 80: turf = ring
    out = {}
    out['rough_in'] = np.median(loc[core]) / L * 100                     # mown greens are very smooth
    out['rough_ratio'] = np.median(loc[core]) / (np.median(loc[turf]) + .3)
    X, Y = a[:, core], a[:, turf]
    sd = np.sqrt((X.var(1) + Y.var(1)) / 2 + 4)
    out['sep'] = np.sqrt((((X.mean(1) - Y.mean(1)) / sd) ** 2).mean())   # colour step between green and surround
    out['even_in'] = X[:3].mean(0).std() / L * 100
    out['dbright'] = np.log(L / (np.median(lum[turf]) + 1))
    out['ndvi_in'] = np.median(ndvi[core]); out['dndvi'] = out['ndvi_in'] - np.median(ndvi[turf])
    # edge: mean step over the outline, just inside against just outside, against the scatter
    i, o = (d_in > .6) & (d_in < 2.4), (d_out > 1.2) & (d_out < 3.6)
    g = nd.gaussian_gradient_magnitude(lum, 1.2)
    out['edge'] = g[(d_in < 1.3) & (d_out < 1.3)].mean() / (np.median(g[core]) + .5)
    out['ndvi_ring'] = np.median(ndvi[turf])
    red = (a[0] - a[1]) / (a[0] + a[1] + 1)
    out['dred'] = np.median(red[core]) - np.median(red[turf])            # a dead green is browner than what surrounds it
    out['red_in'] = np.median(red[core])
    # how much the surround itself looks like short turf: rough here means weeds
    out['rough_ring'] = np.median(loc[turf]) / L * 100
    out['tree'] = (ring & (lum < .55 * L)).sum() / ring.sum()
    return out

def wide_mask(z, m, key):
    x0, y0, x1, y1 = z['box']; H, W = z['wide'].shape[1:]; M = np.zeros((H, W), bool); _, ox, oy = m['o']
    for s in m.get(key) or []:
        k = np.array(s['k'], float).reshape(-1, 2) / 10 + [ox, oy]
        r, c = poly((y1 - k[:, 1]) / shots.WIDE, (k[:, 0] - x0) / shots.WIDE, (H, W)); M[r, c] = True
    return M

def greens(chips, masks):
    v = [one_green(c, k) for c, k in zip(chips, masks)]; v = [x for x in v if x]
    return {k: np.array([x[k] for x in v]) for k in v[0]} if v else {}

def features(z, m):
    _, _, cen, gs = shots.frame(m)
    masks = [ring_mask(shots.outline(m, g), *c) for g, c in zip(gs, cen)]
    out = {'year': int(z['year']), 'n_used': len(gs), 'n_good': sum('d' not in g for g in m['greens']), 'state': m.get('state')}
    new = greens(z['chips'], masks)
    if not new: return out
    for k, v in new.items(): out[k] = float(np.median(v)); out[k + '_q'] = float(np.percentile(v, 75 if k in ('sep', 'edge') else 25))
    out['clear'] = float(np.mean((new['sep'] > 1.5) & (new['rough_ratio'] < .7)))
    if 'chips_old' in z:
        old = greens(z['chips_old'], masks)
        if old:
            for k in ('sep', 'rough_ratio', 'edge', 'rough_in'): out['old_' + k] = float(np.median(old[k])); out['chg_' + k] = float(np.log((out[k] + .1) / (np.median(old[k]) + .1)))
    a = z['wide'].astype('float32'); ok = a.any(0); lum = a[:3].mean(0); nd_ = (a[3] - a[0]) / (a[3] + a[0] + 1)
    hp = lum - nd.gaussian_filter(lum, 1.5); loc = np.sqrt(nd.uniform_filter(hp ** 2, 3))
    fw = wide_mask(z, m, 'f') & ok; n = max(1, out['n_good'])
    out['fw_ha_per'] = float(fw.sum() * shots.WIDE ** 2 / 1e4 / n)
    if fw.sum() > 200:
        rim = nd.binary_dilation(fw, iterations=8) & ~nd.binary_dilation(fw, iterations=2) & ok
        out['fw_rough'] = float(np.median(loc[fw]) / np.median(lum[fw] + 1) * 100); out['fw_ndvi'] = float(np.median(nd_[fw]))
        out['fw_rough_ratio'] = float(np.median(loc[fw]) / (np.median(loc[rim]) + .3)) if rim.sum() > 100 else np.nan
    bk = wide_mask(z, m, 'b') & ok; out['n_bunk_per'] = len(m.get('b') or []) / n
    if bk.sum() > 12:
        rim = nd.binary_dilation(bk, iterations=5) & ~nd.binary_dilation(bk, iterations=2) & ok
        out['bk_bright'] = float(np.log(np.median(lum[bk]) / (np.median(lum[rim]) + 1) + .01)); out['bk_ndvi'] = float(np.median(nd_[bk]) - np.median(nd_[rim]))
    out['tees_per'] = len(m.get('t') or []) / n
    return out
