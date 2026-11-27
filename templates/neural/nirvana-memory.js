#!/usr/bin/env node
'use strict';
// Nirvana Neural Memory - CLI. Somente a stdlib do Node (>= 18). Opcional: o Nirvana funciona sem isto.
//
//   node nirvana-memory.js recall  --role architect --task "melhorar autenticacao" [--budget 1200] [--json]
//   node nirvana-memory.js index   --as writer
//   node nirvana-memory.js ingest  --as writer --file experiencia.json
//   node nirvana-memory.js reinforce --as writer --edge s_ab12 --evidence test_passed:suite/auth --reason "..."
//   node nirvana-memory.js contradict --as writer --old m_a --new m_b --reason "..."
//   node nirvana-memory.js explain <edge-id|memory-id>   |   stats   |   events --tail 20   |   status
//   node nirvana-memory.js query "autenticacao"  |  strong  |  contradictions  |  serve [--port 7077]
//   node nirvana-memory.js consolidate --as writer [--apply sinteses.json]  |  pg-sync --as writer  |  pg-status
//
// Escrita exige --as writer (o Writer e o unico papel que grava). Leitura (recall/explain/stats) e livre.
// Codigos de saida: 0 ok | 2 uso | 3 papel sem permissao de escrita | 4 erro do motor.
const fs = require('fs');
const path = require('path');
const { NeuralMemory, WriterOnlyError } = require('./lib/memory');
const { recall } = require('./lib/recall');
const G = require('./lib/graph');

function parse(argv) {
  const o = { _: [], evidence: [], source: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const bool = ['json', 'include-suspicious', 'help', 'allow-remote', 'no-open'].includes(k);
      const v = bool ? true : argv[++i];
      if (k === 'evidence' || k === 'source') o[k].push(v); else o[k] = v;
    } else o._.push(a);
  }
  return o;
}

const parseEvidence = (list) => list.flatMap((s) => String(s).split(',')).filter(Boolean).map((s) => {
  const i = s.indexOf(':');
  if (i < 1) throw new Error(`evidencia mal formada "${s}" (use tipo:referencia, ex.: test_passed:suite/auth)`);
  return { kind: s.slice(0, i), ref: s.slice(i + 1) };
});

const out = (o, human) => process.stdout.write((o.json ? JSON.stringify(human.json, null, 2) : human.text) + '\n');

