'use strict';
// Persistência: log de eventos append-only (fonte do grafo) + vetores (índice derivado).
// O estado do grafo é sempre o "fold" dos eventos: auditável, reconstruível e idempotente.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

class Store {
  constructor(root) {
    this.root = path.resolve(root);
    this.dir = path.join(this.root, '.claude', 'neural');
    this.eventsFile = path.join(this.dir, 'events.jsonl'); // memória: só o Writer anexa
    this.recallsFile = path.join(this.dir, 'recalls.jsonl'); // telemetria: qualquer papel anexa; não altera a memória
    this.vectorsFile = path.join(this.dir, 'vectors.json'); // derivado: pode ser apagado e reconstruído
    this.lockFile = path.join(this.dir, '.lock');
  }

  ensure() { fs.mkdirSync(this.dir, { recursive: true }); }
  exists() { return fs.existsSync(this.eventsFile); }

  readJsonl(file) {
    if (!fs.existsSync(file)) return [];
    const out = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* linha truncada por queda: ignorada */ }
    }
    return out;
  }

  readEvents() { return this.readJsonl(this.eventsFile); }
  readRecalls() { return this.readJsonl(this.recallsFile); }

  withLock(fn) {
    this.ensure();
    const start = Date.now();
    for (;;) {
      try { fs.closeSync(fs.openSync(this.lockFile, 'wx')); break; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try { if (Date.now() - fs.statSync(this.lockFile).mtimeMs > 15000) fs.unlinkSync(this.lockFile); } catch { /* corrida benigna */ }
        if (Date.now() - start > 5000) throw new Error('memoria bloqueada por outro processo (lock em .claude/neural/.lock)');
        sleep(25);
      }
    }
    try { return fn(); } finally { try { fs.unlinkSync(this.lockFile); } catch { /* já removido */ } }
  }

  append(events) {
    if (!events.length) return;
    this.withLock(() => fs.appendFileSync(this.eventsFile, events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
  }

  appendRecall(rec) {
    this.ensure();
    fs.appendFileSync(this.recallsFile, JSON.stringify(rec) + '\n');
  }

  readVectors() {
    try { return JSON.parse(fs.readFileSync(this.vectorsFile, 'utf8')); } catch { return null; }
  }

  writeVectors(obj) {
    this.ensure();
    const tmp = this.vectorsFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, this.vectorsFile);
  }
}

const eventId = () => `e_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
function makeEvent(type, actor, data, reason, ts) {
  return { id: eventId(), ts: ts || new Date().toISOString(), type, actor, reason: reason || '', data };
}

// ---------- fold: eventos -> estado ----------
function emptyState() {
  return { memories: new Map(), concepts: new Map(), edges: new Map(), contradictions: new Map(), consolidations: [], eventCount: 0, lastEventAt: null };
}

function fold(events) {
  const s = emptyState();
  for (const ev of events) apply(s, ev);
  return s;
}

function apply(s, ev) {
  const d = ev.data || {};
  s.eventCount++;
  s.lastEventAt = ev.ts;
  switch (ev.type) {
    case 'MemoryIngested':
    case 'MemoryUpdated': {
      const prev = s.memories.get(d.id);
      s.memories.set(d.id, {
        id: d.id, kind: d.kind, title: d.title, text: d.text, source: d.source || null, hash: d.hash,
        concepts: d.concepts || [], importance: d.importance, confidence: prev && ev.type === 'MemoryUpdated' ? Math.min(prev.confidence, d.confidence) : d.confidence,
        suspicious: !!d.suspicious, redacted: d.redacted || [], orphaned: false,
        createdAt: prev ? prev.createdAt : ev.ts, updatedAt: ev.ts, derivedFrom: d.derivedFrom || null,
      });
      for (const c of d.concepts || []) {
        if (!s.concepts.has(c)) s.concepts.set(c, { id: `c_${c}`, label: c, createdAt: ev.ts });
      }
      break;
    }
    case 'MemoryOrphaned': { const m = s.memories.get(d.id); if (m) m.orphaned = true; break; }
    case 'MemoryReassessed': { const m = s.memories.get(d.id); if (m) { m.confidence = d.after; m.updatedAt = ev.ts; } break; }
    case 'SynapseCreated':
      s.edges.set(d.id, {
        id: d.id, from: d.from, to: d.to, rel: d.rel, strength: d.strength, confidence: d.confidence,
        evidence: d.evidence || [], reinforcements: 0, weakenings: 0, inferred: !!d.inferred,
        createdAt: ev.ts, updatedAt: ev.ts, history: [],
      });
      break;
    case 'SynapseStrengthened':
    case 'SynapseWeakened': {
      const e = s.edges.get(d.id);
      if (!e) break;
      e.strength = d.after;
      e.updatedAt = ev.ts;
      if (ev.type === 'SynapseStrengthened') e.reinforcements++; else e.weakenings++;
      (d.evidence || []).forEach((x) => e.evidence.push(x));
      e.history.push({ ts: ev.ts, type: ev.type, before: d.before, after: d.after, reason: ev.reason, evidence: d.evidence || [] });
      break;
    }
    case 'ContradictionDetected': s.contradictions.set(d.id, { id: d.id, a: d.a, b: d.b, reason: ev.reason, status: 'open', ts: ev.ts }); break;
    case 'ContradictionResolved': { const c = s.contradictions.get(d.id); if (c) { c.status = 'resolved'; c.resolution = ev.reason; } break; }
    case 'MemoryConsolidated': s.consolidations.push({ id: d.id, from: d.from, ts: ev.ts, reason: ev.reason }); break;
    default: break; // tipos futuros: ignorados (compatibilidade para frente)
  }
}

module.exports = { Store, makeEvent, fold, apply, emptyState };
