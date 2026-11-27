'use strict';
// NeuralMemory: memória associativa sobre o Markdown existente.
//  - Fonte de verdade: docs/knowledge/*.md (nunca alterada aqui).
//  - Log de eventos append-only -> grafo (memórias, conceitos, sinapses com força e evidências).
//  - Índice vetorial derivado, vinculado a modelo e versão.
// Só o Writer grava. Os demais papéis consultam (recall) e propõem.
const fs = require('fs');
const path = require('path');
const { Store, makeEvent, fold, apply } = require('./store');
const { sha1, clamp, round, slug } = require('./util');
const { splitMarkdown, conceptsOf, kindOf, IMPORTANCE } = require('./extract');
const { redact, detectInjection, safeProjectPath } = require('./security');
const { getProvider, metaOf, cosine } = require('./embed');
const plasticity = require('./plasticity');
const { PgBackend } = require('./pg');

const REL_TYPES = ['DEPENDS_ON', 'CAUSED_BY', 'SOLVED_BY', 'RELATED_TO', 'CONTRADICTS', 'IMPLEMENTED_IN', 'LEARNED_FROM', 'BELONGS_TO'];
const DEFAULT_SOURCES = ['docs/knowledge', 'docs/decisions.md', 'docs/tasks'];

const DEFAULTS = {
  mode: 'off', // off = comportamento original do Nirvana; local = grafo em arquivos; hybrid = local + PostgreSQL (etapa futura)
  embeddings: { provider: 'hash' },
  plasticity: { enabled: true, learningRate: 0.1, rule: 'linear', decay: { enabled: false } },
  retrieval: { budgetTokens: 1200, maxResults: 8, hops: 2, similarityThreshold: null }, // null = padrao do provider (hash: 0.40 lexical; modelos semanticos: 0.55)
};

// Aceita snake_case do state.json (learning_rate, decay_enabled) e camelCase.
function normalizeConfig(raw = {}) {
  const p = raw.plasticity || {};
  const decay = { ...(p.decay || {}) };
  if (p.decay_enabled != null) decay.enabled = !!p.decay_enabled;
  const emb = { ...DEFAULTS.embeddings, ...(raw.embeddings || {}) };
  if (emb.provider === 'local') emb.provider = 'hash';
  return {
    mode: raw.mode || DEFAULTS.mode,
    embeddings: emb,
    plasticity: {
      ...DEFAULTS.plasticity, ...p,
      learningRate: p.learningRate != null ? p.learningRate : p.learning_rate != null ? p.learning_rate : DEFAULTS.plasticity.learningRate,
      decay: { ...DEFAULTS.plasticity.decay, ...decay },
    },
    retrieval: { ...DEFAULTS.retrieval, ...(raw.retrieval || {}) },
    postgres: raw.postgres || null,
  };
}

function readConfig(root, override) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'state.json'), 'utf8')).memory || {}; } catch { /* sem state.json: defaults */ }
  return normalizeConfig({ ...raw, ...(override || {}) });
}

class WriterOnlyError extends Error {
  constructor(actor) { super(`somente o Writer grava na memoria (papel recebido: "${actor || 'nenhum'}")`); this.code = 'EWRITER'; }
}
const requireWriter = (actor) => { if (actor !== 'writer') throw new WriterOnlyError(actor); };

const edgeId = (from, rel, to) => {
  const pair = rel === 'RELATED_TO' ? [from, to].sort() : [from, to];
  return `s_${sha1([pair[0], rel, pair[1]].join('|')).slice(0, 12)}`;
};

class NeuralMemory {
  constructor(root, opts = {}) {
    this.root = path.resolve(root);
    this.store = new Store(this.root);
    this.cfg = readConfig(this.root, opts.config);
    this.provider = opts.provider || getProvider(this.cfg.embeddings);
    this.now = opts.now || (() => new Date());
    this.vectors = null;
    // PostgreSQL + pgvector: so no modo "hybrid" e com memory.postgres configurado. Opcional.
    this.pg = opts.pg || (this.cfg.mode === 'hybrid' && this.cfg.postgres ? new PgBackend(this.cfg.postgres, this.root) : null);
    this.state = fold(this.store.readEvents());
  }

