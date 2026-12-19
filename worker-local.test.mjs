const W = "http://127.0.0.1:8787";
const M = "http://127.0.0.1:9100";
let pass = 0, fail = 0;
const t = async (name, fn) => { try { const r = await fn(); if (r === false) throw new Error("falso"); pass++; console.log("  ok  ", name); } catch (e) { fail++; console.log("  FAIL", name, "->", e.message); } };
const api = (u, extra = "", init) => fetch(`${W}/?url=${encodeURIComponent(u)}${extra}`, init);

await t("OPTIONS CORS 204", async () => { const r = await fetch(W, { method: "OPTIONS" }); return r.status === 204 && r.headers.get("access-control-allow-origin") === "*"; });
await t("raiz retorna status online", async () => (await (await fetch(W)).json()).status === "online");
await t("manifest MISS -> HIT", async () => {
  const a = await api(M + "/manifest.json"); const ja = await a.json();
  const b = await api(M + "/manifest.json"); const jb = await b.json();
  console.log("       ", a.headers.get("x-noe-cache"), "->", b.headers.get("x-noe-cache"), b.headers.get("x-noe-cache-layer"), "hits", ja.hits, jb.hits);
  return a.headers.get("x-noe-cache") === "MISS" && b.headers.get("x-noe-cache") === "HIT" && ja.hits === jb.hits;
});
await t("EPG xml MISS -> HIT", async () => { const a = await api(M + "/epg.xml"); await a.text(); const b = await api(M + "/epg.xml"); return a.headers.get("x-noe-cache") === "MISS" && b.headers.get("x-noe-cache") === "HIT"; });
await t("m3u8 BYPASS + reescrita incl. EXT-X-KEY", async () => {
  const r = await api(M + "/live/index.m3u8"); const txt = await r.text();
  console.log("       ", txt.split("\n").slice(1,4).join(" | ").slice(0,200));
  return r.headers.get("x-noe-cache") === "BYPASS" && txt.includes(`URI="${W}/?url=` + encodeURIComponent(M + "/live/k.bin")) && txt.includes(W + "/?url=" + encodeURIComponent(M + "/live/seg1.ts"));
});
await t("segmento .ts preserva Range/Content-Range (206)", async () => {
  const r = await api(M + "/live/seg1.ts", "", { headers: { Range: "bytes=10-19" } });
  const buf = await r.arrayBuffer();
  return r.status === 206 && r.headers.get("content-range") === "bytes 10-19/5000" && buf.byteLength === 10 && r.headers.get("x-noe-cache") === "BYPASS";
});
await t("SRT latin1 -> VTT com &format=vtt", async () => {
  const r = await api(M + "/sub.srt", "&format=vtt"); const txt = await r.text();
  return r.headers.get("content-type").startsWith("text/vtt") && txt.startsWith("WEBVTT") && txt.includes("00:00:01.000 --> 00:00:02.000") && txt.includes("Ação e emoção, você não vê");
});
await t("fixture SRT: ms, índice, 1984 preservado, {\\an8} removido", async () => {
  const txt = await (await fetch(W + "/__noe/fixture/sample.srt?format=vtt")).text();
  return txt.includes("00:01:23.450 --> 00:01:25.000") && txt.includes("1984") && !txt.includes("an8") && txt.includes("00:02:00.500 --> 00:02:02.250") && !/<font/.test(txt);
});
await t("HTML via /?url= remove XFO/CSP/COOP e reescreve", async () => {
  const r = await api(M + "/frame.html"); const h = await r.text();
  const bad = ["x-frame-options","content-security-policy","cross-origin-opener-policy"].filter((n) => r.headers.get(n));
  console.log("       headers proibidos restantes:", bad.join(",") || "nenhum");
  return !bad.length
    && !/http-equiv="Content-Security-Policy"/i.test(h) && !/<base/i.test(h)
    && h.includes('href="/p/http/127.0.0.1:9100/style.css"') && h.includes('src="/p/http/127.0.0.1:9100/app.js"')
    && !h.includes("integrity=") && h.includes('target="_self"')
    && h.includes("/p/http/127.0.0.1:9100/img/a.png 1x, /p/http/127.0.0.1:9100/img/b.png 2x")
    && h.includes("url(/p/http/127.0.0.1:9100/bg.png)")
    && !/window\.top !== window\.self/.test(h) && h.includes("data-noe-shim") && h.includes("__noeTop");
});
await t("portal /p/ : cookie reescrito (sem Domain, SameSite=None) + noe_o", async () => {
  const r = await fetch(`${W}/p/http/127.0.0.1:9100/frame.html`); await r.text();
  const sc = r.headers.getSetCookie();
  console.log("       ", sc.join(" || ").slice(0, 200));
  return sc.some((c) => c.startsWith("sid=abc") && !/Domain=/i.test(c) && /SameSite=None/.test(c) && /Partitioned/.test(c)) && sc.some((c) => c.startsWith("noe_o="));
});
await t("redirect 302 reescrito para /p/", async () => { const r = await fetch(`${W}/p/http/127.0.0.1:9100/redir`, { redirect: "manual" }); return r.status === 302 && r.headers.get("location") === "/p/http/127.0.0.1:9100/frame.html"; });
await t("JS: frame-buster neutralizado", async () => { const js = await (await fetch(`${W}/p/http/127.0.0.1:9100/app.js`)).text(); console.log("       ", js); return !/self!==top/.test(js) && js.includes("__noeTop"); });
await t("CSS: url()/@import reescritos, data: intacto", async () => { const css = await (await fetch(`${W}/p/http/127.0.0.1:9100/style.css`)).text(); return css.includes("@import '/p/http/127.0.0.1:9100/base.css'") && css.includes("url(/p/http/127.0.0.1:9100/img/x.png)") && css.includes("data:image/png;base64,AAAA"); });
await t("sub-recurso root-relative via Referer (/style.css)", async () => { const r = await fetch(`${W}/style.css`, { headers: { Referer: `${W}/p/http/127.0.0.1:9100/frame.html` } }); return r.status === 200 && (await r.text()).includes("/p/http/127.0.0.1:9100/img/x.png"); });
await t("POST encaminhado em modo portal com Referer real", async () => { const r = await fetch(`${W}/p/http/127.0.0.1:9100/echo-post`, { method: "POST", body: "a=1", headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: `${W}/p/http/127.0.0.1:9100/frame.html` } }); const x = await r.text(); console.log("       ", x); return x === "got:a=1|ref:http://127.0.0.1:9100/frame.html"; });
await t("anti-bot detectado -> página blocked + X-Noe-Blocked", async () => { const r = await fetch(`${W}/p/http/127.0.0.1:9100/blocked`); const h = await r.text(); return !!r.headers.get("x-noe-blocked") && h.includes("noe-portal-blocked"); });
await t("probe: frameableDirect=false (XFO/CSP) e antibot", async () => {
  const a = await (await fetch(`${W}/?probe=${encodeURIComponent(M + "/frame.html")}`)).json();
  const b = await (await fetch(`${W}/?probe=${encodeURIComponent(M + "/blocked")}`)).json();
  console.log("       ", JSON.stringify({ a: a.frameableDirect, aProxy: a.frameableViaProxy, b: b.antibot }));
  return a.frameableDirect === false && a.frameableViaProxy === true && b.antibot === true;
});
await t("Sec-Fetch-Dest: iframe em /?url= redireciona para /p/", async () => { const r = await api(M + "/frame.html", "", { headers: { "Sec-Fetch-Dest": "iframe" }, redirect: "manual" }); return r.status === 302 && r.headers.get("location") === "/p/http/127.0.0.1:9100/frame.html"; });
await t("fixture manifest MISS -> HIT", async () => { const a = await fetch(W + "/__noe/fixture/manifest.json"); const ja = await a.json(); const b = await fetch(W + "/__noe/fixture/manifest.json"); const jb = await b.json(); return a.headers.get("x-noe-cache") === "MISS" && b.headers.get("x-noe-cache") === "HIT" && ja.nonce === jb.nonce; });
await t("fixture m3u8 BYPASS", async () => { const r = await fetch(W + "/__noe/fixture/sample.m3u8"); const x = await r.text(); return r.headers.get("x-noe-cache") === "BYPASS" && x.includes("keys%2Fk1.bin") && x.includes(encodeURIComponent("https://cdn.example.org/a/seg2.ts")); });
await t("SSRF: próprio host bloqueado (403)", async () => { const r = await api(W + "/__noe/fixture/sample.srt"); return r.status === 403; });
await t("fixture ssrf-self bloqueia", async () => (await (await fetch(W + "/__noe/fixture/ssrf-self")).json()).blocked === true);
