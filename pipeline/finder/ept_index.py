"""List every public USGS point-cloud project (EPT) with its bounds and schema -> data/finder/ept.parquet"""
import json, os, sys
from concurrent.futures import ThreadPoolExecutor
import xml.etree.ElementTree as ET
import pandas as pd, requests
B = 'https://s3-us-west-2.amazonaws.com/usgs-lidar-public/'
OUT = os.environ.get('FINDER_DATA', '/workspace/golfmap/data/finder')
S = requests.Session()
S.mount('https://', requests.adapters.HTTPAdapter(pool_maxsize=32, max_retries=5))

def main():
    ns, names, tok = '{http://s3.amazonaws.com/doc/2006-03-01/}', [], None
    while True:
        p = {'list-type': 2, 'delimiter': '/'}
        if tok: p['continuation-token'] = tok
        x = ET.fromstring(S.get(B, params=p, timeout=60).content)
        names += [e.find(ns + 'Prefix').text.strip('/') for e in x.findall(ns + 'CommonPrefixes')]
        tok = x.findtext(ns + 'NextContinuationToken')
        if not tok: break
    def one(n):
        r = S.get(B + n + '/ept.json', timeout=60)
        if r.status_code != 200: return None
        j = r.json(); sch = {d['name']: d for d in j['schema']}
        return dict(project=n, b=j['bounds'], bc=j['boundsConforming'], span=j['span'], points=j['points'], dtype=j['dataType'],
                    srs=j['srs'].get('horizontal'), dims=json.dumps({k: [v.get('scale'), v.get('offset'), v.get('minimum'), v.get('maximum')] for k, v in sch.items()}))
    with ThreadPoolExecutor(24) as ex: rows = [r for r in ex.map(one, names) if r]
    pd.DataFrame(rows).to_parquet(OUT + '/ept.parquet'); print(len(names), len(rows))
if __name__ == '__main__': main()
