'use strict';
// Utilidades sem dependências (somente a stdlib do Node).
const crypto = require('crypto');

const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');
const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const round = (x, n = 4) => Math.round(x * 10 ** n) / 10 ** n;
const estimateTokens = (s) => Math.ceil(String(s).length / 4);

const STOP = new Set(('a o os as um uma uns umas de do da dos das em no na nos nas por para com sem sob sobre entre ate e ou mas que se ' +
  'como foi era ser sao esta estao ter tem tinha ao aos pela pelo pelas pelos isso isto esse essa este esta aquele aquela ja nao sim mais ' +
  'muito pouco quando onde qual quais cada todo toda todos todas the an and or but of to in on at for with without from by is are was were ' +
  'be been being it its this that these those as if then else when where which who whom how what why not no yes can will would should could ' +
  'has have had do does did also into out up down over under').split(/\s+/));

const strip = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '');
const slug = (s) => strip(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// Tokens normalizados: minúsculas, sem acento, sem stopwords, com stem leve (plural e sufixos comuns).
function stem(t) {
  if (t.length > 5 && /(coes|oes)$/.test(t)) return t.replace(/(coes|oes)$/, 'cao');
  if (t.length > 4 && /ies$/.test(t)) return t.slice(0, -3) + 'y';
  if (t.length > 4 && /s$/.test(t) && !/(ss|us|is)$/.test(t)) return t.slice(0, -1);
  return t;
}
function tokenize(text) {
  const out = [];
  for (const raw of strip(text).toLowerCase().split(/[^a-z0-9_.+#-]+/)) {
    const t = raw.replace(/^[._+#-]+|[._+#-]+$/g, '');
    if (t.length < 2 || STOP.has(t)) continue;
    out.push(stem(t));
  }
  return out;
}

const jaccard = (a, b) => {
  const A = new Set(a), B = new Set(b);
  if (!A.size && !B.size) return 0;
  let i = 0;
  for (const x of A) if (B.has(x)) i++;
  return i / (A.size + B.size - i);
};

// Corta num limite de caracteres, preferindo o fim de frase.
function snippet(text, max) {
  const t = String(text).replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const dot = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  return (dot > max * 0.5 ? cut.slice(0, dot + 1) : cut.replace(/\s+\S*$/, '')) + ' [...]';
}

module.exports = { sha1, clamp, round, estimateTokens, tokenize, stem, jaccard, slug, strip, snippet };
