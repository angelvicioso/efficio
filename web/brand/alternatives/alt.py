NAVY="#0d2440"; BLUE="#3d9bff"; WHITE="#eef5fc"; LIGHT="#9fc3ea"; GREEN="#4cc38a"
def wrap(b): return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="26" fill="{NAVY}"/>{b}</svg>'
# F: Control tower (deck's own icon): cab with windows, tapered shaft, signal arcs
F=wrap(f'''<g fill="none" stroke="{BLUE}" stroke-width="5" stroke-linecap="round">
<path d="M40 30 A34 34 0 0 1 88 30" opacity=".45"/><path d="M48 38 A22 22 0 0 1 80 38" opacity=".8"/></g>
<path d="M42 50 H86 L80 64 H48 Z" fill="{WHITE}"/>
<g fill="{NAVY}"><rect x="52" y="53" width="6" height="7" rx="1"/><rect x="61" y="53" width="6" height="7" rx="1"/><rect x="70" y="53" width="6" height="7" rx="1"/></g>
<rect x="46" y="45" width="36" height="4" rx="2" fill="{WHITE}"/><circle cx="64" cy="42" r="3" fill="{BLUE}"/>
<path d="M54 66 H74 L78 108 H50 Z" fill="{WHITE}"/><rect x="40" y="106" width="48" height="5" rx="2.5" fill="{LIGHT}"/>''')
# G: Orchestration hub: one center node, six parties around, all linked
import math
pts=[(64+38*math.cos(math.radians(a)),64+38*math.sin(math.radians(a))) for a in range(-90,270,60)]
lines="".join(f'<path d="M64 64 L{x:.1f} {y:.1f}"/>' for x,y in pts)
ring="".join(f'<path d="M{pts[i][0]:.1f} {pts[i][1]:.1f} L{pts[(i+1)%6][0]:.1f} {pts[(i+1)%6][1]:.1f}"/>' for i in range(6))
nodes="".join(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="8" fill="{WHITE}"/>' for x,y in pts)
G=wrap(f'<g stroke="{LIGHT}" stroke-opacity=".35" stroke-width="2">{ring}</g><g stroke="{BLUE}" stroke-width="3.5">{lines}</g>{nodes}<circle cx="64" cy="64" r="15" fill="{BLUE}"/><circle cx="64" cy="64" r="6" fill="{WHITE}"/>')
# H: Container E: three stacked containers forming an E (ribbed), middle one shorter
def cont(x,y,w,h,fill):
    ribs="".join(f'<path d="M{x+i:.0f} {y+3} V{y+h-3}" />' for i in range(8,int(w)-4,6))
    return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="3" fill="{fill}"/><g stroke="{NAVY}" stroke-opacity=".25" stroke-width="1.6">{ribs}</g>'
H=wrap(f'<rect x="26" y="26" width="14" height="76" rx="3" fill="{WHITE}"/>'+cont(42,26,60,20,BLUE)+cont(42,54,44,20,WHITE)+cont(42,82,60,20,BLUE))
# I: Converge: five lanes (warehouse, truck, terminal, carrier, customer) merging into one arrow
lanes=[(22,30),(22,47),(22,64),(22,81),(22,98)]
paths="".join(f'<path d="M{x} {y} C52 {y} 56 64 78 64" stroke="{c}"/>' for (x,y),c in zip(lanes,[LIGHT,LIGHT,BLUE,LIGHT,LIGHT]))
dots="".join(f'<circle cx="{x}" cy="{y}" r="5" fill="{WHITE}"/>' for x,y in lanes)
I=wrap(f'<g fill="none" stroke-width="4" stroke-linecap="round">{paths}</g>{dots}<path d="M76 64 H96" stroke="{BLUE}" stroke-width="7" stroke-linecap="round"/><path d="M92 50 L108 64 L92 78 Z" fill="{BLUE}"/>')
# J: Sync pulse: two arcs chasing each other around a center beacon (always in sync)
J=wrap(f'''<g fill="none" stroke-width="8" stroke-linecap="round">
<path d="M30 64 A34 34 0 0 1 86 38" stroke="{BLUE}"/><path d="M98 64 A34 34 0 0 1 42 90" stroke="{WHITE}"/></g>
<path d="M80 28 L94 38 L80 46 Z" fill="{BLUE}"/><path d="M48 100 L34 90 L48 82 Z" fill="{WHITE}"/>
<path d="M44 64 H54 L58 54 L64 76 L70 50 L74 64 H84" fill="none" stroke="{GREEN}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>''')
for n,s in zip("FGHIJ",[F,G,H,I,J]): open(n+".svg","w").write(s)
