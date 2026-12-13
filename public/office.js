// Veeky HQ — isometric office scene (SVG, no build step)
// Fixed isometric camera: the office seen from above at an angle.
// Real work state comes from the API; movement here is decoration only.

const T = 34;      // tile width unit
const H = 17;      // tile half height
const VZ = 30;     // pixels per height unit
const OX = 470;    // screen origin x
const OY = 100;    // screen origin y

const FX = 18;     // floor width in tiles
const FY = 13;     // floor depth in tiles

const NS = "http://www.w3.org/2000/svg";

function P(x, y, z = 0) {
  return [OX + (x - y) * T, OY + (x + y) * H - z * VZ];
}

function el(name, attrs = {}, parent) {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    node.setAttribute(k, String(v));
  }
  if (parent) parent.appendChild(node);
  return node;
}

function poly(points, attrs, parent) {
  return el("polygon", { points: points.map((p) => p.join(",")).join(" "), ...attrs }, parent);
}

function lineAttrs(a, b) {
  return { x1: a[0], y1: a[1], x2: b[0], y2: b[1] };
}

// Isometric box: (x,y) is the far corner on the floor, w along +x, d along +y, h up.
function box(parent, x, y, w, d, h, z0, colors) {
  const top = [P(x, y, z0 + h), P(x + w, y, z0 + h), P(x + w, y + d, z0 + h), P(x, y + d, z0 + h)];
  const right = [P(x + w, y, z0 + h), P(x + w, y + d, z0 + h), P(x + w, y + d, z0), P(x + w, y, z0)];
  const left = [P(x, y + d, z0 + h), P(x + w, y + d, z0 + h), P(x + w, y + d, z0), P(x, y + d, z0)];
  poly(left, { fill: colors.left, stroke: colors.stroke || "rgba(0,0,0,.25)", "stroke-width": .6 }, parent);
  poly(right, { fill: colors.right, stroke: colors.stroke || "rgba(0,0,0,.25)", "stroke-width": .6 }, parent);
  return poly(top, { fill: colors.top, stroke: colors.stroke || "rgba(0,0,0,.18)", "stroke-width": .6 }, parent);
}

function floorQuad(parent, x, y, w, d, fill, opacity = 1, stroke = "none") {
  const pts = [P(x, y), P(x + w, y), P(x + w, y + d), P(x, y + d)];
  return poly(pts, { fill, opacity, stroke, "stroke-width": 1 }, parent);
}

function textNode(parent, str, x, y, attrs = {}) {
  const t = el("text", { x, y, ...attrs }, parent);
  t.textContent = str;
  return t;
}

const DESK_COLORS = {
  top: "#3a4f66",
  left: "#233040",
  right: "#2b3c4e",
};

// 8 employee desks + John's glass room. Big desks so the floor has no dead space.
// Desk slots, in fill order. The first 8 are today's layout; the rest are overflow
// slots so the office can hold a variable number of employees without breaking.
const MEETING_SPOTS = [
  { x: 1.8, y: 1.3 }, { x: 2.9, y: 1.3 }, { x: 4.0, y: 1.3 },
  { x: 1.8, y: 3.6 }, { x: 2.9, y: 3.6 }, { x: 4.0, y: 3.6 },
];

const DESK_SLOTS = [
  { x: 1.0,  y: 6.0,  w: 3.0, d: 1.7 },
  { x: 1.0,  y: 8.4,  w: 3.0, d: 1.7 },
  { x: 1.0,  y: 10.8, w: 3.0, d: 1.7 },
  { x: 6.0,  y: 1.0,  w: 3.0, d: 1.7 },
  { x: 9.4,  y: 1.0,  w: 3.0, d: 1.7 },
  { x: 13.4, y: 4.0,  w: 3.0, d: 1.7 },
  { x: 13.6, y: 6.2,  w: 3.0, d: 1.7 },
  { x: 8.8,  y: 9.4,  w: 3.0, d: 1.7 },
  // overflow
  { x: 4.4,  y: 4.4,  w: 2.5, d: 1.4 },
  { x: 4.4,  y: 7.0,  w: 2.5, d: 1.4 },
  { x: 4.4,  y: 9.6,  w: 2.5, d: 1.4 },
  { x: 6.0,  y: 3.2,  w: 2.5, d: 1.4 },
  { x: 9.4,  y: 3.2,  w: 2.5, d: 1.4 },
  { x: 12.4, y: 1.0,  w: 2.5, d: 1.4 },
  { x: 15.4, y: 1.0,  w: 2.5, d: 1.4 },
  { x: 11.0, y: 6.0,  w: 2.5, d: 1.4 },
  { x: 11.0, y: 8.2,  w: 2.5, d: 1.4 },
  { x: 11.0, y: 10.4, w: 2.5, d: 1.4 },
  { x: 13.6, y: 10.4, w: 2.5, d: 1.4 },
  { x: 6.2,  y: 8.2,  w: 2.5, d: 1.4 },
  { x: 6.2,  y: 10.4, w: 2.5, d: 1.4 },
  { x: 15.4, y: 3.0,  w: 2.5, d: 1.4 },
  { x: 2.2,  y: 3.2,  w: 2.5, d: 1.4 },
  { x: 15.4, y: 8.2,  w: 2.5, d: 1.4 },
  { x: 2.2,  y: 1.0,  w: 2.5, d: 1.4 },
];

let DESKS = [];
const plates = [];
const deskScreens = new Map();
const deskHalos = new Map();
const plateParts = new Map();

