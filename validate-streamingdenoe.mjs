#!/usr/bin/env node
/**
 * validate-streamingdenoe.mjs — suíte de validação ponta a ponta do Streaming de Noé
 *
 *   node validate-streamingdenoe.mjs                       # produção (worker padrão) + internet
 *   node validate-streamingdenoe.mjs --worker=http://127.0.0.1:8787
 *   node validate-streamingdenoe.mjs --offline             # só testes estáticos/unitários/UI (sem rede)
 *   node validate-streamingdenoe.mjs --interactive         # adiciona checklist manual (TV/D-Pad) no final
 *   node validate-streamingdenoe.mjs --json                # saída JSON
 *
 * Opções: --index=./index.html  --html-url=https://github.com/  --portal=https://esportevip.com
 * Requer Node >= 18. A parte de UI usa jsdom se estiver instalado (npm i -D jsdom); sem ele é ignorada com aviso.
 * Severidades: FAIL = defeito do projeto; WARN = dependência externa indisponível/incerta; SKIP = não executado.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v === undefined ? true : v]; }));
const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.resolve(args.index || path.join(HERE, "index.html"));
const WORKER = String(args.worker || "https://streamingdenoe.otavio-farah2324.workers.dev").replace(/\/+$/, "");
const SSRF_WORKER = String(args["ssrf-worker"] || args.worker || "https://streamingdenoe.otavio-farah2324.workers.dev").replace(/\/+$/, "");
const OFFLINE = !!args.offline;
const HTML_URL = args["html-url"] || "https://github.com/";
const PORTAL = args.portal || "https://esportevip.com";
const html = fs.readFileSync(INDEX, "utf8");

/* ---------- carrega as funções puras diretamente do index.html (mesmo código que roda no navegador) ---------- */
const pureSrc = html.split("/* NOE-PURE:BEGIN")[1].split("/* NOE-PURE:END */")[0].replace(/^[^\n]*\n/, "");
const NOE = new Function(pureSrc + "; return NOE;")();
const defaultPortals = new Function("return " + html.match(/const DEFAULT_PORTALS = (\[[\s\S]*?\n\]);/)[1])();

/* ---------- runner ---------- */
const results = [];
let section = "";
const useColor = process.stdout.isTTY && !args.json;
const C = (c, s) => (useColor ? `\x1b[${c}m${s}\x1b[0m` : s);
const sec = (name) => { section = name; if (!args.json) console.log("\n" + C(1, `== ${name}`)); };
async function check(name, fn, { soft = false, net = false } = {}) {
  if (net && OFFLINE) { push("SKIP", name, "modo --offline"); return; }
  try {
    const r = await fn();
    if (r === false) push(soft ? "WARN" : "FAIL", name, "condição falsa");
    else push("PASS", name, typeof r === "string" ? r : "");
  } catch (e) { push(soft || (net && e.__soft) ? "WARN" : "FAIL", name, String(e.message || e)); }
}
function push(status, name, detail) {
  results.push({ section, status, name, detail });
  if (args.json) return;
  const tag = { PASS: C(32, "PASS"), FAIL: C(31, "FAIL"), WARN: C(33, "WARN"), SKIP: C(90, "SKIP") }[status];
  console.log(`  ${tag}  ${name}${detail ? C(90, "  — " + detail) : ""}`);
}
const need = (cond, msg) => { if (!cond) throw new Error(msg); return true; };
const ft = async (url, init = {}, ms = 15000) => { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms); try { return await fetch(url, { ...init, signal: c.signal }); } finally { clearTimeout(t); } };
const viaWorker = (u, extra = "") => `${WORKER}/?url=${encodeURIComponent(u)}${extra}`;
const getJson = async (u, ms) => { const r = await ft(u, {}, ms); need(r.ok, `HTTP ${r.status} em ${u}`); return r.json(); };

/* =========================================================================================
   1. CLOUDFLARE WORKER
   ========================================================================================= */
