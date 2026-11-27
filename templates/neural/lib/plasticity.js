'use strict';
// Plasticidade: fortalece e enfraquece associações com EVIDÊNCIAS verificáveis.
// Não confunda: força da conexão (strength) != confiança (confidence) != importância (importance)
// != uso (useCount, derivado das recuperações) != ativação (efêmera, calculada por consulta).
const { clamp, round } = require('./util');

// Quanto cada tipo de evidência vale. "repetition" vale ZERO: repetir uma informação não a prova.
const EVIDENCE_SCORES = {
  test_passed: 1,
  user_confirmed: 1,
  corroborated: 0.6, // confirmada por fonte independente
  test_failed: -1,
  user_rejected: -1,
  contradicted: -1,
  decay: -0.1, // política de decaimento (opt-in)
  repetition: 0,
};

const DEFAULTS = { learningRate: 0.1, rule: 'linear', min: 0, max: 1, decay: { enabled: false, rate: 1, floor: 0.05, idleDays: 90 } };

function config(c = {}) {
  return { ...DEFAULTS, ...c, decay: { ...DEFAULTS.decay, ...(c.decay || {}) } };
}

// Regras de atualização (a fórmula é configurável).
const RULES = {
  linear: (old, lr, score) => old + lr * score,
  // saturante: mudanças menores perto dos extremos (evita travar em 0 ou 1)
  saturating: (old, lr, score) => (score >= 0 ? old + lr * score * (1 - old) : old + lr * score * old),
};

function validateEvidence(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('evidencia obrigatoria: informe pelo menos {kind, ref}');
  return list.map((e) => {
    if (!e || !(e.kind in EVIDENCE_SCORES)) throw new Error(`tipo de evidencia invalido: ${e && e.kind} (validos: ${Object.keys(EVIDENCE_SCORES).join(', ')})`);
    if (!e.ref || !String(e.ref).trim()) throw new Error(`evidencia "${e.kind}" precisa de "ref" (teste, commit, task ou aprovacao)`);
    const weight = e.weight == null ? 1 : clamp(Number(e.weight), 0, 1);
    return { kind: e.kind, ref: String(e.ref), note: e.note ? String(e.note) : '', weight };
  });
}

// Calcula a mudança SEM gravar. Devolve null se nada muda (e o porquê).
function plan(edge, rawEvidence, reason, cfgIn) {
  const cfg = config(cfgIn);
  const evidence = validateEvidence(rawEvidence);
  const used = new Set((edge.evidence || []).map((e) => `${e.kind}|${e.ref}`));
  const fresh = evidence.filter((e) => !used.has(`${e.kind}|${e.ref}`));
  if (!fresh.length) return { changed: false, why: 'evidencia ja registrada nesta conexao (reforco idempotente)' };
  const score = fresh.reduce((s, e) => s + EVIDENCE_SCORES[e.kind] * e.weight, 0);
  if (score === 0) return { changed: false, why: 'sem valor probatorio: repeticao nao fortalece uma associacao' };
  const rule = RULES[cfg.rule] || RULES.linear;
  const after = round(clamp(rule(edge.strength, cfg.learningRate, score), cfg.min, cfg.max));
  if (after === edge.strength) return { changed: false, why: `forca ja esta no limite (${edge.strength})` };
  return {
    changed: true,
    type: score > 0 ? 'SynapseStrengthened' : 'SynapseWeakened',
    data: { id: edge.id, before: edge.strength, after, evidenceScore: round(score), learningRate: cfg.learningRate, rule: cfg.rule, evidence: fresh },
    reason: reason || fresh.map((e) => `${e.kind}:${e.ref}`).join(', '),
  };
}

// Decaimento opt-in: enfraquece conexões ociosas, com piso. NUNCA apaga conhecimento.
function planDecay(edges, nowMs, cfgIn) {
  const cfg = config(cfgIn);
  if (!cfg.decay.enabled) return [];
  const out = [];
  for (const e of edges) {
    const idle = (nowMs - Date.parse(e.updatedAt)) / 86400000;
    if (idle < cfg.decay.idleDays || e.strength <= cfg.decay.floor) continue;
    const after = round(Math.max(cfg.decay.floor, e.strength - cfg.learningRate * cfg.decay.rate));
    if (after >= e.strength) continue;
    out.push({
      type: 'SynapseWeakened',
      data: { id: e.id, before: e.strength, after, evidenceScore: EVIDENCE_SCORES.decay, learningRate: cfg.learningRate, rule: 'decay', evidence: [{ kind: 'decay', ref: `idle-${Math.floor(idle)}d`, note: 'politica de decaimento', weight: 1 }] },
      reason: `decaimento: ${Math.floor(idle)} dias sem reforco (piso ${cfg.decay.floor})`,
    });
  }
  return out;
}

module.exports = { EVIDENCE_SCORES, plan, planDecay, config, validateEvidence, DEFAULTS };
