#!/usr/bin/env python3
"""Headless verification for slice13-site (Chromium SwiftShader).

Serves ~/workspace/ecu-relief/ locally. Map first (so the front page
hero screenshot exists), then front page. Bundles are Range-read by
the page; a local Range proxy forwards them in this VM (Chromium
cannot tunnel to Source Cooperative) and counts requests/bytes.
Writes stats.json, screenshot-map.png, screenshot-map-tint.png,
screenshot-map-sapporo.png, screenshot-front.png here.
"""
import functools, http.server, json, os, pathlib, sys, threading
import requests
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
HERE = pathlib.Path(__file__).resolve().parent
UPSTREAMS = {
    "/proxy/osm-world-1.equat":
        "https://data.source.coop/smartmaps/foil4gr1/mix/osm-world-1.equat",
    "/proxy/hokkaido.equat":
        "https://data.source.coop/smartmaps/foil4gr1/yotei/hokkaido.equat",
}
counts = {k: {"requests": 0, "bytes": 0} for k in UPSTREAMS}
session = requests.Session()

class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def do_GET(self):
        path = self.path.split("?")[0]
        if path not in UPSTREAMS:
            return super().do_GET()
        rng = self.headers.get("Range")
        if not rng:
            self.send_error(416, "Range required")
            return
        for attempt in range(4):
            try:
                r = session.get(UPSTREAMS[path], headers={"Range": rng}, timeout=120)
                body = r.content
                break
            except requests.RequestException:
                if attempt == 3:
                    raise
        counts[path]["requests"] += 1
        counts[path]["bytes"] += len(body)
        self.send_response(r.status_code)
        for h in ("Content-Range", "ETag", "Accept-Ranges"):
            if r.headers.get(h):
                self.send_header(h, r.headers[h])
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Expose-Headers", "*")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

server = http.server.ThreadingHTTPServer(
    ("127.0.0.1", 0), functools.partial(Handler, directory=str(ROOT)))
port = server.server_address[1]
threading.Thread(target=server.serve_forever, daemon=True).start()
print(f"serving {ROOT} on 127.0.0.1:{port}", flush=True)
Q = "?bundle=/proxy/osm-world-1.equat&dem=/proxy/hokkaido.equat"
CAPTURE = """async () => {
  const c = document.getElementById('map');
  await new Promise(res => { let d=false;
    window.__map.on('draw', () => { if(!d){d=true;res();} });
    window.__map.go({}); });
  const o = document.createElement('canvas'); o.width=c.width; o.height=c.height;
  const x = o.getContext('2d'); x.drawImage(c,0,0);
  const d = x.getImageData(0,0,o.width,o.height).data;
  let red=0, tintGreen=0, ground=0, water=0, other=0;
  for (let i=0;i<d.length;i+=4){ const r=d[i],g=d[i+1],b=d[i+2];
    if (r===47&&g===58&&b===48) ground++;
    else if (r===30&&g===40&&b===43) water++;
    else if (r>g+30) red++;
    else if (g>r+15 && g>90) tintGreen++;
    else other++; }
  return {width:o.width,height:o.height,redPx:red,tintGreenPx:tintGreen,
          groundPx:ground,waterPx:water,otherPx:other};
}"""

def wait_settled(page, after=0, timeout=600000):
    page.wait_for_function(
        f"window.__error || (window.__stats && window.__settles() > {after}"
        " && window.__relief.pending === 0)", timeout=timeout)
    err = page.evaluate("window.__error || null")
    if err:
        print("PAGE ERROR:", err); sys.exit(1)

