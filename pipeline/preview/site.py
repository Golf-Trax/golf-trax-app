import json,glob,os,sys
P=os.environ.get('PREVIEW_OUT','preview_out');src,N=sys.argv[1],25
os.system(f'rm -rf {P}/courses {P}/packs');os.makedirs(P+'/packs')
M=[m for m in (json.load(open(f)) for f in glob.glob(src+'/*.json')) if m.get('greens') and not m.get('held')]
home=('46bb9424','256e75d3');idx=[];S={}
for m in M:S.setdefault('home' if m['id'].startswith(home) else m['state'],[]).append(m)
for s,ms in S.items():
    ms.sort(key=lambda m:(round(m['lon']),m['lat']))
    for k in range(0,len(ms),N):
        n=f'{s}-{k//N}';json.dump({m['id']:m for m in ms[k:k+N]},open(f'{P}/packs/{n}.json','w'),ensure_ascii=False,separators=(',',':'))
        idx+=[[m['id'],m['name'] or 'Unnamed course',m['state'],n] for m in ms[k:k+N]]
json.dump(sorted(idx,key=lambda r:r[1]),open(P+'/index.json','w'),ensure_ascii=False,separators=(',',':'))
f=glob.glob(P+'/packs/*');print(len(idx),len(f),'packs',sum(map(os.path.getsize,f))/1e6,'MB');print(*sorted(map(os.path.basename,f)))
