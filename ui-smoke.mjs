import { JSDOM, VirtualConsole } from "jsdom";
import fs from "node:fs";
const html = fs.readFileSync(process.argv[2] || "index.html", "utf8");
const errors = [];
const vc = new VirtualConsole();
vc.on("jsdomError", (e) => { if (!/Not implemented/.test(e.message)) errors.push("jsdomError: " + e.message); });
vc.on("error", (e) => errors.push("console.error: " + e));

const TM = "https://94c8cb9f702d-tmdb-addon.baby-beamup.club";
const json = (o) => Promise.resolve({ ok: true, status: 200, headers: new Map(), json: async () => o, text: async () => JSON.stringify(o) });
const mkMetas = (type, n, pre) => Array.from({ length: n }, (_, i) => ({ id: `tt${pre}${i}`, type, name: `${pre} Título ${i}`, poster: "https://img.test/p.jpg", background: "https://img.test/b.jpg", description: "Sinopse em português.", releaseInfo: "2024" }));
const calls = [];
const mockFetch = (url) => {
  url = String(url); calls.push(url);
  if (url.includes("/__noe") || url.endsWith("streamingdenoe.otavio-farah2324.workers.dev/")) return json({ status: "online", version: "7.0.0" });
  if (url.includes("tmdb-addon") && url.endsWith("/manifest.json")) return json({ id: "tmdb-addon", name: "The Movie Database", resources: ["catalog", "meta"], types: ["movie", "series"], idPrefixes: ["tmdb:", "tt"],
    catalogs: ["movie", "series"].flatMap((t) => [{ id: "tmdb.top", type: t, extra: [{ name: "genre" }, { name: "skip" }] }, { id: "tmdb.trending", type: t }, { id: "tmdb.language", type: t, extra: [{ name: "genre", options: ["English", "Portuguese"] }] }, { id: "tmdb.search", type: t, extra: [{ name: "search" }] }]) });
  if (url.includes("tmdb-addon") && url.includes("/catalog/")) {
    const type = url.includes("/series/") ? "series" : "movie";
    if (url.includes("tmdb.language")) { if (!url.includes("genre=Portuguese")) return Promise.reject(new Error("genre errado")); return json({ metas: mkMetas(type, 6, "NAC" + type[0]) }); }
    if (url.includes("tmdb.search")) return json({ metas: mkMetas(type, 2, "BUSCA") });
    return json({ metas: mkMetas(type, 6, "POP" + type[0]) });
  }
  if (url.includes("tmdb-addon") && url.includes("/meta/series/")) return json({ meta: { id: "tt1", name: "Série Teste", description: "Desc série", videos: [{ season: 1, episode: 1, name: "Piloto" }, { season: 1, episode: 2, name: "Dois" }, { season: 2, episode: 1, name: "Novo" }] } });
  if (url.includes("tmdb-addon") && url.includes("/meta/")) return json({ meta: { id: "tt9", name: "Filme Teste", description: "Desc filme", runtime: "120 min", imdbRating: "8.1", genres: ["Drama"], releaseInfo: "2024" } });
  if (url.includes("cinemeta") && url.endsWith("/manifest.json")) return json({ id: "com.linvo.cinemeta", name: "Cinemeta", resources: ["catalog", "meta"], types: ["movie", "series"], idPrefixes: ["tt"], catalogs: [{ id: "top", type: "movie" }, { id: "top", type: "series" }] });
  if (url.includes("cinemeta") && url.includes("/catalog/")) return json({ metas: mkMetas(url.includes("/series/") ? "series" : "movie", 2, "CINE") });
  if (/nuviostreams|webstreamr|stremify/.test(url) && url.endsWith("/manifest.json")) return json({ id: "x." + url.split("/")[2], name: url.split("/")[2], resources: ["stream"], types: ["movie", "series"], idPrefixes: ["tt"] });
  if (url.includes("nuviostreams") && url.includes("/stream/")) return json({ streams: [{ name: "Nuvio", title: "Movie 1080p EN", url: "https://c.test/en.mp4" }, { name: "Nuvio", title: "Filme Dublado PT-BR 720p", url: "https://c.test/pt.m3u8" }, { name: "Torrent", infoHash: "abc", fileIdx: 0 }, { name: "Mag", url: "magnet:?xt=urn:btih:1" }] });
  if (/webstreamr|stremify/.test(url) && url.includes("/stream/")) return Promise.reject(new Error("offline"));
  if (url.includes("opensubtitles") && url.endsWith("/manifest.json")) return json({ id: "org.stremio.opensubtitlesv3", name: "OpenSubtitles v3", resources: ["subtitles"], types: ["movie", "series"], idPrefixes: ["tt"] });
  if (url.includes("opensubtitles") && url.includes("/subtitles/")) return json({ subtitles: [{ id: "1", url: "https://s.test/en.srt", lang: "eng" }, { id: "2", url: "https://s.test/pob.srt", lang: "pob" }] });
  if (url.includes("epgshare01")) return Promise.resolve({ ok: true, status: 200, text: async () => `<tv><channel id="CNNBrasil.br"><display-name>CNN Brasil</display-name></channel><programme start="${stamp(-30)}" stop="${stamp(30)}" channel="CNNBrasil.br"><title>Jornal da CNN</title></programme></tv>` });
  if (url.includes("iptv-org")) return Promise.resolve({ ok: true, status: 200, text: async () => `#EXTM3U\n#EXTINF:-1 group-title="Kids",Canal Kids Teste\nhttps://k.test/a.m3u8\n` });
  return Promise.reject(new Error("sem mock: " + url));
};
const stamp = (m) => { const d = new Date(Date.now() + m * 60000); const p = (n) => String(n).padStart(2, "0"); return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}00 +0000`; };

const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://otaviofarah2324-crypto.github.io/streamingdenoe/", virtualConsole: vc,
  beforeParse(w) { w.fetch = mockFetch; w.HTMLMediaElement.prototype.load = () => {}; w.HTMLMediaElement.prototype.play = () => Promise.resolve(); w.HTMLMediaElement.prototype.pause = () => {}; } });
const w = dom.window, d = w.document;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = 0, bad = 0;
const t = (n, c, extra = "") => { c ? ok++ : (bad++, console.log("FAIL", n, extra)); };
const waitFor = async (fn, ms = 4000) => { const s = Date.now(); while (Date.now() - s < ms) { if (fn()) return true; await wait(50); } return false; };

await wait(30);
t("skeleton hero + grid no 1º frame", !!d.querySelector(".skeleton-hero") || !!d.querySelector(".hero-spotlight"));
t("skeleton usa aspect-ratio 2/3 no CSS", /\.skeleton-poster\s*\{\s*aspect-ratio:\s*2\s*\/\s*3/.test(html));
await waitFor(() => d.querySelector(".hero-spotlight"));
t("hero spotlight renderizado", !!d.querySelector(".hero-spotlight"));
t("hero é nacional PT-BR", d.querySelector(".hero-title").textContent.startsWith("NACm"), d.querySelector(".hero-title")?.textContent);
const titles = [...d.querySelectorAll(".section-title")].map((e) => e.textContent);
console.log("  seções:", titles.join(" | "));
t("primeira seção de catálogo é PT-BR", /nacionais e em português/.test(titles[0]));
t("cards com badge PT-BR", d.querySelectorAll(".card .badge-pt").length >= 6);
t("TMDB pediu genre=Portuguese", calls.some((u) => u.includes("tmdb.language") && u.includes("genre=Portuguese")));
t("endpoint TMDB com language pt-BR na URL", calls.some((u) => decodeURIComponent(u).includes('"language":"pt-BR"')));

// detalhe de filme
d.querySelector(".grid-cards .card").click();
await waitFor(() => d.querySelectorAll(".stream-item").length);
const items = [...d.querySelectorAll(".stream-item")];
t("detalhe abre", d.getElementById("detailModal").classList.contains("open"));
t("P2P bloqueado (só 2 fontes HTTP)", items.length === 2, String(items.length));
t("PT-BR dublado no topo", /PT-BR/.test(items[0]?.textContent || "") && items[0].classList.contains("pt-priority"));
t("aviso de P2P bloqueado", /2 link\(s\) P2P/.test(d.getElementById("streamsContainer").textContent));
t("sem 'magnet' nos botões", !/magnet|infoHash/i.test(d.getElementById("streamsContainer").innerHTML));
// player
items[0].click();
await wait(100);
t("player abre", d.getElementById("playerOverlay").classList.contains("open"));
const v = d.getElementById("videoPlayer");
t("legendas: tracks PT-BR + EN via Worker &format=vtt", [...v.querySelectorAll("track")].length === 2 && [...v.querySelectorAll("track")].every((x) => /format=vtt/.test(x.src)) && v.querySelector("track").label === "Português (Brasil)");
t("botão de legendas visível", d.getElementById("btnSubs").style.display !== "none");
// progresso
Object.defineProperty(v, "duration", { value: 6000, configurable: true }); Object.defineProperty(v, "currentTime", { value: 900, writable: true, configurable: true });
v.dispatchEvent(new w.Event("pause"));
const hist = JSON.parse(w.localStorage.getItem("streamingdenoe_history_v6") || "[]");
t("Continuar assistindo salvou resumeTime=900", hist[0] && hist[0].resumeTime === 900 && hist[0].progressPct === 15, JSON.stringify(hist[0]));
d.getElementById("closePlayerBtn").click();
t("player fecha", !d.getElementById("playerOverlay").classList.contains("open"));
d.getElementById("closeDetailBtn").click();

// continuar assistindo aparece
await waitFor(() => [...d.querySelectorAll(".section-title")].some((e) => e.textContent === "Continuar Assistindo"));
t("seção Continuar Assistindo", [...d.querySelectorAll(".section-title")].some((e) => e.textContent === "Continuar Assistindo"));

// favoritos
d.querySelector(".grid-cards .card").click(); await waitFor(() => d.getElementById("detailModal").classList.contains("open"));
d.getElementById("toggleFavDetailBtn").click();
t("favorito persistido", JSON.parse(w.localStorage.getItem("streamingdenoe_favorites_v6") || "[]").length === 1);
d.getElementById("closeDetailBtn").click();

// série
d.querySelector('[data-tab="series"]').click();
await waitFor(() => [...d.querySelectorAll(".section-title")].some((e) => /Séries nacionais/.test(e.textContent)));
d.querySelector(".grid-cards .card").click();
await waitFor(() => d.querySelectorAll(".ep-card").length);
t("guia de temporadas/episódios", d.querySelectorAll(".ep-card").length === 2 && d.querySelectorAll("#seasonPills .cat-pill").length === 2);
d.querySelectorAll("#seasonPills .cat-pill")[1].click();
t("troca de temporada", /T2 • EP 1/.test(d.querySelector(".ep-card").textContent));
d.getElementById("closeDetailBtn").click();

// TV ao vivo
d.querySelector('[data-tab="live"]').click();
await waitFor(() => d.querySelectorAll(".cat-pill").length);
const pills = [...d.querySelectorAll(".category-bar .cat-pill")].map((e) => e.textContent.replace(/ \(\d+\)/, ""));
t("7 pills (Todos + 6 categorias)", pills.length === 7 && ["Notícias", "Esportes", "Variedades", "Cultura & Educação", "Filmes & Séries", "Infantil"].every((c) => pills.includes(c)), pills.join(","));
t("cada categoria tem canais", [...d.querySelectorAll(".category-bar .cat-pill")].every((e) => !/\(0\)/.test(e.textContent)), [...d.querySelectorAll(".category-bar .cat-pill")].map((e) => e.textContent).join(","));
t("EPG nos cards", d.querySelectorAll(".epg-now-title").length > 5);
t("monograma sem emoji", /^[A-Z]{2,3}$/.test(d.querySelector(".live-ch-avatar").textContent));
// busca
d.getElementById("searchInput").value = "teste"; d.getElementById("searchBtn").click();
await waitFor(() => [...d.querySelectorAll(".section-title")].some((e) => e.textContent === "Filmes"));
t("busca com resultados PT-BR", d.querySelectorAll(".card").length >= 2);
// diag
d.getElementById("btnVerify").click(); await wait(300);
t("diagnóstico renderiza cartões", d.querySelectorAll(".diag-card").length >= 10);
// emoji
t("zero emojis na UI", !/\p{Extended_Pictographic}/u.test(d.body.textContent));
console.log("  erros de runtime:", errors.length ? errors.slice(0, 5) : "nenhum");
t("sem erros de runtime", errors.length === 0);
console.log(`ui-smoke: ${ok} ok, ${bad} falhas`);
process.exit(bad ? 1 : 0);
