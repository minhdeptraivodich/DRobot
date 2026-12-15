'use strict';
const byId = id => document.getElementById(id);
const display = (value, digits = 2) => Number.isFinite(value) ? value.toLocaleString('vi-VN', { maximumFractionDigits: digits }) : '—';
const mq2Relative = sample => {
  const raw = sample?.mq2_sampled === true ? sample.mq2_raw : undefined;
  return Number.isFinite(raw) && raw >= 0 && raw <= 4095 ? raw / 4095 * 100 : undefined;
};
const date = value => value ? new Date(value).toLocaleString('vi-VN') : '—';
const latestCards = [
  ['Nhiệt độ', 'temperature_c', '°C'], ['Độ ẩm', 'humidity_pct', '%RH'],
  ['MQ-2 · Mức tương đối', 'mq2_relative_pct', '%'],
  ['Encoder trái', 'enc_left', 'ticks'], ['Encoder phải', 'enc_right', 'ticks'], ['PWM trái', 'pwm_left', ''],
  ['PWM phải', 'pwm_right', ''], ['Vận tốc trái', 'omega_L', 'rad/s'], ['Vận tốc phải', 'omega_R', 'rad/s'],
  ['Wi-Fi', 'wifi_rssi_dbm', 'dBm'],
];

async function json(path) {
  const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(6500) });
  if (!response.ok) throw new Error(`Yêu cầu thất bại (HTTP ${response.status}).`);
  return response.json();
}

function cards(sample, gas, liveSample) {
  byId('metrics').replaceChildren(...latestCards.map(([label, key, unit]) => {
    const mq2 = key === 'mq2_relative_pct';
    if (mq2 && gas) { label = `MQ-2 · ${gas} · ppm ước tính`; unit = 'ppm'; }
    const reading = mq2 ? (gas ? liveSample?.mq2_ppm : mq2Relative(liveSample)) : sample?.[key];
    const card = document.createElement('div'); card.className = 'metric';
    const heading = document.createElement('span'); heading.textContent = label;
    const value = document.createElement('strong'); value.textContent = mq2 && !Number.isFinite(reading)
      ? 'Chưa có giá trị' : `${display(reading)}${Number.isFinite(reading) && unit ? ` ${unit}` : ''}`;
    card.append(heading, value);
    return card;
  }));
}

function plot(id, rows, fields) {
  const svg = byId(id);
  const ns = 'http://www.w3.org/2000/svg';
  const add = (type, attrs, value) => {
    const node = document.createElementNS(ns, type);
    for (const [key, setting] of Object.entries(attrs)) node.setAttribute(key, String(setting));
    if (value) node.textContent = value;
    svg.append(node);
  };
  const values = rows.flatMap(row => fields.map(k => row[k]).filter(Number.isFinite));
  svg.replaceChildren();
  if (!values.length) { add('text', { x: 260, y: 88, fill: '#566579', 'text-anchor': 'middle', 'font-size': '13' }, 'Chưa có dữ liệu'); return; }
  const low = Math.min(...values), high = Math.max(...values);
  const min = low === high ? low - 1 : low, max = low === high ? high + 1 : high;
  const start = Date.parse(rows[0].time), end = Date.parse(rows.at(-1).time);
  const x = time => start === end ? 272 : 48 + (Date.parse(time) - start) / (end - start) * 448;
  const y = value => 142 - (value - min) / (max - min) * 118;
  for (let i = 0; i <= 4; i++) {
    const value = min + (max - min) * i / 4, top = y(value);
    add('line', { x1: 48, x2: 496, y1: top, y2: top, stroke: '#dfe8ee' });
    add('text', { x: 42, y: top + 4, 'text-anchor': 'end', fill: '#52687a', 'font-size': '11' }, display(value));
  }
  const time = value => new Date(value).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  add('text', { x: 48, y: 165, fill: '#52687a', 'font-size': '11' }, time(start));
  if (end !== start) add('text', { x: 496, y: 165, 'text-anchor': 'end', fill: '#52687a', 'font-size': '11' }, time(end));
  fields.forEach((key, index) => {
    const stroke = index === 1 ? '#dc7041' : ({ temperature: '#d86c42', humidity: '#266bde', gas: '#168775' }[id] || '#266bde');
    let segment = [];
    const draw = () => {
      if (segment.length > 1) {
        if (fields.length === 1) {
          const area = [[segment[0][0], 142], ...segment, [segment.at(-1)[0], 142]];
          add('polygon', { points: area.map(p => p.join(',')).join(' '), fill: stroke, opacity: '.10' });
        }
        add('polyline', { points: segment.map(p => p.join(',')).join(' '), fill: 'none', stroke, 'stroke-width': '2.5', 'stroke-linejoin': 'round' });
      }
      if (segment.length === 1) add('circle', { cx: segment[0][0], cy: segment[0][1], r: 3, fill: stroke });
      segment = [];
    };
    for (const row of rows) {
      if (Number.isFinite(row[key])) segment.push([x(row.time), y(row[key])]);
      else draw();
    }
    draw();
  });
}

