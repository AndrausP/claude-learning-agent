'use strict';
// Nirvana Brain: visualizador do grafo associativo. Só mostra dados reais vindos do servidor local.
(() => {
  const $ = (s) => document.querySelector(s);
  const TOKEN = new URLSearchParams(location.search).get('token');
  const api = async (p, params = {}) => {
    const u = new URL(p, location.origin);
    Object.entries(params).forEach(([k, v]) => { if (v !== '' && v != null) u.searchParams.set(k, v); });
    if (TOKEN) u.searchParams.set('token', TOKEN);
    const r = await fetch(u);
    if (!r.ok) throw new Error(`${p}: ${r.status}`);
    return r.json();
  };
  // Constrói DOM sem innerHTML: todo texto vindo da memória entra por textContent.
  const h = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v; else if (k === 'style') e.style.cssText = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
    return e;
  };

  const KIND = { rule: '#a78bfa', decision: '#60a5fa', pattern: '#22d3ee', error: '#fb7185', task: '#818cf8', synthesis: '#34d399', note: '#94a3b8', concept: '#5eead4' };
  const REL = { BELONGS_TO: '#3b4366', RELATED_TO: '#38bdf8', SOLVED_BY: '#34d399', CAUSED_BY: '#fb923c', DEPENDS_ON: '#a78bfa', CONTRADICTS: '#f87171', IMPLEMENTED_IN: '#60a5fa', LEARNED_FROM: '#fbbf24' };
  const EVT = { MemoryIngested: 'Memoria criada', MemoryUpdated: 'Memoria atualizada', MemoryOrphaned: 'Fonte removida', MemoryReassessed: 'Confianca reavaliada', MemoryConsolidated: 'Memoria consolidada', SynapseCreated: 'Sinapse criada', SynapseStrengthened: 'Sinapse fortalecida', SynapseWeakened: 'Sinapse enfraquecida', ContradictionDetected: 'Contradicao detectada', ContradictionResolved: 'Contradicao resolvida', recall: 'Memoria recuperada' };

  const S = { nodes: new Map(), edges: new Map(), view: 'global', sel: null, selEdge: null, hover: null, hoverEdge: null, k: 1, tx: 0, ty: 0, alpha: 1, taskMode: null, used: new Set(), pathEdges: new Set(), meta: null, recallsList: [], t0: performance.now() };
  const cv = $('#c'), ctx = cv.getContext('2d');
  let W = 0, H = 0, dpr = 1;
  function resize() {
    dpr = window.devicePixelRatio || 1;
    W = cv.clientWidth; H = cv.clientHeight;
    cv.width = W * dpr; cv.height = H * dpr;
  }
  addEventListener('resize', resize);

  // ---------- dados ----------
  const params = () => ({ limit: $('#f-limit').value, minStrength: $('#f-str').value, module: $('#f-module').value, concepts: $('#f-concepts').checked ? '' : '0' });
  function merge(g, { reset } = {}) {
    if (reset) { S.nodes.clear(); S.edges.clear(); }
    let added = 0;
    for (const n of g.nodes) {
      let cur = S.nodes.get(n.id);
      if (!cur) {
        const nb = g.edges.map((e) => (e.from === n.id ? S.nodes.get(e.to) : e.to === n.id ? S.nodes.get(e.from) : null)).find(Boolean);
        const ang = Math.random() * Math.PI * 2, rad = nb ? 40 : 120 + Math.random() * 160;
        cur = { id: n.id, x: nb ? nb.x + Math.cos(ang) * rad : Math.cos(ang) * rad, y: nb ? nb.y + Math.sin(ang) * rad : Math.sin(ang) * rad, vx: 0, vy: 0, pulse: reset ? 0 : 1, pulseColor: '#ffffff' };
        S.nodes.set(n.id, cur); added++;
      }
      Object.assign(cur, n);
      cur.r = n.type === 'concept' ? 3.5 + Math.log(n.degree + 1) : 6 + n.importance * 6 + Math.log(n.degree + 1) * 1.6;
      cur.color = KIND[n.kind] || KIND.note;
    }
    for (const e of g.edges) { const cur = S.edges.get(e.id) || { flash: 0 }; Object.assign(cur, e); S.edges.set(e.id, cur); }
    for (const [id, e] of S.edges) if (!S.nodes.has(e.from) || !S.nodes.has(e.to)) S.edges.delete(id);
    if (added) S.alpha = Math.max(S.alpha, 0.6);
    return added;
  }
  async function load(reset = true) {
    const g = await api('/api/graph', params());
    S.meta = g;
    merge(g, { reset });
    const sel = $('#f-module');
    if (sel.options.length <= 1) g.modules.forEach((m) => sel.append(h('option', { value: m }, m)));
    if (reset) { S.tx = 0; S.ty = 0; S.k = 1; S.alpha = 1; fitSoon(); }
    hud();
    $('#empty').hidden = S.nodes.size > 0;
    if (!S.nodes.size) {
      const e = $('#empty'); e.replaceChildren(h('h3', {}, 'Nenhuma memoria ainda'), h('p', {}, 'O grafo mostra apenas o que realmente foi gravado. Rode "index --as writer" (ou deixe o Writer registrar) e os nos aparecem aqui em tempo real.'));
    }
  }
  const hud = () => {
    const t = S.meta ? S.meta.total : { memories: 0, concepts: 0, connections: 0 };
    $('#hud').replaceChildren(h('span', {}, 'Mostrando ', h('b', {}, S.nodes.size), ' de ', h('b', {}, t.memories + t.concepts), ' nos', S.meta && S.meta.truncated ? ' (limite ativo: expanda com duplo clique ou aumente o limite)' : ''));
  };

  // ---------- física ----------
  function step() {
    const nodes = [...S.nodes.values()];
    if (S.alpha < 0.005 && !S.drag) return;
    const a = S.alpha;
    for (let i = 0; i < nodes.length; i++) {
      const p = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const q = nodes[j];
        let dx = p.x - q.x, dy = p.y - q.y, d2 = dx * dx + dy * dy + 0.01;
        if (d2 > 62500) continue;
        const f = (900 * a) / d2, d = Math.sqrt(d2);
        dx = (dx / d) * f; dy = (dy / d) * f;
        p.vx += dx; p.vy += dy; q.vx -= dx; q.vy -= dy;
      }
      p.vx -= p.x * 0.012 * a; p.vy -= p.y * 0.012 * a;
    }
    for (const e of S.edges.values()) {
      const p = S.nodes.get(e.from), q = S.nodes.get(e.to);
      const dx = q.x - p.x, dy = q.y - p.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
      const rest = e.rel === 'BELONGS_TO' ? 62 : 110 - 50 * e.strength;
      const f = (d - rest) * 0.02 * (0.4 + e.strength) * a;
      const fx = (dx / d) * f, fy = (dy / d) * f;
      p.vx += fx; p.vy += fy; q.vx -= fx; q.vy -= fy;
    }
    for (const n of nodes) {
      if (n.pinned) { n.vx = n.vy = 0; continue; }
      n.vx *= 0.82; n.vy *= 0.82; n.x += n.vx; n.y += n.vy;
      const dist = Math.hypot(n.x, n.y); // limite suave: nenhum no foge para o infinito
      if (dist > 380) { n.x *= 380 / dist; n.y *= 380 / dist; }
    }
    S.alpha *= 0.992;
  }

  // Enquadra todos os nos na tela (zoom e posicao), sem alterar o layout.
  function fit() {
    const ns = [...S.nodes.values()];
    if (!ns.length) return;
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const n of ns) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y); }
    const w = Math.max(x1 - x0, 80) + 140, hh = Math.max(y1 - y0, 80) + 140;
    S.k = Math.max(0.25, Math.min(W / w, H / hh, 1.5));
    S.tx = -((x0 + x1) / 2) * S.k; S.ty = -((y0 + y1) / 2) * S.k;
  }
  let fitT = null;
  const fitSoon = (ms = 3200) => { clearTimeout(fitT); fitT = setTimeout(fit, ms); };

  // ---------- desenho ----------
  const toScreen = (x, y) => [x * S.k + W / 2 + S.tx, y * S.k + H / 2 + S.ty];
  const toWorld = (sx, sy) => [(sx - W / 2 - S.tx) / S.k, (sy - H / 2 - S.ty) / S.k];
  const visible = (n) => true && n;
  function draw(now) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const t = (now - S.t0) / 1000;
    const hot = S.sel || S.hover;
    const neigh = new Set();
    if (hot) for (const e of S.edges.values()) { if (e.from === hot) neigh.add(e.to); if (e.to === hot) neigh.add(e.from); }
    for (const e of S.edges.values()) {
      const p = S.nodes.get(e.from), q = S.nodes.get(e.to);
      const [x1, y1] = toScreen(p.x, p.y), [x2, y2] = toScreen(q.x, q.y);
      const col = REL[e.rel] || '#556';
      const dim = hot && e.from !== hot && e.to !== hot && !S.pathEdges.has(e.id);
      const on = S.selEdge === e.id || S.hoverEdge === e.id || S.pathEdges.has(e.id);
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
      ctx.lineWidth = Math.max(0.6, (0.6 + e.strength * 4.2) * Math.min(S.k, 1.6)) + (on ? 1.5 : 0) + e.flash * 3;
      ctx.strokeStyle = col;
      ctx.globalAlpha = (dim ? 0.1 : e.rel === 'BELONGS_TO' ? 0.28 + e.strength * 0.4 : 0.35 + e.strength * 0.55) + e.flash * 0.5;
      if (e.rel === 'CONTRADICTS' || e.inferred) ctx.setLineDash([5, 4]); else ctx.setLineDash([]);
      if (e.strength > 0.45 || e.flash > 0) { ctx.shadowColor = e.flash > 0 ? (e.flashColor || col) : col; ctx.shadowBlur = 6 + e.flash * 16; } else ctx.shadowBlur = 0;
      ctx.stroke();
      if (e.flash > 0) e.flash = Math.max(0, e.flash - 0.012);
    }
    ctx.setLineDash([]); ctx.shadowBlur = 0; ctx.globalAlpha = 1;
    for (const n of S.nodes.values()) {
      const [x, y] = toScreen(n.x, n.y);
      if (x < -40 || y < -40 || x > W + 40 || y > H + 40) continue;
      const r = n.r * Math.min(Math.max(S.k, 0.55), 1.8) * (1 + 0.05 * Math.sin(t * 2 + n.x));
      const dim = (hot && n.id !== hot && !neigh.has(n.id) && !S.used.has(n.id)) || n.orphaned;
      ctx.globalAlpha = dim ? 0.22 : n.suspicious ? 0.55 : 1;
      const g = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, r * 0.1, x, y, r * 1.1);
      g.addColorStop(0, '#ffffffcc'); g.addColorStop(0.25, n.color); g.addColorStop(1, n.color + '99');
      ctx.shadowColor = n.color; ctx.shadowBlur = n.type === 'concept' ? 4 : 10 + n.confidence * 8;
      ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fillStyle = g; ctx.fill();
      ctx.shadowBlur = 0;
      if (n.contradicted) { ctx.strokeStyle = '#f87171'; ctx.lineWidth = 2; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.arc(x, y, r + 4, 0, 7); ctx.stroke(); ctx.setLineDash([]); }
      if (S.used.has(n.id)) { ctx.strokeStyle = '#22d3ee'; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.arc(x, y, r + 5, 0, 7); ctx.stroke(); }
      if (n.id === S.sel) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x, y, r + 3, 0, 7); ctx.stroke(); }
      if (n.pulse > 0) {
        ctx.strokeStyle = n.pulseColor; ctx.globalAlpha = n.pulse * 0.8; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(x, y, r + (1 - n.pulse) * 38, 0, 7); ctx.stroke();
        n.pulse = Math.max(0, n.pulse - 0.014);
      }
      ctx.globalAlpha = 1;
    }
    ctx.font = '11.5px Segoe UI, system-ui, sans-serif'; ctx.textAlign = 'center';
    for (const n of S.nodes.values()) {
      const show = n.id === S.sel || n.id === S.hover || S.used.has(n.id) || (S.k > 0.9 && n.type === 'memory' && n.degree >= 3) || S.k > 1.6;
      if (!show) continue;
      const [x, y] = toScreen(n.x, n.y);
      const txt = n.label.length > 36 ? n.label.slice(0, 35) + '…' : n.label;
      ctx.fillStyle = '#05060dcc'; const w = ctx.measureText(txt).width + 8; ctx.fillRect(x - w / 2, y + n.r * S.k + 4, w, 16);
      ctx.fillStyle = '#e6e8f7'; ctx.fillText(txt, x, y + n.r * S.k + 16);
    }
  }
  function loop(now) { step(); draw(now); requestAnimationFrame(loop); }

  // ---------- interação ----------
  const pick = (sx, sy) => {
    const [wx, wy] = toWorld(sx, sy);
    let best = null, bd = 1e9;
    for (const n of S.nodes.values()) { const d = Math.hypot(n.x - wx, n.y - wy); if (d < n.r + 4 / S.k && d < bd) { best = n.id; bd = d; } }
    return best;
  };
  const pickEdge = (sx, sy) => {
    const [wx, wy] = toWorld(sx, sy);
    let best = null, bd = 6 / S.k;
    for (const e of S.edges.values()) {
      const p = S.nodes.get(e.from), q = S.nodes.get(e.to);
      const dx = q.x - p.x, dy = q.y - p.y, l2 = dx * dx + dy * dy || 1;
      const u = Math.max(0, Math.min(1, ((wx - p.x) * dx + (wy - p.y) * dy) / l2));
      const d = Math.hypot(wx - (p.x + u * dx), wy - (p.y + u * dy));
      if (d < bd) { bd = d; best = e.id; }
    }
    return best;
  };
  let down = null, moved = false;
  cv.addEventListener('mousedown', (e) => {
    const r = cv.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
    down = { sx, sy, node: pick(sx, sy), tx: S.tx, ty: S.ty }; moved = false;
    if (down.node) { S.drag = down.node; S.nodes.get(down.node).pinned = true; }
    cv.classList.add('dragging');
  });
  addEventListener('mousemove', (e) => {
    const r = cv.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
    if (down) {
      if (Math.hypot(sx - down.sx, sy - down.sy) > 3) moved = true;
      if (down.node) { const n = S.nodes.get(down.node); [n.x, n.y] = toWorld(sx, sy); S.alpha = Math.max(S.alpha, 0.3); } else { S.tx = down.tx + sx - down.sx; S.ty = down.ty + sy - down.sy; }
    } else if (e.target === cv) {
      S.hover = pick(sx, sy); S.hoverEdge = S.hover ? null : pickEdge(sx, sy);
      cv.style.cursor = S.hover || S.hoverEdge ? 'pointer' : 'grab';
    }
  });
  addEventListener('mouseup', () => {
    if (!down) return;
    if (down.node) { S.nodes.get(down.node).pinned = false; S.drag = null; }
    if (!moved) { if (down.node) selectNode(down.node); else { const e = pickEdge(down.sx, down.sy); if (e) selectEdge(e); else { S.sel = null; S.selEdge = null; } } }
    down = null; cv.classList.remove('dragging');
  });
  cv.addEventListener('dblclick', async (e) => {
    const r = cv.getBoundingClientRect(); const id = pick(e.clientX - r.left, e.clientY - r.top);
    if (!id) return;
    merge(await api('/api/graph', { focus: id, depth: 1, limit: 80, concepts: $('#f-concepts').checked ? '' : '0' })); hud();
  });
  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = cv.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
    const [wx, wy] = toWorld(sx, sy);
    S.k = Math.max(0.2, Math.min(4, S.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    S.tx = sx - W / 2 - wx * S.k; S.ty = sy - H / 2 - wy * S.k;
  }, { passive: false });

  // ---------- painéis ----------
  const bar = (v) => h('div', { class: 'bar' }, h('i', { style: `width:${Math.round(v * 100)}%` }));
  const kindDot = (k) => h('span', { class: 'dot', style: `background:${KIND[k] || '#889'}` });
  const fmt = (ts) => (ts ? new Date(ts).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '');
  async function selectNode(id) {
    S.sel = id; S.selEdge = null;
    const d = await api('/api/node', { id });
    const D = $('#detail');
    if (d.type === 'concept') {
      D.replaceChildren(h('div', { class: 'detail' }, h('h3', {}, d.label), h('div', { class: 'meta' }, h('span', { class: 'pill' }, 'conceito'), h('span', { class: 'pill' }, `${d.memories} memorias`)), h('h4', {}, 'Conexoes'), linkList(d.links)));
      return;
    }
    D.replaceChildren(h('div', { class: 'detail' },
      h('h3', {}, d.title),
      h('div', { class: 'meta' }, h('span', { class: 'pill', style: `color:${KIND[d.kind]}` }, d.kind), h('span', { class: 'pill' }, d.group),
        d.contradicted && h('span', { class: 'pill red' }, 'contradita'), d.orphaned && h('span', { class: 'pill amber' }, 'fonte removida'), d.suspicious && h('span', { class: 'pill red' }, 'suspeita de injecao'), d.redacted && d.redacted.length ? h('span', { class: 'pill amber' }, 'segredo redigido') : null),
      h('h4', {}, 'Confianca ', d.confidence), bar(d.confidence), h('h4', {}, 'Importancia ', d.importance), bar(d.importance),
      h('h4', {}, 'Origem'), h('div', { class: 'src' }, d.source ? `${d.source.path}#${d.source.anchor}` : 'registrada pelo Writer (sem arquivo)'),
      d.derivedFrom ? h('div', { class: 'hint' }, `Sintese de ${d.derivedFrom.length} memorias`) : null,
      h('h4', {}, 'Conteudo'), h('pre', {}, d.text.length > 1400 ? `${d.text.slice(0, 1400)}…` : d.text),
      h('h4', {}, 'Conceitos'), h('div', { class: 'chips' }, d.concepts.map((c) => h('button', { onclick: () => focusId(`c_${c}`) }, c))),
      h('h4', {}, `Conexoes (${d.links.length})`), linkList(d.links),
      h('h4', {}, `Usada em ${d.uses} recuperacoes`), d.recalls.map((r) => h('div', { class: 'hint' }, `${fmt(r.ts)} · ${r.role} · ${r.task}`)),
      h('h4', {}, 'Historico'), d.events.slice().reverse().map((e) => h('div', { class: 'hint' }, `${fmt(e.ts)} · ${EVT[e.type] || e.type}${e.reason ? ` — ${e.reason}` : ''}`))));
  }
  function linkList(links) {
    return links.map((l) => h('div', { class: 'row', onclick: () => selectEdge(l.edge) },
      h('span', { class: 'dot', style: `background:${REL[l.rel]}` }), h('span', { class: 't' }, `${l.rel} ${l.direction === 'out' ? '→' : '←'} ${l.otherLabel}`), h('small', {}, l.strength.toFixed(2) + (l.inferred ? ' ?' : ''))));
  }
  async function selectEdge(id) {
    S.selEdge = id; S.sel = null;
    const e = await api('/api/edge', { id });
    $('#detail').replaceChildren(h('div', { class: 'detail' },
      h('h3', {}, `${e.fromLabel} → ${e.toLabel}`),
      h('div', { class: 'meta' }, h('span', { class: 'pill', style: `color:${REL[e.rel]}` }, e.rel), e.inferred && e.reinforcements === 0 ? h('span', { class: 'pill amber' }, 'inferida, nao confirmada') : null),
      h('h4', {}, 'Forca associativa ', e.strength), bar(e.strength), h('h4', {}, 'Confianca ', e.confidence), bar(e.confidence),
      h('div', { class: 'hint' }, `${e.reinforcements} reforcos · ${e.weakenings} enfraquecimentos`),
      h('h4', {}, 'Evidencias'), e.evidence.map((x) => h('div', { class: 'hint' }, `[${x.kind}] ${x.ref}${x.note ? ` — ${x.note}` : ''}`)),
      h('h4', {}, 'Historico de reforcos'), e.history.length ? e.history.slice().reverse().map((x) => h('div', { class: 'hint' }, h('span', { class: x.after >= x.before ? 'up' : 'down' }, `${x.before} → ${x.after}`), ` · ${fmt(x.ts)} · ${x.reason}`)) : h('div', { class: 'hint' }, 'Sem reforcos nem enfraquecimentos ainda.'),
      h('h4', {}, 'Por que esta conexao tem esta forca?'), h('div', { class: 'why' }, e.why)));
  }
  async function focusId(id) {
    if (!S.nodes.has(id)) { merge(await api('/api/graph', { focus: id, depth: 1, limit: 80 })); hud(); }
    const n = S.nodes.get(id);
    if (n) { S.tx = -n.x * S.k; S.ty = -n.y * S.k; n.pulse = 1; n.pulseColor = '#fff'; selectNode(id); }
  }

  // ---------- estatísticas, listas, linha do tempo ----------
  let statsT = null;
  async function stats() {
    const s = await api('/api/stats');
    const card = (v, l, cls) => h('div', { class: `card ${cls || ''}` }, h('b', {}, v), h('span', {}, l));
    $('#stats').replaceChildren(
      card(s.memories, 'memorias'), card(s.concepts, 'conceitos'), card(s.connections, 'conexoes'), card(s.reinforced, 'reforcadas', 'good'),
      card(s.weakened, 'enfraquecidas'), card(s.openContradictions, 'contradicoes abertas', s.openContradictions ? 'warn' : ''),
      card(s.recalledPerSession, 'recuperadas / sessao'), card(s.avgRecallMs == null ? 'n/d' : `${s.avgRecallMs} ms`, 'recuperacao (media)'),
      card(s.inferred, 'inferidas sem confirmar'), card(s.suspicious, 'suspeitas de injecao', s.suspicious ? 'warn' : ''),
      h('div', { class: 'card wide' }, `Indice: ${s.index.provider}/${s.index.model} · ${s.index.vectors} vetores, ${s.index.pending} pendentes${s.index.compatible ? '' : ' · incompativel'}`, h('br'), `Modo: ${s.mode} · PostgreSQL: ${s.postgres.configured ? 'configurado' : 'nao'}`));
  }
  const scheduleStats = () => { clearTimeout(statsT); statsT = setTimeout(() => { stats().catch(() => {}); if (S.view === 'global') sideGlobal().catch(() => {}); }, 400); };
  async function sideGlobal() {
    const c = await api('/api/contradictions');
    const L = $('#side-list');
    L.replaceChildren(h('h4', {}, `Contradicoes (${c.filter((x) => x.status === 'open').length} abertas)`),
      ...(c.length ? c.map((x) => h('div', { class: 'row', onclick: () => focusId(x.b) }, h('span', { class: 'dot', style: 'background:#f87171' }), h('span', { class: 't' }, `${x.aTitle} ≠ ${x.bTitle}`), h('small', {}, x.status))) : [h('div', { class: 'hint' }, 'Nenhuma.')]),
      h('h4', {}, 'Legenda de relacoes'), h('div', { class: 'chips' }, Object.entries(REL).map(([k, v]) => h('button', { style: `color:${v}` }, k))));
  }
  async function sideTask() {
    S.recallsList = await api('/api/recalls', { n: 40 });
    const L = $('#side-list');
    L.replaceChildren(h('h4', {}, 'Recuperacoes (tarefas)'), ...(S.recallsList.length ? S.recallsList.map((r) => h('div', { class: `row ${S.taskMode === r.ts ? 'on' : ''}`, onclick: () => openRecall(r) },
      h('span', { class: 'dot', style: 'background:#22d3ee' }), h('span', { class: 't' }, `${r.role}: ${r.task || '(sem texto)'}`), h('small', {}, `${r.ids.length} mem.`))) : [h('div', { class: 'hint' }, 'Nenhuma recuperacao registrada ainda.')]));
  }
  async function openRecall(r) {
    S.taskMode = r.ts;
    const g = await api('/api/graph', { recall: r.ts });
    S.used = new Set(r.ids || []); S.pathEdges = new Set(Object.values(r.paths || {}).flat());
    merge(g, { reset: true }); S.meta = g; S.alpha = 1; hud(); sideTask();
    const why = r.why || {};
    $('#detail').replaceChildren(h('div', { class: 'detail' }, h('h3', {}, r.task || 'Recuperacao'), h('div', { class: 'meta' }, h('span', { class: 'pill' }, r.role), h('span', { class: 'pill' }, `${r.tokens} tokens`), h('span', { class: 'pill' }, `${r.ms} ms`), h('span', { class: 'pill' }, r.backend || 'local')),
      h('h4', {}, 'Memorias usadas e por que'), (r.ids || []).map((id) => h('div', { class: 'row', onclick: () => focusId(id) }, kindDot((S.nodes.get(id) || {}).kind), h('span', { class: 't' }, (S.nodes.get(id) || {}).label || id))),
      (r.ids || []).map((id) => (why[id] ? h('div', { class: 'why', style: 'margin-top:6px' }, `${(S.nodes.get(id) || {}).label || id}\n${why[id].join('\n')}`) : null))));
  }
  const tl = $('#tl');
  function addEvent(ev, kind, fresh) {
    const type = kind === 'recall' ? 'recall' : ev.type;
    const id = kind === 'recall' ? (ev.ids || [])[0] : (ev.data && (ev.data.id || ev.data.from || ev.data.a));
    const txt = kind === 'recall' ? `${ev.role}: ${ev.task} (${(ev.ids || []).length} memorias, ${ev.ms} ms)` : (ev.reason || (ev.data && ev.data.title) || '');
    const node = h('div', { class: `ev ${fresh ? 'fresh' : ''}`, onclick: () => id && focusId(id) }, h('time', {}, fmt(ev.ts).split(' ')[1] || ''), h('b', { style: `color:${type.includes('Weak') || type.includes('Contra') ? '#fb7185' : type.includes('Streng') || type === 'MemoryIngested' ? '#34d399' : type === 'recall' ? '#22d3ee' : '#a78bfa'}` }, EVT[type] || type), h('span', {}, txt));
    tl.prepend(node);
    while (tl.children.length > 80) tl.lastChild.remove();
    $('#tl-count').textContent = `(${tl.children.length} recentes)`;
  }

  // ---------- tempo real (SSE): só eventos realmente gravados ----------
  const flashEdge = (id, color) => { const e = S.edges.get(id); if (e) { e.flash = 1; e.flashColor = color; } };
  const pulse = (id, color) => { const n = S.nodes.get(id); if (n) { n.pulse = 1; n.pulseColor = color; } };
  async function onMemory(ev) {
    addEvent(ev, 'memory', true);
    const d = ev.data || {};
    try {
      if (S.view === 'task') return scheduleStats();
      if (ev.type === 'SynapseStrengthened' || ev.type === 'SynapseWeakened') {
        const e = S.edges.get(d.id);
        if (e) { e.strength = d.after; if (ev.type === 'SynapseStrengthened') e.reinforcements++; else e.weakenings++; const c = ev.type === 'SynapseStrengthened' ? '#34d399' : '#fb7185'; flashEdge(d.id, c); pulse(e.from, c); pulse(e.to, c); S.alpha = Math.max(S.alpha, 0.2); }
      } else if (ev.type === 'MemoryReassessed') { const n = S.nodes.get(d.id); if (n) { n.confidence = d.after; n.contradicted = true; pulse(d.id, '#f87171'); } }
      else if (ev.type === 'MemoryOrphaned') { const n = S.nodes.get(d.id); if (n) { n.orphaned = true; pulse(d.id, '#fbbf24'); } }
      else if (d.id || d.from) {
        const focus = ev.type === 'SynapseCreated' ? (S.nodes.has(d.from) ? d.from : S.nodes.has(d.to) ? d.to : d.from) : d.id;
        if (focus && (ev.type !== 'SynapseCreated' || S.nodes.has(d.from) || S.nodes.has(d.to))) {
          merge(await api('/api/graph', { focus, depth: 1, limit: 60, concepts: $('#f-concepts').checked ? '' : '0' }));
          $('#empty').hidden = true;
          if (ev.type.startsWith('Memory')) pulse(d.id, '#a78bfa'); else { flashEdge(d.id, '#38bdf8'); pulse(d.from, '#38bdf8'); pulse(d.to, '#38bdf8'); }
          hud();
        }
      }
    } catch { /* o grafo se corrige no proximo refresh */ }
    scheduleStats();
  }
  function onRecall(r) {
    addEvent(r, 'recall', true);
    if (S.view === 'global') { (r.ids || []).forEach((id) => pulse(id, '#22d3ee')); Object.values(r.paths || {}).flat().forEach((eid) => flashEdge(eid, '#22d3ee')); }
    else sideTask().catch(() => {});
    scheduleStats();
  }
  function connect() {
    const u = new URL('/api/stream', location.origin); if (TOKEN) u.searchParams.set('token', TOKEN);
    const es = new EventSource(u);
    es.onopen = () => $('#live').classList.add('on');
    es.onerror = () => $('#live').classList.remove('on');
    es.addEventListener('memory', (m) => onMemory(JSON.parse(m.data)));
    es.addEventListener('recall', (m) => onRecall(JSON.parse(m.data)));
  }

  // ---------- controles ----------
  $('#viewseg').addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    S.view = b.dataset.view; S.taskMode = null; S.used = new Set(); S.pathEdges = new Set();
    document.querySelectorAll('#viewseg button').forEach((x) => x.classList.toggle('on', x === b));
    if (S.view === 'global') { await load(true); sideGlobal(); $('#detail').replaceChildren(h('p', { class: 'hint' }, 'Clique em um no ou em uma conexao para inspecionar.')); }
    else { await sideTask(); S.nodes.clear(); S.edges.clear(); hud(); $('#detail').replaceChildren(h('p', { class: 'hint' }, 'Escolha uma recuperacao na lista para ver exatamente quais memorias foram usadas e por que.')); }
  });
  ['f-limit', 'f-module', 'f-concepts'].forEach((id) => $(`#${id}`).addEventListener('change', () => S.view === 'global' && load(true)));
  $('#fit').addEventListener('click', fit);
  $('#f-str').addEventListener('input', () => { $('#f-str-v').textContent = $('#f-str').value; });
  $('#f-str').addEventListener('change', () => S.view === 'global' && load(true));
  let qt = null;
  $('#q').addEventListener('input', () => {
    clearTimeout(qt);
    qt = setTimeout(async () => {
      const q = $('#q').value.trim(); const R = $('#results');
      if (!q) { R.hidden = true; return; }
      const res = await api('/api/search', { q });
      R.replaceChildren(...(res.length ? res.map((r) => h('button', { onclick: () => { R.hidden = true; $('#q').value = ''; focusId(r.id); } }, kindDot(r.kind), h('span', {}, r.label))) : [h('div', { class: 'hint', style: 'padding:8px 12px' }, 'Nada encontrado.')]));
      R.hidden = false;
    }, 180);
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.search')) $('#results').hidden = true; });
  $('#legend').replaceChildren(...Object.entries(KIND).map(([k, v]) => h('span', {}, h('i', { style: `background:${v}` }), k)));

  (async function init() {
    resize();
    requestAnimationFrame(loop);
    try {
      await Promise.all([load(true), stats(), sideGlobal()]);
      (await api('/api/events', { n: 40 })).reverse().forEach((e) => addEvent(e, 'memory', false));
    } catch (e) { $('#empty').hidden = false; $('#empty').replaceChildren(h('h3', {}, 'Nao consegui ler a memoria'), h('p', {}, String(e.message))); }
    connect();
  })();
})();
