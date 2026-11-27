'use strict';
// Consolidação, Brain Visualizer (servidor local) e PostgreSQL + pgvector.
// Rodar: node --test tests/neural/brain.test.js
// pgvector real: defina NIRVANA_TEST_PG com a conexao, por exemplo
//   {"psql":["docker","exec","-i","nirvana-pg-test","psql"],"args":["-U","postgres","-d","nirvana"]}
//   {"psql":"psql","args":["postgresql://postgres:test@localhost:5432/nirvana"]}
// Sem a variavel, os testes que exigem um servidor PostgreSQL sao pulados (e o resumo diz isso).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const NEURAL = path.join(__dirname, '..', '..', 'templates', 'neural');
const { NeuralMemory } = require(path.join(NEURAL, 'lib', 'memory.js'));
const { recall } = require(path.join(NEURAL, 'lib', 'recall.js'));
const { PgBackend } = require(path.join(NEURAL, 'lib', 'pg.js'));
const { start } = require(path.join(NEURAL, 'lib', 'server.js'));

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nirvana-brain-'));
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return root;
}
const DOCS = {
  'docs/knowledge/errors-aprendidos.md': `# Erros
## Timeout na API de pagamentos
A chamada ao gateway de pagamentos excedia o timeout de 5 segundos sob carga. Correcao: aumentar o timeout do gateway e adicionar retry.

## Timeout no job de relatorios
O job de relatorios excedia o timeout do banco de dados. Correcao: paginar a consulta e aumentar o timeout.

## Timeout na fila de emails
A fila de emails estourava o timeout de conexao com o broker. Correcao: ajustar o timeout e o pool de conexoes.
`,
  'docs/knowledge/patterns.md': `# Padroes
## Sessao expira em 30 minutos
A sessao do usuario expira apos 30 minutos de inatividade no portal.

## Sessao expira em 60 minutos
A sessao do usuario expira apos 60 minutos de inatividade no portal.
`,
  'docs/knowledge/business-rules.md': `# Regras
## Pagamento exige usuario verificado
Somente usuarios verificados concluem um pagamento no checkout.
`,
};
const get = (port, p, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject);
  req.end();
});
const send = (port, method, p) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}` } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  req.on('error', reject);
  req.end();
});
const stub = () => ({
  id: 'stub', model: 'stub-sem', version: '1', dim: 4,
  async embed(texts) {
    return texts.map((t) => {
      const s = t.toLowerCase();
      const v = [/pagamento|payment/.test(s) ? 1 : 0, /sessao|session/.test(s) ? 1 : 0, /fila|queue/.test(s) ? 1 : 0, 0.01];
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    });
  },
});

// ============ Consolidação (/reflect) ============
test('C1 consolidacao: acha padroes recorrentes e candidatos a contradicao SEM afirmar nada', async () => {
  const mem = new NeuralMemory(project(DOCS));
  await mem.indexSources('writer');
  const eventsBefore = mem.store.readEvents().length;
  const r = await mem.consolidate('writer');
  assert.ok(r.recurring.some((x) => x.concept === 'timeout' && x.count === 3), 'timeout aparece em 3 erros');
  const cand = r.contradictionCandidates.find((c) => c.titles.some((t) => /30 minutos/.test(t)) && c.titles.some((t) => /60 minutos/.test(t)));
  assert.ok(cand, 'sessao 30 x 60 minutos vira candidata');
  assert.match(cand.why, /numeros/);
  assert.equal(mem.state.contradictions.size, 0, 'candidatos nao viram contradicao sozinhos');
  assert.equal(mem.store.readEvents().length, eventsBefore, 'analise nao grava eventos');
  await assert.rejects(() => mem.consolidate('reader'), /Writer/);
});

test('C2 sintese preserva os originais, liga a fonte e e idempotente', async () => {
  const mem = new NeuralMemory(project(DOCS));
  await mem.indexSources('writer');
  const errs = [...mem.state.memories.values()].filter((m) => m.kind === 'error').map((m) => m.id);
  const synth = { title: 'Timeouts recorrentes: ajustar timeout e adicionar retry', text: 'Tres incidentes de timeout (pagamentos, relatorios, emails) tiveram a mesma correcao: aumentar o timeout e aplicar retry/paginacao.', from: errs };
  const r1 = await mem.consolidate('writer', { apply: [synth] });
  const id = r1.synthesized[0].id;
  assert.ok(mem.state.memories.get(id).derivedFrom.length === 3);
  for (const e of errs) assert.ok(mem.state.memories.has(e), 'original preservado');
  assert.equal([...mem.state.edges.values()].filter((e) => e.from === id && e.rel === 'LEARNED_FROM').length, 3);
  await mem.consolidate('writer', { apply: [synth] });
  const ev = mem.store.readEvents();
  assert.equal(ev.filter((e) => e.type === 'MemoryConsolidated').length, 1, 'aplicar de novo nao duplica');
  assert.equal([...mem.state.memories.values()].filter((m) => m.kind === 'synthesis').length, 1);
  await assert.rejects(() => mem.consolidate('writer', { apply: [{ title: 'x', text: 'y', from: [errs[0]] }] }), /2 memorias/);
});

// ============ Brain Visualizer (T8) ============
async function liveProject() {
  const root = project(DOCS);
  const mem = new NeuralMemory(root);
  await mem.indexSources('writer');
  return { root, mem };
}

test('T8 visualizador: o grafo servido e exatamente o grafo gravado (dados reais)', async () => {
  const { root, mem } = await liveProject();
  const srv = await start(root, { port: 0 });
  try {
    const stats = JSON.parse((await get(srv.port, '/api/stats')).body);
    assert.equal(stats.memories, mem.state.memories.size);
    assert.equal(stats.connections, mem.state.edges.size);
    const g = JSON.parse((await get(srv.port, '/api/graph?limit=800')).body);
    const memNodes = g.nodes.filter((n) => n.type === 'memory');
    assert.equal(memNodes.length, mem.state.memories.size);
    for (const n of memNodes) assert.ok(mem.state.memories.has(n.id), `no ${n.id} inexistente na memoria`);
    for (const e of g.edges) { const real = mem.state.edges.get(e.id); assert.ok(real); assert.equal(e.strength, real.strength); }
    const small = JSON.parse((await get(srv.port, '/api/graph?limit=10')).body);
    assert.ok(small.nodes.length <= 10 && small.truncated, 'carregamento progressivo respeita o limite');
    const id = memNodes[0].id;
    const focus = JSON.parse((await get(srv.port, `/api/graph?focus=${id}&depth=1`)).body);
    assert.ok(focus.nodes.some((n) => n.id === id) && focus.nodes.length < g.nodes.length, 'expansao devolve so a vizinhanca');
    const detail = JSON.parse((await get(srv.port, `/api/node?id=${id}`)).body);
    assert.equal(detail.title, mem.state.memories.get(id).title);
    const edge = [...mem.state.edges.values()][0];
    const ed = JSON.parse((await get(srv.port, `/api/edge?id=${edge.id}`)).body);
    assert.match(ed.why, /forca/);
    const html = await get(srv.port, '/');
    assert.equal(html.status, 200);
    assert.match(html.headers['content-security-policy'], /default-src 'none'/);
    assert.ok(!('access-control-allow-origin' in html.headers), 'sem CORS');
  } finally { await srv.close(); }
});

test('T8b seguranca do painel: so leitura, so local, host/origem validados, token no modo remoto', async () => {
  const { root } = await liveProject();
  await assert.rejects(() => start(root, { port: 0, host: '0.0.0.0' }), /127\.0\.0\.1/);
  const srv = await start(root, { port: 0 });
  try {
    assert.equal(srv.server.address().address, '127.0.0.1', 'escuta apenas em loopback');
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal(await send(srv.port, m, '/api/graph'), 405, `${m} deve ser recusado`);
    assert.equal((await get(srv.port, '/api/stats', { host: 'evil.example.com' })).status, 403, 'DNS rebinding');
    assert.equal((await get(srv.port, '/api/stats', { origin: 'http://evil.example.com' })).status, 403, 'origem estranha');
    assert.equal((await get(srv.port, '/api/stats', { origin: 'not a url' })).status, 403);
    assert.equal((await get(srv.port, '/../../etc/passwd')).status, 404);
    assert.equal((await get(srv.port, '/%2e%2e/%2e%2e/etc/passwd')).status, 404);
  } finally { await srv.close(); }
});

test('T8d token: sem ele ou com ele errado o painel responde 401; certo libera (query ou Bearer)', async () => {
  const { root } = await liveProject();
  const srv = await start(root, { port: 0, token: 'segredo-de-teste-123456' });
  try {
    assert.equal((await get(srv.port, '/api/stats')).status, 401);
    assert.equal((await get(srv.port, '/api/stats?token=errado-errado-errado-1')).status, 401);
    assert.equal((await get(srv.port, '/api/stats?token=curto')).status, 401);
    assert.equal((await get(srv.port, '/api/stats?token=segredo-de-teste-123456')).status, 200);
    assert.equal((await get(srv.port, '/api/stats', { authorization: 'Bearer segredo-de-teste-123456' })).status, 200);
    assert.match(srv.url, /token=segredo-de-teste-123456/);
  } finally { await srv.close(); }
});

test('T8c tempo real: o painel recebe somente eventos realmente gravados', async () => {
  const { root, mem } = await liveProject();
  const srv = await start(root, { port: 0 });
  const got = [];
  const req = http.request({ host: '127.0.0.1', port: srv.port, path: '/api/stream', headers: { host: `127.0.0.1:${srv.port}` } }, (res) => {
    let buf = '';
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /event: (\w+)/.exec(block), data = /data: (.*)/.exec(block);
        if (ev && data) got.push({ kind: ev[1], ev: JSON.parse(data[1]) });
      }
    });
  });
  req.end();
  const wait = async (pred, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (pred()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
  try {
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(got.length, 0, 'sem atividade real, nenhum evento (nada e simulado)');

    const w = new NeuralMemory(root); // outro processo gravando, como o Writer faria
    const r = await w.ingest({ kind: 'decision', title: 'Adotar fila para emails', text: 'Decidimos usar uma fila para envio de emails transacionais.' }, 'writer');
    assert.ok(await wait(() => got.some((g) => g.kind === 'memory' && g.ev.type === 'MemoryIngested' && g.ev.data.id === r.id)), 'MemoryIngested chegou ao painel');

    const edge = [...w.state.edges.values()].find((e) => e.rel === 'BELONGS_TO' && e.from === r.id);
    w.reinforce(edge.id, [{ kind: 'test_passed', ref: 'suite/fila' }], 'integracao ok', 'writer');
    assert.ok(await wait(() => got.some((g) => g.ev.type === 'SynapseStrengthened' && g.ev.data.id === edge.id && g.ev.data.after === 0.4)), 'reforco chegou com o valor real');

    await recall(w, { task: 'fila de emails', role: 'architect' });
    assert.ok(await wait(() => got.some((g) => g.kind === 'recall' && g.ev.role === 'architect')), 'recuperacao chegou');
    const rec = got.find((g) => g.kind === 'recall').ev;
    assert.ok(rec.ids.includes(r.id) && rec.why[r.id].length > 0, 'a telemetria explica por que a memoria foi escolhida');

    const g = JSON.parse((await get(srv.port, `/api/graph?focus=${r.id}&depth=1`)).body);
    assert.ok(g.nodes.some((n) => n.id === r.id), 'a nova memoria ja esta disponivel no grafo');
    const task = JSON.parse((await get(srv.port, `/api/graph?recall=${encodeURIComponent(rec.ts)}`)).body);
    assert.ok(task.nodes.some((n) => n.id === r.id), 'visao da tarefa mostra as memorias usadas');
  } finally { req.destroy(); await srv.close(); }
});

// ============ PostgreSQL + pgvector ============
test('P1 adaptador SQL: escapa valores, isola por projeto e nunca emite SQL destrutivo', async () => {
  const sqls = [];
  const root = project(DOCS);
  const pg = new PgBackend({}, root, (sql) => { sqls.push(sql); return ''; });
  const mem = new NeuralMemory(root, { provider: stub(), pg });
  await mem.ingest({ kind: 'note', title: "Robert'); DROP TABLE nirvana.memories;--", text: "Texto com 'aspas' e \\ barras sobre pagamento" }, 'writer');
  mem.syncPg();
  const all = sqls.join('\n');
  assert.ok(all.includes("Robert''); DROP TABLE nirvana.memories;--"), 'aspas simples dobradas (injecao neutralizada)');
  assert.ok(all.includes(`'${pg.project}'`), 'toda linha leva o id do projeto');
  assert.match(all, /ON CONFLICT/);
  assert.match(all, /'\[[-0-9.,e]+\]'::vector/, 'vetor como literal pgvector');
  const stmts = all.replace(/'(?:[^']|'')*'/g, "''"); // ignora o conteudo dos literais
  assert.ok(!/\b(DELETE|TRUNCATE|DROP)\b/i.test(stmts), 'nenhum DELETE/TRUNCATE/DROP em SQL gerado');
  const other = new PgBackend({}, project({}), () => '');
  assert.notEqual(other.project, pg.project, 'projetos diferentes, ids diferentes');
});

test('P2 falha do PostgreSQL nunca derruba o Nirvana: cai para o indice local', async () => {
  const root = project(DOCS);
  const broken = new PgBackend({}, root, () => { throw new Error('psql falhou: conexao recusada'); });
  const mem = new NeuralMemory(root, { provider: stub(), pg: broken });
  const idx = await mem.indexSources('writer');
  assert.match(idx.pg.error, /conexao recusada/);
  assert.equal(idx.created, 6, 'a indexacao local concluiu normalmente');
  const r = await recall(mem, { task: 'problema de pagamento', role: 'dev-backend' });
  assert.equal(r.backend, 'local');
  assert.match(r.pgError, /conexao recusada/);
  assert.ok(r.items.length > 0);
});

const PG = process.env.NIRVANA_TEST_PG ? JSON.parse(process.env.NIRVANA_TEST_PG) : null;
const pgTest = PG ? test : (name, fn) => test(name, { skip: 'defina NIRVANA_TEST_PG para testar contra um PostgreSQL com pgvector' }, fn);

pgTest('P3 PostgreSQL + pgvector reais: sincroniza, e idempotente e a busca vetorial vem do banco', async () => {
  const root = project(DOCS);
  const pg = new PgBackend(PG, root);
  pg.exec('DROP SCHEMA IF EXISTS nirvana CASCADE;'); // limpeza do ambiente de TESTE
  const mem = new NeuralMemory(root, { provider: stub(), pg, config: { mode: 'hybrid' } });
  const idx = await mem.indexSources('writer');
  assert.ok(!idx.pg.error, idx.pg && idx.pg.error);
  const st = pg.status();
  assert.equal(st.memories, mem.state.memories.size);
  assert.equal(st.edges, mem.state.edges.size);
  assert.equal(st.embeddings, mem.state.memories.size);
  assert.equal(st.events, mem.store.readEvents().length);
  assert.match(st.pgvector, /^\d/);

  const again = pg.sync(mem);
  assert.deepEqual(again, { events: 0, memories: 0, edges: 0, embeddings: 0 }, 'segunda sincronizacao nao insere nada novo');

  // a similaridade vem do banco (a busca por texto nao tem nenhuma palavra em comum)
  const r = await recall(mem, { task: 'payment gateway', role: 'dev-backend' });
  assert.equal(r.backend, 'pgvector');
  assert.ok(/pagamento/i.test(r.items[0].title), `veio: ${r.items[0] && r.items[0].title}`);

  // reforco no log chega ao banco como UPDATE, sem duplicar
  const edge = [...mem.state.edges.values()].find((e) => e.rel === 'BELONGS_TO');
  mem.reinforce(edge.id, [{ kind: 'test_passed', ref: 'suite/pg' }], 'ok', 'writer');
  const up = pg.sync(mem);
  assert.equal(up.edges, 1);
  assert.equal(pg.status().edges, mem.state.edges.size);
});

pgTest('P4 PostgreSQL real: isolamento entre projetos, modelos nao se misturam e aspas nao injetam SQL', async () => {
  const rootA = project(DOCS), rootB = project({ 'docs/knowledge/patterns.md': '## Outro projeto\nEste projeto fala de sessao e login de usuarios.\n' });
  const a = new NeuralMemory(rootA, { provider: stub(), pg: new PgBackend(PG, rootA) });
  const b = new NeuralMemory(rootB, { provider: stub(), pg: new PgBackend(PG, rootB) });
  a.pg.exec('DROP SCHEMA IF EXISTS nirvana CASCADE;');
  await a.indexSources('writer');
  await b.indexSources('writer');
  await a.ingest({ kind: 'note', title: "Robert'); DROP TABLE nirvana.memories;--", text: "Texto 'perigoso' sobre pagamento" }, 'writer');
  a.syncPg();
  const [qv] = await stub().embed(['pagamento']);
  const meta = { provider: 'stub', model: 'stub-sem', version: '1' };
  const idsA = new Set(a.pg.search(qv, meta, 100).map(([id]) => id));
  const idsB = new Set(b.pg.search(qv, meta, 100).map(([id]) => id));
  assert.ok([...idsA].every((id) => a.state.memories.has(id)), 'o projeto A so enxerga memorias dele');
  assert.ok([...idsB].every((id) => b.state.memories.has(id)), 'o projeto B so enxerga memorias dele');
  assert.equal(a.pg.search(qv, { ...meta, model: 'outro-modelo' }, 10).length, 0, 'modelo diferente nao e comparado');
  assert.equal(a.pg.search(qv, { ...meta, version: '2' }, 10).length, 0, 'versao diferente nao e comparada');
  assert.ok(a.pg.status().memories >= a.state.memories.size, 'a tabela segue existindo apos o titulo malicioso');
});
