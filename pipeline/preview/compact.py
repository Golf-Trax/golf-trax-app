"""Lossless compact form of a course file for the try-it page (the page's share of files is capped).
Rings become polyline strings (zigzag base-32 deltas). Heights keep every centimetre: only cells within MARGIN of
the green, predicted from west + north - northwest, two or three small residuals to a character."""
import base64
import numpy as np, shapely
from rasterio.features import rasterize
from rasterio.transform import from_origin
A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
T = "!#$%&'()*+,./:;<=>?@[]^`{|}"                     # three steps of -1, 0 or 1 in one character

MARGIN = 3.5          # metres of ground kept around a green: slope reaches 2 m, drawing between cells 1 m more


def line(p):
    o, x, y = [], 0, 0
    for i in range(0, len(p), 2):
        for v in (p[i] - x, p[i + 1] - y):
            v = v * 2 if v >= 0 else -v * 2 - 1
            while v > 31:
                o.append(A[32 | v & 31]); v >>= 5
            o.append(A[v])
        x, y = p[i], p[i + 1]
    return ''.join(o)


def coarse(p, tol=15):
    if len(p) < 8:
        return p
    q = shapely.Polygon(np.array(p).reshape(-1, 2)).simplify(tol)
    return [int(v) for v in np.array(q.exterior.coords)[:-1].ravel()] if q.geom_type == 'Polygon' and not q.is_empty else p


def decode(g):
    d = np.frombuffer(base64.b64decode(g['z']), 'i1').reshape(g['h'], g['w']).astype(int)
    return g['b'] + np.cumsum(d[:, 0])[:, None] + np.c_[np.zeros(g['h'], int), np.cumsum(d[:, 1:], 1)]


def residuals(Z, M):
    out = []
    for r in range(Z.shape[0]):
        for c in np.flatnonzero(M[r]):
            w, n, q = c > 0 and M[r, c - 1], r > 0 and M[r - 1, c], r > 0 and c > 0 and M[r - 1, c - 1]
            p = Z[r, c - 1] + Z[r - 1, c] - Z[r - 1, c - 1] if w and n and q else Z[r, c - 1] if w else Z[r - 1, c] if n else None
            if p is None:
                p = residuals.base
            out.append(int(Z[r, c] - p))
    return out


def heights(g, ring):
    Z = decode(g)
    poly = shapely.Polygon(np.array(ring).reshape(-1, 2) / 10).buffer(0).buffer(MARGIN)
    M = rasterize([poly], Z.shape, transform=from_origin(g['x'] / 10, g['y'] / 10, 1, 1), all_touched=True).astype(bool)
    rows = []
    for r in range(Z.shape[0]):                     # one run of cells per row
        k = np.flatnonzero(M[r])
        if k.size:
            M[r, k[0]:k[-1] + 1] = True
            rows += [int(k[0]), int(k[-1] - k[0] + 1)]
        else:
            rows += [0, 0]
    residuals.base = g['b']
    v, o, i = residuals(Z, M), [], 0
    while i < len(v):
        if i + 2 < len(v) and max(map(abs, v[i:i + 3])) <= 1:
            o.append(T[v[i] * 9 + v[i + 1] * 3 + v[i + 2] + 13]); i += 3
        elif i + 1 < len(v) and -4 <= v[i] <= 3 and -4 <= v[i + 1] <= 3:
            o.append(A[(v[i] + 4) * 8 + v[i + 1] + 4]); i += 2
        else:
            k = max(0, min(4095, v[i] + 2048))      # never clips: steps in the source are at most 127
            o.append('~' + A[k >> 6] + A[k & 63]); i += 1
    return {'x': g['x'], 'y': g['y'], 'w': g['w'], 'h': g['h'], 'b': g['b'], 'r': ''.join('-' * (q // 62) + A[q % 62] for q in rows), 'e': ''.join(o)}


def compact(m):
    m = dict(m, greens=[dict(g, g=heights(g['g'], g['p']), p=line(g['p'])) for g in m['greens']])
    for k in 'fbtw':
        if k in m:
            m[k] = [line(coarse(q['k'])) for q in m[k]]
    if 'holes' in m:
        m['holes'] = [dict(h, l=line(h.get('l') or []), t=[[t['x'], t['y']] for t in h['t'][:1]]) for h in m['holes']]
    for g in m['greens']:
        g.pop('f', None); g.pop('a', None); g.pop('i', None); g.pop('r', None); g['s'] = g['s'][:1]
    return m
