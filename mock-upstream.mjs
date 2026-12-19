import http from "node:http";
let manifestHits = 0;
const seg = Buffer.alloc(5000, 7);
const srtLatin1 = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nAção e emoção, você não vê\n", "latin1");
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const send = (code, headers, body) => { res.writeHead(code, headers); res.end(body); };
  if (u.pathname === "/frame.html") {
    return send(200, {
      "Content-Type": "text/html; charset=utf-8",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'; default-src 'self'",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Set-Cookie": "sid=abc; Domain=mock.test; Path=/app; Secure; SameSite=Lax"
    }, `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="frame-ancestors 'none'">
<base href="http://evil.example/"><link rel="stylesheet" href="/style.css"><script src="app.js" integrity="sha256-x"></script></head>
<body><a href="/page2" target="_top">p2</a><a href="http://other.example/x" target="_blank">o</a>
<img src="img/a.png" srcset="img/a.png 1x, /img/b.png 2x"><div style="background:url(/bg.png)"></div>
<script>if (window.top !== window.self) { top.location = self.location; } var x = parent.location.href;</script></body></html>`);
  }
  if (u.pathname === "/redir") return send(302, { Location: "/frame.html" }, "");
  if (u.pathname === "/app.js") return send(200, { "Content-Type": "application/javascript" }, "if(self!==top){top.location.href=self.location.href}");
  if (u.pathname === "/style.css") return send(200, { "Content-Type": "text/css" }, "@import '/base.css'; a{background:url(/img/x.png)} b{background:url(\"data:image/png;base64,AAAA\")}");
  if (u.pathname === "/manifest.json") { manifestHits++; return send(200, { "Content-Type": "application/json" }, JSON.stringify({ name: "mock", hits: manifestHits })); }
  if (u.pathname === "/live/index.m3u8") return send(200, { "Content-Type": "application/vnd.apple.mpegurl" }, "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k.bin\"\n#EXTINF:6,\nseg1.ts\n");
  if (u.pathname === "/live/seg1.ts") {
    const range = req.headers.range;
    if (range) { const m = range.match(/bytes=(\d+)-(\d*)/); const a = +m[1], b = m[2] ? +m[2] : seg.length - 1;
      return send(206, { "Content-Type": "video/mp2t", "Content-Range": `bytes ${a}-${b}/${seg.length}`, "Content-Length": b - a + 1, "Accept-Ranges": "bytes" }, seg.subarray(a, b + 1)); }
    return send(200, { "Content-Type": "video/mp2t", "Content-Length": seg.length, "Accept-Ranges": "bytes" }, seg);
  }
  if (u.pathname === "/sub.srt") return send(200, { "Content-Type": "application/x-subrip" }, srtLatin1);
  if (u.pathname === "/blocked") return send(403, { "Content-Type": "text/html", "cf-mitigated": "challenge", server: "cloudflare" }, "<html><title>Just a moment...</title><div id='cf-chl'>challenge-platform</div></html>");
  if (u.pathname === "/epg.xml") return send(200, { "Content-Type": "application/xml" }, "<tv><channel id='a'/></tv>");
  if (u.pathname === "/echo-post") { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => send(200, { "Content-Type": "text/plain" }, "got:" + b + "|ref:" + (req.headers.referer || ""))); return; }
  send(404, { "Content-Type": "text/plain" }, "nf");
});
srv.listen(9100, "127.0.0.1", () => console.log("mock up"));