  // Espelha o grafo no PostgreSQL. Nunca lanca: falha do banco nao pode derrubar o Nirvana.
  syncPg() {
    if (!this.pg) return { skipped: 'postgres nao configurado (memory.mode=hybrid + memory.postgres)' };
    try { return this.pg.sync(this); } catch (e) { return { error: e.message }; }
  }

  reload() { this.state = fold(this.store.readEvents()); return this; }
  _ts() { return this.now().toISOString(); }

  // Persiste e aplica ao estado em memória. Um evento = um fato auditável.
  _emit(type, actor, data, reason) {
    const ev = makeEvent(type, actor, data, reason, this._ts());
    this.store.append([ev]);
    apply(this.state, ev);
    return ev;
  }

  // ---------- escrita (Writer) ----------
  async ingest(item, actor) {
    requireWriter(actor);
    const kind = item.kind || 'note';
    const srcPath = item.source && item.source.path ? item.source.path.replace(/\\/g, '/') : null;
    if (srcPath) safeProjectPath(this.root, srcPath);
    const t = redact(item.title || '');
    const x = redact(item.text || '');
    if (!t.text.trim() && !x.text.trim()) throw new Error('memoria vazia: informe title ou text');
    const redacted = [...new Set([...t.found, ...x.found])];
    const injected = detectInjection(`${t.text}\n${x.text}`);
    const anchor = (item.source && item.source.anchor) || slug(t.text) || 'entrada';
    const id = item.id || `m_${sha1(srcPath ? `${srcPath}#${anchor}` : `${kind}:${slug(t.text)}`).slice(0, 12)}`;
    const hash = sha1(`${t.text}\n${x.text}`);
    const prev = this.state.memories.get(id);
    const concepts = (item.concepts && item.concepts.length ? item.concepts.map(slug) : conceptsOf(t.text, x.text)).filter(Boolean).slice(0, 12);

    let status = 'unchanged';
    if (!prev) status = 'created'; else if (prev.hash !== hash) status = 'updated';
    const edges = [];

    if (status !== 'unchanged') {
      this._emit(status === 'created' ? 'MemoryIngested' : 'MemoryUpdated', actor, {
        id, kind, title: t.text, text: x.text, hash, concepts,
        source: srcPath ? { path: srcPath, anchor } : null,
        importance: item.importance != null ? clamp(item.importance) : (IMPORTANCE[kind] || IMPORTANCE.note),
        confidence: item.confidence != null ? clamp(item.confidence) : 0.6,
        suspicious: injected.length > 0, redacted, derivedFrom: item.derivedFrom || null,
      }, item.reason || (status === 'created' ? 'registro novo' : 'conteudo da fonte mudou'));
    }
    const mem = this.state.memories.get(id);

    // Sinapses estruturais: memória -> conceito (BELONGS_TO). Idempotente por id determinístico.
    for (const c of mem.concepts) {
      const eid = edgeId(id, 'BELONGS_TO', `c_${c}`);
      if (this.state.edges.has(eid)) continue;
      this._emit('SynapseCreated', actor, {
        id: eid, from: id, to: `c_${c}`, rel: 'BELONGS_TO', strength: 0.3, confidence: 0.6, inferred: false,
        evidence: [{ kind: 'source', ref: srcPath ? `${srcPath}#${anchor}` : 'writer', note: `termo "${c}" presente no texto` }],
      }, `conceito "${c}" extraido do registro`);
      edges.push(eid);
    }

    // Relações tipadas propostas pelo Writer: exigem destino existente e evidência.
    if (!mem.suspicious) {
      for (const r of item.relations || []) edges.push(this._relate(id, r, actor));
      for (const c of item.contradicts || []) this.contradict(c.id || c, id, c.reason || item.reason, actor);
    }

    let embedError = null;
    try {
      await this.syncVectors();
      if (!mem.suspicious) edges.push(...this.inferRelated(id, actor));
    } catch (e) { embedError = e.message; } // sem vetores o Nirvana segue funcionando (recuperação lexical/grafo)
    return { id, status, edges: edges.filter(Boolean), suspicious: mem.suspicious, redacted, embedError };
  }