stats = {}
with sync_playwright() as pw:
    exe = os.environ.get("CHROMIUM_EXE") or str(
        pathlib.Path.home() / ".cache/ms-playwright/chromium-1259/chrome-linux64/chrome")
    browser = pw.chromium.launch(
        executable_path=exe if pathlib.Path(exe).exists() else None,
        args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader",
              "--disable-gpu-sandbox", "--no-sandbox"])
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("console", lambda m: print("console:", m.type, m.text[:300], flush=True))
    page.on("pageerror", lambda e: print("pageerror:", str(e)[:500], flush=True))

    # 1. fullscreen map, default Yotei RRIM
    page.goto(f"http://127.0.0.1:{port}/slice13-site/map.html{Q}",
              wait_until="load", timeout=60000)
    wait_settled(page)
    stats["mapDefault"] = page.evaluate("window.__stats()")
    stats["mapDefaultPixels"] = page.evaluate(CAPTURE)
    page.wait_for_timeout(400)
    page.screenshot(path=str(HERE / "screenshot-map.png"))
    print("map default ok", stats["mapDefaultPixels"], flush=True)

    # 2. toggle to tint through the button
    n = page.evaluate("window.__settles()")
    page.click("#mode-tint")
    wait_settled(page, after=n)
    stats["mapTint"] = page.evaluate("window.__stats()")
    stats["mapTintPixels"] = page.evaluate(CAPTURE)
    page.screenshot(path=str(HERE / "screenshot-map-tint.png"))
    print("map tint ok", stats["mapTintPixels"], flush=True)

    # 3. Sapporo 1:22,000, density 0 -> +1 -> -1 (order should move)
    density_steps = []
    n = page.evaluate("window.__settles()")
    page.evaluate("window.__map.go({scale:22000, center:[141.3545,43.0618]})")
    wait_settled(page, after=n)
    for d in ["0", "1", "-1", "0"]:
        if d != "0" or density_steps:
            n = page.evaluate("window.__settles()")
            page.evaluate(f"""() => {{ const el=document.getElementById('density');
              el.value='{d}'; el.dispatchEvent(new Event('input')); }}""")
            wait_settled(page, after=n)
        s = page.evaluate("window.__stats()")
        density_steps.append({"density": s["density"],
            "reliefOrder": s["reliefOrder"], "pending": s["pending"],
            "shown": s["relief"]["scheduler"]["shown"],
            "demRequests": s["dem"]["requests"], "demBytes": s["dem"]["bytes"]})
    stats["sapporoDensitySteps"] = density_steps
    stats["sapporoPixels"] = page.evaluate(CAPTURE)
    page.screenshot(path=str(HERE / "screenshot-map-sapporo.png"))
    print("sapporo density ok", density_steps, flush=True)

    # 4. Asahikawa coverage beyond fixtures
    before = page.evaluate("window.__stats()")
    n = page.evaluate("window.__settles()")
    page.evaluate("window.__map.go({scale:22000, center:[142.3650,43.7707]})")
    wait_settled(page, after=n)
    after = page.evaluate("window.__stats()")
    stats["asahikawa"] = {
        "reliefOrder": after["reliefOrder"], "pending": after["pending"],
        "shown": after["relief"]["scheduler"]["shown"],
        "renderedDelta": after["relief"]["scheduler"]["rendered"]
                         - before["relief"]["scheduler"]["rendered"],
        "demRequestsDelta": after["dem"]["requests"] - before["dem"]["requests"],
        "demBytesDelta": after["dem"]["bytes"] - before["dem"]["bytes"],
        "glError": after["glError"],
        "stateDiffs": after["relief"]["scheduler"]["stateDiffs"],
        "credits": after["credits"]}
    stats["asahikawaPixels"] = page.evaluate(CAPTURE)
    print("asahikawa ok", stats["asahikawa"], flush=True)

    # 5. front page (hero screenshot now exists)
    page.set_viewport_size({"width": 1100, "height": 900})
    page.goto(f"http://127.0.0.1:{port}/slice13-site/index.html",
              wait_until="load", timeout=60000)
    page.wait_for_timeout(600)
    stats["front"] = page.evaluate("""() => ({
      title: document.title,
      mapLinks: [...document.querySelectorAll('a')]
        .map(a => a.getAttribute('href')).filter(h => h && h.includes('map.html')),
      heroLoaded: (() => { const i=document.querySelector('figure img');
        return i && i.complete && i.naturalWidth > 0; })(),
      text: document.body.innerText })""")
    page.screenshot(path=str(HERE / "screenshot-front.png"), full_page=True)
    browser.close()
server.shutdown()
stats["_proxy"] = counts
(HERE / "stats.json").write_text(json.dumps(stats, indent=1) + "\n")
front = stats["front"]
print("front:", front["title"], "mapLinks:", len(front["mapLinks"]),
      "heroLoaded:", front["heroLoaded"],
      "credits:", all(k in front["text"] for k in
        ["Chiba", "Asia Air Survey", "GSI", "Copernicus",
         "Survey Act approval pending"]))
print("proxy:", json.dumps(counts))
