"""Fixed-seed samples of finished maps (open courses only) -> out/closed/sample.csv, then their photos -> out/closed/shots/<id>.npz"""
import json, glob, os, random, sys, pandas as pd, numpy as np
from concurrent.futures import ThreadPoolExecutor
R = os.environ.get('GOLFMAP', '/workspace/golfmap') + '/'
def allowed():
    c = pd.read_parquet(R + 'data/courses.parquet', columns=['course_id', 'set'])
    return set(c.course_id[c.set == 'open']) - set(json.load(open(R + 'data/undrawn40.json'))['course_ids'])
def good(m): return sum('d' not in g for g in m['greens'])
def main():
    ok, rows = allowed(), []
    for src in ('found_maps', 'nat'):
        ids = []
        for i in sorted(f[:-5] for f in os.listdir(R + 'out/' + src) if f.endswith('.json')):
            if i in ok:
                m = json.load(open(f'{R}out/{src}/{i}.json'))
                if 'greens' in m and not m.get('held') and good(m) >= 9: ids.append(i)
        random.Random(20270101).shuffle(ids)
        rows += [(i, src, k) for k, i in enumerate(ids[:120])]; print(src, len(ids))
    pd.DataFrame(rows, columns=['id', 'src', 'k']).to_csv(R + 'out/closed/sample.csv', index=False)
if __name__ == '__main__': main()
