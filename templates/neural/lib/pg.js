'use strict';
// Backend opcional PostgreSQL + pgvector. Fala com o banco pelo cliente `psql` (sem driver npm).
// O log de eventos continua sendo a fonte do grafo; o banco é um espelho consultável + busca vetorial
// compartilhável entre máquinas. Tudo é idempotente (ON CONFLICT) e NUNCA apaga linhas.
//
// memory.postgres:
//   "psql": "psql"  |  ["docker","exec","-i","meu-pg","psql"]   (comando, string ou lista)
//   "args": ["-U","postgres","-d","nirvana"]                     (ou "url": "postgresql://...")
//   A senha vem do ambiente (PGPASSWORD), nunca do state.json.
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const lit = (s) => (s == null ? 'NULL' : `'${String(s).replace(/\0/g, '').replace(/'/g, "''")}'`);
const num = (n) => (Number.isFinite(Number(n)) ? String(Number(n)) : 'NULL');
const bool = (b) => (b ? 'true' : 'false');
const vec = (a) => `'[${a.map((x) => Number(x)).join(',')}]'::vector`;
const chunks = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };

class PgBackend {
  constructor(cfg, root, runner) {
    this.cfg = cfg || {};
    const cmd = [].concat(this.cfg.psql || 'psql');
    this.cmd = cmd[0];
    this.pre = cmd.slice(1);
    this.args = this.cfg.url ? [this.cfg.url] : (this.cfg.args || []);
    // Isolamento: cada projeto tem o seu "project" (hash do caminho), nada vaza entre projetos.
    this.project = this.cfg.project || crypto.createHash('sha1').update(path.resolve(root)).digest('hex').slice(0, 12);
    this.runner = runner || ((sql) => this._spawn(sql));
    this.ready = false;
  }

