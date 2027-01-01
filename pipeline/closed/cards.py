import os, sys; from PIL import Image,ImageDraw
def run(ids,out,cols=1,w=2000):
    ims=[]
    for k,i in ids:
        a=Image.open(os.environ.get('GOLFMAP', '/workspace/golfmap') + '/out/closed/cards/'+i+'.jpg'); ImageDraw.Draw(a).text((300,2),f'==== #{k}',fill='yellow'); ims.append(a.resize((w,int(a.height*w/a.width))))
    h=ims[0].height; o=Image.new('RGB',(w*cols,h*-(-len(ims)//cols)))
    for j,a in enumerate(ims): o.paste(a,(w*(j%cols),h*(j//cols)))
    o.save(out,quality=85)