  _relate(fromId, r, actor) {
    if (!REL_TYPES.includes(r.rel) || r.rel === 'BELONGS_TO') throw new Error(`relacao invalida: ${r.rel} (validas: ${REL_TYPES.filter((x) => x !== 'BELONGS_TO').join(', ')})`);
    const to = r.to;
    if (!this.state.memories.has(to)) throw new Error(`destino inexistente: ${to}`);
    const ev = r.evidence;
    if (!Array.isArray(ev) || !ev.length || ev.some((e) => !e || !e.kind || !e.ref)) throw new Error('relacao exige evidencia: [{kind, ref}] (similaridade sozinha nao prova relacao)');
    const eid = edgeId(fromId, r.rel, to);
    if (this.state.edges.has(eid)) return null;
    this._emit('SynapseCreated', actor, {
      id: eid, from: fromId, to, rel: r.rel, strength: clamp(r.strength == null ? 0.3 : Math.min(r.strength, 0.5)), confidence: 0.6, inferred: false,
      evidence: ev.map((e) => ({ kind: e.kind, ref: String(e.ref), note: e.note || '' })),
    }, r.reason || `relacao ${r.rel} proposta pelo Writer com evidencia`);
    return eid;
  }

  contradict(oldId, newId, reason, actor) {
    requireWriter(actor);
    if (!reason || !String(reason).trim()) throw new Error('contradicao exige motivo');
    const a = this.state.memories.get(oldId), b = this.state.memories.get(newId);
    if (!a || !b) throw new Error('memoria inexistente na contradicao');
    if (oldId === newId) throw new Error('uma memoria nao contradiz a si mesma');
    const pairId = `x_${sha1([oldId, newId].sort().join('|')).slice(0, 12)}`;
    const cur = this.state.contradictions.get(pairId);
    if (cur && cur.status === 'open') return { status: 'unchanged', id: pairId };
    this._emit('ContradictionDetected', actor, { id: pairId, a: oldId, b: newId }, reason);
    const eid = edgeId(newId, 'CONTRADICTS', oldId);
    if (!this.state.edges.has(eid)) {
      this._emit('SynapseCreated', actor, {
        id: eid, from: newId, to: oldId, rel: 'CONTRADICTS', strength: 0.5, confidence: 0.6, inferred: false,
        evidence: [{ kind: 'writer', ref: `contradiction:${pairId}`, note: reason }],
      }, reason);
    }
    // Reavalia (nunca apaga): a memória contradita perde confiança, mas permanece com todo o histórico.
    const after = round(clamp(a.confidence - 0.3, 0.1, 1));
    if (after !== a.confidence) this._emit('MemoryReassessed', actor, { id: oldId, before: a.confidence, after }, `contradita por ${newId}: ${reason}`);
    return { status: 'detected', id: pairId };
  }

  reinforce(eid, evidence, reason, actor) {
    requireWriter(actor);
    if (this.cfg.plasticity.enabled === false) return { changed: false, why: 'plasticidade desligada em memory.plasticity.enabled' };
    const edge = this.state.edges.get(eid);
    if (!edge) throw new Error(`conexao inexistente: ${eid}`);
    const p = plasticity.plan(edge, evidence, reason, this.cfg.plasticity);
    if (!p.changed) return p;
    const ev = this._emit(p.type, actor, p.data, p.reason);
    return { changed: true, event: ev, before: p.data.before, after: p.data.after };
  }

  applyDecay(actor) {
    requireWriter(actor);
    const plans = plasticity.planDecay([...this.state.edges.values()], this.now().getTime(), this.cfg.plasticity);
    plans.forEach((p) => this._emit(p.type, actor, p.data, p.reason));
    return plans.length;
  }

