"""Pack finished courses for the try-it page: python site.py <finished courses> [more folders]. Output folder: $PREVIEW_OUT"""
import json,glob,os,sys
from multiprocessing import Pool
from compact import compact
P=os.environ.get('PREVIEW_OUT','preview_out');MAX=2_500_000
def one(f):
    m=json.load(open(f))
    if m.get('held') or sum('d' not in g for g in m.get('greens',[]))<9:return
    home=m['id'].startswith(('46bb9424','256e75d3'))
    return ('home' if home else m['state'],round(m['lon']),m['lat'],m['id'],m['name'] or 'Unnamed course',m['state'],json.dumps(compact(m),ensure_ascii=False,separators=(',',':')))
if __name__=='__main__':
    os.makedirs(P+'/p',exist_ok=True)
    for f in glob.glob(P+'/p/*.json'):os.remove(f)
    with Pool(3) as q:R=sorted(r for r in q.imap_unordered(one,[f for d in sys.argv[1:] for f in glob.glob(d+'/*.json')],32) if r)
    idx=[];buf=[];size=0;cnt={};cur=None
    def flush():
        global buf,size
        if buf:
            k=cnt.get(cur,0);open(f'{P}/p/{cur}{k}.json','w').write('{'+','.join(f'"{r[3]}":{r[6]}' for r in buf)+'}');idx.extend([r[3],r[4],r[5],f'{cur}{k}'] for r in buf);cnt[cur]=k+1;buf=[];size=0
    for r in R:
        n=len(r[6].encode())
        if r[0]!=cur or size+n>MAX:flush()
        cur=r[0];buf.append(r);size+=n
    flush()
    json.dump(sorted(idx,key=lambda r:(r[1].lower(),r[2])),open(P+'/index.json','w'),ensure_ascii=False,separators=(',',':'))
    f=sorted(glob.glob(P+'/p/*'));z=list(map(os.path.getsize,f));print(len(idx),'courses',len(f),'packs',sum(z)/1e6,'MB')
    tot=0;b=[]
    for a,n in zip(f,z):
        if tot+n>62e6:print(len(b),*b);b=[];tot=0
        b.append(os.path.basename(a)[:-5]);tot+=n
    print(len(b),*b)
