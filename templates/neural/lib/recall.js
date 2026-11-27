'use strict';
// Recuperação híbrida: similaridade vetorial + conceitos + ativação por propagação no grafo,
// ponderada por força, confiança, importância, papel do agente e (pouco) recência. Somente leitura:
// a única coisa gravada é telemetria em recalls.jsonl (não altera pesos, conceitos nem relações).
const { tokenize, stem, jaccard, clamp, round, estimateTokens, snippet } = require('./util');
const { cosine } = require('./embed');
const { wrapUntrusted } = require('./security');

// O que cada papel mais precisa. Reader/Writer veem tudo; os demais recebem foco diferente.
const ROLE_WEIGHTS = {
  'product-owner': { rule: 1, decision: 0.6, task: 0.6, error: 0.25, pattern: 0.2, synthesis: 0.8, note: 0.4 },
  'tech-lead': { decision: 1, task: 0.85, rule: 0.65, pattern: 0.5, error: 0.45, synthesis: 0.8, note: 0.4 },
  architect: { decision: 1, pattern: 0.9, rule: 0.5, error: 0.45, task: 0.4, synthesis: 0.8, note: 0.4 },
  'dev-backend': { pattern: 1, error: 1, decision: 0.55, rule: 0.4, task: 0.45, synthesis: 0.7, note: 0.4 },
  'dev-frontend': { pattern: 1, error: 1, decision: 0.5, rule: 0.4, task: 0.45, synthesis: 0.7, note: 0.4 },
  designer: { pattern: 0.85, rule: 0.55, decision: 0.55, error: 0.3, task: 0.4, synthesis: 0.7, note: 0.4 },
  qa: { rule: 1, error: 1, task: 0.6, decision: 0.35, pattern: 0.3, synthesis: 0.6, note: 0.4 },
  reader: { rule: 1, decision: 1, error: 1, pattern: 1, task: 1, synthesis: 1, note: 1 },
  writer: { rule: 1, decision: 1, error: 1, pattern: 1, task: 1, synthesis: 1, note: 1 },
  broker: { rule: 0.85, decision: 0.85, error: 0.8, pattern: 0.8, task: 0.8, synthesis: 0.85, note: 0.5 },
};
const ROLE_ALIASES = { po: 'product-owner', 'product owner': 'product-owner', techlead: 'tech-lead', 'tech lead': 'tech-lead', backend: 'dev-backend', 'dev backend': 'dev-backend', frontend: 'dev-frontend', 'dev frontend': 'dev-frontend' };
const normRole = (r) => { const k = String(r || 'broker').toLowerCase().trim(); return ROLE_WEIGHTS[k] ? k : ROLE_ALIASES[k] || 'broker'; };

