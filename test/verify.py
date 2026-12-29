#!/usr/bin/env python3
import functools, http.server, json, os, pathlib, sys, threading
import requests
from playwright.sync_api import sync_playwright
ROOT = pathlib.Path(__file__).resolve().parent.parent
UP = {"/proxy/osm-world-1.equat":"https://data.source.coop/smartmaps/foil4gr1/mix/osm-world-1.equat",
"/proxy/hokkaido.equat":"https://data.source.coop/smartmaps/foil4gr1/yotei/hokkaido.equat"}
counts={k:{"requests":0,"bytes":0} for k in UP}
session=requests.Session()
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self,*a): pass
    def do_GET(self):
        path=self.path.split("?")[0]
        if path not in UP: return super().do_GET()
        rng=self.headers.get("Range")
        if not rng: self.send_error(416); return
        for attempt in range(4):
            try:
                r=session.get(UP[path],headers={"Range":rng},timeout=120); body=r.content; break
            except requests.RequestException:
                if attempt==3: raise
        counts[path]["requests"]+=1; counts[path]["bytes"]+=len(body)
        self.send_response(r.status_code)
        for h in ("Content-Range","ETag","Accept-Ranges"):
            if r.headers.get(h): self.send_header(h,r.headers[h])
        self.send_header("Content-Type","application/octet-stream")
        self.send_header("Access-Control-Allow-Origin","*")
        self.send_header("Access-Control-Expose-Headers","*")
        self.send_header("Content-Length",str(len(body))); self.end_headers()
        try: self.wfile.write(body)
        except BrokenPipeError: pass
server=http.server.ThreadingHTTPServer(("127.0.0.1",0),functools.partial(H,directory=str(ROOT)))
port=server.server_address[1]
threading.Thread(target=server.serve_forever,daemon=True).start()
Q="?bundle=/proxy/osm-world-1.equat&dem=/proxy/hokkaido.equat"
CAP="""async (name) => {
  const c=document.getElementById('map');
  await new Promise(res=>{let d=false;window.__map.on('draw',()=>{if(!d){d=true;res();}});window.__map.go({});});
  const o=document.createElement('canvas');o.width=c.width;o.height=c.height;
  const x=o.getContext('2d');x.drawImage(c,0,0);
  const d=x.getImageData(0,0,o.width,o.height).data;
  window.__caps=window.__caps||{};window.__caps[name]=d;
  let red=0,ground=0,water=0,tintGreen=0;
  for(let i=0;i<d.length;i+=4){const r=d[i],g=d[i+1],b=d[i+2];
    if(r===47&&g===58&&b===48)ground++;
    else if(r===30&&g===40&&b===43)water++;
    else if(r>g+30)red++;
    else if(g>r+15&&g>90)tintGreen++;}
  return {width:o.width,height:o.height,redPx:red,groundPx:ground,waterPx:water,tintGreenPx:tintGreen};
}"""
DIFF="""([a,b])=>{const A=window.__caps[a],B=window.__caps[b];let diff=0,max=0;
  for(let i=0;i<A.length;i+=4){let d=0;for(let k=0;k<3;k++)d=Math.max(d,Math.abs(A[i+k]-B[i+k]));
  if(d)diff++;max=Math.max(max,d);}return{pixels:A.length/4,diffPixels:diff,maxChannelDiff:max};}"""
SEA="""(name)=>{const off=window.__caps.seaOff,on=window.__caps[name];let water=0,ch=0;
  for(let i=0;i<off.length;i+=4){if(off[i]===30&&off[i+1]===40&&off[i+2]===43){water++;
  if(!(on[i]===30&&on[i+1]===40&&on[i+2]===43))ch++;}}
  return{waterPx:water,waterChanged:ch,changedPct:water?+(100*ch/water).toFixed(3):null};}"""
def wait(page,after=0,timeout=600000):
    page.wait_for_function(f"window.__error || (window.__stats && window.__settles()>{after} && window.__relief.pending===0)",timeout=timeout)
    err=page.evaluate("window.__error||null")
    if err: print("PAGE ERROR",err);sys.exit(1)
