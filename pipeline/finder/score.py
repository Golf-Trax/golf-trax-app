"""The sealed test's rules A (finding greens) and B (front / middle / back), for our own validation courses.
All geometry in metres (UTM)."""
import numpy as np, shapely
from shapely.geometry import LineString

YD = .9144


def dedupe(gs):
    out = []
    for g in sorted(gs, key=lambda g: -g.area):
        if g.area > 1 and not any(g.intersection(o).area > .5 * min(g.area, o.area) for o in out):
            out.append(g)
    return out


def match(truth, sub):
    """one to one, best IoU first -> [(t, s, iou, found)], false greens"""
    pr = []
    for i, t in enumerate(truth):
        for j, s in enumerate(sub):
            if t.distance(s) > 5 and t.centroid.distance(s.centroid) > 5: continue
            a = t.intersection(s).area; iou = a / (t.area + s.area - a)
            near = t.centroid.distance(s.centroid) <= 5 and .5 <= s.area / t.area <= 2
            if iou > 0 or near: pr.append((iou, i, j, iou >= .5 or near))
    pr.sort(reverse=True); ti, sj, m = set(), set(), []
    for iou, i, j, ok in pr:
        if i not in ti and j not in sj:
            ti.add(i); sj.add(j); m.append((i, j, iou, ok))
    fd = {j for _, j, _, ok in m if ok}
    false = [j for j, s in enumerate(sub) if j not in fd and sum(s.intersection(t).area for t in truth) < .1 * s.area]
    return m, false


def approach(t, fair, tees):
    c = t.centroid
    if fair:
        f = min(fair, key=t.distance)
        if f.distance(t) <= 60:
            p = f.intersection(c.buffer(200).difference(c.buffer(30)))
            if p.area > 0: return p.centroid
    q = [x.centroid for x in tees if 60 <= x.centroid.distance(c) <= 600]
    return min(q, key=c.distance) if q else None


def fmb(P, g):
    c = g.centroid; d = P.distance(c); u = ((c.x - P.x) / d, (c.y - P.y) / d)
    l = LineString([P, (P.x + u[0] * (d + 300), P.y + u[1] * (d + 300))]).intersection(g)
    if l.is_empty: return None
    s = [(x - P.x) * u[0] + (y - P.y) * u[1] for x, y in shapely.get_coordinates(l)]
    return np.array([min(s), d, max(s)]) / YD


def course(truth, sub, fair, tees):
    truth = dedupe(truth); m, false = match(truth, sub); found = {i: j for i, j, _, ok in m if ok}; E = []
    left = 0
    for i, t in enumerate(truth):
        P = approach(t, fair, tees)
        if P is None: left += 1; continue
        if i in found:
            a, b = fmb(P, t), fmb(P, sub[found[i]])
            if a is not None and b is not None: E.append(b - a)
    N = len(truth); n9 = N - N // 9 * 9 if N >= 9 else 0
    return dict(N=N, found=len(found), iou5=sum(q[2] >= .5 for q in m), iou3=sum(q[2] >= .3 for q in m), false=len(false), false_ix=false, err=E, left=left,
                full=len(found) == N, full9=N - len(found) <= n9, p90=len(found) >= .9 * N, match=m)


def summary(rs):
    N = sum(r['N'] for r in rs); E = np.array([e for r in rs for e in r['err']]).reshape(-1, 3); A = np.abs(E); k = len(rs); f = [r['false'] for r in rs]
    o = dict(courses=k, greens=N, found=round(sum(r['found'] for r in rs) / N, 3), per_course=round(float(np.mean([r['found'] / r['N'] for r in rs])), 3), iou5=round(sum(r['iou5'] for r in rs) / N, 3), iou3=round(sum(r['iou3'] for r in rs) / N, 3),
             full=round(sum(r['full'] for r in rs) / k, 3), full9=round(sum(r['full9'] for r in rs) / k, 3), p90=round(sum(r['p90'] for r in rs) / k, 3), false_mean=round(float(np.mean(f)), 2), false_med=float(np.median(f)), false_gt2=round(float(np.mean(np.array(f) > 2)), 3))
    if len(E):
        o.update(fmb_median_yd=np.median(A, 0).round(2).tolist(), fmb_p90=np.percentile(A, 90, 0).round(2).tolist(), fmb_signed=E.mean(0).round(2).tolist(), all3_within2=round(float((A.max(1) < 2).sum() / N), 3), left_out=sum(r['left'] for r in rs))
    return o