  _spawn(sql) {
    const r = spawnSync(this.cmd, [...this.pre, ...this.args, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-F', '\t'], { input: sql, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: process.env });
    if (r.error) throw new Error(`nao consegui executar "${this.cmd}": ${r.error.message}`);
    if (r.status !== 0) throw new Error(`psql falhou: ${String(r.stderr || '').trim().split('\n').slice(-2).join(' ').replace(/postgres(ql)?:\/\/\S+/gi, 'postgresql://***')}`);
    return r.stdout;
  }

  exec(sql) { return this.runner(`SET standard_conforming_strings = on;\n${sql}`); }

  ensureSchema() {
    if (this.ready) return;
    this.exec(`
CREATE EXTENSION IF NOT EXISTS vector;
CREATE SCHEMA IF NOT EXISTS nirvana;
CREATE TABLE IF NOT EXISTS nirvana.events (project text, id text, ts timestamptz, type text, actor text, reason text, data jsonb, PRIMARY KEY (project, id));
CREATE TABLE IF NOT EXISTS nirvana.memories (project text, id text, kind text, title text, body text, source text, hash text, confidence real, importance real, suspicious boolean, orphaned boolean, updated_at timestamptz, PRIMARY KEY (project, id));
CREATE TABLE IF NOT EXISTS nirvana.edges (project text, id text, from_id text, to_id text, rel text, strength real, confidence real, reinforcements int, weakenings int, inferred boolean, updated_at timestamptz, PRIMARY KEY (project, id));
CREATE TABLE IF NOT EXISTS nirvana.embeddings (project text, memory_id text, provider text, model text, version text, dim int, hash text, embedding vector, PRIMARY KEY (project, memory_id, provider, model, version));
CREATE INDEX IF NOT EXISTS embeddings_model_idx ON nirvana.embeddings (project, provider, model, version, dim);
`);
    this.ready = true;
  }

  // Espelha o estado do motor. Devolve quantas linhas NOVAS entraram (0 numa segunda execução).
  sync(engine) {
    this.ensureSchema();
    const p = lit(this.project);
    const out = { events: 0, memories: 0, edges: 0, embeddings: 0 };
    const count = (txt) => String(txt).split('\n').filter((l) => l.trim()).length;

    for (const c of chunks(engine.store.readEvents(), 200)) {
      const rows = c.map((e) => `(${p},${lit(e.id)},${lit(e.ts)},${lit(e.type)},${lit(e.actor)},${lit(e.reason)},${lit(JSON.stringify(e.data || {}))}::jsonb)`);
      out.events += count(this.exec(`INSERT INTO nirvana.events VALUES ${rows.join(',')} ON CONFLICT (project, id) DO NOTHING RETURNING id;`));
    }
    for (const c of chunks([...engine.state.memories.values()], 100)) {
      const rows = c.map((m) => `(${p},${lit(m.id)},${lit(m.kind)},${lit(m.title)},${lit(m.text)},${lit(m.source ? `${m.source.path}#${m.source.anchor}` : null)},${lit(m.hash)},${num(m.confidence)},${num(m.importance)},${bool(m.suspicious)},${bool(m.orphaned)},${lit(m.updatedAt)})`);
      out.memories += count(this.exec(`INSERT INTO nirvana.memories VALUES ${rows.join(',')} ON CONFLICT (project, id) DO UPDATE SET kind=EXCLUDED.kind, title=EXCLUDED.title, body=EXCLUDED.body, source=EXCLUDED.source, hash=EXCLUDED.hash, confidence=EXCLUDED.confidence, importance=EXCLUDED.importance, suspicious=EXCLUDED.suspicious, orphaned=EXCLUDED.orphaned, updated_at=EXCLUDED.updated_at WHERE nirvana.memories.hash IS DISTINCT FROM EXCLUDED.hash OR nirvana.memories.confidence IS DISTINCT FROM EXCLUDED.confidence OR nirvana.memories.orphaned IS DISTINCT FROM EXCLUDED.orphaned RETURNING id;`));
    }
    for (const c of chunks([...engine.state.edges.values()], 100)) {
      const rows = c.map((e) => `(${p},${lit(e.id)},${lit(e.from)},${lit(e.to)},${lit(e.rel)},${num(e.strength)},${num(e.confidence)},${num(e.reinforcements)},${num(e.weakenings)},${bool(e.inferred)},${lit(e.updatedAt)})`);
      out.edges += count(this.exec(`INSERT INTO nirvana.edges VALUES ${rows.join(',')} ON CONFLICT (project, id) DO UPDATE SET strength=EXCLUDED.strength, confidence=EXCLUDED.confidence, reinforcements=EXCLUDED.reinforcements, weakenings=EXCLUDED.weakenings, updated_at=EXCLUDED.updated_at WHERE nirvana.edges.strength IS DISTINCT FROM EXCLUDED.strength OR nirvana.edges.reinforcements IS DISTINCT FROM EXCLUDED.reinforcements OR nirvana.edges.weakenings IS DISTINCT FROM EXCLUDED.weakenings RETURNING id;`));
    }
    const vec0 = engine.vectors;
    if (vec0 && vec0.meta) {
      const m = vec0.meta;
      const items = Object.entries(vec0.items).filter(([id]) => engine.state.memories.has(id));
      for (const c of chunks(items, 50)) {
        const rows = c.map(([id, it]) => `(${p},${lit(id)},${lit(m.provider)},${lit(m.model)},${lit(m.version)},${num(it.v.length)},${lit(it.hash)},${vec(it.v)})`);
        out.embeddings += count(this.exec(`INSERT INTO nirvana.embeddings VALUES ${rows.join(',')} ON CONFLICT (project, memory_id, provider, model, version) DO UPDATE SET embedding=EXCLUDED.embedding, hash=EXCLUDED.hash, dim=EXCLUDED.dim WHERE nirvana.embeddings.hash IS DISTINCT FROM EXCLUDED.hash RETURNING memory_id;`));
      }
    }
    return out;
  }

  // Busca por similaridade de cosseno, restrita ao projeto e ao MESMO modelo/versão/dimensão.
  search(queryVec, meta, k = 50) {
    this.ensureSchema();
    const q = vec(queryVec);
    const txt = this.exec(`SELECT memory_id, round((1 - (embedding <=> ${q}))::numeric, 5) FROM nirvana.embeddings WHERE project=${lit(this.project)} AND provider=${lit(meta.provider)} AND model=${lit(meta.model)} AND version=${lit(meta.version)} AND dim=${num(queryVec.length)} ORDER BY embedding <=> ${q} LIMIT ${num(k)};`);
    return String(txt).split('\n').filter((l) => l.trim()).map((l) => { const [id, s] = l.split('\t'); return [id, Number(s)]; });
  }

  status() {
    this.ensureSchema();
    const p = lit(this.project);
    const t = this.exec(`SELECT (SELECT count(*) FROM nirvana.memories WHERE project=${p}), (SELECT count(*) FROM nirvana.edges WHERE project=${p}), (SELECT count(*) FROM nirvana.embeddings WHERE project=${p}), (SELECT count(*) FROM nirvana.events WHERE project=${p}), (SELECT extversion FROM pg_extension WHERE extname='vector');`).trim().split('\t');
    return { project: this.project, memories: +t[0], edges: +t[1], embeddings: +t[2], events: +t[3], pgvector: t[4] };
  }
}

module.exports = { PgBackend, lit };
