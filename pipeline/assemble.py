"""Merge hole rows into mapped courses: python assemble.py <mapper output> <finished output>"""
import glob, json, os, sys
from multiprocessing import Pool
import pyarrow.parquet as pq
import holes, mapper
OUT = None


def one(a):
    f, rows = a
    m = json.load(open(f))
    if m.get('held') or not m.get('greens'):
        return 'held'
    if rows:
        m = holes.add_holes(m, rows) or m
    p = f'{OUT}/{os.path.basename(f)}'
    with open(p, 'w') as o:
        json.dump(m, o, ensure_ascii=False, separators=(',', ':'))
    hs = m.get('holes', [])
    return 'numbered' if sum(h.get('n') is not None for h in hs) >= 9 else 'holes, no numbers' if hs else 'greens only'


if __name__ == '__main__':
    import collections
    src, OUT = sys.argv[1:3]; os.makedirs(OUT, exist_ok=True)
    R = {}
    for r in pq.read_table(f'{mapper.D}/holes.parquet').to_pylist():
        R.setdefault(r['course_id'], []).append(r)
    jobs = [(f, R.get(os.path.basename(f)[:-5])) for f in glob.glob(src + '/*.json')]
    with Pool(2) as p:
        print(collections.Counter(p.imap_unordered(one, jobs, 64)))