// Solid furniture the walkers must go around. Filled once the desks are laid out.
const BLOCK = [];
function buildBlocks() {
  BLOCK.length = 0;
  for (const d of DESKS) BLOCK.push({ x0: d.x - 0.1, y0: d.y - 0.1, x1: d.x + d.w + 0.1, y1: d.y + d.d + 0.1 });
  BLOCK.push({ x0: 7.0, y0: 5.2, x1: 11.4, y1: 8.4 });   // المدير (زجاج مقفول)
  BLOCK.push({ x0: 1.5, y0: 1.8, x1: 4.3, y1: 3.3 });     // طربيزة الاجتماعات
  BLOCK.push({ x0: 13.4, y0: 0.7, x1: 16.8, y1: 1.75 });  // كاونتر القهوة
  BLOCK.push({ x0: 12.4, y0: 8.6, x1: 15.5, y1: 10.5 });  // بلياردو
  BLOCK.push({ x0: 15.6, y0: 9.8, x1: 17.9, y1: 11.3 });  // تنس طاولة
  BLOCK.push({ x0: 4.4, y0: 10.4, x1: 7.4, y1: 12.0 });   // طاولة الانتظار
  BLOCK.push({ x0: 8.5, y0: 12.3, x1: 10.9, y1: 12.95 }); // رفوف المكتبة
  BLOCK.push({ x0: 9.0, y0: 11.4, x1: 10.1, y1: 12.1 });  // طربيزة المكتبة
}

// Everywhere an idle employee can be. Spots are standing places next to the furniture.
const DESTINATIONS = [
  { id: "coffee", label: "ركن القهوة", spots: [[13.6, 2.45], [14.9, 2.45], [16.1, 2.45], [13.3, 3.15], [16.9, 2.9]] },
  { id: "games", label: "بلياردو وتنس", spots: [[12.3, 9.4], [12.3, 10.7], [13.6, 10.9], [15.2, 11.0], [16.4, 12.0], [15.2, 12.15], [13.4, 12.1]] },
  { id: "library", label: "المكتبة", spots: [[8.9, 11.9], [9.7, 11.95], [10.5, 11.9], [10.9, 12.5], [8.6, 12.5]] },
  { id: "meeting", label: "قاعة الاجتماعات", spots: [[1.8, 1.3], [2.9, 1.3], [4.0, 1.3], [1.8, 3.6], [2.9, 3.6], [4.0, 3.6]] },
  { id: "corridor", label: "الممر", spots: [[5.2, 4.9], [6.6, 4.9], [9.9, 4.7], [11.6, 5.4], [5.2, 8.8], [11.7, 7.4], [3.0, 5.4], [12.0, 6.6]] },
];

const STEP = 0.25;
function freeAt(x, y) {
  if (x < 0.45 || y < 0.45 || x > FX - 0.45 || y > FY - 0.45) return false;
  for (const b of BLOCK) if (x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1) return false;
  return true;
}
function nearestFree(x, y) {
  if (freeAt(x, y)) return { x, y };
  for (let r = STEP; r < 3.2; r += STEP) {
    for (let a = 0; a < 16; a++) {
      const ang = (a / 16) * Math.PI * 2;
      const nx = x + Math.cos(ang) * r, ny = y + Math.sin(ang) * r;
      if (freeAt(nx, ny)) return { x: nx, y: ny };
    }
  }
  return { x, y };
}
function lineClear(a, b) {
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  const n = Math.max(2, Math.ceil(d / 0.12));
  for (let i = 1; i < n; i++) {
    const t = i / n;
    if (!freeAt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t)) return false;
  }
  return true;
}
// Breadth-first over a small grid, then pulled tight so people walk straight where they can.
function findPath(from, to) {
  const gx = Math.round(FX / STEP), gy = Math.round(FY / STEP);
  const cell = (x, y) => [Math.min(gx - 1, Math.max(0, Math.round(x / STEP))), Math.min(gy - 1, Math.max(0, Math.round(y / STEP)))];
  const start = nearestFree(from.x, from.y), goal = nearestFree(to.x, to.y);
  const [sx, sy] = cell(start.x, start.y), [tx, ty] = cell(goal.x, goal.y);
  const key = (x, y) => y * gx + x;
  const seen = new Uint8Array(gx * gy);
  const prev = new Int32Array(gx * gy).fill(-1);
  const q = [key(sx, sy)];
  seen[key(sx, sy)] = 1;
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  let found = false;
  for (let head = 0; head < q.length && !found; head++) {
    const cur = q[head];
    const cx = cur % gx, cy = Math.floor(cur / gx);
    for (const [dx, dy] of dirs) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= gx || ny >= gy) continue;
      const k = key(nx, ny);
      if (seen[k]) continue;
      const wx = nx * STEP, wy = ny * STEP;
      if (!freeAt(wx, wy)) continue;
      if (dx && dy && (!freeAt(cx * STEP + dx * STEP, cy * STEP) || !freeAt(cx * STEP, cy * STEP + dy * STEP))) continue;
      seen[k] = 1;
      prev[k] = cur;
      if (nx === tx && ny === ty) { found = true; break; }
      q.push(k);
    }
  }
  const pts = [];
  if (found) {
    let k = key(tx, ty);
    while (k !== -1) {
      pts.push({ x: (k % gx) * STEP, y: Math.floor(k / gx) * STEP });
      k = prev[k];
    }
    pts.reverse();
  }
  pts.push({ x: goal.x, y: goal.y });
  if (!pts.length) return [{ x: goal.x, y: goal.y }];
  // string-pull
  const out = [];
  let anchor = { x: from.x, y: from.y };
  let i = 0;
  while (i < pts.length) {
    let j = pts.length - 1;
    for (; j > i; j--) if (lineClear(anchor, pts[j])) break;
    out.push(pts[j]);
    anchor = pts[j];
    i = j + 1;
  }
  if (!out.length) out.push({ x: goal.x, y: goal.y });
  return out;
}

function shortRole(role, max) {
  const s = String(role || "").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const i = cut.lastIndexOf(" ");
  return (i > 6 ? cut.slice(0, i) : cut) + "…";
}

