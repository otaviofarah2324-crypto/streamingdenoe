/**
 * Streaming de Noé — Cloudflare Worker v7
 * ES Modules (export default { fetch }) — compatível com Quick Edit e `npx wrangler deploy`.
 *
 * Rotas
 *   GET  /?url=<alvo>[&format=vtt][&h=<base64url JSON>]  Proxy "API/mídia" (anti-CORS, HLS, SRT->VTT, Range)
 *   GET  /?probe=<alvo>                                  Diagnóstico JSON (frameável? anti-bot?)
 *   ANY  /p/<scheme>/<host>/<caminho>                    Proxy reverso de portais (HTML/CSS/JS reescritos)
 *   ANY  /<qualquer-outro-caminho>                       Sub-recurso de portal (origem inferida por Referer/cookie)
 *   GET  /__noe/fixture/*                                Fixtures determinísticos p/ validate-streamingdenoe.mjs
 *
 * Cabeçalho X-Noe-Cache: HIT | MISS | BYPASS em toda resposta proxied.
 */

const VERSION = "7.0.0";
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

const TTL = { STREMIO: 3600, EPG: 1800, SUBS: 3600, VTT: 21600 };
const MEM_MAX_ENTRIES = 200;
const MEM_MAX_BYTES = 2 * 1024 * 1024;
const REWRITE_MAX_BYTES = 3 * 1024 * 1024;

const STRIP_RESPONSE_HEADERS = [
  "x-frame-options", "frame-options", "content-security-policy", "content-security-policy-report-only",
  "x-content-security-policy", "x-webkit-csp", "cross-origin-embedder-policy", "cross-origin-opener-policy",
  "cross-origin-resource-policy", "permissions-policy", "clear-site-data", "report-to", "nel",
  "origin-agent-cluster", "x-content-type-options", "link", "alt-svc", "strict-transport-security",
  "public-key-pins", "content-encoding", "content-length", "transfer-encoding", "set-cookie"
];

const MEDIA_EXT = /\.(ts|m4s|m4v|m4a|mp4|mkv|webm|aac|mp3|ogg|opus|cmfv|cmfa|flac|avi|mov)$/i;
const HLS_EXT = /\.m3u8?$/i;

const memCache = new Map();

/* ------------------------------------------------------------------ entrada */

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env || {}, ctx);
    } catch (err) {
      return jsonResponse({ error: "worker_exception", message: String((err && err.message) || err) }, 500);
    }
  }
};

async function route(request, env, ctx) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...corsHeaders(), "Access-Control-Max-Age": "86400" } });
  }

  if (url.pathname.startsWith("/__noe/fixture/")) return handleFixture(url, request, ctx);
  if (url.pathname === "/favicon.ico") return new Response(null, { status: 204, headers: corsHeaders() });

  if (url.pathname === "/" || url.pathname === "") {
    if (url.searchParams.has("probe")) return handleProbe(url, request, env);
    if (url.searchParams.has("url")) return handleApiProxy(url, request, env, ctx);
    return jsonResponse({
      status: "online",
      service: "Streaming de Noé — Anti-CORS, SRT→VTT, EPG XMLTV, HLS & Portal Proxy",
      version: VERSION,
      usage: { media: "/?url=https://exemplo.com/arquivo", portal: "/p/https/exemplo.com/", probe: "/?probe=https://exemplo.com" }
    }, 200);
  }

  if (url.pathname.startsWith("/p/")) return handlePortal(url, request, env, ctx, null);
  return handlePortal(url, request, env, ctx, inferOriginFromRequest(request));
}

/* ------------------------------------------------------------------ utilitários */

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Expose-Headers": "*, X-Noe-Cache, X-Noe-Cache-Layer, X-Noe-Final-Url, X-Noe-Blocked, Content-Range, Accept-Ranges, Content-Length"
  };
}

function jsonResponse(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders(), ...extra }
  });
}

