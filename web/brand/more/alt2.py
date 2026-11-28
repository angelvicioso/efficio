import math
NAVY="#0d2440"; BLUE="#3d9bff"; WHITE="#eef5fc"; LIGHT="#9fc3ea"; GREEN="#4cc38a"; AMBER="#f2b544"; TEAL="#2bb3a3"
def wrap(b,bg=NAVY): return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="26" fill="{bg}"/>{b}</svg>'
def arc(cx,cy,r,a0,a1):
    p=lambda a:(cx+r*math.cos(math.radians(a-90)),cy+r*math.sin(math.radians(a-90)))
    (x0,y0),(x1,y1)=p(a0),p(a1); large=1 if (a1-a0)%360>180 else 0
    return f"M{x0:.1f} {y0:.1f} A{r} {r} 0 {large} 1 {x1:.1f} {y1:.1f}"
# K: Countdown: receiving window ring, most of it done (green), last part amber before the cutoff tick; small ship at centre
K=wrap(f'''<circle cx="64" cy="64" r="38" fill="none" stroke="{WHITE}" stroke-opacity=".12" stroke-width="12"/>
<path d="{arc(64,64,38,0,250)}" fill="none" stroke="{GREEN}" stroke-width="12" stroke-linecap="round"/>
<path d="{arc(64,64,38,262,318)}" fill="none" stroke="{AMBER}" stroke-width="12" stroke-linecap="round"/>
<path d="M64 14 V30" stroke="{WHITE}" stroke-width="5" stroke-linecap="round"/>
<path d="M44 66 H84 L78 78 H50 Z" fill="{WHITE}"/><rect x="50" y="56" width="10" height="9" rx="1.5" fill="{BLUE}"/><rect x="61" y="56" width="10" height="9" rx="1.5" fill="{LIGHT}"/><rect x="61" y="47" width="10" height="8" rx="1.5" fill="{BLUE}"/>''')
# L: Shared: two overlapping rounded squares; the overlap (what both see) is bright: shared bookings, each sees their part
L=wrap(f'''<rect x="22" y="30" width="52" height="52" rx="12" fill="{LIGHT}" fill-opacity=".35"/>
<rect x="54" y="46" width="52" height="52" rx="12" fill="{BLUE}" fill-opacity=".55"/>
<path d="M54 58 a12 12 0 0 1 12 -12 h8 v24 a12 12 0 0 1 -12 12 h-8 Z" fill="{WHITE}"/>''')
# M: Wake check: a ship's hull whose wake forms a check mark ("efficio": I accomplish)
M=wrap(f'''<path d="M24 66 L50 92 L104 34" fill="none" stroke="{BLUE}" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M30 80 L50 100 L58 92" fill="none" stroke="{LIGHT}" stroke-opacity=".5" stroke-width="4" stroke-linecap="round"/>
<path d="M88 30 L112 26 L106 50 Z" fill="{WHITE}"/>''')
# N: Porthole: a ship's round window looking onto the terminal: stacked containers and a crane (visibility)
N=wrap(f'''<circle cx="64" cy="64" r="44" fill="none" stroke="{WHITE}" stroke-width="8"/>
<clipPath id="ph"><circle cx="64" cy="64" r="40"/></clipPath><g clip-path="url(#ph)"><rect x="20" y="20" width="88" height="56" fill="#cfe4f6"/><rect x="20" y="76" width="88" height="40" fill="#1c4a7a"/>
<g fill="{NAVY}"><rect x="78" y="34" width="4" height="42"/><rect x="58" y="34" width="36" height="4"/><rect x="62" y="38" width="2" height="12"/></g>
<rect x="34" y="62" width="16" height="9" fill="{BLUE}"/><rect x="51" y="62" width="16" height="9" fill="{AMBER}"/><rect x="42" y="53" width="16" height="9" fill="{TEAL}"/><rect x="34" y="71" width="33" height="5" fill="{NAVY}"/></g>
<g fill="{WHITE}">{"".join(f'<circle cx="{64+44*math.cos(math.radians(a)):.1f}" cy="{64+44*math.sin(math.radians(a)):.1f}" r="3"/>' for a in range(0,360,45))}</g>''')
# P: Route e: a lowercase e drawn as a single shipping route with a vessel dot on it and a port pin where it starts
P=wrap(f'''<path d="M34 66 H92 A28 28 0 1 0 84 86" fill="none" stroke="{WHITE}" stroke-width="10" stroke-linecap="round"/>
<path d="M34 66 H92" stroke="{BLUE}" stroke-width="10" stroke-linecap="round" stroke-dasharray="0 16" />
<circle cx="84" cy="86" r="9" fill="{BLUE}"/><circle cx="84" cy="86" r="4" fill="{WHITE}"/>''')
for n,s in zip("KLMNP",[K,L,M,N,P]): open(n+".svg","w").write(s)
