import { assertPathClear, distance, resample, smooth, type PathMap, type Point } from './trajectory-math.js';

export const guiMap = { cols: 10, rows: 10, cell: 0.50, originX: 0, originY: 0, blocked: [] as string[] } satisfies PathMap;
export const guiDrawing = { shape: 'free' as 'free' | 'circle' | 'square', radius: 0.60, degree: 3, window: 15 };
export const guiRobot = { r: 0.0325, L: 0.075, Ts: 0.050, v_ref: 0.30, k_max: 3, Ld: 0.15 };
export const guiPid = {
  left: { kp: 3.160, ki: 9.140, kd: 0.106, k_ff: 8.050, k_acc: 0.000, c_ff: 22.000 },
  right: { kp: 5.400, ki: 23.000, kd: 0.122, k_ff: 5.450, k_acc: 0.001, c_ff: 6.620 },
};
export const guiSpacing = 0.15, guiGoalTolerance = 0.10;
export type GuiPoint = Point & { theta: number };
export type GuiDrawing = typeof guiDrawing;
const add = (a: Point, b: Point, k = 1): Point => ({ x: a.x + k * b.x, y: a.y + k * b.y });
const sub = (a: Point, b: Point) => add(a, b, -1);
const scale = (a: Point, k: number) => ({ x: a.x * k, y: a.y * k });
const angle = (a: Point) => Math.atan2(a.y, a.x);
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const polar = (a: number, r: number) => ({ x: Math.cos(a) * r, y: Math.sin(a) * r });
const round = (n: number) => Math.round(n * 1e5) / 1e5;

function fillet(points: Point[], radius: number, closed: boolean) {
  if (radius <= 1e-6) return closed ? [...points, points[0]!] : points;
  const out = closed ? [] : [points[0]!];
  for (let i = closed ? 0 : 1; i < points.length - (closed ? 0 : 1); i++) {
    const p = points[i]!, prev = points[(i + points.length - 1) % points.length]!, next = points[(i + 1) % points.length]!;
    const l1 = distance(prev, p), l2 = distance(p, next);
    if (Math.min(l1, l2) < 1e-6) { out.push(p); continue; }
    const u = scale(sub(p, prev), 1 / l1), v = scale(sub(next, p), 1 / l2);
    const turn = Math.abs(wrap(angle(v) - angle(u)));
    if (turn < 65 * Math.PI / 180 || turn > 115 * Math.PI / 180) { out.push(p); continue; }
    const tanHalf = Math.tan((Math.PI - turn) / 2);
    const r = Math.min(radius, 0.45 * Math.min(l1, l2) * tanHalf), trim = r / tanHalf;
    if (trim <= 1e-5) { out.push(p); continue; }
    const enter = add(p, u, -trim), exit = add(p, v, trim), bis = sub(v, u);
    const center = add(p, bis, Math.hypot(r, trim) / Math.hypot(bis.x, bis.y));
    const start = angle(sub(enter, center)), sweep = wrap(angle(sub(exit, center)) - start);
    const segments = Math.max(closed ? 4 : 3, Math.ceil(Math.abs(sweep) * r / 0.015));
    if (out.length + segments + 2 > 4000) throw new Error('Đường bo góc quá dài.');
    out.push(enter);
    for (let j = 1; j < segments; j++) out.push(add(center, polar(start + sweep * j / segments, r)));
    out.push(exit);
  }
  out.push(closed ? out[0]! : points.at(-1)!);
  return out;
}

// Shared by the drag preview and the validated reference. A preview may run
// outside the map; the reference still checks its full path and sampled chords.
export function guiClosedOutline(head: Point, tail: Point, shape: 'circle' | 'square', radius: number) {
  if (![head.x, head.y, tail.x, tail.y, radius].every(Number.isFinite) || radius < 0 || radius > 5) {
    throw new Error('Điểm kéo hoặc bán kính bo không hợp lệ.');
  }
  if (distance(head, tail) < 1e-3) throw new Error('Đường kính/đường chéo quá nhỏ. Hãy kéo hai đầu xa hơn.');
  const center = scale(add(head, tail), 0.5);
  if (shape === 'circle') {
    const start = angle(sub(head, center)), r = distance(head, center);
    return { center, points: Array.from({ length: 361 }, (_, i) => i === 0 || i === 360 ? head : add(center, polar(start + i * Math.PI / 180, r))) };
  }
  const half = sub(tail, center), normal = { x: -half.y, y: half.x };
  return { center, points: fillet([head, add(center, normal), tail, add(center, normal, -1)], radius, true) };
}

