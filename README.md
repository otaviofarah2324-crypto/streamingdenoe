# Streaming de Noé v7

| Arquivo | Onde vai |
|---|---|
| `index.html` | GitHub Pages (`otaviofarah2324-crypto/streamingdenoe`, raiz) |
| `worker.js` + `wrangler.toml` | Cloudflare Worker `streamingdenoe` |
| `validate-streamingdenoe.mjs` | rodar na sua máquina (Node >= 18) |

## Deploy do Worker
- Painel (Quick Edit): cole o conteúdo de `worker.js` e clique em *Deploy*.
- CLI: `npm i` e depois `npx wrangler deploy`.
- Não defina a variável `NOE_ALLOW_PRIVATE` em produção (existe só para testes locais).

## Validação
```
npm i
npm run validate                 # produção + internet
npm run validate:offline         # só estático/unitário/UI
npm run validate:interactive     # + checklist manual (TV/D-Pad)
npm run test:local               # workerd local + upstream simulado
```
Resultado **WARN** = serviço externo inacessível no momento; **FAIL** = defeito.

## Limitações conhecidas
- Portais SPA com roteador no cliente (React Router etc.) podem não funcionar sob o prefixo `/p/...`.
- Portais atrás de Cloudflare Turnstile/WAF não podem ser proxiados por `workers.dev`: o player detecta e oferece janela limpa.
- `caches.default` pode ser no-op em `workers.dev`; o Worker mantém um cache em memória por isolate como reforço.
