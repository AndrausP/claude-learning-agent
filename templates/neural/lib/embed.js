'use strict';
// Providers de embedding. Cada vetor é sempre vinculado a (provider, model, version, dim):
// vetores de modelos diferentes NUNCA são comparados nem misturados.
const { tokenize } = require('./util');

const cosine = (a, b) => {
  if (!a || !b || a.length !== b.length) return 0;
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
};

function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

// Provider embutido: feature hashing de unigramas e bigramas. Zero dependências, zero download.
// É LEXICAL (palavras compartilhadas), não semântico: para semântica real use ollama ou openai-compatible.
const hashProvider = (dim = 512) => ({
  id: 'hash', model: 'hash-ngram', version: '1', dim,
  async embed(texts) {
    return texts.map((text) => {
      const toks = tokenize(text);
      const v = new Array(dim).fill(0);
      const tf = new Map();
      for (let i = 0; i < toks.length; i++) {
        tf.set(toks[i], (tf.get(toks[i]) || 0) + 1);
        if (i + 1 < toks.length) tf.set(`${toks[i]} ${toks[i + 1]}`, (tf.get(`${toks[i]} ${toks[i + 1]}`) || 0) + 0.7);
      }
      for (const [f, n] of tf) {
        const h = fnv1a(f);
        v[h % dim] += (fnv1a(`${f}#`) & 1 ? 1 : -1) * (1 + Math.log(n));
      }
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / norm);
    });
  },
});

// Local, via Ollama (http://localhost:11434). Requer um modelo de embedding já baixado.
const ollamaProvider = (cfg) => ({
  id: 'ollama', model: cfg.model || 'nomic-embed-text', version: cfg.version || 'latest', dim: null,
  async embed(texts) {
    const base = (cfg.baseUrl || 'http://localhost:11434').replace(/\/$/, '');
    const res = await fetch(`${base}/api/embed`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, input: texts }),
    });
    if (!res.ok) throw new Error(`ollama respondeu ${res.status}`);
    const j = await res.json();
    if (!Array.isArray(j.embeddings)) throw new Error('resposta do ollama sem "embeddings"');
    this.dim = j.embeddings[0] ? j.embeddings[0].length : null;
    return j.embeddings;
  },
});

// Remoto, qualquer API compatível com OpenAI /embeddings. A chave vem de uma variável de ambiente.
const openaiProvider = (cfg) => ({
  id: 'openai-compatible', model: cfg.model, version: cfg.version || '1', dim: null,
  async embed(texts) {
    const key = process.env[cfg.apiKeyEnv || 'NIRVANA_EMBEDDINGS_KEY'];
    if (!key) throw new Error(`defina a variavel ${cfg.apiKeyEnv || 'NIRVANA_EMBEDDINGS_KEY'} para usar o provider remoto`);
    if (!cfg.model) throw new Error('memory.embeddings.model e obrigatorio no provider remoto');
    const base = (cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
    const res = await fetch(`${base}/embeddings`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: cfg.model, input: texts }),
    });
    if (!res.ok) throw new Error(`provider remoto respondeu ${res.status}`);
    const j = await res.json();
    const data = (j.data || []).slice().sort((a, b) => a.index - b.index).map((d) => d.embedding);
    if (data.length !== texts.length) throw new Error('resposta de embeddings incompleta');
    this.dim = data[0].length;
    return data;
  },
});

function getProvider(cfg = {}) {
  switch ((cfg.provider || 'hash').toLowerCase()) {
    case 'hash': case 'local': return hashProvider(cfg.dim);
    case 'ollama': return ollamaProvider(cfg);
    case 'openai': case 'openai-compatible': case 'remote': return openaiProvider(cfg);
    default: throw new Error(`provider de embeddings desconhecido: ${cfg.provider}`);
  }
}
const metaOf = (p) => ({ provider: p.id, model: p.model, version: p.version, dim: p.dim });
const sameMeta = (a, b) => !!a && !!b && a.provider === b.provider && a.model === b.model && a.version === b.version && a.dim === b.dim;

module.exports = { cosine, getProvider, hashProvider, metaOf, sameMeta };