stats={}
with sync_playwright() as pw:
    exe=str(pathlib.Path.home()/".cache/ms-playwright/chromium-1259/chrome-linux64/chrome")
    browser=pw.chromium.launch(executable_path=exe,args=["--use-angle=swiftshader","--enable-unsafe-swiftshader","--disable-gpu-sandbox","--no-sandbox"])
    page=browser.new_page(viewport={"width":1280,"height":800})
    page.on("pageerror",lambda e:print("pageerror",str(e)[:500],flush=True))
    page.goto(f"http://127.0.0.1:{port}/docs/map.html{Q}",wait_until="load",timeout=60000)
    wait(page)
    stats["default"]=page.evaluate("window.__stats()")
    stats["defaultPixels"]=page.evaluate(CAP,"rrim1")
    stats["flickerSameView"]=page.evaluate(CAP,"rrim2")
    stats["flickerDiff"]=page.evaluate(DIFF,["rrim1","rrim2"])
    print("default",stats["defaultPixels"],"flicker",stats["flickerDiff"],flush=True)
    # sea view, tint then rrim, opacity off/on
    n=page.evaluate("window.__settles()")
    page.evaluate("window.__map.go({scale:300000,center:[140.55,42.65]})");wait(page,after=n)
    page.evaluate("window.__relief.hatch.opacity=0")
    stats["seaOffPixels"]=page.evaluate(CAP,"seaOff")
    page.evaluate("window.__relief.hatch.opacity=1")
    stats["seaRrimPixels"]=page.evaluate(CAP,"seaRrim")
    stats["seaRrim"]=page.evaluate(SEA,"seaRrim")
    n=page.evaluate("window.__settles()");page.click("#mode-tint");wait(page,after=n)
    stats["seaTintPixels"]=page.evaluate(CAP,"seaTint")
    stats["seaTint"]=page.evaluate(SEA,"seaTint")
    print("sea rrim",stats["seaRrim"],"tint",stats["seaTint"],flush=True)
    # Sapporo fullscreen density +1 cap
    n=page.evaluate("window.__settles()")
    page.evaluate("window.__map.go({scale:22000,center:[141.3545,43.0618]})");wait(page,after=n)
    steps=[]
    for d in ["0","1","-1","0"]:
        if d!="0" or steps:
            n=page.evaluate("window.__settles()")
            page.evaluate(f"()=>{{const el=document.getElementById('density');el.value='{d}';el.dispatchEvent(new Event('input'));}}")
            wait(page,after=n)
        s=page.evaluate("window.__stats()")
        sch=s["relief"]["scheduler"]
        steps.append({"density":s["density"],"reliefOrder":s["reliefOrder"],"pending":s["pending"],
          "shown":sch["shown"],"capWarning":s["relief"]["capWarning"],
          "textureCache":sch["textureCache"],"gridCache":sch["gridCache"],
          "deferredTextures":sch["deferredTextures"],"deferredTextureBytes":sch["deferredTextureBytes"],
          "glError":s["glError"],"stateDiffs":sch["stateDiffs"],"errors":s["relief"]["errors"]})
        print("density",steps[-1],flush=True)
    stats["sapporoDensitySteps"]=steps
    stats["sapporoPixels"]=page.evaluate(CAP,"sapporo")
    stats["gaugeCheck"]=page.evaluate("""() => { const m=window.__map.stats, r=window.__relief.stats();
      return {mapRequests:m.requests,mapBytes:m.bytes,vectorRequests:m.vectorRequests,vectorBytes:m.vectorBytes,
        demRequests:r.dem.requests,demBytes:r.dem.bytes,
        sumRequests:m.vectorRequests+r.dem.requests,sumBytes:m.vectorBytes+r.dem.bytes,
        reliefShown:r.scheduler.shown,readout:document.getElementById('readout').textContent}; }""")
    print("gauge",stats["gaugeCheck"],flush=True)
    page.screenshot(path=str(pathlib.Path(__file__).parent/"screenshot-map.png"))
    browser.close()
server.shutdown()
stats["_proxy"]=counts
(pathlib.Path(__file__).parent/"stats.json").write_text(json.dumps(stats,indent=1)+"\n")
print("proxy",json.dumps(counts))
print(json.dumps({k:stats[k] for k in ["defaultPixels","flickerDiff","seaRrim","seaTint","sapporoDensitySteps"]},indent=1))
