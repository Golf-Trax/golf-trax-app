import pyarrow.parquet as pq,pyarrow as pa,rasterio,concurrent.futures as cf,os,collections
os.environ.update(GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR',CPL_VSIL_CURL_ALLOWED_EXTENSIONS='.tif',GDAL_HTTP_MAX_RETRY='5',GDAL_HTTP_RETRY_DELAY='1')
t=pq.read_table('data/tiles.parquet').to_pylist();bad=[r for r in t if not r['zone']]
def f(r):
    try:
        with rasterio.open('/vsicurl/'+r['url']) as s:
            e=s.crs.to_epsg();b=s.bounds
            r['zone']=(e-26900) if e and 26900<e<26924 else (e-6329 if e and 6330<=e<=6348 else (e-32600 if e and 32600<e<32661 else -(e or 1)))
            r['x']=round(b.left/1e4);r['y']=round(b.top/1e4)
    except Exception as x: r['zone']=-999
with cf.ThreadPoolExecutor(64) as ex:list(ex.map(f,bad))
print(collections.Counter(r['zone'] for r in bad));pq.write_table(pa.Table.from_pylist(t),'data/tiles.parquet')
