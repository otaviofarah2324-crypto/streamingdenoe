export default {
  async fetch(request) {
    const reqUrl = new URL(request.url);

    // 1. Resposta imediata para Preflight CORS (OPTIONS)
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders()
      });
    }

    const targetUrl = reqUrl.searchParams.get('url');
    if (!targetUrl) {
      return new Response('OmniStream CORS Proxy ativo. Uso: ?url=https://...', {
        status: 400,
        headers: corsHeaders({ 'Content-Type': 'text/plain; charset=utf-8' })
      });
    }

    let parsedTarget;
    try {
      parsedTarget = new URL(targetUrl);
    } catch {
      return new Response('URL de destino inválida.', {
        status: 400,
        headers: corsHeaders()
      });
    }

    // 2. Monta cabeçalhos compatíveis com servidores IPTV/CDN
    const upstreamHeaders = new Headers();
    upstreamHeaders.set(
      'User-Agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    );
    upstreamHeaders.set('Accept', '*/*');
    upstreamHeaders.set('Referer', `${parsedTarget.origin}/`);

    if (request.headers.has('Range')) {
      upstreamHeaders.set('Range', request.headers.get('Range'));
    }

    try {
      const upstreamRes = await fetch(parsedTarget.toString(), {
        method: request.method,
        headers: upstreamHeaders,
        redirect: 'follow'
      });

      const finalUrl = upstreamRes.url || parsedTarget.toString();
      const contentType = (upstreamRes.headers.get('Content-Type') || '').toLowerCase();
      const isM3u8 =
        contentType.includes('mpegurl') ||
        contentType.includes('x-mpegurl') ||
        finalUrl.toLowerCase().includes('.m3u8');

      // 3. Se for manifesto .m3u8, reescreve segmentos (.ts/.m4s) e sub-playlists
      if (isM3u8 && upstreamRes.ok) {
        const rawManifest = await upstreamRes.text();
        const workerOrigin = `${reqUrl.origin}${reqUrl.pathname}`;
        const rewritten = rewriteHlsManifest(rawManifest, finalUrl, workerOrigin);

        return new Response(rewritten, {
          status: upstreamRes.status,
          headers: corsHeaders({
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          })
        });
      }

      // 4. Se for segmento de vídeo (.ts, .mp4, .aac) ou chave, faz streaming direto
      const responseHeaders = corsHeaders();
      const passthroughHeaders = ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges'];
      for (const h of passthroughHeaders) {
        const val = upstreamRes.headers.get(h);
        if (val) responseHeaders.set(h, val);
      }

      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        headers: responseHeaders
      });
    } catch (err) {
      return new Response(`Erro ao acessar stream de origem: ${err.message}`, {
        status: 502,
        headers: corsHeaders()
      });
    }
  }
};

function rewriteHlsManifest(manifestText, baseUrl, workerBase) {
  const wrapUrl = (rawUri) => {
    try {
      const absolute = new URL(rawUri.trim(), baseUrl).toString();
      return `${workerBase}?url=${encodeURIComponent(absolute)}`;
    } catch {
      return rawUri;
    }
  };

  return manifestText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      // Reescreve atributos URI="..." em tags como #EXT-X-KEY, #EXT-X-MEDIA e #EXT-X-MAP
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${wrapUrl(uri)}"`);
      }

      // Reescreve linhas de URL de segmentos ou sub-playlists
      return wrapUrl(trimmed);
    })
    .join('\n');
}

function corsHeaders(extra = {}) {
  const headers = new Headers(extra);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Allow-Headers', '*');
  headers.set('Access-Control-Expose-Headers', '*');
  return headers;
}