  // Varre as fontes Markdown. Idempotente: reindexar sem mudanças não gera eventos.
  async indexSources(actor, sources = DEFAULT_SOURCES) {
    requireWriter(actor);
    const files = [];
    const walk = (p) => {
      let st;
      try { st = fs.statSync(p); } catch { return; }
      if (st.isDirectory()) fs.readdirSync(p).sort().forEach((f) => walk(path.join(p, f)));
      else if (/\.md$/i.test(p) && !/template/i.test(path.basename(p))) files.push(p);
    };
    for (const s of sources) walk(safeProjectPath(this.root, s));
    const seen = new Set();
    const tally = { files: files.length, created: 0, updated: 0, unchanged: 0, orphaned: 0, flagged: 0, redacted: 0 };
    let embedError = null;
    for (const f of files) {
      const rel = path.relative(this.root, f).replace(/\\/g, '/');
      const entries = splitMarkdown(fs.readFileSync(f, 'utf8'), rel);
      for (const e of entries) {
        const r = await this.ingest({ kind: kindOf(rel), title: e.title, text: e.body, source: { path: rel, anchor: e.anchor } }, actor);
        seen.add(r.id);
        tally[r.status]++;
        if (r.suspicious) tally.flagged++;
        if (r.redacted.length) tally.redacted++;
        if (r.embedError) embedError = r.embedError;
      }
    }
    const covered = sources.map((s) => s.replace(/\\/g, '/').replace(/\/$/, ''));
    for (const m of this.state.memories.values()) {
      if (!m.source || m.orphaned || seen.has(m.id)) continue;
      if (!covered.some((c) => m.source.path === c || m.source.path.startsWith(`${c}/`))) continue;
      this._emit('MemoryOrphaned', actor, { id: m.id }, 'entrada removida do Markdown de origem (preservada na memoria)');
      tally.orphaned++;
    }
    const pg = this.pg ? this.syncPg() : null;
    return { ...tally, embedError, pg };
  }

  // ---------- índice vetorial (derivado) ----------
  async syncVectors() {
    const p = this.provider;
    let vec = this.store.readVectors();
    const sameModel = vec && vec.meta && vec.meta.provider === p.id && vec.meta.model === p.model && vec.meta.version === p.version && (p.dim == null || vec.meta.dim === p.dim);
    if (!sameModel) vec = { meta: null, items: {} }; // nunca mistura embeddings de modelos diferentes
    const need = [...this.state.memories.values()].filter((m) => !vec.items[m.id] || vec.items[m.id].hash !== m.hash);
    for (let i = 0; i < need.length; i += 32) {
      const batch = need.slice(i, i + 32);
      const out = await p.embed(batch.map((m) => `${m.title}\n${m.text}`));
      batch.forEach((m, j) => { vec.items[m.id] = { hash: m.hash, v: out[j].map((x) => Math.round(x * 1e5) / 1e5) }; });
    }
    if (need.length || !vec.meta) {
      vec.meta = metaOf(p);
      if (need.length || Object.keys(vec.items).length) this.store.writeVectors(vec);
    }
    this.vectors = vec;
    return { embedded: need.length, meta: vec.meta };
  }

  // Similaridade é SINAL, não prova: só cria RELATED_TO (fraca, marcada "inferred") com dois sinais independentes.
  inferRelated(id, actor) {
    const me = this.state.memories.get(id);
    const v1 = this.vectors && this.vectors.items[id];
    if (!me || !v1) return [];
    const out = [];
    const thr = this.cfg.retrieval.similarityThreshold != null ? this.cfg.retrieval.similarityThreshold : (this.provider.id === 'hash' ? 0.4 : 0.55);
    for (const o of this.state.memories.values()) {
      if (o.id === id || o.suspicious || o.orphaned) continue;
      const v2 = this.vectors.items[o.id];
      if (!v2) continue;
      const shared = me.concepts.filter((c) => o.concepts.includes(c));
      const sim = cosine(v1.v, v2.v);
      if (shared.length < 2 || sim < thr) continue;
      const eid = edgeId(id, 'RELATED_TO', o.id);
      if (this.state.edges.has(eid)) continue;
      this._emit('SynapseCreated', actor, {
        id: eid, from: id, to: o.id, rel: 'RELATED_TO', strength: 0.15, confidence: 0.3, inferred: true,
        evidence: [{ kind: 'similarity', ref: `cos=${round(sim, 3)};conceitos=${shared.join(',')}`, note: 'inferido por similaridade + conceitos em comum; ainda sem confirmacao' }],
      }, 'inferida: similaridade semantica e conceitos compartilhados (aguarda evidencia para fortalecer)');
      out.push(eid);
    }
    return out;
  }