async function main(argv) {
  const o = parse(argv);
  const cmd = o._[0];
  if (!cmd || o.help) {
    process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n') + '\n');
    return cmd ? 0 : 2;
  }
  const root = path.resolve(o.root || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const mem = new NeuralMemory(root);
  const actor = o.as;

  switch (cmd) {
    case 'status': {
      const s = mem.stats();
      out(o, { json: { engine: 'ok', root, ...s }, text: `Neural Memory: ok | modo ${s.mode} | provider ${s.index.provider}/${s.index.model} | ${s.memories} memorias, ${s.connections} conexoes, ${s.events} eventos` });
      return 0;
    }
    case 'stats': {
      const s = mem.stats();
      out(o, { json: s, text: [
        `Memorias: ${s.memories} | Conceitos: ${s.concepts} | Conexoes: ${s.connections}`,
        `Reforcadas: ${s.reinforced} | Enfraquecidas: ${s.weakened} | Inferidas sem confirmacao: ${s.inferred}`,
        `Contradicoes abertas: ${s.openContradictions} | Suspeitas de injecao: ${s.suspicious} | Orfas: ${s.orphaned}`,
        `Recuperacoes: ${s.recalls} (media ${s.recalledPerSession} memorias/sessao, ${s.avgRecallMs == null ? 'n/d' : s.avgRecallMs + ' ms'})`,
        `Indice: ${s.index.provider}/${s.index.model}@${s.index.version} | ${s.index.vectors} vetores, ${s.index.pending} pendentes | compativel: ${s.index.compatible}`,
        `Eventos: ${s.events} | ultimo: ${s.lastEventAt || 'nunca'} | ultima consolidacao: ${s.lastConsolidation || 'nunca'}`,
      ].join('\n') });
      return 0;
    }
    case 'recall': {
      if (!o.task) throw usage('recall exige --task "<texto>"');
      const r = await recall(mem, { task: o.task, role: o.role, budget: o.budget ? Number(o.budget) : undefined, k: o.k ? Number(o.k) : undefined, session: o.session, includeSuspicious: !!o['include-suspicious'] });
      out(o, { json: r, text: r.text || '(nenhuma memoria relevante encontrada)' });
      return 0;
    }
    case 'explain': {
      const id = o._[1];
      if (!id) throw usage('explain exige um id de conexao (s_...) ou memoria (m_...)');
      if (mem.state.edges.has(id)) { const e = mem.explainEdge(id); out(o, { json: e.edge, text: e.text }); return 0; }
      const m = mem.state.memories.get(id);
      if (!m) throw new Error(`id desconhecido: ${id}`);
      const edges = [...mem.state.edges.values()].filter((e) => e.from === id || e.to === id);
      out(o, { json: { memory: m, edges }, text: [`[${m.kind}] ${m.title} (${m.id})`, `fonte: ${m.source ? `${m.source.path}#${m.source.anchor}` : 'n/d'} | confianca ${m.confidence} | importancia ${m.importance}${m.suspicious ? ' | SUSPEITA' : ''}`, 'conexoes:', ...edges.map((e) => `  ${e.id} ${e.rel} forca ${e.strength}${e.inferred ? ' (inferida)' : ''}`)].join('\n') });
      return 0;
    }
    case 'events': {
      const n = Number(o.tail || 20);
      const ev = mem.store.readEvents().slice(-n);
      out(o, { json: ev, text: ev.map((e) => `${e.ts} ${e.type} [${e.actor}] ${e.reason}`).join('\n') || '(sem eventos)' });
      return 0;
    }
    case 'index': {
      const r = await mem.indexSources(actor, o.source.length ? o.source : undefined);
      out(o, { json: r, text: `Indexado: ${r.files} arquivos | novos ${r.created}, atualizados ${r.updated}, sem mudanca ${r.unchanged}, orfaos ${r.orphaned}, suspeitos ${r.flagged}, com segredo redigido ${r.redacted}${r.embedError ? `\nAviso: embeddings indisponiveis (${r.embedError}); recuperacao segue lexical+grafo.` : ''}` });
      return 0;
    }
    case 'ingest': {
      if (!o.file) throw usage('ingest exige --file <json> (ou - para stdin)');
      const raw = o.file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path.resolve(root, o.file), 'utf8');
      const items = [].concat(JSON.parse(raw));
      const res = [];
      for (const it of items) res.push(await mem.ingest(it, actor));
      out(o, { json: res, text: res.map((r) => `${r.status} ${r.id} (${r.edges.length} conexoes${r.suspicious ? ', SUSPEITA' : ''}${r.redacted.length ? `, segredos redigidos: ${r.redacted.join(',')}` : ''})`).join('\n') });
      return 0;
    }
    case 'reinforce': case 'weaken': {
      if (!o.edge) throw usage(`${cmd} exige --edge <id>`);
      if (!o.evidence.length) throw usage(`${cmd} exige --evidence tipo:ref (ex.: ${cmd === 'reinforce' ? 'test_passed' : 'test_failed'}:suite/auth)`);
      requireW(actor);
      const edge = mem.state.edges.get(o.edge);
      if (!edge) throw new Error(`conexao inexistente: ${o.edge}`);
      const r = mem.reinforce(o.edge, parseEvidence(o.evidence), o.reason, actor);
      out(o, { json: r, text: r.changed ? `${edge.rel}: forca ${r.before} -> ${r.after} (motivo registrado)` : `sem mudanca: ${r.why}` });
      return 0;
    }
    case 'contradict': {
      if (!o.old || !o.new) throw usage('contradict exige --old <id> --new <id> --reason "..."');
      const r = mem.contradict(o.old, o.new, o.reason, actor);
      out(o, { json: r, text: r.status === 'detected' ? `contradicao registrada (${r.id}); a memoria antiga foi reavaliada, nao apagada` : 'contradicao ja estava aberta' });
      return 0;
    }
    case 'decay': {
      const n = mem.applyDecay(actor);
      out(o, { json: { weakened: n }, text: `decaimento: ${n} conexoes enfraquecidas (politica memory.plasticity.decay)` });
      return 0;
    }
    case 'query': {
      const term = o.q || o._.slice(1).join(' ');
      if (!term) throw usage('query exige um termo: query "autenticacao"');
      const hits = G.search(mem, term, 8);
      const detail = hits.slice(0, 3).map((h) => G.nodeDetail(mem, h.id)).filter(Boolean);
      out(o, { json: { hits, detail }, text: hits.length ? [
        `"${term}": ${hits.length} resultados`,
        ...hits.map((h) => `  [${h.kind}] ${h.label} (${h.id})`),
        ...detail.flatMap((d) => [`\n> ${d.title || d.label}`, ...d.links.slice(0, 5).map((l) => `    ${l.rel} ${l.direction === 'out' ? '->' : '<-'} ${l.otherLabel} (forca ${l.strength}${l.inferred ? ', inferida' : ''})`)]),
      ].join('\n') : `nada encontrado para "${term}"` });
      return 0;
    }
    case 'strong': {
      const list = G.strongest(mem, Number(o.n || 10));
      out(o, { json: list, text: list.map((e) => `${e.strength.toFixed(2)}  ${e.fromLabel} --${e.rel}--> ${e.toLabel}  (${e.reinforcements} reforcos${e.inferred && !e.reinforcements ? ', inferida' : ''}) ${e.id}`).join('\n') || '(sem conexoes)' });
      return 0;
    }
    case 'contradictions': {
      const list = G.contradictions(mem);
      out(o, { json: list, text: list.map((c) => `[${c.status}] "${c.aTitle}" contradita por "${c.bTitle}" - ${c.reason} (${c.id})`).join('\n') || '(nenhuma contradicao registrada)' });
      return 0;
    }
    case 'consolidate': {
      const apply = o.apply ? [].concat(JSON.parse(fs.readFileSync(path.resolve(root, o.apply), 'utf8'))) : [];
      const r = await mem.consolidate(actor, { apply });
      const pg = mem.pg ? mem.syncPg() : null;
      out(o, { json: { ...r, pg }, text: [
        `Redundantes: ${r.redundant.length} | Candidatas a contradicao: ${r.contradictionCandidates.length} | Padroes recorrentes: ${r.recurring.length} | Decaimento: ${r.decayed} | Sinteses aplicadas: ${r.synthesized.length}`,
        ...r.redundant.map((x) => `  redundante: "${x.titles[0]}" ~ "${x.titles[1]}" (${x.similarity})`),
        ...r.contradictionCandidates.map((x) => `  REVISAR: "${x.titles[0]}" x "${x.titles[1]}" - ${x.why} [${x.a} ${x.b}]`),
        ...r.recurring.map((x) => `  recorrente: "${x.concept}" em ${x.count} erros -> candidato a sintese [${x.memories.join(' ')}]`),
        'Candidatos NAO sao afirmados: o Writer decide e registra com contradict / consolidate --apply.',
      ].join('\n') });
      return 0;
    }
    case 'pg-sync': {
      requireW(actor);
      if (!mem.pg) throw new Error('PostgreSQL nao configurado: use memory.mode="hybrid" e memory.postgres no state.json');
      await mem.syncVectors().catch(() => {});
      const r = mem.syncPg();
      if (r.error) throw new Error(r.error);
      out(o, { json: r, text: `PostgreSQL sincronizado (novos): ${r.events} eventos, ${r.memories} memorias, ${r.edges} conexoes, ${r.embeddings} embeddings` });
      return 0;
    }
    case 'pg-status': {
      if (!mem.pg) { out(o, { json: { configured: false }, text: 'PostgreSQL: nao configurado' }); return 0; }
      try { const s = mem.pg.status(); out(o, { json: { configured: true, ...s }, text: `PostgreSQL ok | pgvector ${s.pgvector} | ${s.memories} memorias, ${s.edges} conexoes, ${s.embeddings} embeddings, ${s.events} eventos` }); return 0; }
      catch (e) { out(o, { json: { configured: true, error: e.message }, text: `PostgreSQL indisponivel: ${e.message}` }); return 0; }
    }
    case 'serve': {
      const { start } = require('./lib/server');
      const s = await start(root, { port: o.port == null ? 7077 : Number(o.port), host: o.host, allowRemote: !!o['allow-remote'], token: o.token });
      process.stdout.write(`Nirvana Brain: ${s.url}\n(somente leitura; Ctrl+C para encerrar)\n`);
      if (!o['no-open']) { /* abrir o navegador fica a cargo do usuario/skill */ }
      await new Promise(() => {}); // fica no ar
      return 0;
    }
    default: throw usage(`comando desconhecido: ${cmd}`);
  }
}

const usage = (m) => Object.assign(new Error(m), { code: 'EUSAGE' });
const requireW = (a) => { if (a !== 'writer') throw new WriterOnlyError(a); };

main(process.argv.slice(2)).then((c) => process.exit(c)).catch((e) => {
  process.stderr.write(`nirvana-memory: ${e.message}\n`);
  process.exit(e.code === 'EUSAGE' ? 2 : e.code === 'EWRITER' ? 3 : 4);
});
