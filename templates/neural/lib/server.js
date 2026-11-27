'use strict';
// Brain Visualizer: servidor local, SOMENTE LEITURA, sem dependências.
//  - Escuta em 127.0.0.1. Outro host só com --allow-remote e token obrigatório.
//  - Defesas: Host/Origin validados (anti DNS-rebinding/CSRF), sem CORS, CSP restrita, sem endpoints de escrita.
//  - Tempo real: acompanha events.jsonl e recalls.jsonl no disco e transmite via SSE APENAS o que
//    realmente foi gravado. Nada é simulado.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { NeuralMemory } = require('./memory');
const G = require('./graph');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const VIEWER = path.join(__dirname, '..', 'viewer');
const FILES = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };

async function start(root, opts = {}) {
  const host = opts.host || '127.0.0.1';
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (!loopback && !opts.allowRemote) throw new Error(`host "${host}" recusado: o painel so escuta em 127.0.0.1 (use --allow-remote e um token para expor, por sua conta e risco)`);
  // Token: obrigatorio fora do loopback e opcional (se informado) dentro dele.
  const token = (!loopback || opts.token) ? (opts.token || crypto.randomBytes(18).toString('hex')) : null;
  const engine = new NeuralMemory(root);
  const clients = new Set();
  const offsets = { events: 0, recalls: 0 };
  const tail = (file, key, kind) => {
    let st;
    try { st = fs.statSync(file); } catch { return; }
    if (st.size < offsets[key]) offsets[key] = 0; // arquivo recomeçou
    if (st.size === offsets[key]) return;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - offsets[key]);
    fs.readSync(fd, buf, 0, buf.length, offsets[key]);
    fs.closeSync(fd);
    const text = buf.toString('utf8');
    const complete = text.lastIndexOf('\n');
    if (complete < 0) return; // linha ainda incompleta
    offsets[key] += Buffer.byteLength(text.slice(0, complete + 1));
    for (const line of text.slice(0, complete).split('\n')) {
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (kind === 'memory') { try { engine.reload(); } catch { /* arquivo em escrita */ } }
      for (const c of clients) c.write(`event: ${kind}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
  };
  try { offsets.events = fs.statSync(engine.store.eventsFile).size; } catch { offsets.events = 0; }
  try { offsets.recalls = fs.statSync(engine.store.recallsFile).size; } catch { offsets.recalls = 0; }
  const timer = setInterval(() => {
    tail(engine.store.eventsFile, 'events', 'memory');
    tail(engine.store.recallsFile, 'recalls', 'recall');
    for (const c of clients) c.write(': ping\n\n');
  }, 700);

  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };

  const server = http.createServer((req, res) => {
    const port = server.address().port;
    const hostHdr = String(req.headers.host || '');
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
    if (loopback ? !allowedHosts.has(hostHdr) : false) { res.writeHead(403); return res.end('host invalido'); }
    const origin = req.headers.origin;
    let originHost = '';
    try { originHost = origin ? new URL(origin).host : ''; } catch { originHost = 'invalida'; }
    if (origin && !allowedHosts.has(originHost)) { res.writeHead(403); return res.end('origem invalida'); }
    if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); return res.end('somente leitura'); }
    const url = new URL(req.url, `http://${hostHdr || 'localhost'}`);
    if (token) {
      const given = url.searchParams.get('token') || (String(req.headers.authorization || '').replace(/^Bearer /, ''));
      const ok = given && given.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
      if (!ok) { res.writeHead(401); return res.end('token obrigatorio'); }
    }
    const p = url.pathname;
    if (FILES[p]) {
      const f = path.join(VIEWER, FILES[p]);
      res.writeHead(200, {
        'content-type': MIME[path.extname(f)], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      return res.end(fs.readFileSync(f));
    }
    const q = Object.fromEntries(url.searchParams);
    try {
      if (p === '/api/graph') {
        if (q.recall) { // visão "da tarefa": só o que aquela recuperação usou, com o caminho associativo
          const r = G.recalls(engine, 500).find((x) => x.ts === q.recall);
          if (!r) return json(res, 404, { error: 'recuperacao nao encontrada' });
          const ids = new Set(r.ids || []);
          for (const eids of Object.values(r.paths || {})) for (const eid of eids) { const e = engine.state.edges.get(eid); if (e) { ids.add(e.from); ids.add(e.to); } }
          return json(res, 200, { ...G.graphView(engine, { ids: [...ids].join(','), limit: 200 }), recall: r });
        }
        return json(res, 200, G.graphView(engine, q));
      }
      if (p === '/api/node') { const d = G.nodeDetail(engine, q.id); return d ? json(res, 200, d) : json(res, 404, { error: 'nao encontrado' }); }
      if (p === '/api/edge') { const d = G.edgeDetail(engine, q.id); return d ? json(res, 200, d) : json(res, 404, { error: 'nao encontrada' }); }
      if (p === '/api/search') return json(res, 200, G.search(engine, q.q || ''));
      if (p === '/api/stats') return json(res, 200, engine.stats());
      if (p === '/api/contradictions') return json(res, 200, G.contradictions(engine));
      if (p === '/api/recalls') return json(res, 200, G.recalls(engine, Number(q.n) || 30));
      if (p === '/api/events') return json(res, 200, engine.store.readEvents().slice(-(Number(q.n) || 40)).reverse());
      if (p === '/api/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write('retry: 2000\n\n');
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return undefined;
      }
    } catch (e) { return json(res, 500, { error: e.message }); }
    res.writeHead(404);
    return res.end('nao encontrado');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port == null ? 7077 : opts.port, host, () => {
      const port = server.address().port;
      resolve({
        url: `http://${loopback ? '127.0.0.1' : host}:${port}/${token ? `?token=${token}` : ''}`, port, token, server,
        close: () => { clearInterval(timer); for (const c of clients) c.end(); return new Promise((r) => server.close(r)); },
      });
    });
  });
}

module.exports = { start };