let version = 0;
let active = false;
async function refresh(force = false) {
  if (active && !force) return;
  active = true;
  const generation = ++version;
  const range = byId('range').value;
  const [status, history] = await Promise.allSettled([json('/api/status'), json(`/api/history?range=${encodeURIComponent(range)}`)]);
  if (generation !== version) return;
  active = false;
  const error = byId('error');
  error.hidden = status.status === 'fulfilled' && history.status === 'fulfilled';
  error.textContent = status.status !== 'fulfilled' ? 'Không đọc được trạng thái Web Server.' : 'Không đọc được dữ liệu InfluxDB.';
  const rows = history.status === 'fulfilled' ? history.value.data : [];
  const live = status.status === 'fulfilled' ? status.value : null;
  const fresh = live?.latest && Date.now() - Date.parse(live.latest.time) < (live.source === 'push' ? 16000 : 6000);
  if (live) {
    byId('robot').textContent = live.deviceId;
    byId('stored').textContent = date(live.lastStoredAt || rows.at(-1)?.time);
    byId('mqtt').textContent = !live.mqttReady ? 'MQTT mất kết nối' : fresh ? 'Đang nhận dữ liệu' : 'Đang chờ dữ liệu';
    byId('mqtt').dataset.state = !live.mqttReady ? 'offline' : fresh ? 'live' : 'waiting';
  } else {
    byId('mqtt').textContent = 'Không rõ trạng thái';
    byId('mqtt').dataset.state = 'offline';
  }
  byId('db').textContent = live?.influxError ? 'Lỗi ghi dữ liệu' : history.status === 'fulfilled' ? 'Đọc được' : 'Chưa đọc được';
  const gas = live?.mq2Gas ?? (history.status === 'fulfilled' ? history.value.mq2Gas : null);
  const gasKey = gas ? 'mq2_ppm' : 'mq2_relative_pct';
  const historyRows = gas ? rows : rows.map(row => ({ ...row, mq2_relative_pct: mq2Relative(row) }));
  byId('gas-unit').textContent = gas ? `${gas} · ppm ước tính` : 'Mức tương đối (%)';
  byId('gas-column').textContent = gas ? `${gas} (ppm ước tính)` : 'MQ‑2 (%)';
  cards(live?.latest ?? rows.at(-1), gas, fresh ? live.latest : undefined);
  if (live?.latest?.mq2_alarm) { error.hidden = false; error.textContent = 'ESP32 báo cảnh báo MQ‑2.'; }
  plot('temperature', rows, ['temperature_c']); plot('humidity', rows, ['humidity_pct']);
  plot('gas', historyRows, [gasKey]); plot('speed', rows, ['omega_L', 'omega_R']);
  const numbers = ['temperature_c', 'humidity_pct', gasKey, 'enc_left', 'enc_right', 'omega_L', 'omega_R'];
  byId('history').replaceChildren(...(historyRows.length ? historyRows.slice(-40).reverse().map(row =>
    tableRow([date(row.time), ...numbers.map(key => display(row[key]))])) : [emptyRow(8, 'Chưa có dữ liệu')]));
}
byId('range').addEventListener('change', () => void refresh(true));

