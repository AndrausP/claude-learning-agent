'use strict';
// Lê Markdown (a fonte de verdade) e produz entradas + conceitos. Determinístico, sem LLM.
const path = require('path');
const { slug, strip, tokenize } = require('./util');

const KIND_BY_FILE = [
  [/errors?-aprendidos/i, 'error'],
  [/patterns?\.md$/i, 'pattern'],
  [/business-rules/i, 'rule'],
  [/decisions?\.md$/i, 'decision'],
  [/[\\/]tasks[\\/]/i, 'task'],
];
const IMPORTANCE = { rule: 0.9, decision: 0.8, error: 0.7, pattern: 0.6, task: 0.5, synthesis: 0.7, note: 0.4 };

const kindOf = (file) => { for (const [re, k] of KIND_BY_FILE) if (re.test(file)) return k; return 'note'; };

// Divide em entradas por cabeçalho (## ou ###). Sem cabeçalhos: arquivo inteiro vira uma entrada.
function splitMarkdown(text, file) {
  const lines = String(text).replace(/\r/g, '').split('\n');
  const entries = [];
  let cur = null;
  const seen = new Map();
  const push = () => {
    if (!cur) return;
    const body = cur.lines.join('\n').trim();
    if (body.length >= 20 || (cur.title && body.length >= 8)) {
      let a = slug(cur.title) || 'entrada';
      const n = seen.get(a) || 0;
      seen.set(a, n + 1);
      if (n) a += `-${n + 1}`;
      entries.push({ anchor: a, title: cur.title, body });
    }
  };
  let inFence = false;
  for (const ln of lines) {
    if (/^```/.test(ln)) inFence = !inFence;
    const h = !inFence && ln.match(/^(#{2,3})\s+(.+?)\s*$/);
    if (h) { push(); cur = { title: h[2].replace(/[`*_]/g, ''), lines: [] }; continue; }
    if (!cur) cur = { title: '', lines: [] };
    cur.lines.push(ln);
  }
  push();
  if (entries.length === 1 && !entries[0].title) entries[0].title = path.basename(file, path.extname(file));
  return entries.filter((e) => e.title || e.body);
}

// Conceitos = termos que carregam significado: `código`, palavras do título, Capitalizadas, frequentes.
function conceptsOf(title, body, max = 8) {
  const score = new Map();
  const add = (term, w) => {
    const t = slug(term);
    if (t.length < 3 || t.length > 40) return;
    score.set(t, (score.get(t) || 0) + w);
  };
  for (const m of body.matchAll(/`([^`\n]{2,40})`/g)) add(m[1], 3);
  for (const t of tokenize(title)) add(t, 2.5);
  for (const m of strip(`${title}\n${body}`).matchAll(/\b([A-Z][a-zA-Z0-9]{2,}(?:\.[A-Za-z0-9]+)*)\b/g)) add(m[1], 1.2);
  const freq = new Map();
  for (const t of tokenize(body)) freq.set(t, (freq.get(t) || 0) + 1);
  for (const [t, n] of freq) if (n >= 2) add(t, Math.min(2, 0.5 * n));
  return [...score.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([t]) => t);
}

module.exports = { splitMarkdown, conceptsOf, kindOf, IMPORTANCE };