function layoutDesks(agents) {
  const workers = (agents || []).filter((a) => a.id !== "john" && a.active !== 0);
  DESKS = workers.slice(0, DESK_SLOTS.length).map((a, i) => ({
    id: a.id, label: a.name, role: (a.role || "").trim(), ...DESK_SLOTS[i],
  }));
}

export function mountOffice(svg, opts = {}) {
  layoutDesks(opts.agents);
  svg.innerHTML = "";

  const defs = el("defs", {}, svg);
  const floorGrad = el("linearGradient", { id: "floorGrad", x1: "0", y1: "0", x2: "1", y2: "1" }, defs);
  el("stop", { offset: "0", "stop-color": "#182433" }, floorGrad);
  el("stop", { offset: "1", "stop-color": "#0e1721" }, floorGrad);

  const glassGrad = el("linearGradient", { id: "glassGrad", x1: "0", y1: "0", x2: "0", y2: "1" }, defs);
  el("stop", { offset: "0", "stop-color": "rgba(150,205,255,.20)" }, glassGrad);
  el("stop", { offset: "1", "stop-color": "rgba(110,170,230,.06)" }, glassGrad);

  const glow = el("filter", { id: "glow", x: "-40%", y: "-40%", width: "180%", height: "180%" }, defs);
  el("feGaussianBlur", { stdDeviation: "3.4", result: "b" }, glow);
  const merge = el("feMerge", {}, glow);
  el("feMergeNode", { in: "b" }, merge);
  el("feMergeNode", { in: "SourceGraphic" }, merge);

  // ---------------------------------------------------------------- floor
  const floorLayer = el("g", {}, svg);
  floorQuad(floorLayer, 0, 0, FX, FY, "url(#floorGrad)", 1);
  const tileLayer = el("g", { opacity: ".5" }, floorLayer);
  for (let x = 0; x < FX; x++) {
    for (let y = 0; y < FY; y++) {
      if ((x + y) % 2 === 0) floorQuad(tileLayer, x, y, 1, 1, "#16222f", .5);
    }
  }
  poly([P(0, FY), P(FX, FY), P(FX, FY, -.6), P(0, FY, -.6)], { fill: "#0a1118" }, floorLayer);
  poly([P(FX, 0), P(FX, FY), P(FX, FY, -.6), P(FX, 0, -.6)], { fill: "#0b131b" }, floorLayer);

  // ---------------------------------------------------------------- walls
  const wallLayer = el("g", {}, svg);
  const WH = 3.0;
  poly([P(0, 0, WH), P(FX, 0, WH), P(FX, 0, 0), P(0, 0, 0)], { fill: "#0e1822", stroke: "#16232f", "stroke-width": 1 }, wallLayer);
  poly([P(0, 0, WH), P(0, FY, WH), P(0, FY, 0), P(0, 0, 0)], { fill: "#0b141d", stroke: "#16232f", "stroke-width": 1 }, wallLayer);
  for (let x = 2; x < FX; x += 2.5) el("line", { ...lineAttrs(P(x, 0, 0), P(x, 0, WH)), stroke: "#16232f", "stroke-width": 1 }, wallLayer);
  for (let y = 2; y < FY; y += 2.5) el("line", { ...lineAttrs(P(0, y, 0), P(0, y, WH)), stroke: "#14202b", "stroke-width": 1 }, wallLayer);
  el("line", { ...lineAttrs(P(0, 0, WH - .35), P(FX, 0, WH - .35)), stroke: "#3ee0c8", "stroke-width": 1.6, opacity: .45, filter: "url(#glow)" }, wallLayer);
  el("line", { ...lineAttrs(P(0, 0, WH - .35), P(0, FY, WH - .35)), stroke: "#7cc4ff", "stroke-width": 1.6, opacity: .35, filter: "url(#glow)" }, wallLayer);

  const signP = P(7.6, 0, 2.05);
  el("rect", { x: signP[0], y: signP[1] - 18, width: 168, height: 32, rx: 9, fill: "rgba(9,16,23,.9)", stroke: "#22404d" }, wallLayer);
  textNode(wallLayer, "VEEKY HQ", signP[0] + 84, signP[1] + 3, {
    "text-anchor": "middle", fill: "#3ee0c8", "font-size": "15", "font-weight": "800", "letter-spacing": "3",
    "font-family": "Space Grotesk, sans-serif",
  });

  // ---------------------------------------------------------------- furniture
  const objLayer = el("g", {}, svg);

  function nameplate(g, d, color) {
    // Screen-aligned plate sitting on the desk top: readable at 100% zoom.
    const p = P(d.x + d.w / 2, d.y + d.d * 0.5, 0.74);
    const nameW = d.label.length * 7.2 + 18;
    const roleW = d.role.length * 4.4 + 16;
    const w = Math.max(nameW, roleW, 74);
    const rect = el("rect", { x: p[0] - w / 2, y: p[1] - 21, width: w, height: 31, rx: 6, fill: "rgba(8,14,20,.94)", stroke: "rgba(120,160,195,.35)", "stroke-width": 1 }, g);
    const nameT = textNode(g, d.label, p[0], p[1] - 9, { "text-anchor": "middle", fill: color || "#e8f1fb", "font-size": "11", "font-weight": "700", "font-family": "Cairo, sans-serif" }, g);
    const roleT = textNode(g, d.role, p[0], p[1] + 5.5, { "text-anchor": "middle", fill: "#8ba1b7", "font-size": "7.4", "font-family": "Cairo, sans-serif" }, g);
    plateParts.set(d.id, { rect, nameT, roleT });
  }

  function drawDesk(d) {
    const g = el("g", { class: "desk-group clickable", "data-agent": d.id }, objLayer);
    floorQuad(g, d.x - .2, d.y - .2, d.w + .4, d.d + .4, "#05090d", .45);
    box(g, d.x + .12, d.y + .12, .16, .16, .52, 0, { top: "#243241", left: "#1a2531", right: "#1e2a37" });
    box(g, d.x + d.w - .28, d.y + d.d - .28, .16, .16, .52, 0, { top: "#243241", left: "#1a2531", right: "#1e2a37" });
    const topNode = box(g, d.x, d.y, d.w, d.d, .18, .52, DESK_COLORS);
    topNode.setAttribute("class", "desk-top");
    // laptop
    box(g, d.x + .5, d.y + .42, 1.05, .72, .06, .70, { top: "#111c27", left: "#0c141d", right: "#0e1720" });
    const scr = box(g, d.x + .5, d.y + .40, 1.05, .07, .62, .76, { top: "#173842", left: "#102a34", right: "#132f39" });
    scr.setAttribute("class", "screen");
    deskScreens.set(d.id, scr);
    const hp = P(d.x + d.w / 2, d.y + d.d / 2, 0);
    const halo = el("ellipse", { cx: hp[0], cy: hp[1], rx: 34, ry: 17, fill: "rgba(70,225,205,.20)", stroke: "rgba(70,225,205,.55)", "stroke-width": 1.2, opacity: 0 }, g);
    deskHalos.set(d.id, halo);
    // mug
    box(g, d.x + d.w - .72, d.y + .45, .34, .34, .26, .70, { top: "#46586c", left: "#2e3c4c", right: "#37475a" });
    // chair
    const ch = P(d.x + d.w / 2, d.y - .72, 0);
    el("ellipse", { cx: ch[0], cy: ch[1], rx: 15, ry: 8, fill: "#05090d", opacity: .5 }, g);
    el("rect", { x: ch[0] - 11, y: ch[1] - 16, width: 22, height: 18, rx: 6, fill: "#1c2a38", stroke: "#26374a" }, g);
    el("rect", { x: ch[0] - 9, y: ch[1] - 34, width: 18, height: 21, rx: 6, fill: "#24333f", stroke: "#2e4356" }, g);
    plates.push(d);
    return g;
  }

  function drawPlant(parent, x, y) {
    const p = P(x, y, 0);
    el("ellipse", { cx: p[0], cy: p[1], rx: 10, ry: 5.5, fill: "#05090d", opacity: .5 }, parent);
    el("rect", { x: p[0] - 7, y: p[1] - 13, width: 14, height: 13, rx: 3, fill: "#2a3a3a", stroke: "#35514c" }, parent);
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2;
      el("ellipse", {
        cx: p[0] + Math.cos(a) * 7, cy: p[1] - 22 + Math.sin(a) * 5,
        rx: 5, ry: 9, fill: "#2f6b56", opacity: .85,
        transform: `rotate(${(a * 180) / Math.PI} ${p[0]} ${p[1] - 22})`,
      }, parent);
    }
  }

  function drawJohnRoom() {
    const g = el("g", {}, objLayer);
    const x0 = 7.0, y0 = 5.2, x1 = 11.4, y1 = 8.4, GH = 2.1;
    floorQuad(g, x0 + .1, y0 + .1, x1 - x0 - .2, y1 - y0 - .2, "#13202c", .9);
    poly([P(x0, y0, GH), P(x1, y0, GH), P(x1, y0, 0), P(x0, y0, 0)], { fill: "url(#glassGrad)", stroke: "rgba(150,210,255,.36)", "stroke-width": 1.1 }, g);
    poly([P(x0, y0, GH), P(x0, y1, GH), P(x0, y1, 0), P(x0, y0, 0)], { fill: "url(#glassGrad)", stroke: "rgba(150,210,255,.3)", "stroke-width": 1.1 }, g);
    [x0, (x0 + x1) / 2, x1].forEach((xx) => el("line", { ...lineAttrs(P(xx, y0, 0), P(xx, y0, GH)), stroke: "rgba(160,215,255,.45)", "stroke-width": 1.2 }, g));
    [y0, (y0 + y1) / 2, y1].forEach((yy) => el("line", { ...lineAttrs(P(x0, yy, 0), P(x0, yy, GH)), stroke: "rgba(160,215,255,.4)", "stroke-width": 1.2 }, g));
    // desk + two screens
    box(g, 8.0, 5.9, 2.6, 1.4, .2, .55, { top: "#43596f", left: "#243242", right: "#2d3e50" });
    box(g, 8.15, 6.0, .95, .5, .58, .75, { top: "#152a34", left: "#0f1f28", right: "#11242e" });
    box(g, 9.35, 6.0, .95, .5, .58, .75, { top: "#152a34", left: "#0f1f28", right: "#11242e" });
    const ch = P(9.3, 7.7, 0);
    el("ellipse", { cx: ch[0], cy: ch[1], rx: 16, ry: 8.5, fill: "#05090d", opacity: .5 }, g);
    el("rect", { x: ch[0] - 12, y: ch[1] - 17, width: 24, height: 19, rx: 6, fill: "#1d2b3a", stroke: "#2a3d50" }, g);
    el("rect", { x: ch[0] - 10, y: ch[1] - 38, width: 20, height: 24, rx: 6, fill: "#26405a", stroke: "#31506f" }, g);
    drawPlant(g, 10.9, 7.9);
    const p = P(9.3, 8.28, 0.06);
    el("rect", { x: p[0] - 52, y: p[1] - 21, width: 104, height: 27, rx: 6, fill: "rgba(8,16,22,.92)", stroke: "rgba(120,190,225,.4)", "stroke-width": 1 }, g);
    textNode(g, "جون — المدير", p[0], p[1] - 9, { "text-anchor": "middle", fill: "#9fdcff", "font-size": "11", "font-weight": "700", "font-family": "Cairo, sans-serif" });
    textNode(g, "بيوزّع الشغل", p[0], p[1] + 3, { "text-anchor": "middle", fill: "#7e9cb3", "font-size": "8.4", "font-family": "Cairo, sans-serif" });
    return g;
  }

  function drawMeetingRoom() {
    const g = el("g", {}, objLayer);
    const x0 = 0.6, y0 = 0.6, x1 = 5.0, y1 = 4.2, GH = 2.0;
    floorQuad(g, x0, y0, x1 - x0, y1 - y0, "#101c27", .92);
    poly([P(x0, y0, GH), P(x1, y0, GH), P(x1, y0, 0), P(x0, y0, 0)], { fill: "url(#glassGrad)", stroke: "rgba(150,210,255,.3)", "stroke-width": 1 }, g);
    poly([P(x0, y0, GH), P(x0, y1, GH), P(x0, y1, 0), P(x0, y0, 0)], { fill: "url(#glassGrad)", stroke: "rgba(150,210,255,.26)", "stroke-width": 1 }, g);
    [x0, (x0 + x1) / 2, x1].forEach((xx) => el("line", { ...lineAttrs(P(xx, y0, 0), P(xx, y0, GH)), stroke: "rgba(160,215,255,.35)", "stroke-width": 1 }, g));
    box(g, 1.5, 1.8, 2.8, 1.5, .18, .55, { top: "#3a4f66", left: "#22303f", right: "#2a3a4b" });
    [[1.8, 1.3], [2.9, 1.3], [4.0, 1.3], [1.8, 3.6], [2.9, 3.6], [4.0, 3.6]].forEach(([cx, cy]) => {
      const c = P(cx, cy, 0);
      el("rect", { x: c[0] - 8, y: c[1] - 13, width: 16, height: 14, rx: 4, fill: "#1e2d3b", stroke: "#2a3d50" }, g);
    });
    const s = P(2.4, 0.6, 1.55);
    el("rect", { x: s[0] - 28, y: s[1] - 15, width: 66, height: 28, rx: 4, fill: "#0c1a22", stroke: "#2a4a55" }, g);
    el("rect", { x: s[0] - 24, y: s[1] - 11, width: 58, height: 20, rx: 2, fill: "#123340", opacity: .85 }, g);
    const p = P(2.8, 4.05, .06);
    el("rect", { x: p[0] - 52, y: p[1] - 20, width: 104, height: 22, rx: 6, fill: "rgba(8,14,20,.85)", stroke: "rgba(120,160,195,.28)" }, g);
    textNode(g, "قاعة الاجتماعات", p[0], p[1] - 5, { "text-anchor": "middle", fill: "#8ba1b7", "font-size": "9", "font-family": "Cairo, sans-serif" });
    return g;
  }

  function drawCoffeeCorner() {
    const g = el("g", {}, objLayer);
    floorQuad(g, 13.2, 0.6, 4.2, 2.4, "#152230", .85);
    box(g, 13.5, 0.75, 3.2, .95, 1.0, 0, { top: "#40556a", left: "#243242", right: "#2c3c4d" });
    box(g, 14.1, 0.9, .9, .65, .6, 1.0, { top: "#17242e", left: "#101a22", right: "#13202a" });
    box(g, 14.4, 1.05, .32, .32, .2, 1.6, { top: "#2b3a48", left: "#1e2a35", right: "#243140" });
    for (let i = 0; i < 3; i++) {
      el("circle", { cx: P(14.55, 1.2, 1.95)[0], cy: P(14.55, 1.2, 1.95)[1] - i * 7, r: 2.6 - i * .5, fill: "#b9d4e6", opacity: .12 + i * .04, class: "steam" }, g);
    }
    [[13.8, 2.5], [14.9, 2.5], [16.0, 2.5]].forEach(([sx, sy]) => {
      const c = P(sx, sy, 0);
      el("ellipse", { cx: c[0], cy: c[1], rx: 9, ry: 5, fill: "#05090d", opacity: .5 }, g);
      el("ellipse", { cx: c[0], cy: c[1] - 10, rx: 8, ry: 4.6, fill: "#2e4050", stroke: "#3a4f63" }, g);
      el("rect", { x: c[0] - 1.6, y: c[1] - 10, width: 3.2, height: 10, fill: "#243240" }, g);
    });
    drawPlant(g, 17.0, 0.95);
    const p = P(16.5, 1.85, .06);
    el("rect", { x: p[0] - 40, y: p[1] - 19, width: 80, height: 21, rx: 6, fill: "rgba(8,14,20,.85)", stroke: "rgba(120,160,195,.28)" }, g);
    textNode(g, "ركن القهوة", p[0], p[1] - 4.5, { "text-anchor": "middle", fill: "#8ba1b7", "font-size": "9", "font-family": "Cairo, sans-serif" });
    return g;
  }

  function drawGamesRoom() {
    const g = el("g", {}, objLayer);
    floorQuad(g, 12.2, 8.4, 5.2, 4.0, "#111b25", .88);
    box(g, 12.5, 8.7, 2.9, 1.7, .64, 0, { top: "#2e4256", left: "#1d2a38", right: "#243343" });
    floorQuad(g, 12.75, 8.9, 2.4, 1.3, "#227653", .96, "#0e2a1f");
    [[13.2, 9.3, "#f4f7fa"], [13.6, 9.7, "#ffd166"], [14.1, 9.2, "#ef476f"], [14.6, 9.8, "#118ab2"], [15.0, 9.4, "#eaeaea"]].forEach(([bx, by, c]) => {
      const p = P(bx, by, .68);
      el("circle", { cx: p[0], cy: p[1], r: 3.2, fill: c, opacity: .95 }, g);
    });
    box(g, 15.7, 9.9, 2.3, 1.3, .6, 0, { top: "#274257", left: "#1a2836", right: "#213140" });
    floorQuad(g, 15.85, 10.0, 2.0, 1.1, "#235a86", .96);
    el("line", { ...lineAttrs(P(16.85, 10.0, .62), P(16.85, 11.1, .62)), stroke: "#cfe6f5", "stroke-width": 1.5 }, g);
    const p = P(14.6, 12.3, .06);
    el("rect", { x: p[0] - 66, y: p[1] - 19, width: 132, height: 21, rx: 6, fill: "rgba(8,14,20,.85)", stroke: "rgba(120,160,195,.28)" }, g);
    textNode(g, "بلياردو وتنس طاولة", p[0], p[1] - 4.5, { "text-anchor": "middle", fill: "#8ba1b7", "font-size": "9", "font-family": "Cairo, sans-serif" });
    return g;
  }

  function drawWaitingTable() {
    const g = el("g", {}, objLayer);
    const x = 4.4, y = 10.4;
    floorQuad(g, x - .3, y - .3, 3.4, 2.2, "#0f1a24", .8);
    box(g, x, y, 3.0, 1.6, .72, 0, { top: "#3a4f66", left: "#22303f", right: "#2a3a4b" });
    [[x + .5, y - .5], [x + 1.5, y - .5], [x + 2.5, y - .5], [x + .5, y + 2.1], [x + 1.5, y + 2.1], [x + 2.5, y + 2.1]].forEach(([cx, cy]) => {
      const c = P(cx, cy, 0);
      el("rect", { x: c[0] - 8, y: c[1] - 13, width: 16, height: 14, rx: 4, fill: "#1e2d3b", stroke: "#2a3d50" }, g);
    });
    const p = P(x + 1.5, y + 2.6, .06);
    el("rect", { x: p[0] - 58, y: p[1] - 19, width: 116, height: 21, rx: 6, fill: "rgba(8,14,20,.88)", stroke: "rgba(255,180,84,.35)" }, g);
    textNode(g, "طاولة انتظار المهام", p[0], p[1] - 4.5, { "text-anchor": "middle", fill: "#ffb454", "font-size": "9", "font-family": "Cairo, sans-serif" });
    return g;
  }

  function drawLounge() {
    const g = el("g", {}, objLayer);
    drawPlant(g, 4.0, 11.6);
    drawPlant(g, 6.4, 12.3);
    drawPlant(g, 11.6, 6.6);
    return g;
  }

  function drawLibrary() {
    const g = el("g", {}, objLayer);
    floorQuad(g, 8.35, 11.3, 2.75, 1.75, "#101b26", .9);
    const sx = 8.55, sy = 12.3, sw = 2.3, sd = 0.5, sh = 1.65;
    box(g, sx, sy, sw, sd, sh, 0, { top: "#2b3d4e", left: "#1a2632", right: "#22303d" });
    const spine = ["#3ee0c8", "#7cc4ff", "#ffb454", "#e07a9a", "#9adc7a", "#c9a7ff", "#f0e0a0"];
    for (let row = 0; row < 3; row++) {
      let bx = sx + 0.07;
      while (bx < sx + sw - 0.12) {
        const bw = 0.05 + Math.random() * 0.045;
        const bh = 0.26 + Math.random() * 0.14;
        const z0 = 0.1 + row * 0.5;
        poly([P(bx, sy + sd, z0 + bh), P(bx + bw, sy + sd, z0 + bh), P(bx + bw, sy + sd, z0), P(bx, sy + sd, z0)],
          { fill: spine[Math.floor(Math.random() * spine.length)], opacity: .78 }, g);
        bx += bw + 0.035;
      }
    }
    box(g, 9.05, 11.42, 1.0, 0.66, .44, 0, { top: "#3a4f66", left: "#22303f", right: "#2a3a4b" });
    box(g, 9.32, 11.55, .36, .3, .09, .44, { top: "#dbe8f3", left: "#a8bccd", right: "#bfd0de" });
    [[8.8, 11.8], [10.35, 11.8]].forEach(([cx, cy]) => {
      const c = P(cx, cy, 0);
      el("rect", { x: c[0] - 8, y: c[1] - 13, width: 16, height: 14, rx: 4, fill: "#1e2d3b", stroke: "#2a3d50" }, g);
    });
    const p = P(9.75, 12.92, .06);
    el("rect", { x: p[0] - 66, y: p[1] - 19, width: 132, height: 21, rx: 6, fill: "rgba(8,14,20,.85)", stroke: "rgba(120,160,195,.28)" }, g);
    textNode(g, "ركن المكتبة — تعلّم وتدريب", p[0], p[1] - 4.5, { "text-anchor": "middle", fill: "#8ba1b7", "font-size": "9", "font-family": "Cairo, sans-serif" });
    return g;
  }

  drawMeetingRoom();
  drawWaitingTable();
  drawCoffeeCorner();
  drawGamesRoom();
  drawLibrary();
  buildBlocks();
  drawLounge();
  DESKS.forEach(drawDesk);
  drawJohnRoom();

  // ---------------------------------------------------------------- people
  const peopleLayer = el("g", {}, svg);
  const plateLayer = el("g", {}, svg);
  plates.forEach((d) => nameplate(plateLayer, d, "#e8f1fb"));
  const people = new Map();

  function makePerson(agent) {
    const g = el("g", { class: "clickable", "data-agent": agent.id }, peopleLayer);
    const shadow = el("ellipse", { rx: 13, ry: 6.5, fill: "#04080c", opacity: .55 }, g);
    const body = el("g", {}, g);
    const legL = el("rect", { x: -6, y: -1, width: 4.6, height: 9, rx: 2, fill: "#1b2733" }, body);
    const legR = el("rect", { x: 1.4, y: -1, width: 4.6, height: 9, rx: 2, fill: "#1b2733" }, body);
    el("rect", { x: -7, y: -15, width: 14, height: 17, rx: 6, fill: agent.color, opacity: .95 }, body);
    el("circle", { cx: 0, cy: -21, r: 6.4, fill: "#f0d3b8" }, body);
    el("path", { d: "M-6.4,-22.5 a6.4,6.4 0 0 1 12.8,0 q-6.4,-3.8 -12.8,0", fill: "#22303f" }, body);
    const status = el("circle", { r: 3.6, cx: 10, cy: -27, fill: "#5ee2a0", opacity: 0 }, g);
    const bubble = el("g", { opacity: 0 }, g);
    const bubbleRect = el("rect", { rx: 7, fill: "rgba(9,16,23,.95)", stroke: "#2b3f52", "stroke-width": 1 }, bubble);
    const bubbleText = el("text", { fill: "#d6e6f5", "font-size": "8.2", "font-family": "Cairo, sans-serif", "text-anchor": "middle" }, bubble);

    const person = {
      id: agent.id, color: agent.color, g, shadow, body, legL, legR, status, bubble, bubbleRect, bubbleText,
      x: 0, y: 0, queue: [], dest: null, mode: "sit", sit: false, timer: 0, phase: 0, facing: 1,
    };
    people.set(agent.id, person);
    return person;
  }

  function agentHome(id) {
    const d = DESKS.find((k) => k.id === id);
    if (d) return { x: d.x + d.w / 2, y: d.y - 0.72, sit: true };
    if (id === "john") return { x: 9.3, y: 7.7, sit: true };
    return { x: 9, y: 11, sit: false };
  }

  // Walking happens in steps: legs swing with the stride, the body bobs on each footfall.
  function drawPerson(p, now) {
    const walking = p.mode === "walk";
    const bob = walking ? Math.abs(Math.sin(p.phase)) * 2.2 : 0;
    const typing = p.work && p.mode === "sit" ? Math.abs(Math.sin(now / 150)) * 1.1 : 0;
    const swing = walking ? Math.sin(p.phase) * 24 : 0;
    const [sx, sy] = P(p.x, p.y, 0);
    p.g.setAttribute("transform", `translate(${sx},${sy - bob - typing})`);
    p.legL.setAttribute("transform", `rotate(${swing} -3.7 -1)`);
    p.legR.setAttribute("transform", `rotate(${-swing} 3.7 -1)`);
    const lift = p.sit ? -4.5 : 0;
    p.body.setAttribute("transform", `translate(0,${lift}) scale(${p.facing * 1.3},1.3)`);
  }

  // Everyone shares one set of standing spots so two people never stand in the same place.
  const takenSpots = new Set();
  const spotKey = (sp) => sp[0].toFixed(2) + "," + sp[1].toFixed(2);

  function releaseSpot(p) {
    if (p.spotKey) { takenSpots.delete(p.spotKey); p.spotKey = null; }
  }

  function walkTo(p, target, dest) {
    const t = nearestFree(target.x, target.y);
    p.queue = findPath({ x: p.x, y: p.y }, t);
    p.dest = dest;
    p.mode = "walk";
  }

  function sendHome(p) {
    releaseSpot(p);
    const home = agentHome(p.id);
    walkTo(p, home, "desk");
  }

  function freeSpots(excludeId) {
    const pool = [];
    for (const d of DESTINATIONS) {
      for (const sp of d.spots) {
        const k = spotKey(sp);
        if (takenSpots.has(k)) continue;
        if (!freeAt(sp[0], sp[1])) continue; // spot sits under furniture in today's layout
        if (excludeId && d.id === excludeId && Math.random() < 0.55) continue;
        pool.push({ id: d.id, sp });
      }
    }
    return pool;
  }

  function wander(p) {
    releaseSpot(p);
    const pool = freeSpots(p.destId);
    if (!pool.length) { p.mode = "linger"; p.timer = 3; return; }
    const pick = pool[Math.floor(Math.random() * pool.length)];
    takenSpots.add(spotKey(pick.sp));
    p.spotKey = spotKey(pick.sp);
    p.destId = pick.id;
    walkTo(p, { x: pick.sp[0], y: pick.sp[1] }, "spot");
  }

  function parkIdle(p) {
    releaseSpot(p);
    const pool = freeSpots(null);
    if (!pool.length) { p.mode = "linger"; p.timer = 4; return; }
    const pick = pool[Math.floor(Math.random() * pool.length)];
    takenSpots.add(spotKey(pick.sp));
    p.spotKey = spotKey(pick.sp);
    p.destId = pick.id;
    p.x = pick.sp[0];
    p.y = pick.sp[1];
    p.dest = "spot";
    p.sit = false;
    p.mode = "linger";
    p.timer = 4 + Math.random() * 12;
  }

  function setBubble(p, str, ttl) {
    if (!str) return p.bubble.setAttribute("opacity", 0);
    const clean = str.replace(/\s+/g, " ").trim();
    const short = clean.length > 30 ? clean.slice(0, 29) + "…" : clean;
    p.bubbleText.textContent = short;
    const w = Math.min(200, Math.max(52, short.length * 4.8 + 16));
    p.bubbleRect.setAttribute("x", -w / 2);
    p.bubbleRect.setAttribute("y", -54);
    p.bubbleRect.setAttribute("width", w);
    p.bubbleRect.setAttribute("height", 19);
    p.bubbleText.setAttribute("y", -40.5);
    p.bubble.setAttribute("opacity", 1);
    p.bubble.setAttribute("data-until", String(Date.now() + ttl));
  }

  // ---------------------------------------------------------------- runtime
  let state = { agents: [], tasks: [], events: [] };
  let raf = 0;

  function syncAgents() {
    for (const a of state.agents) {
      if (people.has(a.id)) continue;
      const home = agentHome(a.id);
      const p = makePerson(a);
      const st = statusFor(a.id);
      const busy = st === "working" || st === "queued" || a.id === "john";
      if (busy) {
        p.x = home.x;
        p.y = home.y;
        p.dest = "desk";
        p.sit = true;
        p.mode = "sit";
      } else {
        p.x = home.x + (Math.random() - .5) * 1.2;
        p.y = home.y + (Math.random() - .5) * 1.2;
        parkIdle(p);
      }
    }
  }

  function statusFor(agentId) {
    const mine = state.tasks.filter((t) => t.assignee === agentId);
    if (mine.some((t) => t.status === "working")) return "working";
    if (mine.some((t) => t.status === "queued")) return "queued";
    if (mine.some((t) => t.status === "done")) return "done";
    return "idle";
  }

  function latestEventFor(agentId) {
    let best = null;
    for (const e of state.events) {
      if (e.agent_id !== agentId) continue;
      if (!best || e.id > best.id) best = e;
    }
    return best;
  }

  function tick(now) {
    const dt = Math.min(0.05, (now - (tick.last || now)) / 1000);
    tick.last = now;

    for (const a of state.agents) {
      const p = people.get(a.id);
      if (!p) continue;
      const st = statusFor(a.id);
      const home = agentHome(a.id);

      const busy = st === "working" || st === "queued" || a.id === "john";
      p.work = st === "working" || a.id === "john";

      if (busy) {
        if (p.dest !== "desk") sendHome(p);
        else if (p.mode !== "walk" && p.mode !== "sit") { p.sit = true; p.mode = "sit"; }
      } else if (p.dest === "desk") {
        if (p.mode === "sit") { p.sit = false; p.mode = "stand"; p.timer = 0.5 + Math.random() * 0.6; }
        else if (p.mode === "stand") { p.timer -= dt; if (p.timer <= 0) wander(p); }
      } else if (p.mode === "linger") {
        p.timer -= dt;
        if (p.timer <= 0) wander(p);
      } else if (p.mode === "stand") {
        p.timer -= dt;
        if (p.timer <= 0) wander(p);
      }

      if (p.mode === "walk" && p.queue.length) {
        const tgt = p.queue[0];
        const dx = tgt.x - p.x, dy = tgt.y - p.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 0.1) {
          p.queue.shift();
          if (!p.queue.length) {
            p.x = tgt.x; p.y = tgt.y;
            if (p.dest === "desk") { p.sit = true; p.mode = "sit"; }
            else { p.sit = false; p.mode = "linger"; p.timer = 9 + Math.random() * 15; }
          }
        } else {
          const speed = 1.55;
          const stepLen = Math.min(speed * dt, dist);
          p.x += (dx / dist) * stepLen;
          p.y += (dy / dist) * stepLen;
          p.phase += dt * 11;
          const screenDx = dx - dy;
          if (Math.abs(screenDx) > 0.02) p.facing = screenDx >= 0 ? 1 : -1;
        }
      }

      const colors = { working: "#7cc4ff", queued: "#ffb454", done: "#5ee2a0", idle: "#2a3a4a" };
      p.status.setAttribute("fill", colors[st]);
      p.status.setAttribute("opacity", st === "idle" ? 0 : 0.95);

      const scr = deskScreens.get(a.id);
      const halo = deskHalos.get(a.id);
      const plate = plateParts.get(a.id);
      const pul = 0.5 + 0.5 * Math.sin(now / 260);
      if (scr) scr.setAttribute("fill", p.work ? `rgba(62,232,206,${(0.3 + 0.45 * pul).toFixed(3)})` : "#173842");
      if (halo) {
        halo.setAttribute("opacity", p.work ? (0.42 + 0.4 * pul).toFixed(3) : "0");
        halo.setAttribute("rx", p.work ? String(30 + 4 * pul) : "34");
        halo.setAttribute("ry", p.work ? String(15 + 2 * pul) : "17");
      }
      if (plate) {
        plate.rect.setAttribute("stroke", p.work ? "rgba(62,232,206,.95)" : "rgba(120,160,195,.35)");
        plate.rect.setAttribute("stroke-width", p.work ? "1.6" : "1");
        plate.rect.setAttribute("fill", p.work ? "rgba(8,32,32,.96)" : "rgba(8,14,20,.94)");
        plate.roleT.setAttribute("fill", p.work ? "#3ee0c6" : "#8ba1b7");
      }

      const ev = latestEventFor(a.id);
      if (ev) {
        const ageMs = Date.now() - new Date(ev.created_at).getTime();
        if (ageMs < 90000 && ev.id !== p.bubbleEventId) {
          setBubble(p, ev.text, 90000 - ageMs);
          p.bubbleEventId = ev.id;
        } else if (ageMs >= 90000) {
          p.bubble.setAttribute("opacity", 0);
        }
      }

      drawPerson(p, now);
    }

    svg.querySelectorAll(".steam").forEach((c, i) => {
      const phase = (now / 1600 + i * 0.6) % 1;
      c.setAttribute("opacity", String(0.16 * (1 - phase)));
      c.setAttribute("cy", String(P(14.55, 1.2, 1.95)[1] - phase * 22));
    });

    raf = requestAnimationFrame(tick);
  }

  svg.addEventListener("click", (ev) => {
    const node = ev.target.closest("[data-agent]");
    if (node && opts.onSelect) opts.onSelect(node.getAttribute("data-agent"));
  });

  return {
    update(next) {
      state = { ...next, agents: (next.agents || []).filter((a) => a.active !== 0) };
      syncAgents();
      if (!raf) raf = requestAnimationFrame(tick);
    },
    destroy() {
      cancelAnimationFrame(raf);
      raf = 0;
    },
  };
}
