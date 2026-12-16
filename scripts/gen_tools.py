import re,html,sys,os
W=os.path.dirname(os.path.abspath(__file__))+"/../web/"
t=open(W+"vault-tpl.html").read()
def tag(h2,tool):
    global t
    old='<div class="panel"><h2>'+h2+'</h2>'
    if old not in t: old='<div class="panel" id="stakePanel"><h2>'+h2+'</h2>'
    assert old in t,h2
    t=t.replace(old,old.replace('<div class="panel"','<div class="panel" data-tool="'+tool+'"',1),1)
tag("Shield","shield");tag("Private send","send");tag("Withdraw","withdraw");tag("Private swap","swap");tag("Pools","pools");tag("Stake","stake")
tag("Trade","none");tag("Your positions","none");tag("Perp liquidity","perps")
t=t.replace('<div class="panel" style="margin-top:14px"><h2>Bringing tokens in','<div class="panel" data-tool="shield" style="margin-top:14px"><h2>Bringing tokens in',1)
t=t.replace('<div class="panel" style="margin-top:14px"><h2>Good to know','<div class="panel" data-tool="shield" style="margin-top:14px"><h2>Good to know',1)
# perp heading + lead hidden
t=re.sub(r'(<div id="perpBox">\n)<h2 style="margin:28px 0 4px;font-size:32px">Private perpetuals</h2>\n<p class="lead">.*?</p>\n',r'\1',t,count=1,flags=re.S)
# move testnet faucet button into Shield panel
fb='<button id="bFaucet">Get 1,000 test dollars</button>'
assert fb in t; t=t.replace(fb,'',1)
t=t.replace('<button class="main" id="bShield">','<button class="main" id="bShield">',1)
m=re.search(r'(<div class="panel" data-tool="shield"><h2>Shield</h2>.*?)(</div>\n)',t,re.S)
t=t[:m.end(1)]+'<div class="row testonly" style="margin-top:8px">'+fb+'</div>'+t[m.end(1):]
# header: remove trade link, add tool tabs after header
t=t.replace('<a class="back" style="margin-left:0" href="./trade.html">Trade terminal →</a>','',1)
TABS=[("shield","Shield"),("send","Send"),("withdraw","Withdraw"),("swap","Swap"),("pools","Pools"),("stake","Stake"),("perps","Perp pool")]
PAGES={"shield":("Shield","Move USDG or a stock token from your wallet into the vault. It becomes a sealed note that only your vault key can spend."),
"send":("Private send","Send from your vault to another vault address. The amount and the recipient stay hidden."),
"withdraw":("Withdraw","Take tokens out of the vault to any 0x wallet. The amount and the receiving wallet become public."),
"swap":("Private swap","Swap one token for another without leaving the vault. Sealed notes in, sealed notes out."),
"pools":("Pools","Add liquidity to a swap pool, publicly or as a private position, and earn the swap fee."),
"stake":("Stake","Put one token to work in a pool. Half is swapped privately, then both go in as a private position."),
"perps":("Perp pool","Be the other side of every perpetual trade. The pool earns fees and what traders lose, and pays what traders win.")}
CSS='''.tools{display:flex;gap:6px;overflow-x:auto;margin:18px 0 22px;padding-bottom:4px;scrollbar-width:none}.tools::-webkit-scrollbar{display:none}
.tools a{flex:none;padding:9px 14px;border:1px solid var(--line);border-radius:999px;color:var(--mute);text-decoration:none;font-size:14px;white-space:nowrap}
.tools a:hover{color:var(--gold);border-color:#e0bd7a66}.tools a.on{color:#140f07;background:linear-gradient(180deg,#e9cb8e,#b8945a);border-color:transparent;font-weight:600}
.tools a.ext{color:var(--gold)}
[data-tool]{display:none}
#app{display:flex;flex-direction:column}#app>*{order:1}#app>.grid:first-child{order:5;grid-template-columns:repeat(auto-fit,minmax(250px,1fr))}#app>.panel{order:9}
#app>.grid:first-child .panel h2{font-size:22px}
'''
for key,(title,lead) in PAGES.items():
    s=t
    nav='<nav class="tools">'+''.join(f'<a href="./{"shield" if k=="shield" else k}.html"{" class=\"on\"" if k==key else ""}>{n}</a>' for k,n in TABS)+'<a class="ext" href="./trade.html">Trade terminal →</a></nav>\n<script>if(location.search)document.currentScript.previousElementSibling.querySelectorAll("a").forEach(a=>a.href+=location.search)</script>\n'
    s=re.sub(r'(<header class="top">.*?</header>\n)',lambda m:m.group(1)+nav,s,count=1,flags=re.S)
    s=re.sub(r'<h1>.*?</h1>','<h1>'+title+'</h1>',s,count=1)
    s=re.sub(r'<p class="lead" data-net="[^"]*" data-test="[^"]*">[^<]*</p>','<p class="lead">'+html.escape(lead)+'</p>',s,count=1)
    s=re.sub(r'<title>[^<]*</title>',f'<title>{title} · Nightvault mainnet</title>',s,count=1)
    s=s.replace('</style>',CSS+f'[data-tool="{key}"]:not([hidden]){{display:block}}\n</style>',1)
    open(W+key+".html","w").write(s)
print("ok")
