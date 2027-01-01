"""Finish courses from the photo finder: python found.py <finder folder> <finished output> [workers]

Joins found shapes with whatever is drawn, measures the greens, works out the holes and writes app files. Resumable:
finished courses are skipped, so it can run again while the finder is still going."""
import glob, json, os, sys, collections
import numpy as np, pyarrow.parquet as pq, shapely
import holes, mapper
SURE = 0.6                 # below this, which tee goes with a guessed hole is too often wrong to show yards from it


def finish(course, drawn, lines, path, project, year):
    """drawn: [(class, id, shape, tags)]; lines: [(osm id, shape, tags)]. Returns the app file."""
    new = holes.read_found(path)
    feats = holes.merge_found(drawn, new)
    have = {f[0] for f in drawn}
    feats += [f for f in new if f[0] in mapper.LAYER and f[0] not in holes.FOUND_SIZE and f[0] not in have]
    m = mapper.build(course, feats, project, year)
    if m.get('held'):
        return m
    use = [f for f in feats if f[0] in holes.CLASSES]
    C = holes.Course(use, course['lon'], course['lat'])
    hs, prac, _ = holes.holes_of(C, lines, holes.final_model() if new else holes.model())
    rows = holes.rows_of(course['course_id'], C, hs, prac)
    for r in rows:
        if r['kind'] == 'hole' and r['method'] != 'line' and r['confidence'] < SURE:
            r['tees'], r['line'] = [], None
    m = holes.add_holes(m, rows) or m
    m['photo'] = sum(g['i'][0] == 'x' for g in m['greens'])          # greens our own finder outlined
    return m


def one(a):
    c, fs, ls, path, proj, year, out = a
    op = shapely.from_wkb
    try:
        m = finish(c, [(k, i, op(g), json.loads(s or '{}')) for k, i, g, s in fs], [(o, op(g), json.loads(s or '{}')) for o, g, s in ls], path, proj, year)
    except Exception as e:
        m = {'id': c['course_id'], 'held': 'error', 'err': f'{type(e).__name__}: {e}'[:200]}
    p = f"{out}/{c['course_id']}.json"
    with open(p + '.part', 'w') as f:
        json.dump(m, f, ensure_ascii=False, separators=(',', ':'))
    os.replace(p + '.part', p)
    good = sum('d' not in g for g in m.get('greens', []))
    return m.get('held') or ('9+ greens' if good >= 9 else 'under 9 greens'), m.get('err')


def course_lines(ids):
    """Drawn hole lines by the course boundary that holds their middle."""
    t = pq.read_table(f'{mapper.D}/courses.parquet', columns=['course_id', 'polygon', 'set'])
    row = [(i, shapely.from_wkb(g)) for i, g, s in zip(*(t.column(n).to_pylist() for n in t.column_names)) if i in ids and s == 'open' and g]
    L = pq.read_table(f'{mapper.D}/osm_holes.parquet', columns=['osm_id', 'geometry', 'tags'])
    g = L['geometry'].to_pylist(); o = L['osm_id'].to_pylist(); s = L['tags'].to_pylist()
    mid = shapely.line_interpolate_point(shapely.from_wkb(np.array(g, object)), 0.5, normalized=True)
    a, b = shapely.STRtree(mid).query(np.array([shapely.make_valid(p) for _, p in row], object), predicate='intersects')
    out, seen = {}, set()
    for x, y in zip(a.tolist(), b.tolist()):
        if y not in seen:
            seen.add(y); out.setdefault(row[x][0], []).append((o[y], g[y], s[y]))
    return out


if __name__ == '__main__':
    from multiprocessing import get_context
    src, out = sys.argv[1:3]; n = int(sys.argv[3]) if len(sys.argv) > 3 else 2
    os.makedirs(out, exist_ok=True)
    F = {os.path.basename(f)[:-8]: f for f in glob.glob(src + '/*.geojson')}
    todo = {i for i in F if not os.path.exists(f'{out}/{i}.json')}
    if not todo:
        sys.exit('nothing new')
    cs, feats, best = mapper.load(todo); lines = course_lines(todo)
    hidden = set(json.load(open(f'{mapper.D}/undrawn40.json'))['course_ids'])
    test = [i for i in todo if cs[i]['set'] != 'open' or i in hidden]
    if test:
        sys.exit(f'{len(test)} test courses in {src}: refusing to build them here')
    jobs = [(cs[i], feats.get(i, []), lines.get(i, []), F[i], best[i][1], best[i][2], out) for i in todo if i in best]
    holes.final_model(); holes.model()
    with get_context('fork').Pool(n, maxtasksperchild=200) as p:
        R = list(p.imap_unordered(one, jobs, 4))
    print(len(jobs), 'built', len(todo) - len(jobs), 'without laser', collections.Counter(r[0] for r in R), [r[1] for r in R if r[1]][:5])
