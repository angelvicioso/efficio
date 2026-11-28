import math, random
def roots_paths(cx, gy, scale=1.0, seed=7, depth=4, angles=None):
    random.seed(seed); out=[]; tips=[]
    def br(x,y,a,l,w,d):
        if d==0: tips.append((x,y)); return
        a2=a+random.uniform(-.25,.25); x2=x+math.cos(a2)*l; y2=y+math.sin(a2)*l
        qx=x+math.cos(a)*l*.5; qy=y+math.sin(a)*l*.5
        out.append((f"M{x:.1f} {y:.1f} Q{qx:.1f} {qy:.1f} {x2:.1f} {y2:.1f}",w))
        n=2 if d>1 else 1
        for i in range(n):
            da=(-.275+.55*i) if n>1 else 0
            br(x2,y2,a2+da+random.uniform(-.12,.12),l*random.uniform(.62,.78),w*.66,d-1)
    for ad,l,w in (angles or [(165,20,2.6),(145,19,2.8),(122,19,3),(100,22,3.2),(80,22,3.2),(58,19,3),(35,19,2.8),(15,20,2.6)]):
        br(cx,gy,math.radians(ad),l*scale,w*scale,depth)
    return out,tips
def circles(l,f,s=1,dx=0,dy=0): return "".join(f'<circle cx="{dx+x*s:.1f}" cy="{dy+y*s:.1f}" r="{r*s:.1f}" fill="{f}"/>' for x,y,r in l)
CANOPY=[(64,26,22),(42,32,18),(86,32,18),(24,42,12),(104,42,12),(52,18,15),(76,18,15),(34,46,10),(94,46,10),(64,40,16),(16,48,7),(112,48,7)]
SHADE=[(46,40,12),(82,40,12),(64,46,12),(28,48,8),(100,48,8)]
LIGHT=[(58,14,10),(78,14,8),(38,27,9),(92,27,9),(20,40,5),(108,40,5)]
DEFS='''<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#bcdcf4"/><stop offset="1" stop-color="#eef5fb"/></linearGradient>
<linearGradient id="soil" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0e2238"/><stop offset="1" stop-color="#071222"/></linearGradient>
<filter id="blur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="1.6"/></filter></defs>'''
def glowing(paths,tips,gw=2.2,cw=.55,core="#cfe8ff",glow="#2f8cff"):
    return (f'<g fill="none" stroke="{glow}" stroke-linecap="round" opacity=".75" filter="url(#blur)">'+"".join(f'<path d="{p}" stroke-width="{w*gw:.2f}"/>' for p,w in paths)+'</g>'
           f'<g fill="none" stroke="{core}" stroke-linecap="round">'+"".join(f'<path d="{p}" stroke-width="{w*cw:.2f}"/>' for p,w in paths)+'</g>'
           '<g fill="#e6f3ff">'+"".join(f'<circle cx="{x:.1f}" cy="{y:.1f}" r=".75"/>' for x,y in tips)+'</g>')
TRUNK='<path d="M53 67 C58 62 58 52 57 42 L71 42 C70 52 70 62 75 67 Z" fill="{c}"/><g fill="none" stroke="{c}" stroke-linecap="round"><path d="M61 46 C56 40 48 37 40 36" stroke-width="4"/><path d="M67 46 C72 40 80 37 88 36" stroke-width="4"/></g>'
def tree(canopy="#2e6a32",shade="#24562a",light="#3f8a3f",trunk="#3b2a1e"):
    return TRUNK.replace("{c}",trunk)+circles(CANOPY,canopy)+circles(SHADE,shade)+f'<g opacity=".55">{circles(LIGHT,light)}</g>'
def wrap(body,shape="square"):
    clip='<rect width="128" height="128" rx="26"/>' if shape=="square" else '<circle cx="64" cy="64" r="64"/>'
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">{DEFS}<clipPath id="c">{clip}</clipPath><g clip-path="url(#c)">{body}</g></svg>'
p,t=roots_paths(64,67)
# A: above & below (day sky, night soil)
A=wrap(f'<rect width="128" height="66" fill="url(#sky)"/><rect y="66" width="128" height="62" fill="url(#soil)"/>{glowing(p,t)}{tree()}<path d="M0 66 H128" stroke="#0e2238" stroke-width="1.2"/>')
# B: night: all navy, deep green canopy, roots glow
B=wrap(f'<rect width="128" height="128" fill="#0b1d33"/><path d="M0 66 H128" stroke="#3d7fd6" stroke-opacity=".5" stroke-width="1"/>{glowing(p,t)}{tree("#1f5a3a","#174a30","#2f7a4f","#2a2230")}')
# C: circle badge of A
C=wrap(f'<rect width="128" height="66" fill="url(#sky)"/><rect y="66" width="128" height="62" fill="url(#soil)"/>{glowing(p,t)}{tree()}<path d="M0 66 H128" stroke="#0e2238" stroke-width="1.2"/>',"circle")
# D: simplified mirror: solid canopy silhouette above, solid root fan below, two colors, favicon-friendly
p2,t2=roots_paths(64,67,1.25,seed=3,depth=3,angles=[(150,20,4),(120,20,4.4),(95,22,4.6),(70,20,4.4),(35,20,4)])
D=wrap('<rect width="128" height="128" fill="#0d2440"/>'+tree("#58b86b","#4aa65d","#6fcd80","#58b86b")+'<path d="M8 66 H120" stroke="#e9f2fc" stroke-width="2" stroke-linecap="round"/>'
  +'<g fill="none" stroke="#3d9bff" stroke-linecap="round">'+"".join(f'<path d="{q}" stroke-width="{w:.2f}"/>' for q,w in p2)+'</g>')
open("A.svg","w").write(A);open("B.svg","w").write(B);open("C.svg","w").write(C);open("D.svg","w").write(D)
# E: wordmark: EFFICIO with tree as the 'I' after C, ground line + roots under the word
pe,te=roots_paths(0,0,.55,seed=11,depth=4)
tr=tree().replace('<g ','<g ')
E=f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 120">{DEFS}
<rect width="360" height="120" rx="14" fill="#0d2440"/>
<text x="24" y="70" textLength="196" lengthAdjust="spacing" font-family="Inter Variable, Inter, sans-serif" font-weight="700" font-size="46" fill="#ffffff">EFFIC</text>
<g transform="translate({256-64*.5},{72-67*.5}) scale(.5)">{tree()}</g>
<text x="292" y="70" font-family="Inter Variable, Inter, sans-serif" font-weight="700" font-size="46" fill="#ffffff">O</text>
<path d="M24 72 H336" stroke="#9fc3ea" stroke-opacity=".45" stroke-width="1"/>
<g transform="translate(256,72)">{glowing(pe,te,gw=2.4,cw=.7)}</g>
<text x="24" y="104" font-family="Inter Variable, Inter, sans-serif" font-weight="500" font-size="12" letter-spacing="6" fill="#9fc3ea">CONTROL TOWER</text>
</svg>'''
open("E.svg","w").write(E)