export function buildGuiReference(raw: Point[], map: PathMap, drawing: GuiDrawing): { path: GuiPoint[]; midIndex: number | null } {
  const { shape, radius, degree, window } = drawing;
  const head = raw[0]!, tail = raw.at(-1)!;
  if (!head || !tail || !Number.isFinite(radius) || radius < 0 || radius > 5) throw new Error('Thiếu điểm kéo hoặc bán kính bo không hợp lệ.');
  let dense: Point[];
  let circleCenter: Point | undefined;
  if (shape === 'free') {
    if (raw.length < 3) throw new Error('Kéo nét tự do qua ít nhất 3 điểm.');
    if (!Number.isInteger(degree) || degree < 1 || degree > 6 || !Number.isInteger(window) ||
        window < 3 || window > 101 || window % 2 !== 1 || window <= degree) throw new Error('Cửa sổ SG phải lẻ và lớn hơn bậc đa thức.');
    assertPathClear(raw, map);
    const samples = raw.length >= window ? raw : Array.from({ length: window }, (_, i) => {
      const t = i * (raw.length - 1) / (window - 1), index = Math.min(raw.length - 2, Math.floor(t));
      return add(raw[index]!, sub(raw[index + 1]!, raw[index]!), t - index);
    });
    dense = fillet(smooth(samples, window, degree, false), radius, false);
  } else {
    const outline = guiClosedOutline(head, tail, shape, radius);
    dense = outline.points;
    if (shape === 'circle') circleCenter = outline.center;
  }
  assertPathClear(dense, map);
  let sampled = resample(dense, guiSpacing);
  if (shape === 'free' && sampled.length > 2 && distance(sampled.at(-2)!, sampled.at(-1)!) <= 0.02) sampled = sampled.slice(0, -1);
  const path = sampled.map((p, i): GuiPoint => {
    const tangent = circleCenter ? angle(sub(p, circleCenter)) + Math.PI / 2 :
      angle(sub(sampled[Math.min(i + 1, sampled.length - 1)]!, sampled[Math.max(0, i - 1)]!));
    return { x: round(p.x), y: round(p.y), theta: round(wrap(tangent)) };
  });
  assertPathClear(path, map);
  let midIndex: number | null = null;
  if (shape !== 'free') {
    if (path.length < 4) throw new Error('Hình kín quá nhỏ để chia hai chặng.');
    midIndex = 1;
    for (let i = 2; i < path.length - 1; i++) if (distance(path[i]!, tail) < distance(path[midIndex]!, tail)) midIndex = i;
  }
  for (const segment of guiSegments(path, midIndex)) {
    if (segment.length < 2 || distance(segment[0]!, segment.at(-1)!) <= guiGoalTolerance ||
        segment.some((p, i) => i > 0 && distance(p, segment[i - 1]!) < 1e-8)) {
      throw new Error('Mỗi chặng phải có ít nhất hai điểm khác nhau và đích cách đầu chặng hơn 0,10 m.');
    }
  }
  return { path, midIndex };
}

export function guiSegments(path: GuiPoint[], midIndex: number | null) {
  return midIndex === null ? [path] : [path.slice(0, midIndex + 1), path.slice(midIndex)];
}

export function guiMidpoint(pose: GuiPoint, left: number, right: number, params: typeof guiRobot, dt = params.Ts) {
  const velocity = params.r * (right + left) / 2, yawRate = params.r * (right - left) / (2 * params.L);
  return { ...add(pose, polar(pose.theta + yawRate * dt / 2, velocity * dt)), theta: pose.theta + yawRate * dt, velocity, yawRate };
}
