'use strict';
// Recortes do grafo para inspeção (CLI /brain e Brain Visualizer). Somente leitura, só dados reais.
const { round } = require('./util');

const moduleOf = (m) => (m.source ? m.source.path.split('/').slice(0, 2).join('/') : 'sem fonte');

function degrees(state) {
  const deg = new Map(), maxS = new Map();
  for (const e of state.edges.values()) {
    for (const id of [e.from, e.to]) {
      deg.set(id, (deg.get(id) || 0) + 1);
      maxS.set(id, Math.max(maxS.get(id) || 0, e.strength));
    }
  }
  return { deg, maxS };
}

function memNode(m, ctx) {
  return {
    id: m.id, type: 'memory', kind: m.kind, label: m.title, group: moduleOf(m), importance: m.importance, confidence: m.confidence,
    degree: ctx.deg.get(m.id) || 0, suspicious: m.suspicious, orphaned: m.orphaned, contradicted: ctx.contradicted.has(m.id), uses: ctx.uses.get(m.id) || 0,
  };
}
const conceptNode = (c, ctx) => ({ id: c.id, type: 'concept', kind: 'concept', label: c.label, group: 'conceito', importance: 0.3, confidence: 1, degree: ctx.deg.get(c.id) || 0 });

function context(engine) {
  const { state, store } = engine;
  const uses = new Map();
  for (const r of store.readRecalls()) for (const id of r.ids || []) uses.set(id, (uses.get(id) || 0) + 1);
  const contradicted = new Set([...state.contradictions.values()].filter((c) => c.status === 'open').map((c) => c.a));
  return { ...degrees(state), uses, contradicted };
}

// Seleção progressiva: nunca o banco inteiro. Sem foco => os nós mais relevantes; com foco => vizinhança.
function graphView(engine, o = {}) {
  const { state } = engine;
  const limit = Math.max(10, Math.min(Number(o.limit) || 150, 800));
  const ctx = context(engine);
  const minStrength = Number(o.minStrength) || 0;
  const kinds = o.kinds ? new Set(String(o.kinds).split(',')) : null;
  const rels = o.rels ? new Set(String(o.rels).split(',')) : null;
  const adj = new Map();
  for (const e of state.edges.values()) {
    if (e.strength < minStrength || (rels && !rels.has(e.rel))) continue;
    for (const [a, b] of [[e.from, e.to], [e.to, e.from]]) { if (!adj.has(a)) adj.set(a, []); adj.get(a).push({ other: b, e }); }
  }

  let ids = new Set();
  const ensure = (id) => state.memories.has(id) || state.concepts.has(String(id).replace(/^c_/, '')) || String(id).startsWith('c_');
  if (o.ids) {
    for (const id of String(o.ids).split(',').filter(Boolean)) if (ensure(id)) ids.add(id);
  } else if (o.focus) {
    let frontier = [o.focus];
    ids.add(o.focus);
    for (let d = 0; d < Math.min(Number(o.depth) || 1, 3); d++) {
      const next = [];
      for (const id of frontier) for (const { other } of adj.get(id) || []) if (!ids.has(other) && ids.size < limit) { ids.add(other); next.push(other); }
      frontier = next;
    }
  } else {
    const ranked = [...state.memories.values()]
      .filter((m) => (!kinds || kinds.has(m.kind)) && (o.module ? moduleOf(m) === o.module : true) && (o.includeSuspicious || !m.suspicious))
      .map((m) => ({ m, s: 0.4 * m.importance + 0.25 * Math.min(1, (ctx.deg.get(m.id) || 0) / 8) + 0.25 * (ctx.maxS.get(m.id) || 0) + 0.1 * Math.min(1, (ctx.uses.get(m.id) || 0) / 5) }))
      .sort((a, b) => b.s - a.s || a.m.id.localeCompare(b.m.id));
    const memCap = Math.ceil(limit * 0.7);
    ranked.slice(0, memCap).forEach((r) => ids.add(r.m.id));
    if (o.concepts !== '0') {
      // conceitos ligados aos escolhidos, os mais conectados primeiro, até o limite
      const cand = new Map();
      for (const id of [...ids]) for (const { other, e } of adj.get(id) || []) if (other.startsWith('c_')) cand.set(other, (cand.get(other) || 0) + e.strength);
      [...cand.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit - ids.size).forEach(([c]) => ids.add(c));
    }
  }

  const nodes = [];
  for (const id of ids) {
    const m = state.memories.get(id);
    if (m) { if (!kinds || kinds.has(m.kind) || o.focus || o.ids) nodes.push(memNode(m, ctx)); continue; }
    const c = state.concepts.get(String(id).replace(/^c_/, ''));
    if (c && o.concepts !== '0') nodes.push(conceptNode(c, ctx));
  }
  const have = new Set(nodes.map((n) => n.id));
  const edges = [];
  for (const e of state.edges.values()) {
    if (!have.has(e.from) || !have.has(e.to) || e.strength < minStrength || (rels && !rels.has(e.rel))) continue;
    edges.push({ id: e.id, from: e.from, to: e.to, rel: e.rel, strength: e.strength, confidence: e.confidence, inferred: e.inferred, reinforcements: e.reinforcements, weakenings: e.weakenings });
  }
  const modules = [...new Set([...state.memories.values()].map(moduleOf))].sort();
  return { nodes, edges, total: { memories: state.memories.size, concepts: state.concepts.size, connections: state.edges.size }, shown: nodes.length, truncated: !o.focus && !o.ids && nodes.length < state.memories.size + state.concepts.size, modules };
}