async function recall(engine, opts) {
  const t0 = process.hrtime.bigint();
  const { state, cfg } = engine;
  const role = normRole(opts.role);
  const roleW = ROLE_WEIGHTS[role];
  const budget = opts.budget || cfg.retrieval.budgetTokens;
  const maxK = opts.k || cfg.retrieval.maxResults;
  const hops = cfg.retrieval.hops;
  const task = String(opts.task || '');
  const qTokens = tokenize(task);
  const qSet = new Set(qTokens);

  // 1) conceitos da tarefa
  const matched = [];
  for (const c of state.concepts.values()) {
    const parts = c.label.split('-').filter(Boolean).map(stem);
    if (parts.length && parts.every((p) => qSet.has(p))) matched.push(c.id);
  }
  const matchedSet = new Set(matched);

  // 2) similaridade vetorial (se o índice existir e for compatível; senão, só lexical + grafo)
  let qv = null, vectorsOk = false;
  try {
    await engine.syncVectors();
    const [v] = await engine.provider.embed([task]);
    qv = v; vectorsOk = true;
  } catch { vectorsOk = false; }

  // Com PostgreSQL + pgvector configurado a similaridade vem do banco; se falhar, cai para o indice local.
  let pgSem = null, pgError = null;
  if (engine.pg && qv) {
    try { pgSem = new Map(engine.pg.search(qv, { provider: engine.provider.id, model: engine.provider.model, version: engine.provider.version }, 60)); } catch (e) { pgError = e.message; }
  }
  const mems = [...state.memories.values()].filter((m) => opts.includeSuspicious || !m.suspicious);
  const base = new Map(), signals = new Map();
  const memTokens = new Map();
  for (const m of mems) {
    const toks = tokenize(`${m.title} ${m.title} ${m.text}`);
    memTokens.set(m.id, toks);
    const tset = new Set(toks);
    const lexical = qSet.size ? [...qSet].filter((q) => tset.has(q)).length / qSet.size : 0;
    const hits = m.concepts.filter((c) => matchedSet.has(`c_${c}`)).length;
    const conceptHit = Math.min(1, hits / 2);
    const vm = vectorsOk && engine.vectors.items[m.id];
    const semantic = pgSem ? clamp(pgSem.get(m.id) || 0) : vm ? clamp(cosine(qv, vm.v)) : 0;
    const score = vectorsOk ? 0.45 * semantic + 0.3 * lexical + 0.25 * conceptHit : 0.55 * lexical + 0.45 * conceptHit;
    base.set(m.id, score);
    signals.set(m.id, { semantic: round(semantic, 3), lexical: round(lexical, 3), concepts: m.concepts.filter((c) => matchedSet.has(`c_${c}`)) });
  }

  // 3) propagação de ativação (spreading activation) a partir das melhores sementes
  const adj = new Map();
  const link = (a, b, e) => { if (!adj.has(a)) adj.set(a, []); adj.get(a).push({ other: b, e }); };
  for (const e of state.edges.values()) {
    if (e.rel === 'CONTRADICTS') continue; // conflito não ativa
    link(e.from, e.to, e); link(e.to, e.from, e);
  }
  const act = new Map(), via = new Map();
  const seeds = [...base.entries()].filter(([, s]) => s > 0.12).sort((a, b) => b[1] - a[1]).slice(0, 6);
  for (const [sid, s0] of seeds) {
    let frontier = [{ id: sid, a: s0, path: [] }];
    const visited = new Set([sid]);
    for (let d = 1; d <= hops; d++) {
      const next = [];
      for (const f of frontier) {
        for (const { other, e } of adj.get(f.id) || []) {
          if (visited.has(other)) continue;
          visited.add(other);
          const a = f.a * e.strength * (0.5 + 0.5 * e.confidence) * 0.6;
          if (a < 0.01) continue;
          const path = [...f.path, { edge: e.id, rel: e.rel, strength: e.strength, from: f.id }];
          if (state.memories.has(other)) {
            act.set(other, (act.get(other) || 0) + a);
            if (!via.has(other) || via.get(other).a < a) via.set(other, { a, seed: sid, path });
          }
          next.push({ id: other, a, path });
        }
      }
      frontier = next;
    }
  }

  // 4) pontuação final: ativação x confiança x importância x papel x recência x contradições
  const openOld = new Set([...state.contradictions.values()].filter((c) => c.status === 'open').map((c) => c.a));
  const now = engine.now().getTime();
  const cands = [];
  for (const m of mems) {
    const raw = (base.get(m.id) || 0) + (act.get(m.id) || 0);
    if (raw <= 0.02) continue;
    const ageDays = Math.max(0, (now - Date.parse(m.updatedAt)) / 86400000);
    const rw = roleW[m.kind] == null ? 0.4 : roleW[m.kind];
    const flags = [];
    let f = (0.5 + 0.5 * m.confidence) * (0.7 + 0.3 * m.importance) * rw * (1 + 0.1 * Math.exp(-ageDays / 180));
    if (openOld.has(m.id)) { f *= 0.5; flags.push('contradita: ver memoria mais recente'); }
    if (m.orphaned) { f *= 0.6; flags.push('fonte removida do Markdown'); }
    if (m.suspicious) flags.push('suspeita de injecao');
    cands.push({ m, score: round(raw * f, 4), flags, rw });
  }
  cands.sort((a, b) => b.score - a.score);

  // 5) sem redundância + 6) limite de tokens
  const picked = [];
  let used = 0;
  for (const c of cands) {
    if (picked.length >= maxK) break;
    const toks = memTokens.get(c.m.id);
    // Memorias em contradicao aberta sao quase iguais de proposito: mostrar o par e o que importa.
    const clash = [...state.contradictions.values()].some((x) => x.status === 'open'
      && ((x.a === c.m.id && picked.some((p) => p.m.id === x.b)) || (x.b === c.m.id && picked.some((p) => p.m.id === x.a))));
    if (!clash) {
      if (picked.some((p) => jaccard(memTokens.get(p.m.id), toks) > 0.8)) continue;
      const vA = engine.vectors && engine.vectors.items[c.m.id];
      if (picked.some((p) => vA && engine.vectors.items[p.m.id] && cosine(vA.v, engine.vectors.items[p.m.id].v) > 0.93)) continue;
    }
    const sg = signals.get(c.m.id);
    const why = [];
    if (sg.semantic > 0.2) why.push(`similaridade ${sg.semantic}`);
    if (sg.lexical > 0) why.push(`termos da tarefa ${sg.lexical}`);
    if (sg.concepts.length) why.push(`conceitos: ${sg.concepts.join(', ')}`);
    const v = via.get(c.m.id);
    if (v && v.a > 0.02) {
      const seed = state.memories.get(v.seed);
      why.push(`ativado via ${v.path.map((p) => `${p.rel} (forca ${p.strength})`).join(' > ')} a partir de "${seed ? seed.title : v.seed}"`);
    }
    why.push(`papel ${role}: peso ${c.rw} para ${c.m.kind}`);
    let text = null;
    for (const max of [c.m.kind === 'rule' || c.m.kind === 'decision' ? 520 : 380, 180]) {
      const src = c.m.source ? `${c.m.source.path}#${c.m.source.anchor}` : 'sem fonte';
      const body = `[${c.m.kind}] ${c.m.title} (${src}) conf ${round(c.m.confidence, 2)}${c.flags.length ? ` | ${c.flags.join('; ')}` : ''}\n   ${snippet(c.m.text, max)}`;
      if (used + estimateTokens(body) <= budget) { text = body; break; }
    }
    if (!text) { if (picked.length) break; continue; }
    used += estimateTokens(text);
    picked.push({ ...c, text, why, pathUsed: v ? v.path : [] });
  }

  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const block = picked.length
    ? `Memoria relevante para ${role} (${picked.length} itens, ~${used} tokens, ${vectorsOk ? 'vetorial+grafo' : 'lexical+grafo'}):\n` +
      picked.map((p, i) => `${i + 1}. ${p.text}\n   porque: ${p.why.join(' | ')}`).join('\n')
    : '';
  if (opts.telemetry !== false && engine.store) {
    try {
      engine.store.appendRecall({ ts: new Date().toISOString(), session: opts.session || process.env.CLAUDE_SESSION_ID || 'sem-sessao', role, task: task.slice(0, 160), ids: picked.map((p) => p.m.id), why: Object.fromEntries(picked.map((p) => [p.m.id, p.why.slice(0, 4)])), paths: Object.fromEntries(picked.filter((p) => p.pathUsed && p.pathUsed.length).map((p) => [p.m.id, p.pathUsed.map((x) => x.edge)])), ms: round(ms, 1), tokens: used, vectors: vectorsOk, backend: pgSem ? 'pgvector' : 'local' });
    } catch { /* telemetria nunca derruba a tarefa */ }
  }
  return {
    role, budget, tokens: used, ms: round(ms, 1), vectors: vectorsOk, backend: pgSem ? 'pgvector' : 'local', pgError,
    items: picked.map((p) => ({ id: p.m.id, kind: p.m.kind, title: p.m.title, source: p.m.source, score: p.score, confidence: p.m.confidence, flags: p.flags, why: p.why, path: p.pathUsed })),
    text: block ? wrapUntrusted(block) : '',
  };
}

module.exports = { recall, ROLE_WEIGHTS, normRole };