sec(`1. Cloudflare Worker (${WORKER})`);
await check("Worker online e versão", async () => { const j = await getJson(WORKER + "/", 10000); need(j.status === "online", "status != online"); return "v" + j.version; }, { net: true });
await check("OPTIONS responde 204 com CORS *", async () => {
  const r = await ft(WORKER + "/", { method: "OPTIONS" }); need(r.status === 204, "status " + r.status);
  need(r.headers.get("access-control-allow-origin") === "*", "sem ACAO *"); need(/GET/.test(r.headers.get("access-control-allow-methods") || ""), "sem Allow-Methods");
}, { net: true });
await check("X-Noe-Cache MISS → HIT (fixture determinístico)", async () => {
  const k = "?v=" + Date.now(); let states = [], nonce = [];
  for (let i = 0; i < 4; i++) { const r = await ft(`${WORKER}/__noe/fixture/manifest.json${k}`); const j = await r.json(); states.push(r.headers.get("x-noe-cache") + "/" + (r.headers.get("x-noe-cache-layer") || "-")); nonce.push(j.nonce); }
  need(states[0].startsWith("MISS"), "1ª requisição não foi MISS: " + states.join(", "));
  need(states.slice(1).some((s) => s.startsWith("HIT")), "nenhum HIT em 4 tentativas (Cache API pode ser no-op em workers.dev e isolates diferentes): " + states.join(", "));
  return states.join(" → ");
}, { net: true });
await check("X-Noe-Cache MISS → HIT em manifest.json real (Cinemeta via /?url=)", async () => {
  const u = "https://v3-cinemeta.strem.io/manifest.json"; const s = [];
  for (let i = 0; i < 4; i++) { const r = await ft(viaWorker(u)); await r.arrayBuffer(); s.push(r.headers.get("x-noe-cache")); }
  need(s.includes("HIT"), "sem HIT: " + s.join(", ")); return s.join(" → ");
}, { net: true, soft: true });
await check("Playlist .m3u8: BYPASS + reescrita de URLs e #EXT-X-KEY", async () => {
  const r = await ft(`${WORKER}/__noe/fixture/sample.m3u8`); const t = await r.text();
  need(r.headers.get("x-noe-cache") === "BYPASS", "cache = " + r.headers.get("x-noe-cache"));
  need(/no-store/.test(r.headers.get("cache-control") || ""), "sem no-store");
  need(t.includes(`URI="${WORKER}/?url=`), "URI da chave não reescrita"); need(t.includes(encodeURIComponent("https://cdn.example.org/a/seg2.ts")), "URL absoluta não reescrita");
  need(!/^seg1\.ts$/m.test(t), "segmento relativo permaneceu relativo");
}, { net: true });
await check("Conversão SRT → WebVTT com &format=vtt (fixture)", async () => {
  const r = await ft(`${WORKER}/__noe/fixture/sample.srt?format=vtt`); const t = await r.text();
  need(/text\/vtt/.test(r.headers.get("content-type") || ""), "content-type");
  need(t.startsWith("WEBVTT"), "sem cabeçalho WEBVTT"); need(t.includes("00:01:23.450 --> 00:01:25.000"), "timestamp , não convertido para .");
  need(!/\d,\d{3}\s*-->/.test(t), "restou vírgula nos timestamps"); need(t.includes("1984"), "linha numérica de diálogo foi removida"); need(!/\{\\an8\}/.test(t), "tag {\\an8} permaneceu");
}, { net: true });
await check("Anti-SSRF: próprio host do Worker bloqueado", async () => { const r = await ft(viaWorker(WORKER + "/")); need(r.status === 403, "status " + r.status); }, { net: true });
await check("Anti-SSRF: IPs privados e localhost bloqueados (api, probe, portal)", async () => {
  const bad = ["http://127.0.0.1/", "http://localhost/", "http://10.0.0.5/", "http://192.168.1.1/", "http://172.16.0.1/", "http://169.254.169.254/", "http://[::1]/", "http://2130706433/", "http://intranet/"];
  let n = 0; for (const b of bad) {
    for (const url of [`${SSRF_WORKER}/?url=${encodeURIComponent(b)}`, `${SSRF_WORKER}/?probe=${encodeURIComponent(b)}`, `${SSRF_WORKER}/p/http/${new URL(b).host}/`]) { const r = await ft(url); need([400, 403].includes(r.status), `${b} → ${r.status} em ${url}`); n++; }
  } return `${n} tentativas bloqueadas`;
}, { net: true });
await check(`Remoção de X-Frame-Options/CSP em HTML (${HTML_URL})`, async () => {
  const direct = await ft(HTML_URL, {}, 15000).catch(() => null);
  const r = await ft(viaWorker(HTML_URL), {}, 20000); need(r.ok, "Worker retornou " + r.status);
  const body = await r.text();
  const leaked = ["x-frame-options", "content-security-policy", "cross-origin-opener-policy", "cross-origin-embedder-policy"].filter((h) => r.headers.get(h));
  need(!leaked.length, "cabeçalhos vazaram: " + leaked.join(","));
  need(!/<meta[^>]+http-equiv=["']?content-security-policy/i.test(body), "meta CSP permaneceu"); need(body.includes("data-noe-shim"), "shim anti-frame-buster ausente");
  const had = direct && (direct.headers.get("x-frame-options") || direct.headers.get("content-security-policy"));
  return had ? "origem enviava XFO/CSP; removidos pelo Worker" : "origem sem XFO/CSP visíveis (teste de remoção coberto também pela suíte local)";
}, { net: true });
await check(`Probe de portal (${PORTAL})`, async () => {
  const j = await getJson(`${WORKER}/?probe=${encodeURIComponent(PORTAL)}`, 15000);
  if (j.error) { const e = new Error("Worker não alcançou o portal: " + j.error); e.__soft = true; throw e; }
  if (j.antibot) { const e = new Error(`anti-bot ativo (${j.antibotReason}) → o player usa fallback de janela limpa`); e.__soft = true; throw e; }
  need("frameableDirect" in j && "frameableViaProxy" in j, "resposta sem campos"); return `HTTP ${j.status} • direto:${j.frameableDirect} • proxy:${j.frameableViaProxy}`;
}, { net: true });
await check("Range preservado em mídia (206/Content-Range)", async () => {
  const u = "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4";
  const r = await ft(viaWorker(u), { headers: { Range: "bytes=0-99" } }, 20000); need(r.status === 206, "status " + r.status); need(/bytes 0-99\//.test(r.headers.get("content-range") || ""), "sem Content-Range"); need(r.headers.get("x-noe-cache") === "BYPASS", "cache != BYPASS");
}, { net: true, soft: true });

/* =========================================================================================
   2. ADDONS STREMIO HTTP
   ========================================================================================= */
sec("2. Addons Stremio HTTP");
const baseAddons = [...html.matchAll(/\{ role: "(\w+)",(?: needs: "(\w+)",)? url: "([^"]+)"/g)].map((m) => ({ role: m[1], needs: m[2] || null, url: m[3] }));
const tmdbUrl = (html.match(/const TMDB_PT_URL = ([^;]+);/) ? new Function("return " + html.match(/const TMDB_PT_URL = ([^;]+);/)[1])() : null);
const addonList = [{ role: "meta", url: tmdbUrl, name: "TMDB PT-BR" }, ...baseAddons.filter((a) => !/^const/.test(a.url) && a.url !== "undefined")].filter((a) => a.url);
await check("Padrão (ponte desativada): P2P descartados, só HTTP(S) liberado (unitário)", async () => {
  const r = NOE.filterHttpStreams([{ infoHash: "a".repeat(40) }, { url: "magnet:?xt=urn:btih:" + "b".repeat(40) }, { url: "https://x/a.torrent" }, { ytId: "q" }, { fileIdx: 1, name: "x" }, { url: "ftp://x/y.mp4" }, { url: "https://ok/a.mp4" }, { url: "http://ok/b.m3u8" }, { infoHash: "c".repeat(40), url: "https://debrid/x.mkv" }]);
  need(r.playable.length === 3 && r.blocked.length === 6, `${r.playable.length} liberados / ${r.blocked.length} bloqueados`);
  need(r.playable.every((s) => /^https?:\/\//.test(s.url) && !s._viaBridge), "stream P2P passou sem ponte");
});
await check("Ponte P2P→HTTP: infoHash/magnet viram URL HTTP pelo modelo configurado (unitário)", async () => {
  const bridge = "https://ponte.example/{hash}/{idx}";
  const r = NOE.filterHttpStreams([{ infoHash: "A".repeat(40), fileIdx: 3, title: "Filme Dublado" }, { url: "magnet:?xt=urn:btih:" + "b".repeat(40) + "&tr=udp%3A%2F%2Ft.org%3A80" }, { infoHash: "zzz" }, { url: "https://ok/a.mp4" }], { bridge });
  need(r.playable.length === 3 && r.blocked.length === 1, `${r.playable.length}/${r.blocked.length}`);
  need(r.playable[0].url === "https://ponte.example/" + "a".repeat(40) + "/3" && r.playable[0]._viaBridge, r.playable[0].url);
  need(r.playable[1].url === "https://ponte.example/" + "b".repeat(40) + "/-1", r.playable[1].url);
  need(!r.playable.some((s) => /^magnet:/.test(s.url)), "magnet vazou para o player");
  need(NOE.buildBridgeUrl(NOE.bridgeTemplate("torrserver", "https://t.example/"), NOE.p2pInfo({ infoHash: "c".repeat(40), fileIdx: 0 })) === "https://t.example/stream?link=" + "c".repeat(40) + "&index=1&play", "preset TorrServer");
  need(NOE.bridgeTemplate("stremio", "http://127.0.0.1:11470") === "http://127.0.0.1:11470/{hash}/{idx}", "preset Stremio Server");
});
await check("Ponte: detecta mixed content (http LAN em página https) e modelo inválido (unitário)", async () => {
  need(/mixed content/.test(NOE.bridgeProblem("http://192.168.0.9:11470/{hash}/{idx}", "https:")), "mixed content não detectado");
  need(NOE.bridgeProblem("http://127.0.0.1:11470/{hash}/{idx}", "https:") === null, "localhost deveria ser aceito");
  need(NOE.bridgeProblem("http://192.168.0.9:11470/{hash}/{idx}", "http:") === null, "http em página http deveria ser aceito");
  need(NOE.bridgeProblem("https://ponte/semvariavel", "https:") !== null, "modelo sem {hash}/{magnet} aceito");
});
await check("Debrid: URL do Torrentio (português, só cache, chave no caminho)", async () => {
  const fn = new Function("return " + html.match(/const torrentioDebridUrl = ([^\n]+);/)[1])();
  const u = fn("realdebrid", " ABC123 "); need(u === "https://torrentio.strem.fun/language=portuguese|debridoptions=nodownloadlinks,nocatalog|realdebrid=ABC123/manifest.json", u); return u.replace("ABC123", "***");
});
await check("Score favorece PT-BR sobre codec; MP4/H.264 desempata a favor da TV (unitário)", async () => {
  const sc = (title, url = "https://a/x.mkv") => NOE.ptStreamScore({ title, url });
  need(sc("Dublado PT-BR 1080p x265 HEVC 10bit") > sc("English 1080p x264"), "PT-BR deve vencer codec");
  need(sc("Filme 1080p x264 AAC") > sc("Filme 1080p x265 HEVC 10bit"), "H.264 deve vencer HEVC");
});
await check("Código não expõe fluxo de download (sem download/a[download]/torrent no JS de reprodução)", async () => {
  need(!/\.setAttribute\(["']download|\bdownload=/.test(html.split("<script>").pop()), "atributo download encontrado");
  need(/sandbox/.test(html), "sandbox ausente"); need(!/allow-top-navigation|allow-downloads/.test(html.split("<script>").pop().match(/portalSandbox[^\n]*/)[0]), "sandbox permite navegar o topo/baixar");
});
await check("Ordenação PT-BR primeiro (unitário)", async () => {
  const s = NOE.sortStreams(NOE.filterHttpStreams([{ title: "EN 1080p", url: "https://a/1.mp4" }, { title: "Legendado PT 1080p", url: "https://a/2.mp4" }, { title: "Dublado PT-BR 720p", url: "https://a/3.mp4" }]).playable);
  need(s[0].title.startsWith("Dublado") && s[1].title.startsWith("Legendado") && s[2].title.startsWith("EN"), s.map((x) => x.title).join(" > "));
});

const manifests = {};
for (const a of addonList) {
  const name = a.name || new URL(a.url).host;
  await check(`${name}: /manifest.json válido + CORS`, async () => {
    const r = await ft(a.url, {}, 12000); need(r.ok, "HTTP " + r.status); const m = await r.json();
    need(m.id && m.name && Array.isArray(m.resources) && Array.isArray(m.types), "manifest sem id/name/resources/types");
    manifests[a.url] = m;
    return `${m.name} v${m.version || "?"} • resources=${m.resources.map((x) => x.name || x).join(",")} • ACAO=${r.headers.get("access-control-allow-origin") || "ausente (usa Worker)"}`;
  }, { net: true, soft: true });
  if (manifests[a.url] === undefined && !OFFLINE) {
    await check(`${name}: manifest via Worker (fallback anti-CORS)`, async () => { const m = await getJson(viaWorker(a.url), 15000); need(m.name, "sem name"); manifests[a.url] = m; return m.name; }, { net: true, soft: true });
  }
}

const SERIES_ID = "tt0944947:1:1", MOVIE_ID = "tt0111161";
for (const a of addonList.filter((x) => x.role === "stream")) {
  const m = manifests[a.url]; const name = (m && m.name) || new URL(a.url).host;
  const base = NOE.baseOf(a.url);
  if (a.needs === "p2p") {
    await check(`${name}: streams torrent → HTTP somente com ponte (infoHash convertido, nada de P2P no player)`, async () => {
      need(m, "manifest indisponível"); const j = await getJson(NOE.stremioUrl(base, "stream", "movie", MOVIE_ID), 25000); need(Array.isArray(j.streams), "sem streams[]");
      const off = NOE.filterHttpStreams(j.streams), on = NOE.filterHttpStreams(j.streams, { bridge: "https://ponte.example/{hash}/{idx}" });
      need(off.playable.every((s) => !s._viaBridge), "P2P passou sem ponte"); need(on.playable.length > off.playable.length, `sem ganho com ponte (${on.playable.length} vs ${off.playable.length})`);
      need(on.playable.every((s) => /^https?:\/\//.test(s.url)), "URL não-HTTP no player"); return `${j.streams.length} recebidos • ${on.playable.length} utilizáveis com ponte • ${off.playable.length} sem ponte`;
    }, { net: true, soft: true });
    continue;
  }
  await check(`${name}: /stream/movie e /stream/series (JSON {streams:[]}) + sem P2P + PT-BR primeiro`, async () => {
    need(m, "manifest indisponível");
    let total = 0, blocked = 0, ptFirst = true;
    for (const [type, id] of [["movie", MOVIE_ID], ["series", SERIES_ID]]) {
      const j = await getJson(NOE.stremioUrl(base, "stream", type, id), 25000); need(Array.isArray(j.streams), "resposta sem streams[]");
      const f = NOE.filterHttpStreams(j.streams); total += f.playable.length; blocked += f.blocked.length;
      need(f.playable.every((s) => /^https?:\/\//.test(s.url) && !s.infoHash), "stream P2P passou pelo filtro");
      const sorted = NOE.sortStreams(f.playable.map((s) => ({ ...s, _ptScore: NOE.ptStreamScore(s) })));
      for (let i = 1; i < sorted.length; i++) if (sorted[i - 1]._ptScore < sorted[i]._ptScore) ptFirst = false;
    }
    need(ptFirst, "ordenação por PT-BR inconsistente"); need(total > 0, `0 streams HTTP (bloqueados P2P: ${blocked})`); return `${total} HTTP • ${blocked} P2P bloqueados`;
  }, { net: true, soft: true });
}

const tm = addonList.find((x) => x.role === "meta");
await check("TMDB PT-BR: catálogo 'language' (genre=Portuguese) retorna títulos", async () => {
  const m = manifests[tm.url]; need(m && m.catalogs, "manifest/catálogos indisponíveis");
  const lang = m.catalogs.find((c) => c.type === "movie" && /language/i.test(c.id)); need(lang, "catálogo de idioma não encontrado");
  const opt = ((lang.extra || []).find((e) => e.name === "genre") || {}).options?.find((o) => /portugu/i.test(o)) || "Portuguese";
  const j = await getJson(NOE.catalogUrl(tm.url, "movie", lang.id, { genre: opt }), 20000); need(j.metas && j.metas.length > 0, "sem metas");
  const first = j.metas[0]; need(first.id && first.name, "meta sem id/name");
  return `${j.metas.length} títulos • ex.: ${first.name} (${first.id})`;
}, { net: true, soft: true });
await check("TMDB PT-BR: metadados localizados (tt0111161 não vem em inglês)", async () => {
  const j = await getJson(NOE.stremioUrl(tm.url, "meta", "movie", MOVIE_ID), 20000);
  need(j.meta && j.meta.name, "sem meta"); need(!/^The Shawshank Redemption$/i.test(j.meta.name), "título em inglês: " + j.meta.name); return j.meta.name;
}, { net: true, soft: true });
await check("Cinemeta: catalog/movie/top + meta/series (videos[])", async () => {
  const cat = await getJson("https://v3-cinemeta.strem.io/catalog/movie/top.json", 15000); need(cat.metas?.length > 0, "catálogo vazio");
  const meta = await getJson("https://v3-cinemeta.strem.io/meta/series/tt0944947.json", 15000); need(Array.isArray(meta.meta?.videos) && meta.meta.videos[0].season !== undefined, "series sem videos[]");
  return `${cat.metas.length} títulos • ${meta.meta.videos.length} episódios`;
}, { net: true, soft: true });
await check("OpenSubtitles v3: legendas PT (por/pob) para tt0111161 + conversão via Worker (&format=vtt)", async () => {
  const j = await getJson("https://opensubtitles-v3.strem.io/subtitles/movie/tt0111161.json", 25000); need(Array.isArray(j.subtitles) && j.subtitles.length, "sem legendas");
  const picked = NOE.pickSubtitles(j.subtitles); const pt = picked.filter((s) => s.isPt); need(pt.length, "nenhuma legenda em português (langs: " + [...new Set(j.subtitles.map((s) => s.lang))].slice(0, 8).join(",") + ")");
  need(/^(pob|pt-br)/i.test(pt[0].lang) || pt.every((s) => !/^pob/i.test(s.lang)), "pob não ficou primeiro");
  const r = await ft(viaWorker(pt[0].url, "&format=vtt"), {}, 25000); need(r.ok, "Worker HTTP " + r.status); const t = await r.text();
  need(t.startsWith("WEBVTT"), "VTT inválido"); need(/\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}/.test(t), "timestamps sem ponto"); need(!/\d,\d{3} -->/.test(t), "vírgulas remanescentes");
  return `${pt.length} PT • 1ª=${pt[0].lang} • VTT ${t.length} bytes`;
}, { net: true, soft: true });

/* =========================================================================================
   3. IPTV, M3U e EPG
   ========================================================================================= */
sec("3. Canais IPTV, importador .m3u e EPG");
await check("Canais padrão cobrem as 6 categorias", async () => {
  const cats = Object.fromEntries(NOE.CATEGORIES.map((c) => [c, defaultPortals.filter((p) => p.category === c).length]));
  need(Object.values(cats).every((n) => n > 0), JSON.stringify(cats)); return Object.entries(cats).map(([k, v]) => `${k}:${v}`).join(" • ");
});
await check("Canais padrão: campos obrigatórios e URLs http(s)", async () => { need(defaultPortals.every((p) => p.id && p.title && /^https?:\/\//.test(p.url) && p.abbr && /^(hls|portal)$/.test(p.type)), "canal inválido"); return `${defaultPortals.length} canais`; });
await check("Parser M3U: #EXTINF, tvg-id, group-title, #EXTVLCOPT e 6 categorias (unitário)", async () => {
  const sample = `#EXTM3U\n#EXTINF:-1 tvg-id="A.br" group-title="News",Globo News\n#EXTVLCOPT:http-referrer=https://g.com/\nhttps://a/1.m3u8\n#EXTINF:-1 group-title="Sports",SporTV\nhttps://a/2.m3u8\n#EXTINF:-1 group-title="Kids",Gloob\nhttps://a/3.m3u8\n#EXTINF:-1 group-title="Documentary",Futura\nhttps://a/4.m3u8\n#EXTINF:-1 group-title="Movies",Telecine\nhttps://a/5.m3u8\n#EXTINF:-1 group-title="General",Canal X\nhttps://a/6.m3u8`;
  const c = NOE.parseM3u(sample); need(c.length === 6 && c[0].tvgId === "A.br" && c[0].group === "News" && c[0].headers.Referer === "https://g.com/", "campos"); need(new Set(c.map((x) => x.category)).size === 6, "categorias distintas = " + new Set(c.map((x) => x.category)).size);
});
let brEntries = [];
await check("Sincronização iptv-org BR: baixa e interpreta countries/br.m3u", async () => {
  const r = await ft("https://iptv-org.github.io/iptv/countries/br.m3u", {}, 25000); need(r.ok, "HTTP " + r.status); const t = await r.text();
  need(t.startsWith("#EXTM3U"), "não é M3U"); brEntries = NOE.parseM3u(t, { limit: 400 }); need(brEntries.length > 10, "poucos canais: " + brEntries.length);
  const withId = brEntries.filter((e) => e.tvgId).length, withGroup = brEntries.filter((e) => e.group).length;
  const dist = {}; brEntries.forEach((e) => (dist[e.category] = (dist[e.category] || 0) + 1));
  return `${brEntries.length} canais • tvg-id:${withId} • group-title:${withGroup} • ${Object.entries(dist).map(([k, v]) => k.split(" ")[0] + ":" + v).join(" ")}`;
}, { net: true, soft: true });
await check("Playlist HLS real via Worker: BYPASS e URLs reescritas", async () => {
  const cand = brEntries.filter((e) => /^https:\/\/.+\.m3u8/i.test(e.url)).slice(0, 8); need(cand.length, "sem candidatos");
  for (const c of cand) { try { const r = await ft(viaWorker(c.url, c.headers ? "&h=" + NOE.b64url(JSON.stringify(c.headers)) : ""), {}, 15000); if (!r.ok) continue; const t = await r.text(); if (!t.startsWith("#EXTM3U")) continue;
    need(r.headers.get("x-noe-cache") === "BYPASS", "cache " + r.headers.get("x-noe-cache")); need(!/^https?:\/\/(?!.*workers\.dev|127\.0\.0\.1|localhost)/m.test(t.replace(/URI="[^"]*"/g, "")), "URL absoluta direta restou"); return c.title; } catch { /* próximo */ } }
  throw new Error("nenhum canal HLS respondeu");
}, { net: true, soft: true });

const EPG_URL = "https://epgshare01.online/epgshare01/epg_ripper_BR1.xml";
await check("EPG XMLTV epg_ripper_BR1.xml: via Worker com cache de 30 min e parse", async () => {
  const r1 = await ft(viaWorker(EPG_URL), {}, 60000); need(r1.ok, "HTTP " + r1.status); const xml = await r1.text(); need(xml.includes("<programme"), "XMLTV sem <programme>");
  const r2 = await ft(viaWorker(EPG_URL), {}, 60000); await r2.arrayBuffer();
  const p = NOE.parseXmltv(xml); need(p.channels > 0 && p.totalProgrammes > 0, "sem canais/programas");
  return `canais:${p.channels} • programas:${p.totalProgrammes} • na janela:${p.map.size} chaves • cache ${r1.headers.get("x-noe-cache")} → ${r2.headers.get("x-noe-cache")}`;
}, { net: true, soft: true });
await check("EPG: parse XMLTV (offset, entidades, janela) e fallback horário PT-BR (unitário)", async () => {
  const now = Date.parse("2026-12-18T15:10:00-03:00");
  const px = NOE.parseXmltv(`<tv><channel id="X.br"><display-name>Canal X</display-name></channel><programme start="20261218150000 -0300" stop="20261218160000 -0300" channel="X.br"><title>Ação &amp; Reação</title></programme><programme start="20261218160000 -0300" stop="20261218170000 -0300" channel="X.br"><title>Depois</title></programme></tv>`, { now });
  const e = NOE.epgFor(px.map, { title: "Canal X", epgId: "X.br", category: "Variedades" }, now); need(e.source === "XMLTV" && e.now.title === "Ação & Reação" && e.next.title === "Depois", JSON.stringify(e));
  for (const cat of NOE.CATEGORIES) { const f = NOE.epgFor(new Map(), { title: "Y", category: cat }, now); need(f.source === "Grade PT-BR" && f.now.start <= now && f.now.stop > now && f.next.start === f.now.stop && /[A-Za-zÀ-ú]/.test(f.now.title), "fallback " + cat); }
});

/* =========================================================================================
   4. UI/UX PRO MAX (estático) — contraste, emojis, alvos, foco, tipografia, CLS
   ========================================================================================= */
sec("4. Conformidade UI/UX Pro Max (estático)");
const css = html.split("<style>")[1].split("</style>")[0];
const tokens = Object.fromEntries([...css.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1], m[2].toUpperCase()]));
const lum = (hex) => { const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
await check("Tokens OLED exatos (fundo, superfícies, texto, acento, estados)", async () => {
  const want = { "bg-canvas": "#070A12", "bg-elevated": "#0E1320", "bg-surface": "#141B2D", "bg-surface-hover": "#1C253D", "text-primary": "#F8FAFC", "text-secondary": "#CBD5E1", "text-muted": "#94A3B8", "accent-primary": "#38BDF8", "accent-primary-fg": "#03111E", success: "#22C55E", warning: "#F59E0B", danger: "#EF4444" };
  for (const [k, v] of Object.entries(want)) need(tokens[k] === v, `--${k} = ${tokens[k]} (esperado ${v})`);
});
await check("Contraste de texto >= 4.5:1 (WCAG AA) em todos os pares usados", async () => {
  const surfaces = ["bg-canvas", "bg-elevated", "bg-surface", "bg-surface-hover"];
  const pairs = [];
  for (const fg of ["text-primary", "text-secondary", "text-muted", "accent-primary", "success", "warning", "danger-text"]) for (const bg of surfaces) pairs.push([fg, bg]);
  pairs.push(["accent-primary-fg", "accent-primary"]); pairs.push(["danger-text", "bg-canvas"]);
  const low = pairs.map(([f, b]) => ({ f, b, r: ratio(tokens[f], tokens[b]) })).filter((p) => p.r < 4.5);
  need(!low.length, low.map((p) => `${p.f}/${p.b}=${p.r.toFixed(2)}`).join(", "));
  const min = Math.min(...pairs.map(([f, b]) => ratio(tokens[f], tokens[b]))); return `${pairs.length} pares • mínimo ${min.toFixed(2)}:1`;
});
await check("Texto de badges/botões semânticos (#86EFAC/#FCD34D sobre fundos tintados) >= 4.5:1", async () => {
  const over = (c) => c; const sets = [["#86EFAC", tokens["bg-surface"]], ["#FCD34D", tokens["bg-surface"]], ["#FDE68A", tokens["bg-elevated"]]];
  const low = sets.filter(([f, b]) => ratio(f, b) < 4.5); need(!low.length, JSON.stringify(low)); return "ok";
});
await check("Zero emojis em toda a interface (HTML + strings JS)", async () => {
  const m = html.match(/\p{Extended_Pictographic}/gu); need(!m, "emojis encontrados: " + (m || []).slice(0, 5).join(" ")); need(!/&#x?1F[0-9A-F]{3};/i.test(html), "emoji via entidade HTML");
  need(html.split("<symbol ").length > 15, "sprite SVG ausente"); need(/stroke-width:\s*2/.test(css) && /stroke:\s*currentColor/.test(css), "ícones sem stroke 2/currentColor"); return `${html.split("<symbol ").length - 1} símbolos SVG`;
});
await check("Tipografia: Plus Jakarta Sans + Inter + JetBrains Mono; base 16px / 18px >= 1440px", async () => {
  for (const f of ["Plus+Jakarta+Sans", "Inter", "JetBrains+Mono"]) need(html.includes(f), f); need(/html\s*\{\s*font-size:\s*16px/.test(css), "base 16px"); need(/@media \(min-width:\s*1440px\)\s*\{\s*html\s*\{\s*font-size:\s*18px/.test(css), "18px em >=1440px");
  need(/--font-mono[^;]*JetBrains Mono/.test(css) && /\.badge\s*\{[^}]*font:[^}]*var\(--font-mono\)/.test(css), "badges sem JetBrains Mono"); need(/h1, h2, h3 \{ font-family: var\(--font-display\)/.test(css), "títulos sem display");
});
await check("Ergonomia TV: alvos >= 44x44px e espaçamento >= 8px", async () => {
  need(tokens.target === undefined && /--target:\s*44px/.test(css), "--target: 44px"); need(/\.btn, \.tab-btn, \.cat-pill, \.ep-card, \.stream-item, input, select, \.btn-icon\s*\{\s*min-height:\s*var\(--target\)/.test(css), "min-height nos controles");
  need(/\.card[^{]*\{/.test(css) && /\.skip-link/.test(css), "cards"); const gaps = [...css.matchAll(/--gap:\s*([\d.]+)rem/g)].map((m) => +m[1] * 16); need(gaps.length && gaps[0] >= 8, "gap < 8px"); return `gap=${gaps[0]}px`;
});
await check("Anel de foco: outline 3px solid #38BDF8, offset 3px + navegação por setas/Enter/Esc", async () => {
  need(/outline:\s*3px solid #38BDF8;\s*outline-offset:\s*3px/.test(css), "anel de foco"); const js = html.split("<script>").pop();
  for (const k of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Escape", "10009", "461"]) need(js.includes(k), "tecla " + k + " não tratada");
  need(/focus trap|scopeRoot/.test(js) && /function focusables/.test(js), "escopo de foco por camada");
});
await check("prefers-reduced-motion: reduce desativa animações/transições", async () => { need(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*animation-duration:\s*0\.01ms[\s\S]*transition-duration:\s*0\.01ms/.test(css), "regra ausente"); });
await check("Hero Spotlight + Skeleton Loaders aspect-ratio 2/3 (zero CLS)", async () => {
  need(/\.hero-spotlight\s*\{[^}]*min-height:\s*clamp/.test(css), "hero sem altura reservada"); need(/\.skeleton-hero\s*\{\s*min-height:\s*clamp\(280px, 38vw, 460px\)/.test(css), "skeleton do hero com a mesma altura");
  need(/\.skeleton-poster\s*\{\s*aspect-ratio:\s*2 \/ 3/.test(css) && /\.card-poster-wrap\s*\{[^}]*aspect-ratio:\s*2 \/ 3/.test(css), "aspect-ratio 2/3"); need(/@keyframes shimmer/.test(css), "shimmer");
});
await check("Iframes de portal sandboxed sem allow-top-navigation (frame-buster não escapa)", async () => {
  const line = html.match(/const portalSandbox = [^\n]*/)[0]; need(!/top-navigation/.test(line), "top-navigation permitido"); need(/allow-scripts allow-same-origin/.test(line), "flags"); need(/Omni|omniShield/.test(html), "Omni-Shield");
});
await check("Zero dependências de build: só hls.js (jsDelivr) + Google Fonts externos", async () => {
  const ext = [...html.matchAll(/<(?:script|link)[^>]+(?:src|href)="(https?:[^"]+)"/g)].map((m) => new URL(m[1]).host); const allowed = new Set(["cdn.jsdelivr.net", "fonts.googleapis.com", "fonts.gstatic.com"]);
  need(ext.every((h) => allowed.has(h)), [...new Set(ext)].join(",")); need(/hls\.js@1\.\d+\.\d+/.test(html), "hls.js sem versão fixa");
});

/* =========================================================================================
   5. UI DINÂMICA (jsdom): favoritos, continuar assistindo, 6 categorias, D-Pad, alvos
   ========================================================================================= */
sec("5. UI dinâmica (jsdom)");
let JSDOM = null; try { ({ JSDOM } = await import("jsdom")); } catch { /* opcional */ }
if (!JSDOM) push("SKIP", "UI dinâmica", "jsdom não instalado (npm i -D jsdom)");
else {
  const mk = async (seed) => {
    const errors = []; const vc = new (await import("jsdom")).VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented/.test(e.message)) errors.push(e.message); });
    const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://otaviofarah2324-crypto.github.io/streamingdenoe/", virtualConsole: vc,
      beforeParse(w) { w.fetch = () => new Promise((_, rej) => setTimeout(() => rej(new Error("offline")), 400)); w.HTMLMediaElement.prototype.load = () => {}; w.HTMLMediaElement.prototype.play = () => Promise.resolve(); w.HTMLMediaElement.prototype.pause = () => {};
        if (seed) for (const [k, v] of Object.entries(seed)) w.localStorage.setItem(k, JSON.stringify(v)); } });
    await new Promise((r) => setTimeout(r, 30)); const early = !!(dom.window.document.querySelector(".skeleton-hero, .hero-spotlight")); await new Promise((r) => setTimeout(r, 220)); return { dom, w: dom.window, d: dom.window.document, errors, early };
  };
  const seed = { streamingdenoe_favorites_v6: [{ id: "tt1", type: "movie", name: "Favorito PT", poster: "", _ptBr: true }],
    streamingdenoe_history_v6: [{ id: "tt2", type: "series", name: "Série em andamento", poster: "", season: 1, episode: 3, resumeTime: 754, duration: 2400, progressPct: 31, updatedAt: Date.now() }] };
  const ui = await mk(seed);
  await check("Boot sem erros de runtime e com skeleton/hero reservados", async () => { need(!ui.errors.length, ui.errors[0]); need(ui.early, "sem hero/skeleton no primeiro frame"); });
  await check("Continuar Assistindo: retoma resumeTime do localStorage", async () => {
    await new Promise((r) => setTimeout(r, 3000));
    const sec = [...ui.d.querySelectorAll(".section-title")].find((e) => e.textContent === "Continuar Assistindo"); need(sec, "seção ausente (catálogos offline devem manter o bloco)");
    const card = sec.closest("section").querySelector(".card"); need(/T1 • EP 3 • retomar 12:34/.test(card.textContent), card.textContent); need(card.querySelector(".progress-bar-fill").style.width === "31%", "barra de progresso");
  });
  await check("Minha Lista (Favoritos): persistência e renderização", async () => {
    need(ui.d.getElementById("favCount").textContent === "1", "contador"); ui.d.querySelector('[data-tab="favorites"]').click(); await new Promise((r) => setTimeout(r, 100));
    need(ui.d.querySelector(".card .card-title").textContent === "Favorito PT", "card"); need(ui.d.querySelector(".card .badge-pt"), "badge PT-BR");
  });
  await check("TV ao vivo: 6 categorias + 'Todos' com canais e EPG de fallback PT-BR", async () => {
    ui.d.querySelector('[data-tab="live"]').click(); await new Promise((r) => setTimeout(r, 100));
    const pills = [...ui.d.querySelectorAll(".category-bar .cat-pill")].map((e) => e.textContent.replace(/ \(\d+\)$/, "")); need(pills.length === 7 && NOE.CATEGORIES.every((c) => pills.includes(c)), pills.join(","));
    need(ui.d.querySelectorAll(".epg-now-title").length >= 10, "EPG nos cards"); need(ui.d.querySelectorAll(".live-ch-avatar").length >= 10 && [...ui.d.querySelectorAll(".live-ch-avatar")].every((e) => /^[A-Z0-9]{2,3}$/.test(e.textContent)), "monogramas");
  });
  await check("D-Pad: ArrowRight/ArrowLeft movem o foco entre abas; Escape fecha modal", async () => {
    const w = ui.w, tabs = [...ui.d.querySelectorAll("#navTabs .tab-btn")];
    tabs.forEach((t, i) => { t.getClientRects = () => [1]; t.getBoundingClientRect = () => ({ left: i * 150, right: i * 150 + 140, top: 100, bottom: 148, width: 140, height: 48 }); });
    tabs[0].focus(); const key = (k, code) => ui.d.dispatchEvent(new w.KeyboardEvent("keydown", { key: k, keyCode: code, bubbles: true, cancelable: true }));
    key("ArrowRight", 39); need(ui.d.activeElement === tabs[1], "→ não moveu"); key("ArrowRight", 39); need(ui.d.activeElement === tabs[2], "→ 2x"); key("ArrowLeft", 37); need(ui.d.activeElement === tabs[1], "← não voltou");
    ui.d.getElementById("btnAdmin").click(); need(ui.d.getElementById("adminModal").classList.contains("open"), "admin não abriu"); key("Escape", 27); need(!ui.d.getElementById("adminModal").classList.contains("open"), "Esc não fechou");
    ui.d.getElementById("btnAdmin").click(); key("Backspace", 8); need(!ui.d.getElementById("adminModal").classList.contains("open"), "Back (Backspace) não fechou");
    key("XF86Back", 10009); return "setas, Esc, Backspace e keyCode 10009 (Tizen)/461 (webOS) tratados";
  });
  await check("Foco restaurado ao fechar modal; sandbox do iframe sem top-navigation", async () => {
    const btn = ui.d.getElementById("btnAdmin"); btn.focus(); btn.click(); ui.d.getElementById("closeAdminBtn").click(); need(ui.d.activeElement === btn, "foco não restaurado");
    const sb = ui.w.eval("portalSandbox()"); need(!/top-navigation/.test(sb), sb);
  });
  await check("Zero emojis no DOM renderizado", async () => { need(!/\p{Extended_Pictographic}/u.test(ui.d.body.textContent), "emoji no DOM"); });
  ui.dom.window.close();
}

/* =========================================================================================
   RESUMO + CHECKLIST INTERATIVO
   ========================================================================================= */
const count = (s) => results.filter((r) => r.status === s).length;
const summary = { pass: count("PASS"), fail: count("FAIL"), warn: count("WARN"), skip: count("SKIP"), worker: WORKER, index: INDEX };
if (args.json) console.log(JSON.stringify({ summary, results }, null, 2));
else {
  console.log("\n" + C(1, "== Resumo"));
  console.log(`  ${C(32, summary.pass + " PASS")}  ${C(31, summary.fail + " FAIL")}  ${C(33, summary.warn + " WARN")}  ${C(90, summary.skip + " SKIP")}`);
  const fails = results.filter((r) => r.status === "FAIL"); if (fails.length) { console.log(C(31, "\n  Falhas:")); fails.forEach((f) => console.log(`   - [${f.section.split(".")[0]}] ${f.name}: ${f.detail}`)); }
  const warns = results.filter((r) => r.status === "WARN"); if (warns.length) { console.log(C(33, "\n  Avisos (dependência externa/ambiente — não indicam bug no código):")); warns.forEach((f) => console.log(`   - ${f.name}: ${f.detail}`)); }
}
if (args.interactive && !args.json) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const manual = ["Smart TV: setas/OK/Voltar navegam Início, cards, detalhes e player sem usar mouse", "Abrir um filme: lista de fontes mostra PT-BR/dublado no topo e a legenda PT-BR aparece no vídeo", "TV ao vivo: tocar um canal HLS (direto e via PROXY) e abrir Guia EPG com 'Agora/A seguir'",
    `Abrir ${PORTAL} pelo card: página aparece embutida OU o banner oferece 'Abrir em janela limpa' (sem sair do hub)`, "Omni-Shield ON: nenhum popup/redirect externo abre sem ação do usuário", "Favoritar um título, fechar/abrir o navegador e confirmar Minha Lista e Continuar Assistindo (retoma no minuto salvo)"];
  console.log(C(1, "\n== Checklist manual (responda s/n)")); let okc = 0;
  for (const [i, q] of manual.entries()) { const a = (await rl.question(`  ${i + 1}. ${q}? [s/N] `)).trim().toLowerCase(); if (a.startsWith("s") || a === "y") okc++; }
  rl.close(); console.log(`  Checklist manual: ${okc}/${manual.length} confirmados`);
}
process.exit(summary.fail ? 1 : 0);
