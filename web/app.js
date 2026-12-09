/* CTFd Visual — 即時流量圖前端
 *
 * 畫面：外圈 = 隊伍 / 玩家，內圈 = 題目（依分類分組、上色）。
 * 每個請求是一顆從外圈飛向內圈題目的粒子；連線的亮度代表最近的請求量。
 */
(() => {
  'use strict';

  // ---- 色彩（深色主題；分類色固定順序，不循環） ----------------------------
  const CAT_COLORS = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#0ca30c', '#9085e9', '#e66767'];
  const OTHER = '#898781';
  const INK = {
    text: '#f0efec', text2: '#c3c2b7', muted: '#898781', grid: '#2c2c2a',
    axis: '#383835', plane: '#0d0d0d', good: '#0ca30c', critical: '#d03b3b',
    warn: '#e3a52b',
  };
  const FONT = 'system-ui, -apple-system, "Segoe UI", "Microsoft JhengHei", "PingFang TC", sans-serif';
  const GROUP = { view: 'platform', download: 'platform', hint: 'platform', traffic: 'traffic', fail: 'submit', solve: 'submit' };
  const LABEL = { view: '瀏覽', download: '下載', hint: '提示', traffic: '連線', fail: '✕ 答錯', solve: '✓ 解出' };
  const TAU = Math.PI * 2;
  const WINDOW = 60;          // 排行用的時間窗（秒）
  const TL_SECONDS = 300;     // 時間軸長度（秒）
  const LINK_DECAY = 14;      // 連線亮度衰減時間常數（秒）

  const $ = (id) => document.getElementById(id);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const KEY = new URLSearchParams(location.search).get('key') || '';

  // ---- 小工具 ---------------------------------------------------------------
  class Rolling {            // 最近 60 秒的滑動計數
    constructor() { this.b = new Float64Array(WINDOW); this.t = new Int32Array(WINDOW); }
    add(sec, v) {
      const i = ((sec % WINDOW) + WINDOW) % WINDOW;
      if (this.t[i] !== sec) { this.t[i] = sec; this.b[i] = 0; }
      this.b[i] += v;
    }
    sum(nowSec) {
      let s = 0;
      for (let i = 0; i < WINDOW; i++) {
        const age = nowSec - this.t[i];
        if (age >= 0 && age < WINDOW) s += this.b[i];
      }
      return s;
    }
  }

  function hash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  const rgbaCache = new Map();
  function rgba(hex, a) {
    let c = rgbaCache.get(hex);
    if (!c) {
      const n = parseInt(hex.slice(1), 16);
      c = `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
      rgbaCache.set(hex, c);
    }
    return `rgba(${c},${a})`;
  }

  function fmt(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e4) return (n / 1e3).toFixed(1) + 'k';
    return Math.round(n).toLocaleString('en-US');
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;   // 名稱來自玩家，一律用 textContent
    return node;
  }

  // ---- 狀態 -----------------------------------------------------------------
  const S = {
    offset: 0,                 // 伺服器時間 - 本機時間（秒）
    mode: 'team', hasTeams: false,
    filters: { platform: true, traffic: true, submit: true },
    chals: new Map(), cats: [],
    actors: new Map(), links: new Map(), slots: [],
    particles: [], effects: [],
    buffer: [],                // 最近約 2 分鐘的事件，切換檢視時重算用
    tl: new Map(),             // sec -> [platform, traffic, fail, solve]
    focus: null, pinned: false,
    rps: 0, feedTokens: 5, feedT: 0, tlHover: -1,
    cine: null, cineQueue: [], cineOn: true,     // 首殺特寫
    health: new Map(),         // 題目 id -> 服務健康 {s: up|slow|down, since, ts, ms?, d?}
  };
  const cam = { x: 0, y: 0, z: 1, r: 0 };        // 流量圖鏡頭：看向 (x, y)，放大 z 倍，畫面旋轉 r 弧度
  const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // 視角：地圖慢慢自轉 + 斜角俯視。斜角用「地面壓扁」做（正交投影），
  // 線、環、粒子畫在地面上；節點與文字則像立牌一樣站著，永遠正面朝向觀眾。
  const VIEW_KEY = 'ctfd-visual-view';
  const TILT_K = 0.58;                 // 斜看時地面的垂直壓縮比例（約 55° 俯角）
  const SPIN_SPEED = TAU / 180;        // 每 3 分鐘轉一圈
  const VIEW = { spin: !REDUCED_MOTION, tilt: true };
  try { Object.assign(VIEW, JSON.parse(localStorage.getItem(VIEW_KEY) || '{}')); } catch (_) { /* ignore */ }
  const V = { k: VIEW.tilt ? TILT_K : 1, spin: 0 };
  const M = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };   // 目前的「世界 → 畫面」座標轉換（CSS px）
  const L = { W: 0, H: 0, cx: 0, cy: 0, Ro: 0, Ri: 0, fs: 11, margin: 100, arcs: [], step: 0 };

  const wrapA = (x) => x - TAU * Math.round(x / TAU);   // 角度收斂到 (-π, π]
  const nowS = () => Date.now() / 1000 + S.offset;
  const unitLabel = () => (S.mode === 'team' && S.hasTeams ? '隊伍' : '玩家');

  const flowEl = $('flow'), cv = $('cv'), ctx = cv.getContext('2d');
  const tlCv = $('tl'), tctx = tlCv.getContext('2d');
  let dpr = 1;

  // ---- 題目 / 分類 ------------------------------------------------------------
  function catColor(cat) {
    const i = S.cats.indexOf(cat);
    return i >= 0 && i < CAT_COLORS.length ? CAT_COLORS[i] : OTHER;
  }

  function registerCats() {
    const fresh = [...new Set([...S.chals.values()].map((c) => c.category))]
      .filter((c) => !S.cats.includes(c))
      .sort((a, b) => a.localeCompare(b));
    S.cats.push(...fresh);     // 只往後加，已出現的分類顏色永遠不變
  }

  function setMeta(raw) {
    let c = S.chals.get(raw.id);
    if (!c) {
      c = { id: raw.id, roll: new Rolling(), heat: 0, pulse: 0, angle: 0, x: 0, y: 0, total: 0, solves: 0, fails: 0 };
      S.chals.set(raw.id, c);
    }
    c.name = raw.name; c.category = raw.category; c.value = raw.value;
    return c;
  }

  function setTotals(raw) {
    const c = S.chals.get(raw.id);
    if (!c) return;
    c.total = Math.max(c.total, raw.total || 0);
    c.solves = raw.solves || 0;      // 伺服器的解題數以 CTFd 資料庫為準
    c.fails = Math.max(c.fails, raw.fails || 0);
  }

  function registryChanged() {
    registerCats();
    layoutChals();
    renderLegend();
    $('empty').hidden = S.chals.size > 0;
  }

  // ---- 版面 -----------------------------------------------------------------
  function layout() {
    const r = flowEl.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    L.W = r.width; L.H = r.height;
    cv.width = Math.max(1, Math.round(L.W * dpr));
    cv.height = Math.max(1, Math.round(L.H * dpr));
    const minDim = Math.min(L.W, L.H);
    L.fs = clamp(minDim / 66, 10, 14);
    L.margin = clamp(minDim * 0.16, 60, 150);
    L.cx = L.W / 2; L.cy = L.H / 2;
    // 斜看時地面被壓扁，圓環可以放大到撐滿寬度；外圈文字是立著的，所以上下各要留 margin
    // 左右多留一點空間給左下角的圖例
    L.Ro = Math.max(70, Math.min(L.W / 2 - L.margin * (V.k < 1 ? 1.4 : 1), (L.H / 2 - L.margin) / V.k));
    L.Ri = L.Ro * 0.52;
    // 左右兩側的外圈節點在畫面上會被壓近，所以名額依壓縮後的間距計算，避免文字疊在一起
    const n = clamp(Math.floor((TAU * L.Ro * Math.max(V.k, 0.7)) / (L.fs * 1.6)), 12, 110);
    const old = [...S.actors.values()].filter((a) => a.slot >= 0).sort((a, b) => b.last - a.last);
    S.slots = new Array(n).fill(null);
    for (const a of S.actors.values()) a.slot = -1;
    for (const a of old) assignSlot(a);
    fitCache.clear();
    layoutChals();
    layoutTimeline();
  }

  function layoutChals() {
    const groups = S.cats
      .map((cat) => [...S.chals.values()].filter((c) => c.category === cat)
        .sort((a, b) => a.value - b.value || a.name.localeCompare(b.name)))
      .filter((g) => g.length);
    const total = groups.reduce((s, g) => s + g.length, 0);
    const gap = groups.length > 1 ? 1.3 : 0;
    const step = total ? TAU / (total + groups.length * gap) : 0;
    let a = -Math.PI / 2 + (gap * step) / 2;
    L.arcs = [];
    L.step = step;
    for (const g of groups) {
      g.forEach((c, i) => { c.angle = a + step * (i + 0.5); });
      L.arcs.push({ cat: g[0].category, a0: a + step * 0.12, a1: a + step * (g.length - 0.12), color: catColor(g[0].category) });
      a += step * (g.length + gap);
    }
    for (const c of S.chals.values()) {
      c.x = L.cx + L.Ri * Math.cos(c.angle);
      c.y = L.cy + L.Ri * Math.sin(c.angle);
    }
    // 題目很多時節點縮小，相鄰兩顆最多各佔一半間距，不會疊在一起
    const spacing = L.Ri * step * Math.max(V.k, 0.6);
    L.nodeMax = clamp(spacing * 0.46, 1.6, 13);
    L.nodeBase = Math.min(4, L.nodeMax);
    pickChalLabels();
  }

  // ---- 擁擠處理 -----------------------------------------------------------------
  // 題目名稱：放得下就全部顯示；放不下時依重要性挑一部分（服務異常 > 焦點相關 > 熱度），
  // 挑的時候確保畫面上相鄰標籤之間至少隔一行字高，其餘只畫節點，滑鼠移上去仍看得到名稱。
  const angDist = (x, y) => { const d = Math.abs(wrapA(x - y)); return d; };
  function pickChalLabels() {
    const chals = [...S.chals.values()];
    const Rl = L.Ri + 17;
    const need = (L.fs * 1.3) / Rl;                       // 相鄰標籤至少要隔幾弧度（未壓縮時）
    const scale = (ang) => {                              // 目前視角下，這個角度切線方向的畫面縮放
      const [dx, dy] = projDir(-Math.sin(ang), Math.cos(ang));
      return Math.max(0.3, Math.hypot(dx, dy) / cam.z);
    };
    let tight = false;
    for (const c of chals) if (L.step * scale(c.angle) < need) { tight = true; break; }
    if (!tight) { L.chalLabels = null; return; }
    const sec = Math.floor(nowS());
    const prev = L.chalLabels || new Set();
    const rel = S.cine ? new Set([S.cine.c.id]) : S.focus ? relatedSet(S.focus) : null;
    const pri = (c) => {
      let v = c.heat * 10 + c.roll.sum(sec) * 0.2 + c.solves * 0.01;
      if (prev.has(c.id)) v = v * 1.3 + 2;              // 已顯示的優先保留，避免標籤一直跳
      if (rel && rel.has(c.id)) v += 1e6;
      if (isDown(c)) v += 1e7;
      return v;
    };
    const chosen = [];
    for (const c of chals.map((c) => [pri(c), c]).sort((x, y) => y[0] - x[0]).map((x) => x[1])) {
      const thr = need / scale(c.angle);
      if (chosen.every((o) => angDist(o.angle, c.angle) >= thr)) chosen.push(c);
    }
    L.chalLabels = new Set(chosen.map((c) => c.id));
  }

  // 連線太多時只畫最熱的一批，其他的太淡本來就看不出來
  const MAX_LINKS = 600;
  function pickLinks() {
    if (S.links.size <= MAX_LINKS) { L.linkMin = 0; return; }
    const heats = [...S.links.values()].map((l) => l.heat).sort((a, b) => b - a);
    L.linkMin = heats[MAX_LINKS - 1];
  }

  function densityTick() { pickChalLabels(); pickLinks(); }

  // ---- 外圈節點（隊伍 / 玩家） ----------------------------------------------
  function getActor(ev) {
    const useTeam = S.mode === 'team' && ev.team && !ev.anon;
    const key = ev.anon ? 'A:' + ev.user : useTeam ? 'T:' + ev.team : 'U:' + ev.user;
    let a = S.actors.get(key);
    if (!a) {
      a = { key, name: useTeam ? ev.team : ev.user, anon: !!ev.anon, roll: new Rolling(),
            last: 0, slot: -1, alpha: 0, flash: 0, rate: 0, x: 0, y: 0, ang: 0 };
      S.actors.set(key, a);
    }
    return a;
  }

  function assignSlot(a, force) {
    if (a.slot >= 0) return;
    const n = S.slots.length;
    if (!n) return;
    const start = hash(a.key) % n;
    for (let k = 0; k < n; k++) {
      const j = (start + k) % n;
      if (!S.slots[j]) { S.slots[j] = a; a.slot = j; return; }
    }
    let stale = null;           // 滿了：換掉最久沒動的
    for (const o of S.slots) if (!stale || o.last < stale.last) stale = o;
    if (!(stale && stale.last < a.last - 10) && force) {
      // 一定要有位置（首殺、「其他」節點）：換掉最近 60 秒最不活躍、也不是目前焦點的那個
      const sec = Math.floor(nowS());
      const keep = (o) => o.agg || (S.focus && S.focus.id === o.key) || (S.cine && S.cine.a === o);
      stale = null;
      let low = Infinity;
      for (const o of S.slots) {
        if (keep(o)) continue;
        const v = o.roll.sum(sec);
        if (v < low) { low = v; stale = o; }
      }
    } else if (!(stale && stale.last < a.last - 10)) stale = null;
    if (stale) { S.slots[stale.slot] = a; a.slot = stale.slot; stale.slot = -1; }
  }

  // 外圈放不下的隊伍 / 玩家：流量合併到同一個「其他」節點，畫面上不會憑空冒出看不見來源的流量
  function overflowActor() {
    let o = S.actors.get('O:');
    if (!o) {
      o = { key: 'O:', name: '其他', agg: true, members: 0, anon: false, roll: new Rolling(),
            last: 0, slot: -1, alpha: 0, flash: 0, rate: 0, x: 0, y: 0, ang: 0 };
      S.actors.set('O:', o);
    }
    if (o.slot < 0) assignSlot(o, true);
    return o;
  }

  function actorAngle(a) {
    if (a.slot >= 0) return (a.slot / S.slots.length) * TAU - Math.PI / 2;
    return ((hash(a.key) % 3600) / 3600) * TAU;
  }

  function getLink(a, c) {
    const key = a.key + '\n' + c.id;
    let l = S.links.get(key);
    if (!l) { l = { a, c, heat: 0, last: 0, roll: new Rolling() }; S.links.set(key, l); }
    return l;
  }

  // ---- 事件處理 ---------------------------------------------------------------
  function addTimeline(ev) {
    const sec = Math.floor(ev.ts);
    let row = S.tl.get(sec);
    if (!row) { row = [0, 0, 0, 0]; S.tl.set(sec, row); }
    row[ev.type === 'traffic' ? 1 : ev.type === 'fail' ? 2 : ev.type === 'solve' ? 3 : 0] += ev.count;
  }

  function onEvent(ev) {
    const c = S.chals.get(ev.cid);
    if (c) {
      c.total += ev.count;
      if (ev.type === 'fail') c.fails++;
      else if (ev.type === 'solve') c.solves = ev.solves != null ? Math.max(c.solves, ev.solves) : c.solves + 1;
    }
    if (ev.team && !S.hasTeams) { S.hasTeams = true; syncModeUi(); }
    addTimeline(ev);
    S.buffer.push(ev);
    apply(ev, true);
  }

  function apply(ev, live) {
    const c = S.chals.get(ev.cid);
    if (!c || !S.filters[GROUP[ev.type]]) return;
    const sec = Math.floor(ev.ts);
    const who = getActor(ev);               // 真正的隊伍 / 玩家（排行、動態、通知用）
    who.last = Math.max(who.last, ev.ts);
    who.roll.add(sec, ev.count);
    who.lastC = c;
    c.roll.add(sec, ev.count);
    assignSlot(who, live && ev.type === 'solve' && !!ev.fb);   // 首殺的人一定要在圈上，特寫才有地方拍
    let a = who;                            // 畫面上代表它的節點
    if (who.slot < 0) {
      a = overflowActor();
      a.last = Math.max(a.last, ev.ts);
      a.roll.add(sec, ev.count);
    }
    const link = getLink(a, c);
    link.roll.add(sec, ev.count);
    link.last = Math.max(link.last, ev.ts);
    const w = Math.log2(ev.count + 1);
    if (live && !document.hidden) {
      link.heat += w;
      if (!(ev.type === 'solve' && ev.fb && a === who && queueCine(ev, a, c))) spawn(ev, a, c, w, who);
    } else {
      const age = Math.max(0, nowS() - ev.ts);
      link.heat += w * Math.exp(-age / LINK_DECAY);
      c.heat += w * Math.exp(-age / 8);
      if (live && ev.type === 'solve') toast(ev, who, c);
    }
    if (live) pushFeed(ev, who, c, false);
  }

  function spawn(ev, a, c, w, who) {
    a.flash = 1;
    if (S.particles.length > 2400) { c.heat += w; return; }
    const group = GROUP[ev.type];
    const n = ev.type === 'traffic' ? Math.min(8, 1 + Math.floor(Math.log2(ev.count))) : 1;
    const t = performance.now();
    for (let i = 0; i < n; i++) {
      S.particles.push({
        a, c, ev, who: who || a, lead: i === 0, w: i === 0 ? w : 0,
        t0: t + i * 70 + Math.random() * 120,
        dur: 950 + Math.random() * 450,
        jit: (Math.random() - 0.5) * 0.24,
        size: group === 'submit' ? 2.8 : group === 'traffic' ? 1.5 : 2.1,
      });
    }
  }

  function arrive(p) {
    const c = p.c;
    c.heat += p.w;
    if (!p.lead) return;
    c.pulse = 1;
    const t = performance.now();
    if (p.ev.type === 'fail') {
      S.effects.push({ kind: 'fail', c, t0: t, dur: 800 });
    } else if (p.ev.type === 'solve') {
      S.effects.push({ kind: 'solve', c, t0: t, dur: p.ev.fb ? 1900 : 1400, big: !!p.ev.fb });
      toast(p.ev, p.who, c);
    }
  }

  function rebuild() {          // 切換「隊伍 / 個人」或篩選條件後，用緩衝事件重算
    S.actors.clear(); S.links.clear(); S.particles.length = 0;
    S.slots.fill(null);
    for (const c of S.chals.values()) { c.roll = new Rolling(); c.heat = 0; }
    for (const ev of S.buffer) apply(ev, false);
    if (S.focus && S.focus.kind === 'actor') clearFocus(true);
    refresh();
  }

  // ---- 連線 -----------------------------------------------------------------
  function onSnapshot(snap) {
    S.offset = snap.server_time - Date.now() / 1000;
    S.chals.clear(); S.actors.clear(); S.links.clear();
    S.particles.length = 0; S.effects.length = 0; S.tl.clear();
    S.slots.fill(null);
    S.focus = null; S.pinned = false;
    endCine(true);
    $('title').textContent = snap.title || 'CTFd Visual';
    document.title = (snap.title || 'CTFd Visual') + ' — 即時題目流量';
    $('demo-badge').hidden = !snap.demo;
    for (const raw of snap.challenges) { setMeta(raw); setTotals(raw); }
    S.health = new Map(Object.entries(snap.health || {}));
    for (const row of snap.timeline) S.tl.set(row[0], row.slice(1));
    const cutoff = nowS() - 125;
    S.buffer = snap.recent.filter((ev) => ev.ts >= cutoff);
    S.hasTeams = snap.recent.some((ev) => ev.team);
    registryChanged();
    for (const ev of S.buffer) apply(ev, false);
    $('feed').replaceChildren();
    for (const ev of snap.recent.slice(-18)) {
      const c = S.chals.get(ev.cid);
      if (c && S.filters[GROUP[ev.type]]) pushFeed(ev, getActor(ev), c, true);
    }
    syncModeUi();
    renderHealth();
    refresh();
  }

  function onMessage(msg) {
    let changed = false;
    if (msg.challenges_full) {
      const ids = new Set(msg.challenges_full.map((c) => c.id));
      for (const id of [...S.chals.keys()]) if (!ids.has(id)) S.chals.delete(id);
      for (const [k, l] of S.links) if (!S.chals.has(l.c.id)) S.links.delete(k);
      S.particles = S.particles.filter((p) => S.chals.has(p.c.id));
      S.effects = S.effects.filter((e) => S.chals.has(e.c.id));
      msg.challenges_full.forEach(setMeta);
      changed = true;
    }
    if (msg.challenges) { msg.challenges.forEach(setMeta); changed = true; }
    if (changed) registryChanged();
    if (msg.events) msg.events.forEach(onEvent);
    (msg.challenges_full || msg.challenges || []).forEach(setTotals);
    if (msg.health) onHealth(msg.health);
  }

  // ---- 題目服務健康 -----------------------------------------------------------
  const healthOf = (c) => S.health.get(c.id);
  const isDown = (c) => { const h = S.health.get(c.id); return !!h && h.s === 'down'; };

  function onHealth(map) {
    const first = !S.health.size;
    for (const [id, h] of Object.entries(map)) {
      const prev = S.health.get(id);
      S.health.set(id, h);
      const c = S.chals.get(id);
      if (!c) continue;
      if (h.s === 'down' && (!prev || prev.s !== 'down')) healthToast(c, h, true);
      else if (prev && prev.s === 'down' && h.s !== 'down') healthToast(c, prev, false);
    }
    if (first) renderLegend();
    renderHealth();
    renderRanks();
  }

  function dur(sec) {
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return `${sec} 秒`;
    if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
    return `${Math.floor(sec / 3600)} 小時 ${Math.floor((sec % 3600) / 60)} 分`;
  }

  function healthText(h) {      // 給排行榜、資訊卡用的一行說明
    if (!h) return '';
    if (h.s === 'down') return `服務異常${h.d ? ' · ' + h.d : ''} · 已 ${dur(nowS() - h.since)}`;
    if (h.s === 'slow') return h.d || `回應慢 ${((h.ms || 0) / 1000).toFixed(1)} 秒`;
    return h.ms != null ? `服務正常 · ${h.ms} ms` : '服務正常';
  }

  function healthToast(c, h, down) {
    const box = $('toasts');
    const t = el('div', 'toast ' + (down ? 'bad' : 'good'));
    if (down) {
      t.append(el('span', 'ico', '⚠'), el('b', '', c.name), el('span', '', '服務異常'));
      if (h.d) t.append(el('span', 'dim', h.d));
      Sound.down();
    } else {
      t.append(el('span', 'ico', '✓'), el('b', '', c.name), el('span', '', '已恢復'),
        el('span', 'dim', `中斷 ${dur(nowS() - h.since)}`));
      Sound.up();
    }
    box.append(t);
    while (box.children.length > 3) box.firstChild.remove();
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 600); }, down ? 9000 : 5000);
  }

  function renderHealth() {     // 頂部的「N 題服務異常」提示
    const chip = $('health-chip');
    const down = [], slow = [];
    for (const [id, h] of S.health) {
      const c = S.chals.get(id);
      if (!c) continue;
      if (h.s === 'down') down.push(c); else if (h.s === 'slow') slow.push(c);
    }
    const list = down.length ? down : slow;
    chip.hidden = !list.length;
    if (!list.length) return;
    chip.className = 'health-chip ' + (down.length ? 'bad' : 'warn');
    chip.querySelector('.hc-ico').textContent = down.length ? '⚠' : '◷';
    $('health-chip-t').textContent = down.length ? `${down.length} 題服務異常` : `${slow.length} 題回應慢`;
    chip.title = list.map((c) => `${c.name}：${healthText(healthOf(c))}`).join('\n') + '\n（點一下定位到題目）';
    chip.dataset.id = list[0].id;
  }

  function setStatus(cls, text) {
    const s = $('status');
    s.className = 'status ' + cls;
    s.lastElementChild.textContent = text;
  }

  function connect() {
    const es = new EventSource('/api/stream' + (KEY ? '?key=' + encodeURIComponent(KEY) : ''));
    es.addEventListener('snapshot', (e) => onSnapshot(JSON.parse(e.data)));
    es.onmessage = (e) => onMessage(JSON.parse(e.data));
    es.onopen = () => setStatus('ok', '已連線');
    es.onerror = () => {
      setStatus('bad', '連線中斷，重試中…');
      if (es.readyState === EventSource.CLOSED) {     // 例如 view key 錯誤，瀏覽器不會自動重連
        es.close();
        setTimeout(connect, 5000);
      }
    };
  }

  // ---- 焦點（hover / 固定） ---------------------------------------------------
  function setFocus(kind, id, pin) {
    if (S.focus && S.focus.kind === kind && S.focus.id === id && S.pinned === pin) return;
    S.focus = { kind, id };
    S.pinned = pin;
    renderCard();
    markFocusRows();
  }

  function clearFocus(force) {
    if (!S.focus || (S.pinned && !force)) return;
    S.focus = null; S.pinned = false;
    renderCard();
    markFocusRows();
  }

  function markFocusRows() {
    for (const li of document.querySelectorAll('.rank li')) {
      li.classList.toggle('focus', !!S.focus && li.dataset.kind === S.focus.kind && li.dataset.id === S.focus.id);
    }
  }

  function inFocus(f, actorKey, chalId) {
    if (f.kind === 'chal') return chalId === f.id;
    if (f.kind === 'actor') return actorKey === f.id;
    return actorKey === f.a && chalId === f.id;      // 首殺特寫：只留這一條線
  }

  function relatedSet(f) {      // 與焦點有連線的節點
    if (f.kind === 'pair') return new Set([f.a, f.id]);
    const set = new Set([f.id]);
    for (const l of S.links.values()) {
      if (l.heat < 0.04 || !inFocus(f, l.a.key, l.c.id)) continue;
      set.add(l.a.key); set.add(l.c.id);
    }
    return set;
  }

  function hitTest(mx, my) {
    if (S.cine) return null;
    const [wx, wy] = toWorld(mx, my);      // 滑鼠位置換回地面座標，旋轉 / 斜看時一樣準
    const dx = wx - L.cx, dy = wy - L.cy;
    const r = Math.hypot(dx, dy);
    const ang = Math.atan2(dy, dx);
    if (r > L.Ro - 12 && r < L.Ro + L.margin / V.k && S.slots.length) {
      const n = S.slots.length;
      const idx = ((Math.round(((ang + Math.PI / 2) / TAU) * n) % n) + n) % n;
      const a = S.slots[idx];
      if (a && a.alpha > 0.3) return { kind: 'actor', id: a.key };
    } else if (r > L.Ri - 14 && r <= L.Ro - 12 && L.step) {
      let best = null, bestD = L.step * 0.5;
      for (const c of S.chals.values()) {
        let d = Math.abs(ang - c.angle) % TAU;
        if (d > Math.PI) d = TAU - d;
        if (d < bestD) { bestD = d; best = c; }
      }
      if (best) return { kind: 'chal', id: best.id };
    }
    return null;
  }

  // ---- 繪圖：流量圖 ---------------------------------------------------------
  const fitCache = new Map();
  function fit(text, maxW) {
    const key = ctx.font + '|' + maxW + '|' + text;
    let v = fitCache.get(key);
    if (v !== undefined) return v;
    if (ctx.measureText(text).width <= maxW) v = text;
    else {
      const chars = [...text];
      while (chars.length > 1 && ctx.measureText(chars.join('') + '…').width > maxW) chars.pop();
      v = chars.join('') + '…';
    }
    if (fitCache.size > 4000) fitCache.clear();
    fitCache.set(key, v);
    return v;
  }

  // ---- 投影：地面座標（世界）↔ 畫面座標 ----
  function updateView() {           // 依鏡頭算出轉換：先旋轉 r，再把地面垂直壓扁 k，最後放大 z
    const z = cam.z, cr = Math.cos(cam.r), sr = Math.sin(cam.r);
    M.a = z * cr; M.b = z * V.k * sr; M.c = -z * sr; M.d = z * V.k * cr;
    M.e = L.W / 2 - (M.a * cam.x + M.c * cam.y);
    M.f = L.H / 2 - (M.b * cam.x + M.d * cam.y);
  }
  const proj = (x, y) => [M.a * x + M.c * y + M.e, M.b * x + M.d * y + M.f];
  const projDir = (dx, dy) => [M.a * dx + M.c * dy, M.b * dx + M.d * dy];
  function toWorld(sx, sy) {
    const det = M.a * M.d - M.b * M.c, x = sx - M.e, y = sy - M.f;
    return [(M.d * x - M.c * y) / det, (-M.b * x + M.a * y) / det];
  }
  function ground() {               // 之後畫的東西「貼在地面上」：會跟著旋轉、斜看時被壓扁
    ctx.setTransform(dpr * M.a, dpr * M.b, dpr * M.c, dpr * M.d, dpr * M.e, dpr * M.f);
  }
  function billboard(x, y, fn) {    // 在地面上 (x, y) 立一塊牌子：正面朝向觀眾、不壓扁，只跟著鏡頭放大
    const [sx, sy] = proj(x, y);
    ctx.save();
    ctx.setTransform(dpr * cam.z, 0, 0, dpr * cam.z, dpr * sx, dpr * sy);
    fn();
    ctx.restore();
  }

  // 放射狀文字：從地面上半徑 r 的位置，沿著畫面上看到的半徑方向往外寫，距離節點 gap（畫面 px）
  function radialText(text, angle, r, gap) {
    const ux = Math.cos(angle), uy = Math.sin(angle);
    const [dx, dy] = projDir(ux, uy);
    const phi = Math.atan2(dy, dx);
    billboard(L.cx + r * ux, L.cy + r * uy, () => {
      if (Math.cos(phi) < 0) { ctx.rotate(phi + Math.PI); ctx.textAlign = 'right'; ctx.fillText(text, -gap, 0); }
      else { ctx.rotate(phi); ctx.textAlign = 'left'; ctx.fillText(text, gap, 0); }
    });
  }

  function arcText(text, r, mid, maxArc) {
    if (V.k < 0.999) {              // 斜看時改成立牌式的水平標籤，才不會被壓扁看不清楚
      if (ctx.measureText(text).width > maxArc * r * 1.15) return;   // 分類太小放不下就不寫
      billboard(L.cx + r * Math.cos(mid), L.cy + r * Math.sin(mid), () => {
        ctx.textAlign = 'center';
        ctx.fillText(text, 0, 0);
      });
      return;
    }
    const chars = [...text];
    const widths = chars.map((ch) => ctx.measureText(ch).width + 1.2);
    const total = widths.reduce((s, w) => s + w, 0);
    if (total > maxArc * r) return;
    const flip = Math.sin(mid + cam.r) > 0; // 畫面下半圈反向排，文字才不會上下顛倒
    const dir = flip ? -1 : 1;
    let a = mid - (dir * total) / 2 / r;
    ctx.textAlign = 'center';
    for (let i = 0; i < chars.length; i++) {
      const half = widths[i] / 2 / r;
      a += dir * half;
      ctx.save();
      ctx.translate(L.cx + r * Math.cos(a), L.cy + r * Math.sin(a));
      ctx.rotate(a + (flip ? -Math.PI / 2 : Math.PI / 2));
      ctx.fillText(chars[i], 0, 0);
      ctx.restore();
      a += dir * half;
    }
  }

  function curve(a, c, jit) {    // 回傳二次貝茲曲線的控制點
    const mx = (a.x + c.x) / 2, my = (a.y + c.y) / 2;
    let qx = mx + (L.cx - mx) * 0.6, qy = my + (L.cy - my) * 0.6;
    if (jit) { qx += -(c.y - a.y) * jit; qy += (c.x - a.x) * jit; }
    return [qx, qy];
  }

  function chalRadius(c) { return Math.min(L.nodeMax || 13, (L.nodeBase || 4) + Math.min(9, Math.sqrt(c.heat) * 1.5)); }

  function draw(now, dt) {
    const { cx, cy, Ro, Ri, fs } = L;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, L.W, L.H);
    if (!S.chals.size) return;
    const ns = nowS();

    for (const a of S.actors.values()) {
      a.ang = actorAngle(a);
      a.x = cx + Ro * Math.cos(a.ang); a.y = cy + Ro * Math.sin(a.ang);
      const target = a.slot >= 0 && ns - a.last < WINDOW ? 1 : 0;
      a.alpha += (target - a.alpha) * Math.min(1, dt * 3);
      a.flash = Math.max(0, a.flash - dt * 1.4);
    }
    for (const c of S.chals.values()) {
      c.heat *= Math.exp(-dt / 8);
      c.pulse = Math.max(0, c.pulse - dt * 2.2);
    }

    // 地圖自轉：特寫中、滑鼠停在節點上或固定焦點時暫停，方便看清楚
    if (VIEW.spin && !S.cine && !S.focus) V.spin = wrapA(V.spin + dt * SPIN_SPEED);

    // 鏡頭：平常看全景（跟著自轉），首殺特寫時由 stepCine 接管
    const cine = stepCine(now);
    const focus = cine ? { kind: 'pair', a: S.cine.a.key, id: S.cine.c.id } : S.focus;
    const rel = focus ? relatedSet(focus) : null;
    updateView();
    ground();

    // 外圈導引線
    ctx.lineWidth = 1;
    ctx.strokeStyle = INK.grid;
    ctx.beginPath(); ctx.arc(cx, cy, Ro, 0, TAU); ctx.stroke();

    // 連線（最近誰在打哪題）
    ctx.lineCap = 'round';
    for (const l of S.links.values()) {
      l.heat *= Math.exp(-dt / LINK_DECAY);
      if (l.heat < 0.04 || (l.heat < L.linkMin && !(focus && inFocus(focus, l.a.key, l.c.id)))) continue;
      let alpha = Math.min(0.42, 0.06 + l.heat * 0.035);
      if (l.a.agg) alpha *= 0.45;     // 「其他」合併了很多人的流量，線淡一點才不會蓋過其他人
      if (focus) alpha = inFocus(focus, l.a.key, l.c.id) ? Math.min(0.9, alpha * 2.2 + 0.2) : alpha * 0.1;
      const [qx, qy] = curve(l.a, l.c, 0);
      ctx.strokeStyle = rgba(catColor(l.c.category), alpha);
      ctx.lineWidth = 1 + Math.min(2.5, l.heat * 0.12);
      ctx.beginPath(); ctx.moveTo(l.a.x, l.a.y); ctx.quadraticCurveTo(qx, qy, l.c.x, l.c.y); ctx.stroke();
    }

    // 粒子（每個請求）
    ctx.globalCompositeOperation = 'lighter';
    let keep = 0;
    for (let i = 0; i < S.particles.length; i++) {
      const p = S.particles[i];
      const t = (now - p.t0) / p.dur;
      if (t >= 1) { arrive(p); continue; }
      S.particles[keep++] = p;
      if (t < 0) continue;
      const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      const e0 = Math.max(0, e - 0.07);
      const [qx, qy] = curve(p.a, p.c, p.jit);
      const u = 1 - e, u0 = 1 - e0;
      const hx = u * u * p.a.x + 2 * u * e * qx + e * e * p.c.x;
      const hy = u * u * p.a.y + 2 * u * e * qy + e * e * p.c.y;
      const tx = u0 * u0 * p.a.x + 2 * u0 * e0 * qx + e0 * e0 * p.c.x;
      const ty = u0 * u0 * p.a.y + 2 * u0 * e0 * qy + e0 * e0 * p.c.y;
      const dim = focus && !inFocus(focus, p.a.key, p.c.id) ? 0.12 : 1;
      const color = catColor(p.c.category);
      ctx.strokeStyle = rgba(color, 0.55 * dim);
      ctx.lineWidth = p.size * 1.5;
      ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(hx, hy); ctx.stroke();
      ctx.fillStyle = rgba(color, dim);
      ctx.beginPath(); ctx.arc(hx, hy, p.size, 0, TAU); ctx.fill();
      if (p.size > 2.5) {       // flag 提交：加一個亮白核心
        ctx.fillStyle = rgba('#ffffff', 0.9 * dim);
        ctx.beginPath(); ctx.arc(hx, hy, 1.3, 0, TAU); ctx.fill();
      }
    }
    S.particles.length = keep;
    ctx.globalCompositeOperation = 'source-over';

    // 分類弧 + 弧上文字
    ctx.font = `600 ${Math.max(9, fs - 1)}px ${FONT}`;
    ctx.textBaseline = 'middle';
    for (const arc of L.arcs) {
      ctx.strokeStyle = arc.color;
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(cx, cy, Ri - 14, arc.a0, arc.a1); ctx.stroke();
      ctx.fillStyle = INK.text2;
      arcText(arc.cat.toUpperCase(), Ri - 28, (arc.a0 + arc.a1) / 2, arc.a1 - arc.a0);
    }

    // 題目節點
    ctx.font = `${fs}px ${FONT}`;
    for (const c of S.chals.values()) {
      // 題目名稱往外寫到外圈之前；斜看時上下方向的空間被壓短，所以每個角度各自算可用長度（取 8px 一階方便快取）
      const [pdx, pdy] = projDir(Math.cos(c.angle), Math.sin(c.angle));
      const chalLabelW = Math.floor(((Ro - Ri) * Math.hypot(pdx, pdy) / cam.z - 30) / 8) * 8;
      const color = catColor(c.category);
      const r = chalRadius(c);
      const dim = rel && !rel.has(c.id);
      ctx.globalAlpha = dim ? 0.25 : 1;
      if (c.pulse > 0.02) {        // 漣漪：貼在地面上擴散
        ctx.strokeStyle = rgba(color, c.pulse * 0.8);
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(c.x, c.y, r + (1 - c.pulse) * 10, 0, TAU); ctx.stroke();
      }
      const hidden = cine && cine.hideNode && c === S.cine.c;   // 被擊破的瞬間由特寫動畫自己畫
      billboard(c.x, c.y, () => {  // 節點本身是立著的圓球
        if (c.heat > 0.3 && !dim) {
          const g = ctx.createRadialGradient(0, 0, r * 0.5, 0, 0, r * 2.6);
          g.addColorStop(0, rgba(color, Math.min(0.4, c.heat * 0.05)));
          g.addColorStop(1, rgba(color, 0));
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(0, 0, r * 2.6, 0, TAU); ctx.fill();
        }
        if (hidden) return;
        const h = S.health.get(c.id);
        if (h && h.s === 'down') {           // 服務掛掉：空心紅圈 + 往外擴散的紅色警示環
          const rr = Math.max(r, 4);
          for (let j = 0; j < 2; j++) {
            const ph = ((now / 1400) + j / 2) % 1;
            ctx.strokeStyle = rgba(INK.critical, 0.85 * (1 - ph));
            ctx.lineWidth = 1.8;
            ctx.beginPath(); ctx.arc(0, 0, rr + 2 + ph * 12, 0, TAU); ctx.stroke();
          }
          ctx.fillStyle = INK.plane;
          ctx.strokeStyle = INK.critical;
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(0, 0, rr, 0, TAU); ctx.fill(); ctx.stroke();
          return;
        }
        ctx.fillStyle = color;
        ctx.strokeStyle = INK.plane;
        ctx.lineWidth = r < 4 ? 1 : 2;
        ctx.beginPath(); ctx.arc(0, 0, r, 0, TAU); ctx.fill(); ctx.stroke();
        if (h && h.s === 'slow') {           // 回應慢：琥珀色虛線環
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = INK.warn;
          ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.arc(0, 0, r + 4, 0, TAU); ctx.stroke();
          ctx.setLineDash([]);
        }
      });
      const isFocus = focus && focus.kind !== 'actor' && focus.id === c.id;
      const down = isDown(c);
      ctx.fillStyle = down ? '#f0a3a3' : isFocus || c.heat > 1.2 ? INK.text : INK.text2;
      const labeled = !L.chalLabels || L.chalLabels.has(c.id) || isFocus;
      if (chalLabelW > 24 && labeled) radialText(fit(c.name, chalLabelW), c.angle, Ri, 17);
    }
    ctx.globalAlpha = 1;

    // 外圈節點
    const actorLabelW = Math.round(L.margin - 18);
    for (const a of S.actors.values()) {
      if (a.slot < 0 || a.alpha < 0.02) continue;
      const dim = rel && !rel.has(a.key);
      ctx.globalAlpha = a.alpha * (dim ? 0.25 : 1);
      const r = 3 + Math.min(4, Math.sqrt(a.rate) * 0.3) + a.flash * 1.6;
      billboard(a.x, a.y, () => {
        ctx.beginPath(); ctx.arc(0, 0, r, 0, TAU);
        if (a.agg) {                    // 「其他」合併節點：虛線外框
          ctx.fillStyle = INK.plane; ctx.fill();
          ctx.setLineDash([2, 2]);
          ctx.strokeStyle = INK.text2; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.arc(0, 0, r + 2.5, 0, TAU); ctx.stroke();
          ctx.setLineDash([]);
        } else if (a.anon) {
          ctx.fillStyle = INK.plane; ctx.fill();
          ctx.strokeStyle = INK.muted; ctx.lineWidth = 1.5; ctx.stroke();
        } else {
          ctx.fillStyle = a.flash > 0.05 ? INK.text : INK.text2; ctx.fill();
          ctx.strokeStyle = INK.plane; ctx.lineWidth = 2; ctx.stroke();
        }
      });
      const isFocus = focus && (focus.kind === 'actor' ? focus.id === a.key : focus.a === a.key);
      ctx.fillStyle = a.anon ? INK.muted : isFocus || a.flash > 0.05 ? INK.text : INK.text2;
      radialText(fit(a.name, actorLabelW), a.ang, Ro, 11);
    }
    ctx.globalAlpha = 1;

    // 特效：答錯 = 紅圈 + ✕，解出 = 擴散光環 + ✓
    keep = 0;
    for (let i = 0; i < S.effects.length; i++) {
      const fx = S.effects[i];
      const t = (now - fx.t0) / fx.dur;
      if (t >= 1) continue;
      S.effects[keep++] = fx;
      const c = fx.c, r = chalRadius(c), out = 1 - Math.pow(1 - t, 3);
      ctx.globalAlpha = rel && !rel.has(c.id) ? 0.15 : 1;      // 特寫或鎖定焦點時，別題的特效淡化
      if (fx.kind === 'fail') {
        ctx.strokeStyle = rgba(INK.critical, (1 - t) * 0.95);
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(c.x, c.y, r + 3 + out * 20, 0, TAU); ctx.stroke();
        ctx.fillStyle = rgba('#f0a3a3', 1 - t);
        ctx.font = `700 ${fs + 3}px ${FONT}`; ctx.textAlign = 'center';
        billboard(c.x, c.y, () => ctx.fillText('✕', 0, -r - 9 - out * 10));
      } else {
        const reach = fx.big ? 120 : 70;
        ctx.lineWidth = 2;
        ctx.strokeStyle = rgba(INK.text, (1 - t) * 0.9);
        ctx.beginPath(); ctx.arc(c.x, c.y, r + out * reach, 0, TAU); ctx.stroke();
        ctx.strokeStyle = rgba(INK.text, (1 - t) * 0.45);
        ctx.beginPath(); ctx.arc(c.x, c.y, r + out * reach * 0.6, 0, TAU); ctx.stroke();
        ctx.strokeStyle = rgba(catColor(c.category), 1 - t);
        const rays = fx.big ? 18 : 12;
        for (let k = 0; k < rays; k++) {
          const ang = (k / rays) * TAU + c.angle;
          const r0 = r + 4 + out * reach * 0.45, r1 = r0 + 8 * (1 - t);
          ctx.beginPath();
          ctx.moveTo(c.x + r0 * Math.cos(ang), c.y + r0 * Math.sin(ang));
          ctx.lineTo(c.x + r1 * Math.cos(ang), c.y + r1 * Math.sin(ang));
          ctx.stroke();
        }
        ctx.fillStyle = rgba('#7be07b', 1 - t * t);
        ctx.font = `700 ${fs + 6}px ${FONT}`; ctx.textAlign = 'center';
        billboard(c.x, c.y, () => ctx.fillText('✓', 0, -r - 12 - out * 12));
      }
    }
    S.effects.length = keep;
    ctx.globalAlpha = 1;

    if (cine) drawCine(cine);
  }

  // ---- 音效（Web Audio 即時合成，不需要音檔） ------------------------------------
  // 瀏覽器規定要先有使用者互動才能出聲：開啟後若還沒互動過，按鈕會顯示「點擊啟用」。
  const Sound = (() => {
    const PREF = 'ctfd-visual-sound';
    let ac = null, master = null, noiseBuf = null;
    let want = false;
    try { want = localStorage.getItem(PREF) === '1'; } catch (_) { /* 無痕模式等 */ }
    let onChange = () => {};

    function ensure() {
      if (!ac) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        ac = new AC();
        master = ac.createGain();
        master.gain.value = want ? 0.55 : 0;
        const comp = ac.createDynamicsCompressor();
        master.connect(comp);
        comp.connect(ac.destination);
        ac.onstatechange = () => onChange();
      }
      if (ac.state === 'suspended') ac.resume().catch(() => {});
    }

    const ready = () => want && ac && ac.state === 'running';

    function env(g, t, vol, attack, dur) {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + attack);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    }

    function tone(type, f0, f1, t, dur, vol, attack = 0.01) {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = type;
      o.frequency.setValueAtTime(f0, t);
      if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + dur);
      env(g, t, vol, attack, dur);
      o.connect(g); g.connect(master);
      o.start(t); o.stop(t + dur + 0.05);
    }

    function noise(kind, f0, f1, t, dur, vol, attack = 0.005, q = 0.8) {
      if (!noiseBuf) {
        noiseBuf = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate);
        const d = noiseBuf.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      }
      const src = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
      src.buffer = noiseBuf; src.loop = true;
      f.type = kind; f.Q.value = q;
      f.frequency.setValueAtTime(f0, t);
      f.frequency.exponentialRampToValueAtTime(f1, t + dur);
      env(g, t, vol, attack, dur);
      src.connect(f); f.connect(g); g.connect(master);
      src.start(t); src.stop(t + dur + 0.05);
    }

    return {
      get wanted() { return want; },
      get locked() { return want && (!ac || ac.state !== 'running'); },
      set onChange(fn) { onChange = fn; },
      unlock() { if (want) ensure(); },
      toggle() {
        if (want && this.locked) { ensure(); return; }   // 已開啟但被瀏覽器擋住：這次點擊只負責解鎖
        want = !want;
        try { localStorage.setItem(PREF, want ? '1' : '0'); } catch (_) { /* ignore */ }
        if (want) ensure();
        if (master) master.gain.setTargetAtTime(want ? 0.55 : 0, ac.currentTime, 0.02);
        if (ready()) this.blip();
        onChange();
      },
      blip() {
        if (!ready()) return;
        const t = ac.currentTime + 0.02;
        tone('sine', 880, 880, t, 0.09, 0.15);
        tone('sine', 1320, 1320, t + 0.1, 0.12, 0.12);
      },
      // 題目服務掛掉：兩聲往下的提示音；恢復：兩聲往上
      down() {
        if (!ready()) return;
        const t = ac.currentTime + 0.02;
        tone('triangle', 740, 740, t, 0.16, 0.2);
        tone('triangle', 494, 494, t + 0.19, 0.3, 0.2);
      },
      up() {
        if (!ready()) return;
        const t = ac.currentTime + 0.02;
        tone('sine', 659, 659, t, 0.1, 0.12);
        tone('sine', 988, 988, t + 0.11, 0.16, 0.12);
      },
      // 首殺警報：雙音警笛，和畫面上的閃爍同步（每 0.27 秒一聲）
      siren(ms) {
        if (!ready()) return;
        const t = ac.currentTime + 0.02;
        const n = Math.max(2, Math.floor(ms / 270));
        for (let i = 0; i < n; i++) {
          const s = t + i * 0.27, f = i % 2 ? 622 : 932;
          tone('sawtooth', f * 1.03, f, s, 0.23, 0.13, 0.012);
          tone('square', f / 2, f / 2, s, 0.23, 0.05, 0.012);
        }
        tone('sine', 55, 45, t, n * 0.27, 0.22, 0.05);      // 底下的低頻轟鳴
      },
      // 蓄力 + 流量衝刺：越來越高、越來越大聲的呼嘯
      charge(ms) {
        if (!ready()) return;
        const t = ac.currentTime + 0.01, d = ms / 1000;
        noise('bandpass', 250, 3200, t, d, 0.35, d * 0.92, 1.2);
        tone('sine', 160, 760, t, d, 0.12, d * 0.9);
      },
      // 命中：低頻爆炸 + 碎裂聲
      impact() {
        if (!ready()) return;
        const t = ac.currentTime + 0.01;
        tone('sine', 150, 38, t, 0.95, 0.75, 0.004);
        tone('triangle', 80, 42, t, 0.6, 0.3, 0.004);
        noise('lowpass', 4200, 180, t, 0.6, 0.5, 0.003);
        noise('highpass', 3000, 6000, t + 0.04, 0.35, 0.12, 0.003);
      },
      // 插旗：上行琶音
      flag(delay) {
        if (!ready()) return;
        const t = ac.currentTime + delay;
        [784, 988, 1319, 1568].forEach((f, i) => {
          tone('triangle', f, f, t + i * 0.09, 0.55, 0.13, 0.008);
          tone('sine', f * 2, f * 2, t + i * 0.09, 0.4, 0.035, 0.008);
        });
      },
    };
  })();

  // ---- 首殺特寫 ---------------------------------------------------------------
  // 流程：首殺警報（警笛 + 鎖定準星）→ 鏡頭推近玩家 → 蓄力 → 流量沿著連線衝向題目（鏡頭跟拍）
  //       → 題目被擊破 → 拉回全景
  const CT = { warn: 1900, zoomIn: 1100, hold: 1000, travel: 2000, impact: 2900, zoomOut: 1200 };
  const CINE_Z1 = 2.6, CINE_Z2 = 3.1;
  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
  const easeOut = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
  const easeOutBack = (t) => { const p = clamp(t, 0, 1) - 1; return 1 + 2.70158 * p * p * p + 1.70158 * p * p; };
  const noise = (k) => { const v = Math.sin((k + 1) * 12.9898) * 43758.5453; return v - Math.floor(v); };

  function queueCine(ev, a, c) {
    if (!S.cineOn || REDUCED_MOTION) return false;
    if (S.cine) {
      if (S.cineQueue.length >= 2) return false;       // 排太多就退回一般的解題特效
      S.cineQueue.push({ ev, a, c });
    } else {
      startCine({ ev, a, c });
    }
    return true;
  }

  function setCineSub(text, hit) {
    const sub = $('cine-sub');
    sub.textContent = text;
    sub.classList.toggle('hit', hit);
  }

  function startCine(job) {
    S.cine = { ev: job.ev, a: job.a, c: job.c, t0: performance.now(), stage: -1, r0: 8 };
    const who = job.ev.team && job.a.name !== job.ev.user ? `${job.a.name}（${job.ev.user}）` : job.a.name;
    $('cine-main').textContent = who;
    setCineSub('送出 Flag…', false);
    $('cine').classList.remove('on');
    $('cine').classList.add('warn');
    flowEl.classList.add('cine-on');
    Sound.siren(CT.warn - 150);
  }

  function endCine(dropQueue) {
    S.cine = null;
    if (dropQueue) S.cineQueue.length = 0;
    while (S.cineQueue.length) {
      const next = S.cineQueue.shift();
      if (S.chals.has(next.c.id)) return startCine(next);
    }
    $('cine').classList.remove('on', 'warn');
    flowEl.classList.remove('cine-on');
  }

  function bezPoint(a, qx, qy, c, u) {
    const v = 1 - u;
    return [v * v * a.x + 2 * v * u * qx + u * u * c.x, v * v * a.y + 2 * v * u * qy + u * u * c.y];
  }

  function camMove(x0, y0, z0, x1, y1, z1, k) {
    cam.x = x0 + (x1 - x0) * k;
    cam.y = y0 + (y1 - y0) * k;
    cam.z = z0 * Math.pow(z1 / z0, k);
  }

  // 鏡頭旋轉：讓「畫面角度 = 世界角度 + r」。追蹤鏡頭要讓流量朝畫面正上方飛。
  function chaseRoll(a, qx, qy, c, u) {
    const dx = 2 * (1 - u) * (qx - a.x) + 2 * u * (c.x - qx);
    const dy = 2 * (1 - u) * (qy - a.y) + 2 * u * (c.y - qy);
    return -Math.PI / 2 - Math.atan2(dy, dx);
  }

  function stepCine(now) {
    cam.x = L.cx; cam.y = L.cy; cam.z = 1; cam.r = V.spin;   // 平常：全景，跟著地圖自轉
    const cn = S.cine;
    if (!cn) return null;
    const { a, c } = cn;
    const e = now - cn.t0 - CT.warn;
    const t1 = CT.zoomIn, t2 = t1 + CT.hold, t3 = t2 + CT.travel, t4 = t3 + CT.impact, t5 = t4 + CT.zoomOut;
    const [qx, qy] = curve(a, c, 0);
    const st = { e, phase: 'in', u: 0, ti: -1, qx, qy, fade: 1, hideNode: false };

    // 運鏡用的角度，全部從特寫開始時地圖轉到的角度 base 接續（特寫中自轉暫停）：
    // 出發時的追蹤角 r0、命中時的追蹤角 rHit；環繞方向 s 取轉過去比較近的那一邊，整段一路往同一邊轉
    const base = V.spin;
    const roll0 = chaseRoll(a, qx, qy, c, 0);
    const s = wrapA(roll0 - base) >= 0 ? 1 : -1;
    const rW = base + s * 0.12;                            // 警報時的微微傾斜
    const r0 = rW + wrapA(roll0 - rW);
    const rHit = r0 + wrapA(chaseRoll(a, qx, qy, c, 1) - roll0);
    const ORBIT_IN = 0.4, ORBIT_HIT = 0.75;                // 推近時多繞一點、命中後繞著題目轉

    if (e < 0) {                   // 警報階段：全景緩慢推進並微微旋轉，準星鎖定玩家
      st.phase = 'warn';
      st.w = e + CT.warn;
      const k = ease(st.w / CT.warn);
      cam.z = 1 + 0.06 * k;
      cam.r = base + (rW - base) * k;
      return st;
    }
    if (cn.stage < 0) {
      cn.stage = 0;
      $('cine').classList.remove('warn');
      $('cine').classList.add('on');
    }
    if (e < t2) {                  // 推近 + 環繞玩家：一邊放大一邊轉到「流量朝上」的追蹤角度
      const kr = e / t2;
      cam.r = rW + (r0 - rW) * ease(kr) + s * ORBIT_IN * Math.sin(Math.PI * kr);
      if (e < t1) {
        camMove(L.cx, L.cy, 1.06, a.x, a.y, CINE_Z1, ease(e / t1));
      } else {
        st.phase = 'hold';
        if (cn.stage < 1) { cn.stage = 1; Sound.charge(CT.hold + CT.travel); }
        camMove(a.x, a.y, CINE_Z1, a.x, a.y, CINE_Z1 * 1.08, (e - t1) / CT.hold);
      }
    } else if (e < t3) {           // 追蹤鏡頭：跟著流量飛，畫面隨路徑轉向
      st.phase = 'travel';
      if (cn.stage < 2) { cn.stage = 2; setCineSub(`→ ${c.name}`, false); }
      const k = (e - t2) / CT.travel;
      st.u = ease(k);
      const [hx, hy] = bezPoint(a, qx, qy, c, st.u);
      camMove(hx, hy, CINE_Z1 * 1.08, hx, hy, CINE_Z2, k);
      cam.r = r0 + wrapA(chaseRoll(a, qx, qy, c, st.u) - roll0);
    } else if (e < t5) {
      st.u = 1;
      st.ti = e - t3;
      if (cn.stage < 3) {          // 命中的瞬間
        cn.stage = 3;
        c.heat += 6; c.pulse = 1;
        cn.r0 = Math.max(7, chalRadius(c));
        setCineSub(`攻破 ${c.name}　+${c.value} 分`, true);
        Sound.impact();
        Sound.flag(0.7);           // 和插旗動畫（命中後 0.7 秒）同步
      }
      st.hideNode = st.ti < 1500;
      if (e < t4) {
        st.phase = 'impact';
        camMove(c.x, c.y, CINE_Z2, c.x, c.y, CINE_Z2 * 1.06, st.ti / CT.impact);
        cam.r = rHit + s * ORBIT_HIT * easeOut(st.ti / CT.impact);   // 繞著被擊破的題目慢慢轉
        if (st.ti < 520) {         // 畫面震動
          const amp = (6 * (1 - st.ti / 520)) / cam.z;
          cam.x += Math.sin(st.ti * 0.09) * amp;
          cam.y += Math.cos(st.ti * 0.117) * amp;
        }
      } else {
        st.phase = 'out';
        const k = ease((e - t4) / CT.zoomOut);
        camMove(c.x, c.y, CINE_Z2 * 1.06, L.cx, L.cy, 1, k);
        const rEnd = rHit + s * ORBIT_HIT;
        cam.r = base + wrapA(rEnd - base) * (1 - k);                // 走最短的方向轉回原本的角度，接著繼續自轉
        st.fade = 1 - k;
      }
    } else {
      endCine(false);
      return null;
    }
    return st;
  }

  function drawCine(st) {
    const cn = S.cine;
    if (!cn) return;
    const { a, c } = cn;
    const color = catColor(c.category);
    const { qx, qy } = st;
    ctx.lineCap = 'round';

    // 警報階段：紅色準星從外面收緊、鎖定玩家
    if (st.phase === 'warn') {
      const k = easeOut(st.w / (CT.warn * 0.7));
      const blink = Math.floor(st.w / 270) % 2 === 0;
      const size = 46 - 30 * k, arm = 7;
      billboard(a.x, a.y, () => {  // 準星正對觀眾
        ctx.save();
        ctx.rotate((1 - k) * Math.PI * 0.75);
        ctx.strokeStyle = rgba(INK.critical, blink ? 1 : 0.55);
        ctx.lineWidth = 2;
        for (let q = 0; q < 4; q++) {
          ctx.rotate(Math.PI / 2);
          ctx.beginPath();
          ctx.moveTo(size, size - arm); ctx.lineTo(size, size); ctx.lineTo(size - arm, size);
          ctx.stroke();
        }
        ctx.restore();
        ctx.strokeStyle = rgba(INK.critical, (blink ? 0.7 : 0.3) * k);
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(0, 0, 9, 0, TAU); ctx.stroke();
        ctx.fillStyle = rgba('#ffffff', blink ? 1 : 0.6);
        ctx.beginPath(); ctx.arc(0, 0, 4.5, 0, TAU); ctx.fill();
      });
      return;
    }

    // 玩家：光暈 + 向內收束的蓄力圈
    const actorGlow = st.phase === 'impact' ? Math.max(0, 1 - st.ti / 800) : st.phase === 'out' ? 0 : 1;
    if (actorGlow > 0) {
      billboard(a.x, a.y, () => {
        const g = ctx.createRadialGradient(0, 0, 2, 0, 0, 20);
        g.addColorStop(0, rgba('#ffffff', 0.55 * actorGlow));
        g.addColorStop(1, rgba('#ffffff', 0));
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(0, 0, 20, 0, TAU); ctx.fill();
        ctx.fillStyle = rgba('#ffffff', actorGlow);
        ctx.beginPath(); ctx.arc(0, 0, 5, 0, TAU); ctx.fill();
      });
    }
    if (st.phase === 'in' || st.phase === 'hold') {
      const power = st.phase === 'hold' ? 1 : clamp(st.e / CT.zoomIn, 0, 1) * 0.6;
      ctx.lineWidth = 1.2;
      for (let j = 0; j < 3; j++) {
        const p = (st.e / 560 + j / 3) % 1;
        ctx.strokeStyle = rgba(color, p * 0.9 * power);
        ctx.beginPath(); ctx.arc(a.x, a.y, 7 + (1 - p) * 24, 0, TAU); ctx.stroke();
      }
    }

    // 沿著連線的光束、封包與彈頭
    if (st.u > 0) {
      const beam = st.phase === 'impact' ? Math.max(0, 1 - st.ti / 700) : st.phase === 'out' ? 0 : 1;
      if (beam > 0) {
        const n = Math.max(2, Math.ceil(48 * st.u));
        ctx.beginPath(); ctx.moveTo(a.x, a.y);
        for (let i = 1; i <= n; i++) {
          const [x, y] = bezPoint(a, qx, qy, c, (st.u * i) / n);
          ctx.lineTo(x, y);
        }
        ctx.strokeStyle = rgba(color, 0.85 * beam); ctx.lineWidth = 3.2; ctx.stroke();
        ctx.strokeStyle = rgba('#ffffff', 0.9 * beam); ctx.lineWidth = 1; ctx.stroke();
      }
      if (st.phase === 'travel') {
        for (let j = 1; j <= 12; j++) {          // 跟在後面的流量封包
          const u = st.u - j * 0.035 - ((st.e / 900) % 0.035);
          if (u <= 0) break;
          const [x, y] = bezPoint(a, qx, qy, c, u);
          ctx.fillStyle = rgba('#ffffff', 0.9 - j * 0.06);
          ctx.beginPath(); ctx.arc(x, y, 1.7, 0, TAU); ctx.fill();
        }
        const [hx, hy] = bezPoint(a, qx, qy, c, st.u);
        billboard(hx, hy, () => {  // 彈頭是立體的光球
          const g = ctx.createRadialGradient(0, 0, 1, 0, 0, 13);
          g.addColorStop(0, rgba(color, 0.95));
          g.addColorStop(1, rgba(color, 0));
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(0, 0, 13, 0, TAU); ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.beginPath(); ctx.arc(0, 0, 3.4, 0, TAU); ctx.fill();
        });
      }
    }
    if (st.ti < 0) return;

    // 題目被擊破：閃光 → 碎裂 → 衝擊波 → 重組並插上旗子
    const ti = st.ti, r0 = cn.r0;
    if (ti < 240) {
      ctx.fillStyle = rgba('#ffffff', (1 - ti / 240) * 0.9);
      ctx.beginPath(); ctx.arc(c.x, c.y, r0 + ti * 0.16, 0, TAU); ctx.fill();
    }
    const waves = [[0, 44, '#ffffff'], [140, 66, color], [300, 92, '#ffffff']];
    for (const [delay, reach, tone] of waves) {
      const p = (ti - delay) / 950;
      if (p <= 0 || p >= 1) continue;
      ctx.strokeStyle = rgba(tone, (1 - p) * 0.9);
      ctx.lineWidth = 2.2 * (1 - p) + 0.4;
      ctx.beginPath(); ctx.arc(c.x, c.y, r0 + easeOut(p) * reach, 0, TAU); ctx.stroke();
    }
    const sp = ti / 1200;
    if (sp < 1) {
      const out = easeOut(sp), alpha = 1 - sp * sp;
      for (let k = 0; k < 20; k++) {             // 火花
        const ang = (k / 20) * TAU + noise(k + 40);
        const d0 = r0 + out * (30 + noise(k + 70) * 34), d1 = d0 + 7 * (1 - sp);
        ctx.strokeStyle = rgba(k % 2 ? color : '#ffffff', alpha * 0.9);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(c.x + d0 * Math.cos(ang), c.y + d0 * Math.sin(ang));
        ctx.lineTo(c.x + d1 * Math.cos(ang), c.y + d1 * Math.sin(ang));
        ctx.stroke();
      }
      for (let k = 0; k < 12; k++) {             // 節點碎片
        const rnd = noise(k);
        const ang = (k / 12) * TAU + rnd * 0.5;
        const d = out * (20 + rnd * 24);
        const size = r0 * (0.5 + rnd * 0.4) * (1 - sp * 0.45);
        ctx.save();
        ctx.translate(c.x + d * Math.cos(ang), c.y + d * Math.sin(ang));
        ctx.rotate(ang + ti * 0.004 * (rnd > 0.5 ? 1 : -1) * (1 + rnd));
        ctx.beginPath();
        ctx.moveTo(size, 0); ctx.lineTo(-size * 0.6, size * 0.6); ctx.lineTo(-size * 0.5, -size * 0.55);
        ctx.closePath();
        ctx.fillStyle = rgba(color, alpha); ctx.fill();
        ctx.strokeStyle = rgba('#ffffff', alpha * 0.6); ctx.lineWidth = 0.6; ctx.stroke();
        ctx.restore();
      }
    }
    if (ti >= 900 && st.hideNode) {              // 節點重組
      const s = easeOutBack((ti - 900) / 600);
      billboard(c.x, c.y, () => {
        ctx.fillStyle = color; ctx.strokeStyle = INK.plane; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(0, 0, Math.max(0.1, r0 * s), 0, TAU); ctx.fill(); ctx.stroke();
      });
    }
    if (ti >= 700) {                             // 插旗（在畫面上永遠直立，鏡頭轉也一樣）
      const s = easeOutBack((ti - 700) / 450);
      const base = -r0 * 0.4, top = base - 24 * s;
      ctx.globalAlpha = st.fade;
      billboard(c.x, c.y, () => {
        ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(0, base); ctx.lineTo(0, top); ctx.stroke();
        ctx.fillStyle = INK.good; ctx.strokeStyle = INK.plane; ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(0, top); ctx.lineTo(14 * s, top + 4.5 * s); ctx.lineTo(0, top + 9 * s);
        ctx.closePath(); ctx.fill(); ctx.stroke();
      });
      ctx.globalAlpha = 1;
    }
  }

  // ---- 繪圖：時間軸 -----------------------------------------------------------
  const TL = { W: 0, H: 0, padL: 36, padR: 10, padT: 22, padB: 16 };

  function layoutTimeline() {
    const r = tlCv.parentElement.getBoundingClientRect();
    TL.W = r.width; TL.H = r.height;
    tlCv.width = Math.max(1, Math.round(TL.W * dpr));
    tlCv.height = Math.max(1, Math.round(TL.H * dpr));
  }

  function niceMax(v) {
    if (v <= 5) return 5;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 2, 5, 10]) if (v <= m * p) return m * p;
    return 10 * p;
  }

  function drawTimeline() {
    const { W, H, padL, padR, padT, padB } = TL;
    tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    tctx.clearRect(0, 0, W, H);
    const pw = W - padL - padR, ph = H - padT - padB;
    if (pw < 40 || ph < 20) return;
    const nowSec = Math.floor(nowS());
    const first = nowSec - TL_SECONDS + 1;
    let max = 0;
    for (let s = first; s <= nowSec; s++) {
      const row = S.tl.get(s);
      if (row) max = Math.max(max, row[0] + row[1] + row[2] + row[3]);
    }
    const yMax = niceMax(max);
    const bw = pw / TL_SECONDS;
    const y0 = padT + ph;

    tctx.font = `10px ${FONT}`;
    tctx.textBaseline = 'middle';
    tctx.lineWidth = 1;
    for (const f of [0, 0.5, 1]) {
      const y = Math.round(y0 - f * ph) + 0.5;
      tctx.strokeStyle = f === 0 ? INK.axis : INK.grid;
      tctx.beginPath(); tctx.moveTo(padL, y); tctx.lineTo(W - padR, y); tctx.stroke();
      tctx.fillStyle = INK.muted; tctx.textAlign = 'right';
      tctx.fillText(fmt(yMax * f), padL - 6, y);
    }
    tctx.textAlign = 'center';
    for (let m = 0; m <= 5; m++) {
      const x = padL + pw - m * 60 * bw;
      tctx.fillStyle = INK.muted;
      tctx.textAlign = m === 0 ? 'right' : m === 5 ? 'left' : 'center';
      tctx.fillText(m === 0 ? '現在' : `-${m} 分`, x, H - 6);
    }

    const barW = bw >= 3 ? bw - 1 : bw;
    for (let i = 0; i < TL_SECONDS; i++) {
      const row = S.tl.get(first + i);
      if (!row) continue;
      const x = padL + i * bw;
      const total = row[0] + row[1] + row[2] + row[3];
      const h = Math.max(1, (total / yMax) * ph);
      tctx.fillStyle = i === S.tlHover ? INK.text : rgba(INK.text2, 0.78);
      tctx.fillRect(x, y0 - h, barW, h);
      const mx = x + barW / 2;
      if (row[3]) {              // 解出：綠色三角
        tctx.fillStyle = INK.good;
        tctx.beginPath(); tctx.moveTo(mx, 2); tctx.lineTo(mx + 4, 10); tctx.lineTo(mx - 4, 10); tctx.closePath(); tctx.fill();
      }
      if (row[2]) {              // 答錯：紅點
        tctx.fillStyle = INK.critical;
        tctx.beginPath(); tctx.arc(mx, 16, 2.5, 0, TAU); tctx.fill();
      }
    }

    const tip = $('tl-tip');
    if (S.tlHover >= 0) {
      const sec = first + S.tlHover;
      const row = S.tl.get(sec) || [0, 0, 0, 0];
      const x = Math.round(padL + S.tlHover * bw + barW / 2) + 0.5;
      tctx.strokeStyle = INK.muted;
      tctx.beginPath(); tctx.moveTo(x, padT); tctx.lineTo(x, y0); tctx.stroke();
      const time = new Date(sec * 1000).toLocaleTimeString('zh-TW', { hour12: false });
      tip.replaceChildren(
        el('span', 't-m', time + '　'),
        el('b', '', `${fmt(row[0] + row[1] + row[2] + row[3])} 請求`),
        el('span', 't-m', `　平台 ${fmt(row[0])} · 連線 ${fmt(row[1])} · 答錯 ${row[2]} · 解出 ${row[3]}`),
      );
      tip.hidden = false;
      const tw = tip.offsetWidth;
      tip.style.left = clamp(x - tw / 2, 0, W - tw) + 'px';
    } else {
      tip.hidden = true;
    }
  }

  // ---- 側欄 -----------------------------------------------------------------
  function syncList(ol, items, kind, update) {
    const existing = new Map();
    for (const li of [...ol.children]) {
      if (li.dataset.id !== undefined) existing.set(li.dataset.id, li); else li.remove();
    }
    for (const item of items) {
      let li = existing.get(item.id);
      if (li) existing.delete(item.id);
      else {
        li = el('li');
        li.dataset.kind = kind; li.dataset.id = item.id;
        const top = el('div', 'r-top');
        top.append(el('span', 'sw'), el('span', 'r-name'), el('span', 'r-val'));
        const bar = el('div', 'r-bar');
        bar.append(el('i'));
        li.append(top, bar, el('div', 'r-meta'));
      }
      update(li, item);
      ol.append(li);              // 依排序重新排入（既有節點會被移動而不是重建）
    }
    for (const li of existing.values()) li.remove();
    if (!items.length) ol.append(el('li', 'none', '目前沒有活動'));
  }

  function fillRow(li, name, value, frac, color, meta, anon) {
    const [sw, nm, val] = li.firstChild.children;
    sw.className = anon ? 'sw anon' : 'sw';
    sw.style.background = anon ? '' : color;
    nm.textContent = name; nm.title = name;
    val.textContent = fmt(value);
    const bar = li.children[1].firstChild;
    bar.style.width = (frac * 100).toFixed(1) + '%';
    bar.style.background = color;
    li.children[2].textContent = meta;
  }

  function renderRanks() {
    const sec = Math.floor(nowS());
    const rowsFor = (ol) => {
      const row = ol.querySelector('li[data-id]');
      return Math.max(3, Math.floor(ol.clientHeight / (row ? row.offsetHeight : 50)));
    };

    const chalOl = $('rank-chals');
    const chals = [...S.chals.values()]       // 服務掛掉的題目永遠排在最上面，沒流量也看得到
      .map((c) => ({ id: c.id, c, v: c.roll.sum(sec), down: isDown(c) }))
      .sort((x, y) => y.down - x.down || y.v - x.v || y.c.total - x.c.total || x.c.name.localeCompare(y.c.name))
      .slice(0, rowsFor(chalOl));
    const cMax = Math.max(1, ...chals.map((x) => x.v));
    syncList(chalOl, chals, 'chal', (li, x) => {
      const h = healthOf(x.c);
      const bad = h && h.s !== 'up';
      li.classList.toggle('down', !!h && h.s === 'down');
      li.classList.toggle('slow', !!h && h.s === 'slow');
      fillRow(li, x.c.name, x.v, x.v / cMax, catColor(x.c.category),
        bad ? (h.s === 'down' ? '⚠ ' : '◷ ') + healthText(h)
          : `${x.c.category} · ${x.c.value} 分 · ✓ ${x.c.solves} · ✕ ${x.c.fails}`, false);
    });

    const best = new Map();       // 每個外圈節點目前最常打的題目
    for (const l of S.links.values()) {
      const v = l.roll.sum(sec);
      if (v <= 0) continue;
      const b = best.get(l.a);
      if (!b || v > b.v) best.set(l.a, { v, c: l.c });
    }
    let active = 0;
    const all = [];
    for (const a of S.actors.values()) {
      a.rate = a.roll.sum(sec);
      if (a.agg) continue;      // 「其他」只是畫面上的合併節點，不算進排行
      if (a.rate > 0) { active++; all.push({ id: a.key, a, v: a.rate }); }
    }
    const actorOl = $('rank-actors');
    all.sort((x, y) => y.v - x.v || x.a.name.localeCompare(y.a.name));
    const actors = all.slice(0, rowsFor(actorOl));
    const aMax = Math.max(1, ...actors.map((x) => x.v));
    syncList(actorOl, actors, 'actor', (li, x) => {
      const b = best.get(x.a) || (x.a.lastC && { c: x.a.lastC });   // 沒在圈上的用最後打的題目
      fillRow(li, x.a.name, x.v, x.v / aMax, b ? catColor(b.c.category) : INK.text2,
        b ? `→ ${b.c.name}` : '', x.a.anon);
    });
    markFocusRows();

    let total = 0, solves = 0;
    for (const c of S.chals.values()) { total += c.total; solves += c.solves; }
    $('t-actors').textContent = active;
    $('t-solves').textContent = fmt(solves);
    $('t-total').textContent = fmt(total);
  }

  function renderLegend() {
    const box = $('legend');
    const rows = [];
    const present = S.cats.filter((cat) => [...S.chals.values()].some((c) => c.category === cat));
    present.forEach((cat) => {
      const row = el('div', 'row');
      const sw = el('span', 'sw');
      sw.style.background = catColor(cat);
      row.append(sw, el('span', '', cat));
      rows.push(row);
    });
    if (present.length) rows.push(el('div', 'sep'));
    for (const [glyph, text] of [['●', '一個請求'], ['✓', '解出題目'], ['✕', 'Flag 答錯'], ['○', '未登入的來源 IP']]) {
      const row = el('div', 'row');
      row.append(el('span', 'glyph', glyph), el('span', '', text));
      rows.push(row);
    }
    if (S.health.size) {
      const row = el('div', 'row');
      row.append(el('span', 'glyph down', '◎'), el('span', '', '題目服務異常'));
      rows.push(row);
    }
    box.replaceChildren(...rows);
  }

  function renderCard() {
    const card = $('card');
    if (!S.focus) { card.hidden = true; return; }
    const sec = Math.floor(nowS());
    const title = el('div', 'c-title');
    const sw = el('span', 'sw');
    const stats = el('div', 'c-stats');
    const stat = (v, label) => { const d = el('div'); d.append(el('b', '', v), el('span', '', label)); stats.append(d); };
    let sub, head, health = null;
    const rows = [];
    if (S.focus.kind === 'chal') {
      const c = S.chals.get(S.focus.id);
      if (!c) { clearFocus(true); return; }
      sw.style.background = catColor(c.category);
      title.append(sw, el('span', '', c.name));
      sub = `${c.category} · ${c.value} 分`;
      if (healthOf(c)) health = healthOf(c);
      stat(fmt(c.roll.sum(sec)), '近 60 秒請求');
      stat('✓ ' + c.solves, '解出');
      stat('✕ ' + c.fails, '答錯');
      head = `正在打這題的${unitLabel()}`;
      for (const l of S.links.values()) if (l.c === c) rows.push([l.a.name, l.roll.sum(sec)]);
    } else {
      const a = S.actors.get(S.focus.id);
      if (!a) { clearFocus(true); return; }
      if (a.anon) sw.className = 'sw anon'; else sw.style.background = INK.text2;
      title.append(sw, el('span', '', a.name));
      sub = a.agg ? `外圈放不下的${unitLabel()}，流量合併顯示在這裡` : a.anon ? '尚未對應到帳號的來源 IP' : unitLabel();
      for (const l of S.links.values()) if (l.a === a) rows.push([l.c.name, l.roll.sum(sec)]);
      stat(fmt(a.roll.sum(sec)), '近 60 秒請求');
      stat(String(rows.filter((r) => r[1] > 0).length), '同時在打的題目');
      head = '正在打的題目';
    }
    const list = rows.filter((r) => r[1] > 0).sort((x, y) => y[1] - x[1]).slice(0, 6);
    const body = [title, el('div', 'c-sub', sub)];
    if (health) body.push(el('div', 'c-health ' + health.s, healthText(health)));
    body.push(stats, el('div', 'c-head', head));
    if (!list.length) body.push(el('div', 'c-head', '（近 60 秒沒有活動）'));
    for (const [name, v] of list) {
      const row = el('div', 'c-row');
      row.append(el('span', '', name), el('span', '', fmt(v)));
      body.push(row);
    }
    body.push(el('div', 'c-pin', S.pinned ? '已固定 · 點空白處取消' : '點一下可固定'));
    card.replaceChildren(...body);
    card.hidden = false;
  }

  function pushFeed(ev, a, c, force) {
    if (!force && GROUP[ev.type] !== 'submit') {     // 一般事件限流，提交事件一定顯示
      const t = performance.now();
      S.feedTokens = Math.min(5, S.feedTokens + (t - S.feedT) / 220);
      S.feedT = t;
      if (S.feedTokens < 1) return;
      S.feedTokens -= 1;
    }
    const li = el('li');
    const time = el('time', '', new Date(ev.ts * 1000).toLocaleTimeString('zh-TW', { hour12: false }));
    const sw = el('span', 'sw');
    sw.style.background = catColor(c.category);
    let tagText = LABEL[ev.type];
    if (ev.type === 'traffic' && ev.count > 1) tagText += ' ×' + fmt(ev.count);
    if (ev.type === 'solve' && ev.fb) tagText = '✓ 首殺';
    const tag = el('span', 'tag' + (ev.type === 'fail' ? ' fail' : ev.type === 'solve' ? ' solve' : ''), tagText);
    li.append(time, el('span', 'who' + (a.anon ? ' anon' : ''), a.name), el('span', 'arrow', '→'), sw, el('span', 'what', c.name), tag);
    const feed = $('feed');
    feed.prepend(li);
    while (feed.children.length > 40) feed.lastChild.remove();
  }

  function toast(ev, a, c) {
    const box = $('toasts');
    const t = el('div', 'toast');
    const who = ev.team && a.name !== ev.user ? `${a.name}（${ev.user}）` : a.name;
    t.append(el('span', 'ico', '✓'));
    if (ev.fb) t.append(el('span', 'fb', '首殺'));
    t.append(el('b', '', who), el('span', '', '解出'), el('b', '', c.name), el('span', '', `+${c.value}`));
    box.append(t);
    while (box.children.length > 3) box.firstChild.remove();
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 600); }, ev.fb ? 6500 : 4500);
  }

  // ---- 週期更新 -------------------------------------------------------------
  function maintain() {
    const ns = nowS();
    const o = S.actors.get('O:');
    if (o) {                    // 更新「其他 N 隊」的人數
      let n = 0;
      for (const a of S.actors.values()) if (!a.agg && a.slot < 0 && ns - a.last < WINDOW) n++;
      o.members = n;
      o.name = n ? `其他 ${n} ${unitLabel()}` : '其他';
    }
    for (const [key, a] of S.actors) {
      const idle = ns - a.last;
      if (a.slot >= 0 && idle > WINDOW + 15) { S.slots[a.slot] = null; a.slot = -1; }
      if (idle > 130) S.actors.delete(key);
    }
    for (const [key, l] of S.links) if (ns - l.last > WINDOW + 10) S.links.delete(key);
    const cut = S.buffer.findIndex((ev) => ev.ts >= ns - 125);
    if (cut > 0) S.buffer.splice(0, cut); else if (cut < 0) S.buffer.length = 0;
    const old = Math.floor(ns) - TL_SECONDS - 10;
    for (const sec of S.tl.keys()) if (sec < old) S.tl.delete(sec);
  }

  function updateRps() {
    const sec = Math.floor(nowS());
    let sum = 0;
    for (let s = sec - 5; s < sec; s++) {
      const row = S.tl.get(s);
      if (row) sum += row[0] + row[1] + row[2] + row[3];
    }
    S.rps = sum / 5;
    $('t-rps').textContent = S.rps >= 10 ? fmt(S.rps) : S.rps.toFixed(1);
  }

  // 右上角的現在時間（以伺服器時間為準，和事件時間戳一致）
  const clockFmt = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const dateFmt = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', weekday: 'short' });
  let clockLast = '';
  function tickClock() {
    const d = new Date(nowS() * 1000);
    const t = clockFmt.format(d);
    if (t === clockLast) return;
    clockLast = t;
    $('clock-t').textContent = t;
    $('clock-t').dateTime = d.toISOString();
    $('clock-d').textContent = dateFmt.format(d);
  }

  function refresh() {
    updateRps();
    renderRanks();
    renderCard();
    drawTimeline();
  }

  function syncModeUi() {
    const unit = unitLabel();
    $('actors-title').textContent = '活躍' + unit;
    $('t-actors-l').textContent = '活躍' + unit;
    $('sec-mode').hidden = !S.hasTeams;      // 沒有隊伍資料時，選單裡不顯示「顯示單位」
    for (const b of document.querySelectorAll('.seg button')) b.classList.toggle('on', b.dataset.mode === S.mode);
  }

  // ---- 互動 -----------------------------------------------------------------
  function bind() {
    for (const b of document.querySelectorAll('.seg button')) {
      b.addEventListener('click', () => {
        if (S.mode === b.dataset.mode) return;
        S.mode = b.dataset.mode;
        syncModeUi();
        rebuild();
      });
    }
    $('health-chip').addEventListener('click', () => {
      const id = $('health-chip').dataset.id;
      if (id && S.chals.has(id)) setFocus('chal', id, true);
    });
    // 顯示選項下拉選單：點按鈕開關，點選單外面或按 Esc 關閉；勾選項目時保持開啟方便連續調整
    const menuBtn = $('btn-menu'), menu = $('menu');
    const setMenu = (open) => {
      menu.hidden = !open;
      menuBtn.setAttribute('aria-expanded', String(open));
    };
    menuBtn.addEventListener('click', () => setMenu(menu.hidden));
    document.addEventListener('pointerdown', (e) => {
      if (!menu.hidden && !e.target.closest('.menu-wrap')) setMenu(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !menu.hidden) { setMenu(false); menuBtn.focus(); }
    });

    const setOpt = (el, on) => {
      el.classList.toggle('on', on);
      el.setAttribute('aria-pressed', String(on));
    };
    // 版面：左右兩欄、時間軸可以收起，讓中間的流量圖撐滿；設定記在瀏覽器裡
    const LAYOUT_KEY = 'ctfd-visual-layout';
    const layoutPref = { left: true, right: true, timeline: true };
    try { Object.assign(layoutPref, JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}')); } catch (_) { /* ignore */ }
    const panels = { left: $('p-chals'), right: document.querySelector('.right'), timeline: document.querySelector('.timeline') };
    const applyLayout = () => {
      document.querySelector('.grid').classList.toggle('hide-left', !layoutPref.left);
      document.querySelector('.grid').classList.toggle('hide-right', !layoutPref.right);
      document.querySelector('.center').classList.toggle('hide-tl', !layoutPref.timeline);
      for (const [k, el] of Object.entries(panels)) el.inert = !layoutPref[k];   // 收起的欄不能被 Tab 選到
      for (const opt of document.querySelectorAll('.opt[data-panel]')) setOpt(opt, !!layoutPref[opt.dataset.panel]);
    };
    for (const opt of document.querySelectorAll('.opt[data-panel]')) {
      opt.addEventListener('click', () => {
        const k = opt.dataset.panel;
        layoutPref[k] = !layoutPref[k];
        try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layoutPref)); } catch (_) { /* ignore */ }
        applyLayout();
      });
    }
    applyLayout();

    // 視角：地圖自轉、斜角俯視
    const syncViewUi = () => {
      for (const opt of document.querySelectorAll('.opt[data-view]')) setOpt(opt, !!VIEW[opt.dataset.view]);
    };
    for (const opt of document.querySelectorAll('.opt[data-view]')) {
      opt.addEventListener('click', () => {
        const k = opt.dataset.view;
        VIEW[k] = !VIEW[k];
        try { localStorage.setItem(VIEW_KEY, JSON.stringify(VIEW)); } catch (_) { /* ignore */ }
        if (k === 'tilt') {        // 斜角會改變圓環大小，要重新排版
          V.k = VIEW.tilt ? TILT_K : 1;
          layout();
        }
        syncViewUi();
      });
    }
    syncViewUi();

    for (const opt of document.querySelectorAll('.opt[data-filter]')) {
      opt.addEventListener('click', () => {
        const f = opt.dataset.filter;
        S.filters[f] = !S.filters[f];
        setOpt(opt, S.filters[f]);
        rebuild();
      });
    }
    $('opt-cine').addEventListener('click', (e) => {
      S.cineOn = !S.cineOn;
      setOpt(e.currentTarget, S.cineOn);
      if (!S.cineOn && S.cine) endCine(true);
    });
    const soundOpt = $('opt-sound');
    const syncSoundUi = () => {
      const locked = Sound.locked;
      setOpt(soundOpt, Sound.wanted);
      soundOpt.classList.toggle('locked', locked);
      menuBtn.classList.toggle('attn', locked);
      menuBtn.title = locked ? '音效已開啟，點一下頁面任何地方即可出聲' : '';
      $('opt-sound-d').textContent = locked ? '瀏覽器擋住了，點一下頁面即可出聲' : '警笛、命中與插旗音效';
    };
    Sound.onChange = syncSoundUi;
    soundOpt.addEventListener('click', () => Sound.toggle());
    // 已開啟音效時，頁面上任何一次點擊 / 按鍵都順便解鎖瀏覽器的自動播放限制
    for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, () => Sound.unlock(), true);
    syncSoundUi();
    $('btn-full').addEventListener('click', () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen().catch(() => {});
    });

    const pos = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    cv.addEventListener('mousemove', (e) => {
      const hit = hitTest(...pos(e));
      cv.style.cursor = hit ? 'pointer' : 'default';
      if (S.pinned) return;
      if (hit) setFocus(hit.kind, hit.id, false); else clearFocus(false);
    });
    cv.addEventListener('mouseleave', () => clearFocus(false));
    cv.addEventListener('click', (e) => {
      const hit = hitTest(...pos(e));
      if (!hit) return clearFocus(true);
      const same = S.pinned && S.focus && S.focus.kind === hit.kind && S.focus.id === hit.id;
      if (same) clearFocus(true); else setFocus(hit.kind, hit.id, true);
    });

    for (const ol of document.querySelectorAll('.rank')) {
      ol.addEventListener('mouseover', (e) => {
        const li = e.target.closest('li[data-id]');
        if (li && !S.pinned) setFocus(li.dataset.kind, li.dataset.id, false);
      });
      ol.addEventListener('mouseleave', () => clearFocus(false));
      ol.addEventListener('click', (e) => {
        const li = e.target.closest('li[data-id]');
        if (!li) return;
        const same = S.pinned && S.focus && S.focus.kind === li.dataset.kind && S.focus.id === li.dataset.id;
        if (same) clearFocus(true); else setFocus(li.dataset.kind, li.dataset.id, true);
      });
    }

    tlCv.addEventListener('mousemove', (e) => {
      const r = tlCv.getBoundingClientRect();
      const pw = TL.W - TL.padL - TL.padR;
      const i = Math.floor(((e.clientX - r.left - TL.padL) / pw) * TL_SECONDS);
      S.tlHover = i >= 0 && i < TL_SECONDS ? i : -1;
      drawTimeline();
    });
    tlCv.addEventListener('mouseleave', () => { S.tlHover = -1; drawTimeline(); });

    new ResizeObserver(layout).observe(flowEl);
    new ResizeObserver(() => { layoutTimeline(); drawTimeline(); }).observe(tlCv.parentElement);
  }

  // ---- 啟動 -----------------------------------------------------------------
  let last = performance.now();
  function frame() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    draw(now, dt);
    requestAnimationFrame(frame);
  }

  bind();
  layout();
  renderLegend();
  syncModeUi();
  $('empty').hidden = false;
  tickClock();
  setInterval(() => { maintain(); renderRanks(); }, 1000);
  setInterval(() => { updateRps(); renderCard(); drawTimeline(); tickClock(); densityTick(); }, 250);
  connect();
  requestAnimationFrame(frame);
})();