function nodeDetail(engine, id) {
  const { state, store } = engine;
  const ctx = context(engine);
  const m = state.memories.get(id);
  const events = store.readEvents().filter((e) => e.data && (e.data.id === id || e.data.from === id || e.data.to === id || e.data.a === id || e.data.b === id)).slice(-30);
  const links = [...state.edges.values()].filter((e) => e.from === id || e.to === id).map((e) => {
    const other = e.from === id ? e.to : e.from;
    const om = state.memories.get(other);
    return { edge: e.id, rel: e.rel, direction: e.from === id ? 'out' : 'in', other, otherLabel: om ? om.title : other.replace(/^c_/, ''), strength: e.strength, inferred: e.inferred };
  }).sort((a, b) => b.strength - a.strength);
  const recalls = store.readRecalls().filter((r) => (r.ids || []).includes(id)).slice(-10).map((r) => ({ ts: r.ts, role: r.role, task: r.task, session: r.session }));
  if (m) {
    return { type: 'memory', id, kind: m.kind, title: m.title, text: m.text, source: m.source, concepts: m.concepts, confidence: m.confidence, importance: m.importance, createdAt: m.createdAt, updatedAt: m.updatedAt, suspicious: m.suspicious, orphaned: m.orphaned, redacted: m.redacted, derivedFrom: m.derivedFrom, contradicted: ctx.contradicted.has(id), uses: ctx.uses.get(id) || 0, links, events, recalls, group: moduleOf(m) };
  }
  const c = state.concepts.get(String(id).replace(/^c_/, ''));
  if (!c) return null;
  return { type: 'concept', id, label: c.label, links, memories: links.filter((l) => state.memories.has(l.other)).length, events: [], recalls: [] };
}

function edgeDetail(engine, id) {
  const e = engine.state.edges.get(id);
  if (!e) return null;
  const label = (n) => (engine.state.memories.get(n) ? engine.state.memories.get(n).title : n.replace(/^c_/, ''));
  return { ...e, fromLabel: label(e.from), toLabel: label(e.to), why: engine.explainEdge(id).text };
}

function search(engine, q, limit = 12) {
  const { tokenize } = require('./util');
  const qt = tokenize(q);
  const ql = String(q).toLowerCase().trim();
  if (!ql) return [];
  const out = [];
  for (const m of engine.state.memories.values()) {
    const hay = tokenize(`${m.title} ${m.concepts.join(' ')} ${m.text}`);
    const hit = qt.length ? qt.filter((t) => hay.includes(t)).length / qt.length : 0;
    const exact = m.title.toLowerCase().includes(ql) ? 0.6 : 0;
    if (hit + exact > 0.3) out.push({ id: m.id, type: 'memory', kind: m.kind, label: m.title, score: round(hit + exact, 3) });
  }
  for (const c of engine.state.concepts.values()) if (c.label.includes(ql.replace(/\s+/g, '-')) || ql.includes(c.label)) out.push({ id: c.id, type: 'concept', kind: 'concept', label: c.label, score: 0.5 });
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

function contradictions(engine) {
  return [...engine.state.contradictions.values()].map((c) => ({ ...c, aTitle: (engine.state.memories.get(c.a) || {}).title, bTitle: (engine.state.memories.get(c.b) || {}).title }));
}

function recalls(engine, n = 30) {
  return engine.store.readRecalls().slice(-n).reverse();
}

function strongest(engine, n = 10) {
  return [...engine.state.edges.values()].filter((e) => e.rel !== 'BELONGS_TO' || e.reinforcements > 0).sort((a, b) => b.strength - a.strength || b.reinforcements - a.reinforcements).slice(0, n).map((e) => edgeDetail(engine, e.id));
}

module.exports = { graphView, nodeDetail, edgeDetail, search, contradictions, recalls, strongest, moduleOf };
