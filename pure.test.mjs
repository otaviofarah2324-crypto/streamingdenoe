import fs from "node:fs";
const src = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const body = src.split("/* NOE-PURE:BEGIN")[1].split("/* NOE-PURE:END */")[0].replace(/^[^\n]*\n/, "");
const NOE = new Function(body + "; return NOE;")();
let ok = 0, bad = 0;
const t = (n, c) => { c ? ok++ : (bad++, console.log("FAIL", n)); };

// streams
const raw = [
  { name: "Torrent", infoHash: "abc", fileIdx: 1 },
  { name: "Magnet", url: "magnet:?xt=urn:btih:abc" },
  { name: "Torrent file", url: "https://x.org/a.torrent" },
  { name: "YT", ytId: "abc" },
  { name: "Ext", externalUrl: "https://x.org" },
  { name: "FTP", url: "ftp://x.org/a.mp4" },
  { name: "WebStreamr EN", title: "Movie 1080p", url: "https://a.org/1.mp4" },
  { name: "Nuvio", title: "Filme Dublado PT-BR 720p", url: "https://a.org/2.m3u8" },
  { name: "Leg", title: "Filme legendado PT 1080p", url: "https://a.org/3.mp4" },
  { name: "Flag", title: "Filme \u{1F1E7}\u{1F1F7} 1080p", url: "https://a.org/4.mp4" }
];
const f = NOE.filterHttpStreams(raw);
t("p2p bloqueados", f.blocked.length === 6 && f.playable.length === 4);
t("nenhum magnet/infoHash passa", f.playable.every((s) => !s.infoHash && !/^magnet:/.test(s.url)));
const sorted = NOE.sortStreams(f.playable);
t("PT-BR dublado no topo", sorted[0].title.includes("Dublado") || sorted[0].title.includes("\u{1F1E7}\u{1F1F7}"));
t("EN por último", sorted[sorted.length - 1].name === "WebStreamr EN");

// legendas
const subs = NOE.pickSubtitles([
  { id: 1, url: "u/en", lang: "eng" }, { id: 2, url: "u/por", lang: "por" }, { id: 3, url: "u/pob", lang: "pob" }, { id: 4, url: "u/fr", lang: "fra" }, { id: 5, url: "u/por", lang: "por" }
]);
t("subs: pob primeiro, dedupe, fr descartado", subs[0].lang === "pob" && subs[1].lang === "por" && subs.length === 3 && subs[2].lang === "eng");

// urls
t("stremioUrl série", NOE.stremioUrl("https://x.org/manifest.json", "stream", "series", "tt1:1:2") === "https://x.org/stream/series/tt1:1:2.json");
t("catalogUrl extra", NOE.catalogUrl("https://x.org", "movie", "tmdb.language", { genre: "Portuguese" }) === "https://x.org/catalog/movie/tmdb.language/genre=Portuguese.json");
t("manifest stremio://", NOE.normalizeManifestUrl("stremio://x.org") === "https://x.org/manifest.json");
t("workerApiUrl vtt", NOE.workerApiUrl("https://w.dev/", "https://a/b.srt", { vtt: true }).endsWith("&format=vtt"));
t("workerPortalUrl", NOE.workerPortalUrl("https://w.dev", "https://esportevip.com/ao-vivo?x=1") === "https://w.dev/p/https/esportevip.com/ao-vivo?x=1");

// m3u
const m3u = `#EXTM3U
#EXTINF:-1 tvg-id="CNNBrasil.br" tvg-name="CNN, Brasil" group-title="News",CNN Brasil
#EXTVLCOPT:http-referrer=https://cnnbrasil.com.br/
https://s.example/cnn.m3u8
#EXTINF:-1 tvg-id="Gloob.br" group-title="Kids",Gloob HD
http://1.2.3.4/gloob.m3u8
#EXTINF:-1 group-title="Sports",SporTV
https://s.example/sportv.m3u8
#EXTINF:-1 group-title="Documentary",Canal Futura
https://s.example/futura.m3u8
#EXTINF:-1 group-title="Movies",Telecine Pipoca
https://s.example/tc.m3u8
#EXTINF:-1 group-title="General",Rede Qualquer
https://s.example/q.m3u8`;
const ch = NOE.parseM3u(m3u);
t("m3u: 6 canais", ch.length === 6);
t("m3u: título com vírgula em tvg-name", ch[0].title === "CNN Brasil" && ch[0].tvgId === "CNNBrasil.br");
t("m3u: referer vlcopt", ch[0].headers && ch[0].headers.Referer === "https://cnnbrasil.com.br/");
t("m3u: 6 categorias distintas", new Set(ch.map((c) => c.category)).size === 6 && ch.every((c) => NOE.CATEGORIES.includes(c.category)));

// xmltv
const now = Date.parse("2026-12-18T15:10:00-03:00");
const xml = `<?xml version="1.0"?><tv>
<channel id="CNNBrasil.br"><display-name>CNN Brasil</display-name></channel>
<programme start="20261218150000 -0300" stop="20261218160000 -0300" channel="CNNBrasil.br"><title lang="pt">Jornal &amp; Debate</title><desc>Ao vivo</desc></programme>
<programme start="20261218160000 -0300" stop="20261218170000 -0300" channel="CNNBrasil.br"><title>Próximo</title></programme>
<programme start="20261101100000 -0300" stop="20261101110000 -0300" channel="CNNBrasil.br"><title>Antigo</title></programme></tv>`;
const px = NOE.parseXmltv(xml, { now });
t("xmltv: 3 programas lidos, 2 na janela", px.totalProgrammes === 3 && px.map.get("cnnbrasil").length === 2);
const e = NOE.epgFor(px.map, { title: "CNN Brasil", epgId: "CNNBrasil.br", category: "Notícias" }, now);
t("epg: agora + a seguir (XMLTV)", e.source === "XMLTV" && e.now.title === "Jornal & Debate" && e.next.title === "Próximo");
const fb = NOE.epgFor(new Map(), { title: "X", category: "Esportes" }, now);
t("epg fallback horário PT-BR", fb.source === "Grade PT-BR" && fb.now.stop === fb.next.start && fb.now.start <= now && fb.now.stop > now);

// progresso
let h = NOE.updateProgress([], { id: "tt1", name: "A" }, 600, 6000, 1);
t("progresso salva resumeTime", h[0].resumeTime === 600 && h[0].progressPct === 10);
h = NOE.updateProgress(h, { id: "tt1", name: "A" }, 5900, 6000, 2);
t("progresso >=95% remove da lista", h.length === 0);
t("progresso ignora vídeos curtos", NOE.updateProgress([], { id: "x" }, 5, 20).length === 0);

// d-pad
const grid = [{ l: 0, t: 0, r: 100, b: 100 }, { l: 120, t: 0, r: 220, b: 100 }, { l: 0, t: 120, r: 100, b: 220 }, { l: 120, t: 120, r: 220, b: 220 }];
t("dpad →", NOE.nextFocus(grid, 0, "ArrowRight") === 1);
t("dpad ↓", NOE.nextFocus(grid, 1, "ArrowDown") === 3);
t("dpad ←", NOE.nextFocus(grid, 3, "ArrowLeft") === 2);
t("dpad ↑", NOE.nextFocus(grid, 2, "ArrowUp") === 0);
t("dpad borda → -1", NOE.nextFocus(grid, 1, "ArrowRight") === -1);
console.log(`pure: ${ok} ok, ${bad} falhas`); process.exit(bad ? 1 : 0);