const runStatus = { succeeded: 'Thành công', cancelled: 'Đã hủy', failed: 'Thất bại',
  interrupted: 'Gián đoạn', 'stop-unconfirmed': 'Chưa xác nhận dừng' };
const size = bytes => bytes < 1024 ? `${display(bytes)} B` : bytes < 1024 ** 2 ?
  `${display(bytes / 1024)} KiB` : `${display(bytes / 1024 ** 2)} MiB`;
function tableRow(values, tag = 'td') {
  const tr = document.createElement('tr');
  for (const value of values) {
    const cell = document.createElement(tag);
    cell.textContent = value;
    tr.append(cell);
  }
  return tr;
}
function emptyRow(columns, text) {
  const tr = tableRow([text]);
  tr.firstChild.colSpan = columns;
  tr.firstChild.className = 'empty';
  return tr;
}
function runError(message) {
  byId('runs-error').textContent = message;
  byId('runs-error').hidden = !message;
}
let runPage = 1, listVersion = 0, listActive = false, rendered, selected;
const names = {
  timestamp_utc: 'Thời gian', received_at_utc: 'Máy chủ nhận', time_s: 'Thời gian (s)', distance_to_goal_m: 'Đến đích (m)',
  remaining_path_m: 'Đường còn lại (m)', actual_velocity_m_s: 'Vận tốc (m/s)', eta_s: 'ETA (s)', cte_m: 'CTE (m)',
  x_m: 'X (m)', y_m: 'Y (m)', omega_left_rad_s: 'ω trái (rad/s)', omega_right_rad_s: 'ω phải (rad/s)', mean_cte_m: 'CTE TB (m)',
  rmse_cte_m: 'RMSE (m)', encoder_sample_id: 'Mẫu encoder', theta_rad: 'Góc (rad)', yaw_rate_rad_s: 'Tốc độ quay (rad/s)',
  segment: 'Đoạn', esp32_sample_seq: 'Số mẫu ESP32', temperature_c: 'Nhiệt độ (°C)', humidity_pct: 'Độ ẩm (%RH)',
  mq2_ppm: 'MQ‑2 (ppm ước tính)', mq2_relative_pct: 'MQ‑2 (mức tương đối %)', mq2_alarm: 'Báo động MQ‑2',
  mq2_sampled: 'Có mẫu MQ‑2', mq2_blocked: 'Khóa MQ‑2', dht_ok: 'DHT hợp lệ', battery_valid: 'Pin hợp lệ', battery_voltage: 'Pin (V)',
  battery_percent: 'Pin (%)', enc_left: 'Encoder trái', enc_right: 'Encoder phải', delta_left: 'Δ encoder trái',
  delta_right: 'Δ encoder phải', pwm_left: 'PWM trái', pwm_right: 'PWM phải', omega_L: 'ω trái (rad/s)', omega_R: 'ω phải (rad/s)',
  wifi_rssi_dbm: 'Wi‑Fi (dBm)', uptime_ms: 'Thời gian bật (ms)',
};
function previewValue(key, value) {
  if (!value) return '—';
  if (key.endsWith('_utc')) return new Date(value).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 });
  if (value === 'true' || value === 'false') return value === 'true' ? 'Có' : 'Không';
  return Number.isFinite(Number(value)) ? display(Number(value), 5) : value;
}
const modal = byId('run-preview');
async function previewKind(kind) {
  if (!selected) return;
  const detail = selected, request = {};
  detail.request = request;
  detail.kind = kind;
  const sensors = kind === 'sensors', path = detail.path + (sensors ? '/sensors' : '');
  byId('preview-trajectory').setAttribute('aria-pressed', String(!sensors));
  byId('preview-sensors').setAttribute('aria-pressed', String(sensors));
  const state = byId('preview-state'), grid = byId('preview-table'), download = byId('preview-download');
  grid.hidden = download.hidden = true;
  state.textContent = 'Đang tải…';
  try {
    const data = await json(`${path}/preview`);
    if (selected?.request !== request) return;
    detail.pending = !!data.pending;
    if (data.pending) { state.textContent = 'Cảm biến chưa đồng bộ.'; return; }
    if (!data.rows.length) { state.textContent = 'Không có mẫu cảm biến trong lượt này.'; return; }
    const count = sensors ? data.run.sensorCount : data.run.count;
    state.textContent = data.rows.length < count ? `${data.rows.length} / ${count} mẫu` : `${count} mẫu`;
    // Hide columns that never carry a value during the run (and battery columns, no battery sensor).
    const keep = data.columns.map((key, i) => !key.startsWith('battery_') && data.rows.some(row => !!row[i]));
    const columns = data.columns.filter((_, i) => keep[i]);
    byId('preview-head').replaceChildren(tableRow(columns.map(key =>
      key === 'mq2_ppm' && data.mq2Gas ? `${data.mq2Gas} (ppm ước tính)` : names[key] || key), 'th'));
    byId('preview-body').replaceChildren(...data.rows.map(row => tableRow(row
      .filter((_, i) => keep[i]).map((value, i) => previewValue(columns[i], value)))));
    grid.hidden = false; grid.scrollTop = grid.scrollLeft = 0;
    download.href = `${path}/csv`; download.hidden = false;
  } catch {
    if (selected?.request === request) state.textContent = 'Không mở được dữ liệu.';
  }
}
function preview(run, path) {
  selected = { id: run.id, path };
  byId('preview-id').textContent = `${date(run.endedAt)} · ${run.id}`;
  if (!modal.open) modal.showModal();
  void previewKind('trajectory');
}
async function deleteRun(run, path, button) {
  if (!window.confirm(`Xóa bản lưu quỹ đạo và cảm biến của lượt ${run.id}? Dữ liệu gốc vẫn được giữ.`)) return;
  button.disabled = true;
  runError('');
  try {
    const result = await fetch(path, { method: 'DELETE', headers: { 'X-Run-Archive-Action': 'delete' },
      signal: AbortSignal.timeout(6500) });
    if (!result.ok) throw new Error(String(result.status));
    if (selected?.id === run.id) modal.close();
    await loadRuns(true);
  } catch { runError('Không xóa được CSV. Hãy thử lại.'); }
  finally { button.disabled = false; }
}
function runRow(run) {
  const row = tableRow([date(run.endedAt), '', Number.isFinite(run.duration) ? `${display(run.duration)} s` : '—',
    display(run.count, 0), display(run.sensorCount, 0), display(run.meanCte, 4), display(run.rmse, 4), size(run.bytes + (run.sensorBytes ?? 0))]);
  const badge = document.createElement('span');
  badge.className = 'run-badge'; badge.dataset.state = run.status; badge.textContent = runStatus[run.status] || run.status;
  row.cells[1].append(badge);
  const actions = document.createElement('td');
  const buttons = document.createElement('div');
  buttons.className = 'row-actions';
  const path = `/api/runs/${encodeURIComponent(run.id)}`;
  const view = document.createElement('button');
  view.type = 'button'; view.textContent = 'Xem';
  view.onclick = () => void preview(run, path);
  const download = document.createElement('a');
  download.href = `${path}/csv`; download.download = ''; download.textContent = 'Tải quỹ đạo'; download.className = 'button';
  const remove = document.createElement('button');
  remove.type = 'button'; remove.textContent = 'Xóa'; remove.className = 'danger';
  remove.onclick = () => void deleteRun(run, path, remove);
  buttons.append(view, download, remove); actions.append(buttons); row.append(actions);
  return row;
}
async function loadRuns(force = false) {
  if (listActive && !force) return;
  listActive = true;
  const generation = ++listVersion;
  try {
    const data = await json(`/api/runs?page=${runPage}`);
    if (generation !== listVersion) return;
    const pages = Math.max(1, Math.ceil(data.total / 30));
    if (runPage > pages) { runPage = pages; return loadRuns(true); }
    byId('runs-meta').textContent = `${data.total} lượt · ${size(data.bytes)}`;
    if (data.error) runError('Chưa đồng bộ được lượt chạy.');
    else if (byId('runs-error').textContent === 'Chưa đồng bộ được lượt chạy.') runError('');
    byId('runs-page').textContent = `${runPage} / ${pages}`;
    byId('runs-prev').disabled = runPage <= 1;
    byId('runs-next').disabled = runPage >= pages;
    const signature = JSON.stringify(data.items);
    if (signature !== rendered) {
      byId('runs').replaceChildren(...(data.items.length ? data.items.map(runRow) : [emptyRow(9, 'Chưa có lượt chạy')]));
      rendered = signature;
    }
    if (selected?.kind === 'sensors' && selected.pending && data.items.some(run => run.id === selected.id && run.sensorCount != null)) {
      void previewKind('sensors');
    }
  } catch {
    if (generation === listVersion) byId('runs-meta').textContent = 'Không đọc được danh sách CSV.';
  } finally {
    if (generation === listVersion) listActive = false;
  }
}
byId('runs-prev').onclick = () => { runPage--; void loadRuns(true); };
byId('runs-next').onclick = () => { runPage++; void loadRuns(true); };
byId('preview-close').onclick = () => modal.close();
byId('preview-trajectory').onclick = () => void previewKind('trajectory');
byId('preview-sensors').onclick = () => void previewKind('sensors');
modal.addEventListener('close', () => { selected = undefined; });