  // ---------- consolidação (/reflect) ----------
  // Analisa o grafo e devolve candidatos; NADA e afirmado automaticamente. O Writer (que entende o
  // texto) decide e aplica sinteses com `apply`. Os originais e suas fontes sao sempre preservados.
  async consolidate(actor, { apply } = {}) {
    requireWriter(actor);
    try { await this.syncVectors(); } catch { /* segue sem vetores */ }
    const { tokenize, jaccard } = require('./util');
    const mems = [...this.state.memories.values()].filter((m) => !m.suspicious && !m.orphaned && m.kind !== 'synthesis');
    const toks = new Map(mems.map((m) => [m.id, tokenize(`${m.title} ${m.text}`)]));
    const thr = this.cfg.retrieval.similarityThreshold != null ? this.cfg.retrieval.similarityThreshold : (this.provider.id === 'hash' ? 0.4 : 0.55);
    const openPairs = new Set([...this.state.contradictions.values()].filter((c) => c.status === 'open').map((c) => [c.a, c.b].sort().join('|')));
    const negation = /\b(nao|nunca|jamais|never|not|deprecated|obsoleto|removido|removed)\b/i;
    const nums = (t) => (String(t).match(/\b\d+(?:[.,]\d+)?\b/g) || []).join(',');
    const report = { redundant: [], contradictionCandidates: [], recurring: [], decayed: 0, synthesized: [] };

    for (let i = 0; i < mems.length; i++) {
      for (let j = i + 1; j < mems.length; j++) {
        const a = mems[i], b = mems[j];
        const va = this.vectors && this.vectors.items[a.id], vb = this.vectors && this.vectors.items[b.id];
        const sim = va && vb ? cosine(va.v, vb.v) : jaccard(toks.get(a.id), toks.get(b.id));
        const shared = a.concepts.filter((c) => b.concepts.includes(c));
        const pair = [a.id, b.id].sort().join('|');
        if (a.kind === b.kind && sim >= 0.9 && jaccard(toks.get(a.id), toks.get(b.id)) >= 0.7 && !openPairs.has(pair)) {
          report.redundant.push({ a: a.id, b: b.id, titles: [a.title, b.title], similarity: round(sim, 3) });
        }
        if (shared.length >= 3 && sim >= thr && !openPairs.has(pair)
          && (nums(a.text) !== nums(b.text) || negation.test(a.text) !== negation.test(b.text))) {
          report.contradictionCandidates.push({ a: a.id, b: b.id, titles: [a.title, b.title], sharedConcepts: shared, why: nums(a.text) !== nums(b.text) ? 'numeros diferentes sobre os mesmos conceitos' : 'uma afirma/nega e a outra nao' });
        }
      }
    }
    const byConcept = new Map();
    for (const m of mems) for (const c of m.concepts) { if (!byConcept.has(c)) byConcept.set(c, []); byConcept.get(c).push(m); }
    for (const [concept, list] of byConcept) {
      const errs = list.filter((m) => m.kind === 'error');
      if (errs.length >= 3) report.recurring.push({ concept, kind: 'error', count: errs.length, memories: errs.map((m) => m.id), titles: errs.map((m) => m.title) });
    }
    report.recurring.sort((x, y) => y.count - x.count);

    if (this.cfg.plasticity.decay.enabled) report.decayed = this.applyDecay(actor);

    for (const s of apply || []) {
      const from = [...new Set(s.from || [])].filter((id) => this.state.memories.has(id));
      if (from.length < 2) throw new Error('sintese exige pelo menos 2 memorias de origem existentes (from)');
      if (!s.title || !s.text) throw new Error('sintese exige title e text');
      const id = `m_${sha1(`synthesis|${[...from].sort().join(',')}`).slice(0, 12)}`;
      const already = this.state.consolidations.some((c) => c.id === id);
      const r = await this.ingest({
        id, kind: 'synthesis', title: s.title, text: s.text, derivedFrom: from, confidence: s.confidence != null ? s.confidence : 0.7, reason: s.reason || 'sintese de experiencias relacionadas',
        relations: from.map((f) => ({ rel: 'LEARNED_FROM', to: f, evidence: [{ kind: 'source', ref: f, note: 'memoria de origem preservada' }] })),
      }, actor);
      if (!already) this._emit('MemoryConsolidated', actor, { id, from }, s.reason || 'sintese de experiencias relacionadas');
      report.synthesized.push({ id, status: r.status, from });
    }
    return report;
  }

