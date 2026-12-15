export type Point = { x: number; y: number };
export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
export function project(p: Point, a: Point, b: Point) {
  const dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy;
  const t = d2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / d2)) : 0;
  const point = { x: a.x + t * dx, y: a.y + t * dy };
  return { point, t, distance: distance(p, point) };
}
export function cte(p: Point, path: Point[]) {
  if (!path.length) throw new Error('Quỹ đạo rỗng.');
  let result = distance(p, path[0]!);
  for (let i = 1; i < path.length; i++) result = Math.min(result, project(p, path[i - 1]!, path[i]!).distance);
  return result;
}
export type MetricState = { count: number; sum: number; sumSquares: number; max: number };
export const emptyMetrics = (): MetricState => ({ count: 0, sum: 0, sumSquares: 0, max: 0 });
export function appendMetric(state: MetricState, value: number): MetricState {
  if (!Number.isFinite(value) || value < 0) throw new Error('CTE phải là khoảng cách hữu hạn không âm.');
  return { count: state.count + 1, sum: state.sum + value, sumSquares: state.sumSquares + value * value, max: Math.max(state.max, value) };
}
export function metricSummary(state: MetricState) {
  if (!state.count) return { max: null, mean: null, rmse: null };
  return { max: state.max, mean: state.sum / state.count, rmse: Math.sqrt(state.sumSquares / state.count) };
}
export function metrics(values: number[]) {
  return metricSummary(values.reduce(appendMetric, emptyMetrics()));
}
function validatePoints(path: Point[]) {
  if (path.length < 2 || path.length > 4000 || path.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
    throw new Error('Quỹ đạo cần 2–4000 điểm có tọa độ hữu hạn.');
  }
}
export function resample(path: Point[], spacing = 0.05): Point[] {
  validatePoints(path);
  if (!Number.isFinite(spacing) || spacing <= 0) throw new Error('Khoảng lấy mẫu phải hữu hạn và lớn hơn 0.');
  const out: Point[] = [{ ...path[0]! }]; let remaining = spacing;
  for (let i = 1; i < path.length; i++) {
    let a = path[i - 1]!, b = path[i]!, length = distance(a, b);
    while (length >= remaining && length > 1e-9) {
      const t = remaining / length; a = { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
      out.push(a); if (out.length > 4000) throw new Error('Quỹ đạo quá dài (tối đa 4000 điểm).');
      length = distance(a, b); remaining = spacing;
    }
    remaining -= length;
  }
  const end = path[path.length - 1]!;
  if (distance(out[out.length - 1]!, end) > 1e-9) {
    if (out.length >= 4000) throw new Error('Quỹ đạo quá dài (tối đa 4000 điểm).');
    out.push({ ...end });
  }
  return out;
}
// Local least-squares cubic, including one-sided polynomial fits at the edges.
// Coordinates are equally spaced by arc length before filtering; endpoints pinned afterwards.
export function smooth(path: Point[], window = 15, degree = 3, pinEnds = true): Point[] {
  validatePoints(path);
  if (!Number.isInteger(window) || window < 3 || window > 201 || window % 2 !== 1 ||
      !Number.isInteger(degree) || degree < 1 || degree >= window || path.length < window) {
    throw new Error(`Cần ít nhất ${window} điểm; cửa sổ lẻ và lớn hơn bậc đa thức.`);
  }
  return path.map((p, index) => {
    if (pinEnds && (index === 0 || index === path.length - 1)) return { ...p };
    const start = Math.max(0, Math.min(path.length - window, index - (window - 1) / 2)), n = degree + 1;
    const matrix = Array.from({ length: n }, () => Array(n + 2).fill(0) as number[]);
    for (let j = start; j < start + window; j++) {
      const t = (j - index) / window;
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) matrix[r]![c]! += t ** (r + c);
        matrix[r]![n]! += t ** r * path[j]!.x; matrix[r]![n + 1]! += t ** r * path[j]!.y;
      }
    }
    for (let k = 0; k < n; k++) {
      let pivot = k;
      for (let r = k + 1; r < n; r++) if (Math.abs(matrix[r]![k]!) > Math.abs(matrix[pivot]![k]!)) pivot = r;
      [matrix[k], matrix[pivot]] = [matrix[pivot]!, matrix[k]!];
      const divisor = matrix[k]![k]!;
      if (Math.abs(divisor) < 1e-12) throw new Error('Không giải được bộ lọc.');
      for (let c = k; c < n + 2; c++) matrix[k]![c]! /= divisor;
      for (let r = 0; r < n; r++) if (r !== k) {
        const factor = matrix[r]![k]!;
        for (let c = k; c < n + 2; c++) matrix[r]![c]! -= factor * matrix[k]![c]!;
      }
    }
    return { x: matrix[0]![n]!, y: matrix[0]![n + 1]! };
  });
}
export type PathMap = { cols: number; rows: number; cell: number; originX: number; originY: number; blocked: string[] };
export type ReferenceFilter = { degree: 3; window: 15; spacing?: number; preprocessingSpacing?: number };
export function assertPathClear(path: Point[], map: PathMap) {
  validatePoints(path);
  if (![map.cols, map.rows, map.cell, map.originX, map.originY].every(Number.isFinite) ||
      !Number.isInteger(map.cols) || !Number.isInteger(map.rows) || map.cols < 2 || map.rows < 2 ||
      map.cols > 100 || map.rows > 100 || map.cell < 0.01 || map.cell > 5 || map.blocked.length > 10000) {
    throw new Error('Thông số bản đồ không hợp lệ.');
  }
  const blocked = new Set(map.blocked);
  for (const key of blocked) {
    if (!/^\d+,\d+$/.test(key)) throw new Error('Ô bị chặn không hợp lệ.');
    const [col, row] = key.split(',').map(Number);
    if (col! >= map.cols || row! >= map.rows) throw new Error('Ô bị chặn nằm ngoài bản đồ.');
  }
  for (let i = 0; i < path.length; i++) {
    const p = path[i]!, previous = path[Math.max(0, i - 1)]!;
    const x0 = (previous.x - map.originX) / map.cell, y0 = (previous.y - map.originY) / map.cell;
    const x1 = (p.x - map.originX) / map.cell, y1 = (p.y - map.originY) / map.cell;
    if ([x0, x1].some(x => x < 0 || x >= map.cols) || [y0, y1].some(y => y < 0 || y >= map.rows)) {
      throw new Error('Quỹ đạo đi ra ngoài bản đồ hoặc qua ô bị chặn.');
    }
    const checkCell = (col: number, row: number) => {
      if (col >= 0 && row >= 0 && col < map.cols && row < map.rows && blocked.has(`${col},${row}`)) {
        throw new Error('Quỹ đạo đi ra ngoài bản đồ hoặc qua ô bị chặn.');
      }
    };
    const checkPoint = (x: number, y: number) => {
      const col = Math.floor(x), row = Math.floor(y);
      const onX = Math.abs(x - Math.round(x)) < 1e-10, onY = Math.abs(y - Math.round(y)) < 1e-10;
      for (const c of onX ? [Math.round(x) - 1, Math.round(x)] : [col]) {
        for (const r of onY ? [Math.round(y) - 1, Math.round(y)] : [row]) checkCell(c, r);
      }
    };
    checkPoint(x0, y0); checkPoint(x1, y1);
    // Grid supercover: visit every crossed cell, including corner contacts.
    // Sampling every cell/4 can miss a short crossing near a blocked corner.
    let col = Math.floor(x0), row = Math.floor(y0);
    const endCol = Math.floor(x1), endRow = Math.floor(y1), dx = x1 - x0, dy = y1 - y0;
    const sx = Math.sign(dx), sy = Math.sign(dy);
    const stepX = dx ? 1 / Math.abs(dx) : Infinity, stepY = dy ? 1 / Math.abs(dy) : Infinity;
    let tx = dx ? (sx > 0 ? col + 1 - x0 : x0 - col) * stepX : Infinity;
    let ty = dy ? (sy > 0 ? row + 1 - y0 : y0 - row) * stepY : Infinity;
    let steps = 0;
    while (col !== endCol || row !== endRow) {
      if (++steps > map.cols + map.rows + 4) throw new Error('Không xác định được giao cắt lưới.');
      // SG can leave an endpoint a few ulps beside a grid boundary. Once an
      // axis is in its terminal cell, never step past that cell on an epsilon tie.
      const nextX = col === endCol ? Infinity : tx, nextY = row === endRow ? Infinity : ty;
      if (Math.abs(nextX - nextY) < 1e-12) {
        checkCell(col + sx, row); checkCell(col, row + sy);
        col += sx; row += sy; tx += stepX; ty += stepY;
      } else if (nextX < nextY) { col += sx; tx += stepX; }
      else { row += sy; ty += stepY; }
      checkCell(col, row);
      if (!dy && Math.abs(y0 - Math.round(y0)) < 1e-10) {
        checkCell(col, Math.round(y0) - 1); checkCell(col, Math.round(y0));
      }
      if (!dx && Math.abs(x0 - Math.round(x0)) < 1e-10) {
        checkCell(Math.round(x0) - 1, row); checkCell(Math.round(x0), row);
      }
    }
  }
}
export function prepareReference(raw: Point[], spacing = 0.05, map?: PathMap): { path: Point[]; filter: ReferenceFilter } {
  validatePoints(raw);
  if (!Number.isFinite(spacing) || spacing < 0.01 || spacing > 0.5) throw new Error('Khoảng mẫu tham chiếu phải trong 0,01–0,50 m.');
  if (map) assertPathClear(raw, map);
  // Arc-length preprocessing avoids dependence on mouse/TCP arrival rate.
  // Densify short paths instead of rejecting them solely for having <15 points.
  let length = 0;
  for (let i = 1; i < raw.length; i++) length += distance(raw[i - 1]!, raw[i]!);
  if (length < 1e-6) throw new Error('Quỹ đạo quá ngắn hoặc chỉ có điểm trùng.');
  const preprocessingSpacing = Math.min(0.05, length / 16);
  const filtered = smooth(resample(raw, preprocessingSpacing), 15, 3);
  if (map) assertPathClear(filtered, map);
  // SG may change spacing; resample AFTER filtering as in the supplied GUI.
  const reference = resample(filtered, spacing);
  if (map) assertPathClear(reference, map);
  return { path: reference, filter: { degree: 3, window: 15, spacing, preprocessingSpacing } };
}
export type PursuitConfig = { speed: number; lookahead: number; maxCurvature: number; tolerance: number };
export function pursue(pose: Point & { theta: number }, path: Point[], progress: number, config: PursuitConfig) {
  // Monotone, local progression prevents jumping across a self-intersection or finishing a loop at its start.
  let index = Math.min(progress, path.length - 2);
  while (index < path.length - 2 && project(pose, path[index]!, path[index + 1]!).t >= 0.999) index++;
  const nearest = project(pose, path[index]!, path[index + 1]!);
  const goalDistance = distance(pose, path[path.length - 1]!);
  const reached = index >= path.length - 2 && goalDistance <= config.tolerance;
  let target = path[path.length - 1]!;
  // First forward circle/segment intersection along the remaining path.
  outer: for (let i = index; i < path.length - 1; i++) {
    const a = path[i]!, b = path[i + 1]!, dx = b.x - a.x, dy = b.y - a.y;
    const fx = a.x - pose.x, fy = a.y - pose.y, A = dx * dx + dy * dy;
    const B = 2 * (fx * dx + fy * dy), C = fx * fx + fy * fy - config.lookahead ** 2;
    const disc = B * B - 4 * A * C;
    if (A <= 1e-12 || disc < 0) continue;
    for (const t of [(-B + Math.sqrt(disc)) / (2 * A), (-B - Math.sqrt(disc)) / (2 * A)]) {
      if (t >= (i === index ? nearest.t : 0) && t <= 1) { target = { x: a.x + t * dx, y: a.y + t * dy }; break outer; }
    }
  }
  const dx = target.x - pose.x, dy = target.y - pose.y;
  const lateral = -Math.sin(pose.theta) * dx + Math.cos(pose.theta) * dy;
  const curvature = Math.max(-config.maxCurvature, Math.min(config.maxCurvature, 2 * lateral / Math.max(dx * dx + dy * dy, 1e-9)));
  let remaining = distance(nearest.point, path[index + 1]!);
  for (let i = index + 2; i < path.length; i++) remaining += distance(path[i - 1]!, path[i]!);
  const v = reached ? 0 : Math.min(config.speed, Math.sqrt(2 * 0.5 * Math.max(0, remaining - config.tolerance / 2)));
  return { index, v, omega: v * curvature, reached, goalDistance, remaining, target };
}