function b64urlDecode(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob((str + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function parseExtraHeaders(param) {
  if (!param) return {};
  try {
    const obj = JSON.parse(b64urlDecode(param));
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) {
      const key = k.toLowerCase();
      if (key === "referer" || key === "origin" || key === "user-agent") out[k] = String(v).slice(0, 512);
    }
    return out;
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ anti-SSRF */

function ipv4Octets(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return m ? m.slice(1).map(Number) : null;
}

function isPrivateIpv4(o) {
  const [a, b] = o;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Retorna string com o motivo do bloqueio ou null se o alvo é permitido. */
function ssrfReason(target, selfUrl, env) {
  if (target.protocol !== "http:" && target.protocol !== "https:") return "protocolo não permitido";
  if (target.username || target.password) return "credenciais na URL não permitidas";
  const host = target.hostname.toLowerCase();
  const selfMsg = "alvo é o próprio Worker";
  if (target.host.toLowerCase() === selfUrl.host.toLowerCase()) return selfMsg;
  if (env && env.NOE_ALLOW_PRIVATE === "1") return null; // somente testes locais (nunca definir em produção)
  if (host === selfUrl.hostname.toLowerCase()) return selfMsg;
  if (host.includes(":") || host.startsWith("[")) return "IPv6 literal bloqueado";
  const o = ipv4Octets(host);
  if (o) return isPrivateIpv4(o) ? "IP privado/reservado bloqueado" : null;
  if (!host.includes(".")) return "hostname sem domínio (rede interna) bloqueado";
  if (/(^|\.)(localhost|local|internal|lan|intranet|home\.arpa|corp)$/i.test(host)) return "hostname interno bloqueado";
  return null;
}

/* ------------------------------------------------------------------ cache */

function cachePolicy(target, hasVttFlag) {
  const p = target.pathname.toLowerCase();
  if (HLS_EXT.test(p)) return { kind: "hls", ttl: 0 };
  if (MEDIA_EXT.test(p)) return { kind: "media", ttl: 0 };
  if (hasVttFlag) return { kind: "vtt", ttl: TTL.VTT };
  if (/\.xml$/.test(p) || /(^|\/)epg[^/]*\.xml/.test(p)) return { kind: "epg", ttl: TTL.EPG };
  if (/(^|\/)manifest\.json$/.test(p) || /\/(meta|catalog)\//.test(p)) return { kind: "stremio", ttl: TTL.STREMIO };
  if (/\/subtitles\//.test(p)) return { kind: "subs", ttl: TTL.SUBS };
  return { kind: "other", ttl: 0 };
}

function memGet(key) {
  const hit = memCache.get(key);
  if (!hit) return null;
  if (hit.exp < Date.now()) { memCache.delete(key); return null; }
  return hit;
}

function memSet(key, entry) {
  if (memCache.size >= MEM_MAX_ENTRIES) memCache.delete(memCache.keys().next().value);
  memCache.set(key, entry);
}

function cacheRequestFor(keyString) {
  return new Request("https://noe-cache.internal/" + encodeURIComponent(keyString), { method: "GET" });
}

async function cacheLookup(keyString) {
  const mem = memGet(keyString);
  if (mem) {
    const h = new Headers(mem.headers);
    h.set("X-Noe-Cache", "HIT");
    h.set("X-Noe-Cache-Layer", "memory");
    return new Response(mem.body.slice(0), { status: mem.status, headers: h });
  }
  try {
    const edge = await caches.default.match(cacheRequestFor(keyString));
    if (edge) {
      const h = new Headers(edge.headers);
      h.set("X-Noe-Cache", "HIT");
      h.set("X-Noe-Cache-Layer", "edge");
      return new Response(edge.body, { status: edge.status, headers: h });
    }
  } catch { /* Cache API indisponível (ex.: alguns ambientes workers.dev/dev) */ }
  return null;
}

function cacheStore(ctx, keyString, response, ttl) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", `public, max-age=${ttl}`);
  headers.delete("X-Noe-Cache");
  headers.delete("X-Noe-Cache-Layer");
  const declared = Number(response.headers.get("Content-Length") || 0);

  const edgeCopy = new Response(response.clone().body, { status: response.status, headers });
  try { ctx.waitUntil(caches.default.put(cacheRequestFor(keyString), edgeCopy)); } catch { /* ignora */ }

  if (!declared || declared <= MEM_MAX_BYTES) {
    ctx.waitUntil(
      response.clone().arrayBuffer().then((buf) => {
        if (buf.byteLength <= MEM_MAX_BYTES) {
          memSet(keyString, { exp: Date.now() + ttl * 1000, status: response.status, headers: [...headers.entries()], body: buf });
        }
      }).catch(() => {})
    );
  }
}

function withNoeHeaders(response, cacheState, extra = {}) {
  const h = new Headers(response.headers);
  h.set("X-Noe-Cache", cacheState);
  if (!h.has("X-Noe-Cache-Layer")) h.set("X-Noe-Cache-Layer", cacheState === "HIT" ? "unknown" : "none");
  for (const [k, v] of Object.entries(corsHeaders())) h.set(k, v);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
}

/* ------------------------------------------------------------------ fetch upstream (com revalidação SSRF por salto) */

async function fetchUpstream(startUrl, init, selfUrl, env, { follow = true, maxHops = 6 } = {}) {
  let current = new URL(startUrl.toString());
  for (let hop = 0; hop <= maxHops; hop++) {
    const reason = ssrfReason(current, selfUrl, env);
    if (reason) return { blocked: reason, url: current };
    const resp = await fetch(current.toString(), { ...init, redirect: "manual" });
    if (follow && resp.status >= 300 && resp.status < 400 && resp.headers.get("Location")) {
      current = new URL(resp.headers.get("Location"), current);
      if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && init.method === "POST")) {
        init = { ...init, method: "GET", body: undefined };
      }
      continue;
    }
    return { resp, url: current };
  }
  return { error: "excesso de redirecionamentos", url: current };
}

function upstreamHeadersFor(request, target, extra, { portal = false } = {}) {
  const h = new Headers();
  h.set("User-Agent", extra["User-Agent"] || extra["user-agent"] || DEFAULT_UA);
  h.set("Accept", request.headers.get("Accept") || "*/*");
  h.set("Accept-Language", "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7");
  h.set("Referer", extra.Referer || extra.referer || target.origin + "/");
  h.set("Origin", extra.Origin || extra.origin || target.origin);
  for (const name of ["Range", "If-Range", "If-None-Match", "If-Modified-Since"]) {
    if (request.headers.has(name)) h.set(name, request.headers.get(name));
  }
  if (portal) {
    const cookie = (request.headers.get("Cookie") || "").split(/;\s*/).filter((c) => c && !c.startsWith("noe_o=")).join("; ");
    if (cookie) h.set("Cookie", cookie);
    const ct = request.headers.get("Content-Type");
    if (ct) h.set("Content-Type", ct);
  }
  return h;
}

/* ------------------------------------------------------------------ detecção de anti-bot / WAF */

const CHALLENGE_MARKERS =
  /(cf-browser-verification|just a moment|challenge-platform|cf-turnstile|_cf_chl_opt|attention required|enable javascript and cookies|ddos-guard|sucuri website firewall|px-captcha|access denied)/i;

async function detectChallenge(resp) {
  const mitigated = (resp.headers.get("cf-mitigated") || "").toLowerCase();
  if (mitigated.includes("challenge")) return "cf-mitigated: challenge";
  if ([401, 403, 429, 503].includes(resp.status)) {
    const ct = (resp.headers.get("Content-Type") || "").toLowerCase();
    if (ct.includes("text/html") || ct === "") {
      try {
        const sample = (await resp.clone().text()).slice(0, 20000);
        const m = sample.match(CHALLENGE_MARKERS);
        if (m) return "marcador de WAF/anti-bot: " + m[1].toLowerCase();
      } catch { /* ignora */ }
    }
  }
  return null;
}

function blockedPage(reason, targetHref, detail) {
  const safe = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const payload = JSON.stringify({ type: "noe-portal-blocked", reason, target: targetHref, detail: detail || "" }).replace(/</g, "\\u003c");
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Portal indisponível no quadro</title>
<style>html,body{margin:0;height:100%;background:#070A12;color:#F8FAFC;font:16px/1.5 Inter,system-ui,sans-serif}
main{display:flex;min-height:100%;align-items:center;justify-content:center;padding:24px;text-align:center}
div{max-width:560px}h1{font-size:1.4rem;margin:0 0 .5rem}p{color:#CBD5E1;margin:.4rem 0}code{color:#38BDF8;word-break:break-all}
button{margin-top:1rem;min-height:48px;padding:0 24px;border-radius:12px;border:0;background:#38BDF8;color:#03111E;font-weight:700;font-size:1rem;cursor:pointer}
button:focus{outline:3px solid #38BDF8;outline-offset:3px}</style></head>
<body><main><div><h1>O portal recusou o quadro embutido</h1>
<p>Motivo: ${safe(reason)}</p><p><code>${safe(targetHref)}</code></p>
<button id="b" autofocus>Abrir em janela limpa</button></div></main>
<script>var m=${payload};try{parent.postMessage(m,"*")}catch(e){}
document.getElementById("b").addEventListener("click",function(){try{parent.postMessage({type:"noe-open-clean",target:m.target},"*")}catch(e){}});</script>
</body></html>`;
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Noe-Blocked": reason, "X-Noe-Cache": "BYPASS", ...corsHeaders() }
  });
}

/* ------------------------------------------------------------------ SRT -> WebVTT */

function decodeSubtitleBytes(buf) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try { return new TextDecoder("windows-1252").decode(buf); } catch { return new TextDecoder().decode(buf); }
  }
}

function convertSrtToVtt(input) {
  let text = String(input).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (/^WEBVTT/.test(text)) return text + "\n";
  const blocks = text.split(/\n{2,}/);
  const out = ["WEBVTT", ""];
  const tsRe = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})(.*)/;
  const fix = (h, m, s, ms) => `${h.padStart(2, "0")}:${m}:${s}.${ms.padEnd(3, "0")}`;
  for (const block of blocks) {
    const lines = block.split("\n");
    let i = 0;
    if (/^\d+$/.test(lines[0].trim()) && lines[1] && lines[1].includes("-->")) i = 1;
    const m = (lines[i] || "").match(tsRe);
    if (!m) continue;
    const timing = `${fix(m[1], m[2], m[3], m[4])} --> ${fix(m[5], m[6], m[7], m[8])}${m[9] || ""}`.trimEnd();
    const body = lines.slice(i + 1).join("\n")
      .replace(/\{\\[^}]*\}/g, "")
      .replace(/<\/?font[^>]*>/gi, "")
      .trim();
    if (!body) continue;
    out.push(timing, body, "");
  }
  return out.join("\n");
}

/* ------------------------------------------------------------------ HLS */

function proxyApiUrl(workerOrigin, absUrl, hParam) {
  return `${workerOrigin}/?url=${encodeURIComponent(absUrl)}${hParam ? "&h=" + hParam : ""}`;
}

function rewriteM3u8(content, baseUrl, workerOrigin, hParam) {
  return content.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith("#")) {
      return line.replace(/URI="([^"]*)"/gi, (m, uri) => {
        if (!uri || /^data:/i.test(uri)) return m;
        try { return `URI="${proxyApiUrl(workerOrigin, new URL(uri, baseUrl).toString(), hParam)}"`; } catch { return m; }
      });
    }
    try { return proxyApiUrl(workerOrigin, new URL(t, baseUrl).toString(), hParam); } catch { return line; }
  }).join("\n");
}

/* ------------------------------------------------------------------ reescrita de HTML/CSS/JS para portais */

function proxyPath(u) {
  return `/p/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
}

const SKIP_URL = /^(?:#|data:|blob:|javascript:|about:|mailto:|tel:|sms:|intent:|magnet:|\{\{|<%)/i;

function rewriteUrl(value, baseUrl) {
  if (!value) return value;
  const v = value.trim();
  if (!v || SKIP_URL.test(v)) return value;
  try {
    const abs = new URL(v, baseUrl);
    if (abs.protocol !== "http:" && abs.protocol !== "https:") return value;
    return proxyPath(abs);
  } catch {
    return value;
  }
}

function rewriteSrcset(value, baseUrl) {
  return value.split(/,\s+/).map((part) => {
    const bits = part.trim().split(/\s+/);
    if (!bits[0]) return part;
    bits[0] = rewriteUrl(bits[0], baseUrl);
    return bits.join(" ");
  }).join(", ");
}

function rewriteCss(css, baseUrl) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => `url(${q}${rewriteUrl(u, baseUrl)}${q})`)
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => `@import ${q}${rewriteUrl(u, baseUrl)}${q}`);
}

/** Neutraliza padrões clássicos de frame-busting em JS/HTML (complementa o sandbox do iframe). */
function neutralizeFrameBusters(src) {
  return src
    .replace(/(?:window\.|self\.|globalThis\.)?top\s*(?:!==?|===?)\s*(?:window\.|self\.|globalThis\.)?self\b/g, (m) => (/!/.test(m) ? "false" : "true"))
    .replace(/(?:window\.|self\.|globalThis\.)?self\s*(?:!==?|===?)\s*(?:window\.|self\.|globalThis\.)?top\b/g, (m) => (/!/.test(m) ? "false" : "true"))
    .replace(/(?:window\.)?parent\s*!==?\s*(?:window\.)?(?:self|window)\b/g, "false")
    .replace(/(?:window\.)?top\.location(?:\.href)?\s*!==?\s*(?:window\.|self\.|document\.)?(?:self\.)?location(?:\.href)?/g, "false")
    .replace(/\b(?:window\.)?(?:top|parent)\.location\b/g, "(window.__noeTop||window).location");
}

function buildShim(target) {
  const scheme = target.protocol.slice(0, -1);
  return `<script data-noe-shim>(function(){
var SCH=${JSON.stringify(scheme)},HST=${JSON.stringify(target.host)},REAL=${JSON.stringify(target.href)};
var SKIP=/^(?:#|data:|blob:|javascript:|about:|mailto:|tel:)/i;
function rw(u){try{if(u==null)return u;var s=String(u);if(!s||SKIP.test(s))return u;var a=new URL(s,location.href);
if(a.origin===location.origin){if(a.pathname.indexOf("/p/")===0||a.pathname.indexOf("/__noe/")===0||a.pathname==="/")return u;return "/p/"+SCH+"/"+HST+a.pathname+a.search+a.hash;}
if(a.protocol==="http:"||a.protocol==="https:")return "/p/"+a.protocol.slice(0,-1)+"/"+a.host+a.pathname+a.search+a.hash;}catch(e){}return u;}
var fakeLoc=new Proxy({},{get:function(_,k){var v=window.location[k];return typeof v==="function"?function(){}:v;},set:function(){return true;}});
try{window.__noeTop=new Proxy(window,{get:function(t,k){if(k==="location")return fakeLoc;var v=t[k];return typeof v==="function"?v.bind(t):v;},set:function(t,k,v){if(k==="location")return true;t[k]=v;return true;}});}catch(e){}
try{var of=window.fetch;window.fetch=function(i,o){try{if(typeof i==="string"||i instanceof URL)i=rw(i);else if(i&&i.url){i=new Request(rw(i.url),i);}}catch(e){}return of.call(this,i,o);};}catch(e){}
try{var ox=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=rw(u);return ox.apply(this,arguments);};}catch(e){}
try{var os=Element.prototype.setAttribute;Element.prototype.setAttribute=function(n,v){var l=String(n).toLowerCase();if(l==="src"||l==="href"||l==="action"||l==="poster"||l==="data")v=rw(v);else if((l==="target")&&(v==="_top"||v==="_parent"||v==="_blank"))v="_self";return os.call(this,n,v);};}catch(e){}
function patch(proto,prop){try{var d=Object.getOwnPropertyDescriptor(proto,prop);if(!d||!d.set)return;Object.defineProperty(proto,prop,{configurable:true,enumerable:d.enumerable,get:d.get,set:function(v){d.set.call(this,rw(v));}});}catch(e){}}
patch(HTMLScriptElement.prototype,"src");patch(HTMLImageElement.prototype,"src");patch(HTMLIFrameElement.prototype,"src");
patch(HTMLLinkElement.prototype,"href");patch(HTMLMediaElement.prototype,"src");patch(HTMLSourceElement.prototype,"src");
patch(HTMLAnchorElement.prototype,"href");patch(HTMLFormElement.prototype,"action");
try{["pushState","replaceState"].forEach(function(n){var o=history[n];history[n]=function(s,t,u){return o.call(this,s,t,u==null?u:rw(u));};});}catch(e){}
try{if(window.EventSource){var oe=window.EventSource;window.EventSource=function(u,c){return new oe(rw(u),c);};}}catch(e){}
try{var ob=navigator.sendBeacon;if(ob)navigator.sendBeacon=function(u,d){return ob.call(navigator,rw(u),d);};}catch(e){}
window.open=function(){return null;};
function ready(){try{parent.postMessage({type:"noe-portal-ready",url:REAL},"*");}catch(e){}}
document.addEventListener("DOMContentLoaded",ready);window.addEventListener("load",ready);
})();</script>`;
}

function rewriteHtml(response, target) {
  const base = target.toString();
  const shim = buildShim(target);
  let injected = false;
  const inject = (el) => { if (!injected) { injected = true; el.prepend(shim, { html: true }); } };

  const attrRewriter = (attr, mode = "url") => ({
    element(el) {
      const v = el.getAttribute(attr);
      if (v == null) return;
      el.setAttribute(attr, mode === "srcset" ? rewriteSrcset(v, base) : rewriteUrl(v, base));
    }
  });

  let scriptBuf = "", scriptSkip = false, styleBuf = "";
  const rewriter = new HTMLRewriter()
    .on("html", { element: inject })
    .on("head", { element: inject })
    .on("body", { element: inject })
    .on("base", { element(el) { el.remove(); } })
    .on("meta[http-equiv]", {
      element(el) {
        const eq = (el.getAttribute("http-equiv") || "").toLowerCase();
        if (["content-security-policy", "content-security-policy-report-only", "x-frame-options", "frame-options", "x-content-security-policy"].includes(eq)) {
          el.remove();
        } else if (eq === "refresh") {
          const c = el.getAttribute("content") || "";
          el.setAttribute("content", c.replace(/(url\s*=\s*)(['"]?)([^'";]+)\2/i, (m, p, q, u) => p + q + rewriteUrl(u, base) + q));
        }
      }
    })
    .on("a[href], area[href], link[href]", attrRewriter("href"))
    .on("form[action], button[formaction], input[formaction]", {
      element(el) {
        const a = el.getAttribute("action") != null ? "action" : "formaction";
        el.setAttribute(a, rewriteUrl(el.getAttribute(a), base));
      }
    })
    .on("script[src], img[src], source[src], track[src], video[src], audio[src], iframe[src], frame[src], embed[src], input[src]", attrRewriter("src"))
    .on("video[poster]", attrRewriter("poster"))
    .on("object[data]", attrRewriter("data"))
    .on("img[srcset], source[srcset]", attrRewriter("srcset", "srcset"))
    .on("img[data-src], source[data-src], iframe[data-src], video[data-src]", attrRewriter("data-src"))
    .on("script[integrity], link[integrity]", { element(el) { el.removeAttribute("integrity"); } })
    .on("script[nonce], style[nonce], link[nonce]", { element(el) { el.removeAttribute("nonce"); } })
    .on("a[target], form[target], area[target]", {
      element(el) {
        const t = (el.getAttribute("target") || "").toLowerCase();
        if (t === "_top" || t === "_parent" || t === "_blank") el.setAttribute("target", "_self");
      }
    })
    .on("[style]", {
      element(el) {
        const s = el.getAttribute("style");
        if (s && /url\(/i.test(s)) el.setAttribute("style", rewriteCss(s, base));
      }
    })
    .on("style", {
      element() { styleBuf = ""; },
      text(chunk) {
        styleBuf += chunk.text;
        if (chunk.lastInTextNode) { chunk.replace(rewriteCss(styleBuf, base), { html: true }); styleBuf = ""; } else { chunk.remove(); }
      }
    })
    .on("script:not([src])", {
      element(el) {
        const t = (el.getAttribute("type") || "").toLowerCase();
        scriptSkip = !!t && !/(javascript|ecmascript|module|^text\/jsx)/.test(t);
        scriptBuf = "";
      },
      text(chunk) {
        if (scriptSkip) return;
        scriptBuf += chunk.text;
        if (chunk.lastInTextNode) { chunk.replace(neutralizeFrameBusters(scriptBuf), { html: true }); scriptBuf = ""; } else { chunk.remove(); }
      }
    });

  return rewriter.transform(response);
}

/* ------------------------------------------------------------------ cookies / headers de resposta de portais */

function rewriteSetCookies(upstream, outHeaders) {
  const list = typeof upstream.headers.getSetCookie === "function" ? upstream.headers.getSetCookie() : [];
  for (const raw of list) {
    const cleaned = raw
      .replace(/;\s*Domain=[^;]*/gi, "")
      .replace(/;\s*Path=[^;]*/gi, "")
      .replace(/;\s*SameSite=[^;]*/gi, "")
      .replace(/;\s*Secure/gi, "")
      .replace(/;\s*Partitioned/gi, "");
    outHeaders.append("Set-Cookie", `${cleaned}; Path=/; Secure; SameSite=None; Partitioned`);
  }
}

function sanitizedHeaders(upstream) {
  const h = new Headers(upstream.headers);
  STRIP_RESPONSE_HEADERS.forEach((n) => h.delete(n));
  return h;
}

/* ------------------------------------------------------------------ modo API/mídia: /?url= */

async function handleApiProxy(url, request, env, ctx) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET, HEAD, OPTIONS" });
  }

  let target;
  try { target = new URL(url.searchParams.get("url")); } catch { return jsonResponse({ error: "url_invalida" }, 400); }

  const reason = ssrfReason(target, url, env);
  if (reason) return jsonResponse({ error: "alvo_bloqueado", reason }, 403, { "X-Noe-Cache": "BYPASS" });

  const dest = (request.headers.get("Sec-Fetch-Dest") || "").toLowerCase();
  if (["document", "iframe", "frame", "embed", "object"].includes(dest)) {
    return new Response(null, { status: 302, headers: { Location: proxyPath(target), "Cache-Control": "no-store", "X-Noe-Cache": "BYPASS", ...corsHeaders() } });
  }

  const wantsVtt = url.searchParams.get("format") === "vtt";
  const hParam = url.searchParams.get("h") || "";
  const extra = parseExtraHeaders(hParam);
  const policy = cachePolicy(target, wantsVtt);
  const noCache = url.searchParams.get("nocache") === "1";
  const cacheable = policy.ttl > 0 && !noCache && request.method === "GET" && !request.headers.has("Range");
  const keyString = `${policy.kind}|${wantsVtt ? "vtt" : "raw"}|${target.toString()}|${hParam}`;

  if (cacheable) {
    const hit = await cacheLookup(keyString);
    if (hit) return withNoeHeaders(hit, "HIT");
  }

  let result;
  try {
    result = await fetchUpstream(target, {
      method: request.method,
      headers: upstreamHeadersFor(request, target, extra),
      signal: policy.kind === "media" ? undefined : AbortSignal.timeout(20000)
    }, url, env);
  } catch (err) {
    return jsonResponse({ error: "upstream_error", message: String(err.message || err) }, 502, { "X-Noe-Cache": "BYPASS" });
  }
  if (result.blocked) return jsonResponse({ error: "alvo_bloqueado", reason: result.blocked }, 403, { "X-Noe-Cache": "BYPASS" });
  if (result.error) return jsonResponse({ error: "upstream_error", message: result.error }, 508, { "X-Noe-Cache": "BYPASS" });

  const upstream = result.resp;
  const finalUrl = result.url;
  const contentType = (upstream.headers.get("Content-Type") || "").toLowerCase();
  const headers = sanitizedHeaders(upstream);
  const finalExtra = { "X-Noe-Final-Url": finalUrl.toString(), "X-Noe-Mode": "api" };

  const looksHls = contentType.includes("mpegurl") || HLS_EXT.test(finalUrl.pathname);
  if (looksHls && upstream.ok) {
    const text = await upstream.text();
    const body = rewriteM3u8(text, finalUrl.toString(), url.origin, hParam);
    headers.set("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    return withNoeHeaders(new Response(body, { status: upstream.status, headers }), "BYPASS", finalExtra);
  }

  if (wantsVtt && upstream.ok) {
    const vtt = convertSrtToVtt(decodeSubtitleBytes(await upstream.arrayBuffer()));
    headers.set("Content-Type", "text/vtt; charset=utf-8");
    const resp = new Response(vtt, { status: 200, headers });
    if (cacheable) { cacheStore(ctx, keyString, resp, policy.ttl); return withNoeHeaders(resp, "MISS", finalExtra); }
    return withNoeHeaders(resp, "BYPASS", finalExtra);
  }

  if (contentType.includes("text/html")) {
    const challenge = await detectChallenge(upstream);
    if (challenge) return blockedPage("anti-bot (" + challenge + ")", finalUrl.toString());
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    return withNoeHeaders(rewriteHtml(new Response(upstream.body, { status: upstream.status, headers }), finalUrl), "BYPASS", finalExtra);
  }

  if (contentType.includes("text/css") && upstream.ok) {
    const css = rewriteCss(await upstream.text(), finalUrl.toString());
    headers.set("Content-Type", "text/css; charset=utf-8");
    return withNoeHeaders(new Response(css, { status: upstream.status, headers }), "BYPASS", finalExtra);
  }

  // Corpo direto: preserva Range / Content-Range / Content-Length / Accept-Ranges (sem recodificar).
  const encoded = upstream.headers.has("content-encoding");
  for (const n of ["content-range", "accept-ranges"]) {
    if (upstream.headers.has(n)) headers.set(n, upstream.headers.get(n));
  }
  if (!encoded && upstream.headers.has("content-length")) headers.set("Content-Length", upstream.headers.get("content-length"));
  if (policy.kind === "media" && !headers.has("accept-ranges")) headers.set("Accept-Ranges", "bytes");

  const direct = new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
  if (cacheable && upstream.status === 200) {
    cacheStore(ctx, keyString, direct, policy.ttl);
    return withNoeHeaders(direct, "MISS", finalExtra);
  }
  return withNoeHeaders(direct, "BYPASS", finalExtra);
}

/* ------------------------------------------------------------------ modo portal: /p/<scheme>/<host>/... */

function inferOriginFromRequest(request) {
  const ref = request.headers.get("Referer");
  if (ref) {
    try {
      const r = new URL(ref);
      const m = r.pathname.match(/^\/p\/(https?)\/([^/]+)/);
      if (m) return { scheme: m[1], host: m[2] };
    } catch { /* ignora */ }
  }
  const cookie = request.headers.get("Cookie") || "";
  const c = cookie.match(/(?:^|;\s*)noe_o=(https?)\/([^;\s]+)/);
  if (c) return { scheme: c[1], host: decodeURIComponent(c[2]) };
  return null;
}

async function handlePortal(url, request, env, ctx, inferred) {
  if (!["GET", "HEAD", "POST"].includes(request.method)) return jsonResponse({ error: "method_not_allowed" }, 405);

  let target;
  if (inferred) {
    target = new URL(`${inferred.scheme}://${inferred.host}${url.pathname}${url.search}`);
  } else {
    const m = url.pathname.match(/^\/p\/(https?)\/([^/]+)(\/.*)?$/);
    if (!m) return jsonResponse({ error: "formato_invalido", esperado: "/p/<https|http>/<host>/<caminho>" }, 400);
    try { target = new URL(`${m[1]}://${m[2]}${m[3] || "/"}${url.search}`); } catch { return jsonResponse({ error: "alvo_invalido" }, 400); }
  }

  const reason = ssrfReason(target, url, env);
  if (reason) return jsonResponse({ error: "alvo_bloqueado", reason }, 403, { "X-Noe-Cache": "BYPASS" });

  const extra = {};
  const ref = request.headers.get("Referer");
  if (ref) {
    try {
      const r = new URL(ref);
      const m = r.pathname.match(/^\/p\/(https?)\/([^/]+)(\/.*)?$/);
      if (m) extra.Referer = `${m[1]}://${m[2]}${m[3] || "/"}${r.search}`;
    } catch { /* ignora */ }
  }

  const init = {
    method: request.method,
    headers: upstreamHeadersFor(request, target, extra, { portal: true }),
    body: request.method === "POST" ? request.body : undefined,
    signal: AbortSignal.timeout(25000)
  };

  let result;
  try {
    result = await fetchUpstream(target, init, url, env, { follow: false });
  } catch (err) {
    return blockedPage("falha ao contatar a origem", target.toString(), String(err.message || err));
  }
  if (result.blocked) return jsonResponse({ error: "alvo_bloqueado", reason: result.blocked }, 403, { "X-Noe-Cache": "BYPASS" });

  const upstream = result.resp;
  const headers = sanitizedHeaders(upstream);
  rewriteSetCookies(upstream, headers);
  for (const [k, v] of Object.entries(corsHeaders())) headers.set(k, v);
  headers.set("X-Noe-Cache", "BYPASS");
  headers.set("X-Noe-Mode", "portal");
  headers.set("X-Noe-Final-Url", target.toString());
  headers.set("Referrer-Policy", "unsafe-url");

  if (upstream.status >= 300 && upstream.status < 400 && upstream.headers.get("Location")) {
    let loc;
    try { loc = new URL(upstream.headers.get("Location"), target); } catch { loc = null; }
    if (loc) {
      headers.set("Location", proxyPath(loc));
      headers.set("Cache-Control", "no-store");
    }
    return new Response(null, { status: upstream.status, headers });
  }

  if (upstream.headers.has("Refresh")) {
    headers.set("Refresh", upstream.headers.get("Refresh").replace(/(url\s*=\s*)(\S+)/i, (m, p, u) => p + rewriteUrl(u, target.toString())));
  }

  const contentType = (upstream.headers.get("Content-Type") || "").toLowerCase();

  if (contentType.includes("text/html")) {
    const challenge = await detectChallenge(upstream);
    if (challenge) return blockedPage("anti-bot (" + challenge + ")", target.toString());
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    headers.append("Set-Cookie", `noe_o=${target.protocol.slice(0, -1)}/${encodeURIComponent(target.host)}; Path=/; Secure; SameSite=None; Partitioned`);
    return rewriteHtml(new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers }), target);
  }

  const declared = Number(upstream.headers.get("Content-Length") || 0);
  const small = !declared || declared <= REWRITE_MAX_BYTES;

  if (contentType.includes("text/css") && small) {
    headers.set("Content-Type", "text/css; charset=utf-8");
    return new Response(rewriteCss(await upstream.text(), target.toString()), { status: upstream.status, headers });
  }

  if (/(javascript|ecmascript)/.test(contentType) && small) {
    headers.set("Content-Type", contentType.includes("charset") ? upstream.headers.get("Content-Type") : "application/javascript; charset=utf-8");
    return new Response(neutralizeFrameBusters(await upstream.text()), { status: upstream.status, headers });
  }

  if (contentType.includes("mpegurl") || HLS_EXT.test(target.pathname)) {
    const text = await upstream.text();
    headers.set("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    return new Response(rewriteM3u8(text, target.toString(), url.origin, ""), { status: upstream.status, headers });
  }

  for (const n of ["content-range", "accept-ranges"]) {
    if (upstream.headers.has(n)) headers.set(n, upstream.headers.get(n));
  }
  if (!upstream.headers.has("content-encoding") && upstream.headers.has("content-length")) {
    headers.set("Content-Length", upstream.headers.get("content-length"));
  }
  return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
}

/* ------------------------------------------------------------------ probe */

async function handleProbe(url, request, env) {
  let target;
  try { target = new URL(url.searchParams.get("probe")); } catch { return jsonResponse({ error: "url_invalida" }, 400); }
  const reason = ssrfReason(target, url, env);
  if (reason) return jsonResponse({ error: "alvo_bloqueado", reason }, 403);

  const started = Date.now();
  try {
    const result = await fetchUpstream(target, {
      method: "GET",
      headers: upstreamHeadersFor(request, target, {}),
      signal: AbortSignal.timeout(12000)
    }, url, env);
    if (result.blocked) return jsonResponse({ error: "alvo_bloqueado", reason: result.blocked }, 403);
    if (result.error) return jsonResponse({ ok: false, error: result.error }, 200);

    const r = result.resp;
    const xfo = r.headers.get("x-frame-options") || "";
    const csp = r.headers.get("content-security-policy") || "";
    const fa = (csp.match(/frame-ancestors\s+([^;]+)/i) || [])[1] || "";
    const challenge = await detectChallenge(r);
    const xfoBlocks = /deny|sameorigin/i.test(xfo);
    const faBlocks = !!fa && !/\*/.test(fa);

    return jsonResponse({
      ok: r.ok,
      status: r.status,
      finalUrl: result.url.toString(),
      contentType: r.headers.get("content-type") || "",
      server: r.headers.get("server") || "",
      xFrameOptions: xfo,
      frameAncestors: fa,
      frameableDirect: !xfoBlocks && !faBlocks && !challenge,
      frameableViaProxy: !challenge && r.status < 500,
      antibot: !!challenge,
      antibotReason: challenge || "",
      elapsedMs: Date.now() - started
    }, 200);
  } catch (err) {
    return jsonResponse({ ok: false, error: String((err && err.message) || err) }, 200);
  }
}

/* ------------------------------------------------------------------ fixtures determinísticos para testes */

const FIXTURE_SRT = `1
00:00:01,000 --> 00:00:03,500
{\\an8}Olá, <i>Noé</i>!

2
00:01:23,450 --> 00:01:25,000
Ação & emoção: 1984

3
00:02:00,5 --> 00:02:02,25
<font color="#fff">Legenda sem zeros</font>
`;

const FIXTURE_M3U8 = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXT-X-KEY:METHOD=AES-128,URI="keys/k1.bin",IV=0x00000000000000000000000000000001
#EXTINF:6.0,
seg1.ts
#EXTINF:6.0,
https://cdn.example.org/a/seg2.ts
#EXT-X-ENDLIST
`;

async function handleFixture(url, request, ctx) {
  const name = url.pathname.replace("/__noe/fixture/", "");

  if (name === "sample.srt") {
    if (url.searchParams.get("format") === "vtt") {
      return withNoeHeaders(new Response(convertSrtToVtt(FIXTURE_SRT), { headers: { "Content-Type": "text/vtt; charset=utf-8" } }), "BYPASS");
    }
    return withNoeHeaders(new Response(FIXTURE_SRT, { headers: { "Content-Type": "application/x-subrip" } }), "BYPASS");
  }

  if (name === "sample.m3u8") {
    const body = rewriteM3u8(FIXTURE_M3U8, "https://fixture.example.org/live/index.m3u8", url.origin, "");
    return withNoeHeaders(new Response(body, { headers: { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8", "Cache-Control": "no-store" } }), "BYPASS");
  }

  if (name === "manifest.json") {
    const key = "fixture|manifest|" + url.search;
    const hit = await cacheLookup(key);
    if (hit) return withNoeHeaders(hit, "HIT");
    const resp = new Response(JSON.stringify({ id: "noe.fixture", version: VERSION, generatedAt: new Date().toISOString(), nonce: crypto.randomUUID() }), {
      headers: { "Content-Type": "application/json; charset=utf-8" }
    });
    cacheStore(ctx, key, resp, TTL.STREMIO);
    return withNoeHeaders(resp, "MISS");
  }

  if (name === "ssrf-self") {
    // Prova que o anti-SSRF bloqueia o próprio host (usa a mesma função usada nas rotas reais).
    const reason = ssrfReason(new URL(url.origin + "/"), url, {});
    return jsonResponse({ blocked: !!reason, reason });
  }

  return jsonResponse({ error: "fixture_desconhecido" }, 404);
}