  // ---------- leitura ----------
  explainEdge(eid) {
    const e = this.state.edges.get(eid);
    if (!e) throw new Error(`conexao inexistente: ${eid}`);
    const label = (n) => (this.state.memories.get(n) ? this.state.memories.get(n).title : n.replace(/^c_/, ''));
    const lines = [
      `${label(e.from)} --${e.rel}--> ${label(e.to)}`,
      `forca ${e.strength} | confianca ${e.confidence} | reforcos ${e.reinforcements} | enfraquecimentos ${e.weakenings}${e.inferred ? ' | INFERIDA (nao confirmada)' : ''}`,
      `criada em ${e.createdAt}; ultima mudanca ${e.updatedAt}`,
      'evidencias:', ...e.evidence.map((x) => `  - [${x.kind}] ${x.ref}${x.note ? ` (${x.note})` : ''}`),
    ];
    if (e.history.length) lines.push('historico:', ...e.history.map((h) => `  - ${h.ts} ${h.type}: ${h.before} -> ${h.after} | ${h.reason}`));
    else lines.push('historico: sem reforcos nem enfraquecimentos ainda');
    return { edge: e, text: lines.join('\n') };
  }

  stats() {
    const s = this.state;
    const edges = [...s.edges.values()];
    const recalls = this.store.readRecalls();
    const bySession = new Map();
    for (const r of recalls) bySession.set(r.session || 'sem-sessao', (bySession.get(r.session || 'sem-sessao') || 0) + (r.ids ? r.ids.length : 0));
    const open = [...s.contradictions.values()].filter((c) => c.status === 'open');
    const vec = this.store.readVectors();
    const mems = [...s.memories.values()];
    return {
      mode: this.cfg.mode, postgres: this.pg ? { configured: true, project: this.pg.project } : { configured: false },
      memories: s.memories.size, concepts: s.concepts.size, connections: edges.length,
      reinforced: edges.filter((e) => e.reinforcements > 0).length,
      weakened: edges.filter((e) => e.weakenings > 0).length,
      inferred: edges.filter((e) => e.inferred && e.reinforcements === 0).length,
      suspicious: mems.filter((m) => m.suspicious).length,
      orphaned: mems.filter((m) => m.orphaned).length,
      openContradictions: open.length,
      recalls: recalls.length,
      recalledPerSession: bySession.size ? round([...bySession.values()].reduce((a, b) => a + b, 0) / bySession.size, 2) : 0,
      avgRecallMs: recalls.length ? round(recalls.reduce((a, r) => a + (r.ms || 0), 0) / recalls.length, 1) : null,
      events: s.eventCount, lastEventAt: s.lastEventAt, lastConsolidation: s.consolidations.length ? s.consolidations[s.consolidations.length - 1].ts : null,
      index: {
        provider: this.provider.id, model: this.provider.model, version: this.provider.version,
        vectors: vec ? Object.keys(vec.items).length : 0, pending: mems.filter((m) => !vec || !vec.items[m.id] || vec.items[m.id].hash !== m.hash).length,
        compatible: !!vec && !!vec.meta && vec.meta.model === this.provider.model && vec.meta.version === this.provider.version,
      },
    };
  }
}

module.exports = { NeuralMemory, WriterOnlyError, REL_TYPES, DEFAULT_SOURCES, normalizeConfig, readConfig, edgeId };