const cameraToggle = byId('camera-toggle'), cameraImage = byId('camera-image'), cameraState = byId('camera-state');
const cameraFire = byId('camera-fire'), fireAlert = byId('fire-alert');
const viewerId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
let cameraOn = false, cameraTimer, fireTimer, cameraAttempt = 0;
const cameraQuery = view => `viewer=${viewerId}&view=${view}`;
async function watchFire(attempt) {
  if (attempt !== cameraAttempt || cameraOn !== 'fire') return;
  let detected = false;
  try {
    const result = await fetch(`/api/camera/fire/status?${cameraQuery(attempt)}`, {
      cache: 'no-store', signal: AbortSignal.timeout(3000),
    });
    if (result.ok) detected = (await result.json()).fire === true;
  } catch { /* No fresh detection is available. */ }
  if (attempt !== cameraAttempt || cameraOn !== 'fire') return;
  fireAlert.hidden = !detected;
  fireTimer = setTimeout(() => void watchFire(attempt), 1000);
}
function stopCamera(message = 'Camera đang tắt') {
  if (cameraOn) void fetch(`/api/camera/stop?${cameraQuery(cameraAttempt)}`, { method: 'POST', keepalive: true,
    headers: { 'X-Camera-Action': 'stop-view' } }).catch(() => {});
  cameraOn = false; cameraAttempt++;
  clearTimeout(cameraTimer);
  clearTimeout(fireTimer);
  fireAlert.hidden = true;
  cameraImage.onload = cameraImage.onerror = null;
  cameraImage.removeAttribute('src');
  cameraImage.hidden = true;
  byId('camera-screen').dataset.active = 'false';
  cameraState.hidden = false;
  cameraState.textContent = message;
  cameraToggle.textContent = 'Mở camera';
  cameraFire.setAttribute('aria-pressed', 'false');
  cameraFire.textContent = 'Nhận diện lửa/khói';
}
function startCamera(mode) {
  if (cameraOn) stopCamera();
  cameraOn = mode;
  const detecting = mode === 'fire';
  const attempt = ++cameraAttempt;
  cameraState.textContent = detecting ? 'Đang khởi động nhận diện…' : 'Đang kết nối…';
  cameraToggle.textContent = 'Tắt camera';
  cameraFire.setAttribute('aria-pressed', String(detecting));
  cameraFire.textContent = detecting ? 'Tắt nhận diện' : 'Nhận diện lửa/khói';
  cameraImage.onload = () => {
    if (attempt !== cameraAttempt) return;
    clearTimeout(cameraTimer);
    byId('camera-screen').dataset.active = 'true';
    cameraState.hidden = true;
    cameraImage.hidden = false;
  };
  const failed = () => {
    if (attempt !== cameraAttempt) return;
    stopCamera(detecting ? 'Không mở được nhận diện. Hãy thử mở camera thường.' : 'Không xem được. Kiểm tra IP Webcam trên điện thoại.');
    const stopped = cameraAttempt;
    void json('/api/camera').then(({ busy }) => {
      if (busy && cameraAttempt === stopped) cameraState.textContent = 'Camera đang mở ở nhiều tab. Hãy đóng các tab đang xem rồi thử lại.';
    }).catch(() => {});
  };
  cameraImage.onerror = failed;
  cameraTimer = setTimeout(failed, detecting ? 38000 : 14000);
  cameraImage.src = `/api/camera/${mode}?${cameraQuery(attempt)}`;
  if (detecting) void watchFire(attempt);
}
cameraToggle.onclick = () => cameraOn ? stopCamera() : startCamera('stream');
cameraFire.onclick = () => startCamera(cameraOn === 'fire' ? 'stream' : 'fire');
const cameraForm = byId('camera-ip-form'), cameraIp = byId('camera-ip'), cameraSave = byId('camera-save');
const cameraIpAllowed = byId('camera-ip-allowed');
const cameraIpStatus = byId('camera-ip-status');
const setCameraStatus = ({ available, editable, ip, fire, allowedIps }) => {
  cameraToggle.disabled = !available;
  cameraFire.hidden = !fire;
  cameraState.textContent = available ? 'Camera đang tắt' : 'Camera chưa được bật';
  cameraForm.hidden = !editable;
  if (editable) {
    cameraIp.value = ip ?? '';
    cameraIpAllowed.replaceChildren(...(allowedIps ?? []).map(address => new Option(address, address)));
    if (Array.isArray(allowedIps)) cameraIp.setAttribute('list', cameraIpAllowed.id);
    else cameraIp.removeAttribute('list');
  }
};
void json('/api/camera').then(setCameraStatus).catch(() => { cameraState.textContent = 'Không đọc được trạng thái camera'; });
cameraForm.addEventListener('submit', async event => {
  event.preventDefault();
  cameraSave.disabled = true;
  cameraIpStatus.textContent = 'Đang lưu…';
  try {
    const response = await fetch('/api/camera', { method: 'PUT', signal: AbortSignal.timeout(6500),
      headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'save-ip' },
      body: JSON.stringify({ ip: cameraIp.value.trim() }) });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || 'Không lưu được IP.');
    stopCamera();
    cameraIp.value = body.ip;
    cameraToggle.disabled = !body.available;
    if (body.available) void json('/api/camera').then(setCameraStatus).catch(() => {});
    cameraIpStatus.textContent = 'Đã lưu IP';
  } catch (error) {
    cameraIpStatus.textContent = error.name === 'TimeoutError' ? 'Không lưu được IP.' : error.message;
  } finally { cameraSave.disabled = false; }
});
window.addEventListener('pagehide', () => { if (cameraOn) stopCamera(); });

void refresh();
setInterval(() => void refresh(), 5000);
void loadRuns();
setInterval(() => void loadRuns(), 5000);
