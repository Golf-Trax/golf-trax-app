"""List every 3DEP 1 m DEM tile on the public bucket -> data/tiles.parquet (zone,x,y,project,url,size,modified)."""
import requests,re,xml.etree.ElementTree as ET,concurrent.futures as cf,pyarrow as pa,pyarrow.parquet as pq,collections,os
B="https://prd-tnm.s3.amazonaws.com/";N={'s':'http://s3.amazonaws.com/doc/2006-03-01/'}
S=requests.Session();S.mount('https://',requests.adapters.HTTPAdapter(pool_maxsize=40,max_retries=5))
def ls(prefix,delim=None):
    tok=None;keys=[];pre=[]
    while 1:
        p={'list-type':2,'prefix':prefix}
        if delim:p['delimiter']=delim
        if tok:p['continuation-token']=tok
        r=S.get(B,params=p,timeout=60);r.raise_for_status();t=ET.fromstring(r.content)
        keys+=[(c.find('s:Key',N).text,int(c.find('s:Size',N).text),c.find('s:LastModified',N).text) for c in t.findall('s:Contents',N)]
        pre+=[c.find('s:Prefix',N).text for c in t.findall('s:CommonPrefixes',N)]
        tok=t.find('s:NextContinuationToken',N)
        if tok is None:break
        tok=tok.text
    return keys,pre
R="StagedProducts/Elevation/1m/Projects/"
_,projs=ls(R,'/');print(len(projs),'projects')
def one(p):
    return ls(p+'TIFF/')[0] or [k for k in ls(p)[0] if k[0].endswith('.tif')]
rows=[];odd=collections.Counter()
with cf.ThreadPoolExecutor(32) as ex:
    for p,ks in zip(projs,ex.map(one,projs)):
        for k,s,m in ks:
            if not k.lower().endswith('.tif'):continue
            f=k.split('/')[-1]
            g=re.search(r'1M_(\d+)_x(\d+)y(\d+)_',f,re.I) or re.search(r'_(\d\d)_?x(\d+)y(\d+)',f,re.I)
            g2=None if g else re.search(r'x(\d+)y(\d+)',f,re.I)
            if g:z,x,y=map(int,g.groups())
            elif g2:z,x,y=0,*map(int,g2.groups());odd[p]+=1
            else:odd[p+' ?']+=1;continue
            rows.append((z,x,y,p.split('/')[-2],B+k,s,m))
os.makedirs('data',exist_ok=True)
t=pa.table(dict(zip(['zone','x','y','project','url','size','modified'],map(list,zip(*rows)))));pq.write_table(t,'data/tiles.parquet')
print(len(rows),'tiles; odd names:',sum(odd.values()),odd.most_common(8));print(rows[0])
