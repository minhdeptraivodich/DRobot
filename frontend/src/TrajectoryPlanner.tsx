import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { io, type Socket } from 'socket.io-client';
import { API_URL, getJson, queryString } from './api';
import type { RobotSensorSnapshot } from './robot-live-api';
import { distance, metrics, type Point, type ReferenceFilter } from '../../backend/src/trajectory-math';
import { buildGuiReference, guiClosedOutline, guiDrawing, guiMap, guiPid, guiRobot, guiSpacing, type GuiDrawing } from '../../backend/src/gui-trajectory-math';
import { trajectoryCsvHeader, trajectoryCsvRow } from '../../backend/src/trajectory-csv';
import { guiMapSettingsSchema, guiPidSchema, guiRobotSchema } from '../../backend/src/gui-trajectory-settings';
import { defaultTrajectorySettings, loadTrajectorySettings, mapSettingsRequireSave, saveTrajectorySettings, type TrajectorySettings } from './trajectory-settings-storage';
import './trajectory.css';

type MapConfig = { cols: number; rows: number; cell: number; originX: number; originY: number; blocked: string[] };
type Sample = Point & { id: number; time: number; distance: number; remaining?: number; velocity: number; eta: number | null; cte: number;
  theta?: number; yawRate?: number; segment?: number; meanCte?: number; rmseCte?: number; omegaLeft?: number; omegaRight?: number; sampleId?: number;
  firmwareSequence?: number; timestampMs?: number; receivedAtMs?: number };
type Definition = { deviceId: string; path: (Point & { theta?: number })[]; map: MapConfig; config?: { speed: number; lookahead: number; maxCurvature: number; tolerance: number };
  filter?: ReferenceFilter; controller?: 'gui-tcp' | 'gui-mqtt'; midIndex?: number | null; robot?: typeof guiRobot; spacing?: number };
type Run = { id: string; status: string; startedAt: string; endedAt: string | null; definition: Definition;
  summary: { reason?: string; duration?: number; finalDistance?: number | null; cte?: ReturnType<typeof metrics>; count?: number }; samples: Sample[] };
const states: Record<string, string> = { starting: 'ĐANG GỬI QUỸ ĐẠO', running: 'ĐANG TỰ HÀNH', succeeded: 'ESP32 BÁO HOÀN THÀNH', cancelled: 'ĐÃ DỪNG THEO YÊU CẦU', failed: 'CHẠY BỊ GIÁN ĐOẠN', interrupted: 'BACKEND ĐÃ KHỞI ĐỘNG LẠI', 'stop-unconfirmed': 'CHƯA XÁC NHẬN DỪNG' };
const fmt = (n: number | null | undefined, digits = 4) => n == null ? '—' : n.toFixed(digits);
const robotLabels = { r: 'Bán kính bánh r (m)', L: 'Nửa khoảng cách bánh L (m)', Ts: 'Chu kỳ Ts (s)',
  v_ref: 'Vận tốc đặt (m/s)', k_max: 'Độ cong tối đa (1/m)', Ld: 'Nhìn trước Ld (m)' };
const gainKeys = Object.keys(guiPid.left) as (keyof typeof guiPid.left)[];
const field = (value: number) => Number.isFinite(value) ? value : '';
const schemas = { mapSettings: guiMapSettingsSchema, robot: guiRobotSchema, pid: guiPidSchema };
const groupLabels = { mapSettings: 'bản đồ', robot: 'Robot & Pure Pursuit', pid: 'PID' };
const drawingInstructions = {
  free: 'Nhấn giữ và vẽ tự do, rồi thả để làm mượt đường.',
  circle: 'Kéo từ một đầu đường kính sang đầu đối diện, rồi thả.',
  square: 'Kéo từ một góc sang góc đối diện theo đường chéo, rồi thả.',
};
type SettingsGroup = keyof TrajectorySettings;
const sameSettings = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const differentGrid = (a: MapConfig, b: MapConfig) => a.cols !== b.cols || a.rows !== b.rows || a.cell !== b.cell;
function settingsFor(device: string) {
  try { return loadTrajectorySettings(window.localStorage, device); }
  catch { return defaultTrajectorySettings; }
}

export function TrajectoryPlanner({ motionEnabled = true }: { motionEnabled?: boolean }) {
  const [deviceId, setDeviceId] = useState(() => {
    try { return window.localStorage.getItem('live-robot-device') || 'ROBOT_01'; }
    catch { return 'ROBOT_01'; }
  });
  const [saved, setSaved] = useState(() => settingsFor(deviceId));
  const [mapInput, setMapInput] = useState(saved.mapSettings), [robot, setRobot] = useState(saved.robot), [pid, setPid] = useState(saved.pid);
  const [saveMessage, setSaveMessage] = useState<{ group: SettingsGroup; error: boolean; text: string } | null>(null);
  const { map, drawing: savedDrawing } = saved.mapSettings;
  const shape = mapInput.drawing.shape;
  const drawingConfig = useMemo(() => ({ ...savedDrawing, shape }), [savedDrawing, shape]);
  const [raw, setRaw] = useState<Point[]>([]), [dragging, setDragging] = useState(false);
  const [mapDraft, setMapDraft] = useState<string[] | null>(null);
  const [mode, setMode] = useState<'draw' | 'block' | 'erase'>('draw');
  const [error, setError] = useState(''), [connected, setConnected] = useState(false), [busy, setBusy] = useState(false);
  const [sensor, setSensor] = useState<RobotSensorSnapshot | null>(null), [run, setRun] = useState<Run | null>(null), [runId, setRunId] = useState('');
  const [transport, setTransport] = useState<'mqtt' | 'http'>('http');
  const [history, setHistory] = useState<{ id: string; startedAt: string; status: string }[]>([]);
  const socket = useRef<Socket | null>(null), active = useRef(false), drawing = useRef<number | null>(null), samples = useRef<Sample[]>([]), cursor = useRef(0);
  const currentRun = useRef(''), svg = useRef<SVGSVGElement>(null), lifecycle = useRef(0);
  const [ownRun, setOwnRun] = useState(false);
  const [moreSamples, setMoreSamples] = useState(false);
  const locked = busy || ownRun;
  const gridChanged = differentGrid(mapInput.map, map);
  const dirty = useMemo(() => ({
    mapSettings: mapDraft !== null || mapSettingsRequireSave(mapInput, saved.mapSettings),
    robot: !sameSettings(robot, saved.robot), pid: !sameSettings(pid, saved.pid),
  }), [mapInput, mapDraft, robot, pid, saved]);
  const mapCanSave = dirty.mapSettings || shape !== savedDrawing.shape;
  const hasUnsavedChanges = Object.values(dirty).some(Boolean);
  function changeDevice(id: string) {
    const next = settingsFor(id);
    drawing.current = null; setDragging(false);
    setDeviceId(id); setSaved(next); setMapInput(next.mapSettings); setRobot(next.robot); setPid(next.pid);
    setMode('draw'); setMapDraft(null); setRaw([]); setSaveMessage(null);
  }
  function saveGroup<K extends SettingsGroup>(group: K, value: TrajectorySettings[K]) {
    const result = schemas[group].safeParse(value);
    if (!result.success) {
      const issue = result.error.issues[0];
      setSaveMessage({ group, error: true, text: `Chưa lưu: ${issue?.path.join('.') || groupLabels[group]} — ${issue?.message ?? 'giá trị không hợp lệ'}.` });
      return false;
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)) {
      setSaveMessage({ group, error: true, text: 'Nhập mã robot hợp lệ trước khi lưu.' });
      return false;
    }
    try { saveTrajectorySettings(window.localStorage, deviceId, group, value); }
    catch { setSaveMessage({ group, error: true, text: 'Trình duyệt không lưu được cấu hình. Thay đổi chưa được áp dụng.' }); return false; }
    setSaved(previous => ({ ...previous, [group]: value }));
    setSaveMessage({ group, error: false, text: `Đã lưu ${groupLabels[group]} cho ${deviceId}.` });
    return true;
  }
  function saveMap() {
    const next = { ...mapInput, map: { ...mapInput.map, blocked: gridChanged ? [] : (mapDraft ?? mapInput.map.blocked) } };
    if (!saveGroup('mapSettings', next)) return;
    if (gridChanged) setRaw([]);
    setMapInput(next); setMapDraft(null); setMode('draw');
  }
  function saveStatus(group: SettingsGroup) {
    if (saveMessage?.group === group && (saveMessage.error || !(group === 'mapSettings' ? mapCanSave : dirty[group]))) {
      return <p className={saveMessage.error ? 'form-error' : 'trajectory-save-status'} role={saveMessage.error ? 'alert' : 'status'}>{saveMessage.text}</p>;
    }
    return dirty[group] ? <p className="trajectory-save-pending">Có thay đổi chưa lưu.</p> : null;
  }
  function revertGroup(group: SettingsGroup) {
    if (group === 'mapSettings') {
      if (shape !== savedDrawing.shape) setRaw([]);
      setMapInput(saved.mapSettings); setMapDraft(null); setMode('draw');
    }
    else if (group === 'robot') setRobot(saved.robot);
    else setPid(saved.pid);
    setSaveMessage(null);
  }
  const route = useMemo(() => {
    if (dragging || raw.length < 2) return null;
    try { return { ...buildGuiReference(raw, map, drawingConfig), error: '' }; }
    catch (e) { return { path: [], midIndex: null, error: e instanceof Error ? e.message : 'Đường vẽ không hợp lệ.' }; }
  }, [raw, map, drawingConfig, dragging]);
  const outlinePreview = useMemo(() => {
    if (shape === 'free' || raw.length < 2 || (!dragging && !route?.error)) return [];
    try { return guiClosedOutline(raw[0]!, raw.at(-1)!, shape, drawingConfig.radius).points; }
    catch { return []; }
  }, [shape, raw, dragging, route?.error, drawingConfig.radius]);
  useEffect(() => {
    const generation = ++lifecycle.current; let alive = true, polling = false;
    void getJson<{ transport: 'mqtt' | 'http' }>('/api/robot-http/transport').then(mode => {
      if (alive) setTransport(mode.transport);
    }).catch(() => { if (alive) setTransport('http'); });
    setConnected(false); setSensor(null); setRun(null); setRunId(''); currentRun.current = ''; cursor.current = 0; samples.current = [];
    const s = io(API_URL || window.location.origin, { withCredentials: true, transports: ['websocket'] }); socket.current = s;
    s.on('connect', () => setConnected(true));
    s.on('disconnect', () => { setConnected(false); active.current = false; setOwnRun(false); setBusy(false); });
    s.on('connect_error', e => setError(e.message));
    const heartbeat = setInterval(() => { if (active.current && s.connected) s.emit('trajectory:heartbeat', { deviceId }); }, 250);
    const cancel = () => { if (active.current) { active.current = false; setOwnRun(false); s.emit('trajectory:stop', { deviceId }); } };
    const hidden = () => { if (document.hidden) cancel(); };
    window.addEventListener('pagehide', cancel); document.addEventListener('visibilitychange', hidden);
    const poll = async () => {
      if (polling) return; polling = true;
      try {
        const [p, h] = await Promise.all([getJson<{ data: RobotSensorSnapshot | null }>(`/api/robot-http/latest?${queryString({ deviceId })}`),
          getJson<{ data: typeof history }>(`/api/trajectory/runs?${queryString({ deviceId })}`)]);
        if (!alive) return; setSensor(p.data); setHistory(h.data);
        const id = currentRun.current;
        if (id) {
          const report = await getJson<Run>(`/api/trajectory/run/${encodeURIComponent(id)}?after=${cursor.current}`);
          if (!alive || currentRun.current !== id) return;
          samples.current = [...samples.current, ...report.samples]; cursor.current = samples.current.at(-1)?.id ?? 0;
          setMoreSamples(report.samples.length === 2000);
          setRun({ ...report, samples: samples.current });
          if (!['running', 'starting'].includes(report.status)) { active.current = false; setOwnRun(false); }
        }
      } catch (e) { if (alive) setError(e instanceof Error ? e.message : 'Không lấy được dữ liệu.'); }
      finally { polling = false; }
    };
    void poll(); const timer = setInterval(() => void poll(), 500);
    return () => {
      alive = false; lifecycle.current = generation + 1; cancel(); clearInterval(timer); clearInterval(heartbeat); s.disconnect();
      window.removeEventListener('pagehide', cancel); document.removeEventListener('visibilitychange', hidden);
    };
  }, [deviceId]);
  const selectRun = (id: string) => { currentRun.current = id; cursor.current = 0; samples.current = []; setRun(null); setRunId(id); };
  const rpc = (event: string, body: unknown) => new Promise<{ id: string }>((resolve, reject) => {
    if (!socket.current?.connected) { reject(new Error('Chưa kết nối Socket.IO.')); return; }
    socket.current.timeout(event === 'trajectory:start' ? 20000 : 5000).emit(event, body, (e: Error | null, ack: { ok: boolean; data?: { id: string }; error?: string }) => {
      if (e || !ack?.ok) reject(new Error(e ? 'Hết thời gian chờ phản hồi.' : ack.error)); else resolve(ack.data ?? { id: '' });
    });
  });
  async function start() {
    if (!motionEnabled || active.current || locked || !route?.path.length || hasUnsavedChanges) return;
    setError(''); setBusy(true); active.current = true; setOwnRun(true); const generation = lifecycle.current;
    try {
      const result = await rpc('trajectory:start', { deviceId, map, raw, drawing: drawingConfig, robot: saved.robot, pid: saved.pid });
      if (generation !== lifecycle.current) return;
      selectRun(result.id);
      if (!active.current) await rpc('trajectory:stop', { deviceId });
    } catch (e) {
      if (generation === lifecycle.current) { active.current = false; setOwnRun(false); socket.current?.emit('trajectory:stop', { deviceId }); setError(e instanceof Error ? e.message : 'Không khởi động được.'); }
    } finally { if (generation === lifecycle.current) setBusy(false); }
  }
  async function stop() {
    active.current = false;
    try { await rpc('trajectory:stop', { deviceId }); } catch (e) { setError(e instanceof Error ? e.message : 'Chưa xác nhận dừng.'); }
    finally { setOwnRun(false); }
  }
  function pointerPosition(event: PointerEvent<SVGSVGElement>): Point | undefined {
    const matrix = svg.current?.getScreenCTM(); if (!matrix) return;
    const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    const x = map.originX + p.x * map.cell / 30, y = map.originY + (map.rows * 30 - p.y) * map.cell / 30;
    if (x < map.originX || y < map.originY || x >= map.originX + map.cols * map.cell || y >= map.originY + map.rows * map.cell) return;
    return { x, y };
  }
  function updateDrawing(point: Point) {
    const { x, y } = point;
    if (mode === 'draw') {
      setRaw(points => shape !== 'free' && points.length ? [points[0]!, point] :
        points.length >= 4000 || (points.length && distance(point, points[points.length - 1]!) < 1e-4) ? points : [...points, point]);
    } else {
      const cell = `${Math.floor((x - map.originX) / map.cell)},${Math.floor((y - map.originY) / map.cell)}`;
      setMapDraft(cells => cells && (mode === 'block' ? [...new Set([...cells, cell])] : cells.filter(v => v !== cell)));
    }
  }
  function pointer(event: PointerEvent<SVGSVGElement>) {
    if (drawing.current !== event.pointerId || locked || runId) return;
    const point = pointerPosition(event);
    if (point) updateDrawing(point);
  }
  function cancelDrawing(event: PointerEvent<SVGSVGElement>) {
    if (drawing.current !== event.pointerId) return;
    drawing.current = null; setDragging(false);
    if (mode === 'draw') setRaw([]);
  }
  const displayMap = run?.definition.map ?? { ...map, blocked: mapDraft ?? map.blocked }, ref = run?.definition.path ?? route?.path ?? [];
  const midIndex = run ? run.definition.midIndex : route?.midIndex;
  const scale = 30 / displayMap.cell, width = displayMap.cols * 30, height = displayMap.rows * 30;
  const xy = (p: Point) => ({ x: (p.x - displayMap.originX) * scale, y: height - (p.y - displayMap.originY) * scale });
  const line = (points: Point[]) => points.map(p => { const a = xy(p); return `${a.x},${a.y}`; }).join(' ');
  const stats = useMemo(() => run && run.status !== 'running' && run.summary.cte ?
    run.summary.cte : metrics((run?.samples ?? []).map(s => s.cte)), [run]);
  const last = run?.samples.at(-1), actual = run?.samples ?? [];
  const chartStride = Math.max(1, Math.ceil(actual.length / 2000));
  const chartSamples = actual.filter((_, i) => i % chartStride === 0 || i === actual.length - 1);
  const duration = run?.summary.duration ?? last?.time;
  const omegaScale = actual.reduce((m, s) => Math.max(m, Math.abs(s.omegaLeft ?? 0), Math.abs(s.omegaRight ?? 0)), 0.001);
  const cteLine = (key: 'cte' | 'meanCte' | 'rmseCte') => chartSamples.filter(s => s[key] !== undefined)
    .map(s => `${s.time / Math.max(last?.time ?? 1, 0.001) * 600},${100 - s[key]! / Math.max(stats.max ?? 0, 0.001) * 90}`).join(' ');
  function csv() {
    if (!run) return;
    const rows = [trajectoryCsvHeader, ...run.samples.map(trajectoryCsvRow)];
    const url = URL.createObjectURL(new Blob(['\uFEFF' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = `trajectory-${run.id}.csv`; a.click(); URL.revokeObjectURL(url);
  }
  const fresh = sensor && Date.now() - Date.parse(sensor.receivedAt) < 1300;
  const mqtt = transport === 'mqtt';
  const correctProtocol = sensor?.controlProtocol === (mqtt ? 5 : 4);
  const ready = fresh && correctProtocol && sensor.mq2Sampled && sensor.mq2Raw !== null && !sensor.gasActive && sensor.direction === 'S' && sensor.pwm === 0;
  const guiRun = run?.definition.controller === 'gui-tcp' || run?.definition.controller === 'gui-mqtt';
  const runTransport = run?.definition.controller === 'gui-mqtt' || (!run && mqtt) ? 'MQTT' : 'TCP';
  const marker = last ?? (!run ? route?.path[0] : undefined);
  return <section className="trajectory-planner">
    <div className="trajectory-tools panel">
      <h3>Bản đồ & quỹ đạo tự hành</h3>
      <label>Robot <input value={deviceId} disabled={locked} onChange={e => changeDevice(e.target.value)} maxLength={64} /></label>
      <p>{connected ? '● Dashboard đã kết nối' : '○ Dashboard chưa kết nối'} · {ready ? `ESP32 ${runTransport} sẵn sàng` :
        fresh && correctProtocol ? 'Chưa sẵn sàng: kiểm tra MQ-2 và trạng thái dừng' : `Cần dữ liệu mới từ firmware ${mqtt ? 'MQTT (protocol 5)' : 'TCP (protocol 4)'}`}</p>
      <p>{mqtt ? 'Lưu mã robot MQTT' : 'Cấu hình IP ESP32'} tại <strong>Robot thật — dữ liệu</strong>. {mqtt ? 'Dừng điều khiển tay trước khi chạy tự hành.' : 'Backend kết nối TCP 8888 khi chạy; đóng GUI Python trước.'}</p>
      <p>Cấu hình được lưu trên trình duyệt này theo mã robot. PID và Pure Pursuit chỉ gửi tới ESP32 khi bấm Bắt đầu.</p>
      <fieldset disabled={locked || !!runId}><legend>Cấu hình bản đồ</legend>
        <label>Kiểu quỹ đạo <select value={shape} disabled={!!mapDraft} onChange={e => {
          const next = e.target.value as GuiDrawing['shape'];
          setMapInput(c => ({ ...c, drawing: { ...c.drawing, shape: next } }));
          setRaw([]); setError(''); setSaveMessage(null);
        }}>
          <option value="free">Tự do (Savitzky–Golay)</option><option value="circle">Tròn (kéo đường kính)</option><option value="square">Vuông (kéo đường chéo)</option></select></label>
        <div className="trajectory-field-grid">
          {(['cols', 'rows', 'cell'] as const).map((key, i) => <label key={key}>{['Số ô ngang', 'Số ô dọc', 'Kích thước ô (m)'][i]}
            <input type="number" disabled={!!mapDraft} value={field(mapInput.map[key])} step={key === 'cell' ? 0.01 : 1} min={key === 'cell' ? 0.01 : 2} max={key === 'cell' ? 5 : 100}
              onChange={e => setMapInput(c => ({ ...c, map: { ...c.map, [key]: e.target.valueAsNumber } }))} /></label>)}
          {(['radius', 'degree', 'window'] as const).map((key, i) => <label key={key}>{['R bo góc (m)', 'Bậc đa thức SG', 'Cửa sổ lẻ SG'][i]}
            <input type="number" step={key === 'radius' ? 0.01 : 1}
              value={field(mapInput.drawing[key])} onChange={e => setMapInput(c => ({ ...c, drawing: { ...c.drawing, [key]: e.target.valueAsNumber } }))} /></label>)}
        </div>
        <div className="trajectory-actions">
          <button onClick={() => setRaw([])}>Xóa đường vẽ</button>
          <button onClick={() => { if (shape !== guiDrawing.shape) setRaw([]); setMapInput({ map: guiMap, drawing: guiDrawing }); setMode('draw'); setMapDraft(null); }}>Mặc định bản đồ</button>
          {mapDraft ? <button onClick={() => { setMapDraft(null); setMode('draw'); }}>Hủy sửa ô xám</button> :
            <button disabled={gridChanged} onClick={() => { setMapDraft([...mapInput.map.blocked]); setMode('block'); }}>Sửa ô xám</button>}
        </div>
        {mapDraft && <label>Công cụ <select value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
          <option value="block">Tô ô bị chặn</option><option value="erase">Xóa ô bị chặn</option></select></label>}
        <p>Thả tay để tạo đường · {fmt(guiSpacing, 2)} m/mẫu · {map.blocked.length} ô xám đã lưu.</p>
        {gridChanged && <p>Lưu kích thước mới trước khi vẽ hoặc tô ô xám. Đổi kích thước sẽ xóa ô xám và nét vẽ trên lưới cũ.</p>}
        <div className="trajectory-actions"><button type="button" className="trajectory-save" disabled={!mapCanSave} onClick={saveMap}>Lưu bản đồ</button>
          <button type="button" disabled={!mapCanSave} onClick={() => revertGroup('mapSettings')}>Hủy thay đổi</button></div>
        {saveStatus('mapSettings')}
      </fieldset>
      <fieldset disabled={locked || !!runId}><legend>Robot &amp; Pure Pursuit</legend>
        <div className="trajectory-field-grid">{(Object.keys(robotLabels) as (keyof typeof robot)[]).map(key => <label key={key}>{robotLabels[key]}
          <input type="number" step="any" value={field(robot[key])} onChange={e => setRobot(c => ({ ...c, [key]: e.target.valueAsNumber }))} /></label>)}</div>
        <div className="trajectory-actions"><button type="button" className="trajectory-save" disabled={!dirty.robot} onClick={() => saveGroup('robot', robot)}>Lưu Pure Pursuit</button>
          <button type="button" onClick={() => setRobot(guiRobot)}>Mặc định</button>
          <button type="button" disabled={!dirty.robot} onClick={() => revertGroup('robot')}>Hủy thay đổi</button></div>
        {saveStatus('robot')}
      </fieldset>
      <fieldset disabled={locked || !!runId}><legend>PID + tiền hướng</legend>
        <div className="trajectory-pid"><span>Thông số</span><strong>Bánh trái</strong><strong>Bánh phải</strong>
          {gainKeys.flatMap(key => [<span key={key}>{key}</span>, ...(['left', 'right'] as const).map(side =>
            <input key={`${side}-${key}`} type="number" step="any" aria-label={`${key} bánh ${side === 'left' ? 'trái' : 'phải'}`} value={field(pid[side][key])}
              onChange={e => setPid(c => ({ ...c, [side]: { ...c[side], [key]: e.target.valueAsNumber } }))} />)])}</div>
        <div className="trajectory-actions"><button type="button" className="trajectory-save" disabled={!dirty.pid} onClick={() => saveGroup('pid', pid)}>Lưu PID</button>
          <button type="button" onClick={() => setPid(guiPid)}>Mặc định</button>
          <button type="button" disabled={!dirty.pid} onClick={() => revertGroup('pid')}>Hủy thay đổi</button></div>
        {saveStatus('pid')}
      </fieldset>
      {hasUnsavedChanges && <p className="trajectory-save-pending">Lưu hoặc hủy thay đổi trước khi bắt đầu tự hành.</p>}
      {!motionEnabled && <p className="robot-note">Máy chủ này chỉ xem và lưu dữ liệu; không gửi lệnh chạy.</p>}
      <button className="trajectory-start" disabled={!motionEnabled || !connected || !ready || locked || !route?.path.length || !!runId || hasUnsavedChanges} onClick={() => {
        if (window.confirm('Đặt robot thật tại điểm xanh, xoay theo hướng đầu đường. Bản đồ chỉ đánh dấu vùng cấm khi thiết kế, không phát hiện vật cản thật. Xác nhận bắt đầu?')) void start();
      }}>{busy ? 'Đang gửi tham số…' : 'Bắt đầu tự hành'}</button>
      <button className="trajectory-stop" disabled={!motionEnabled || !connected} onClick={() => void stop()}>■ DỪNG TỰ HÀNH</button>
      <label>Lượt chạy đã lưu <select disabled={locked} value={runId} onChange={e => selectRun(e.target.value)}><option value="">Bản nháp — vẽ đường mới</option>{history.map(h => <option key={h.id} value={h.id}>{new Date(h.startedAt).toLocaleString('vi-VN')} · {states[h.status] ?? h.status}</option>)}</select></label>
      {runId && <button disabled={locked} onClick={() => selectRun('')}>Về bản nháp / đặt lại điểm đầu</button>}
      {(error || (!runId && route?.error)) && <p role="alert" className="form-error">{error || route?.error}</p>}
    </div>
    <div className="trajectory-report panel">
      <h3>{run ? states[run.status] ?? run.status : 'Vẽ bản đồ và so sánh quỹ đạo'}</h3>
      <p className="trajectory-legend"><span style={{ color: '#64748b' }}>━━ Nét vẽ / đường kéo</span> <span style={{ color: '#dc2626' }}>┄ Tham chiếu</span> <span style={{ color: '#2563eb' }}>━━ Odometry thực</span> <span>🟢 Xuất phát · 🟣 Giữa chặng · 🟡 Đích</span></p>
      {!runId && !locked && <p>
        {mode !== 'draw' ? 'Kéo trên các ô, rồi bấm Lưu bản đồ để áp dụng.' :
          dirty.mapSettings ? 'Lưu hoặc hủy chỉnh sửa bản đồ để tiếp tục vẽ.' : drawingInstructions[shape]}
        {mode === 'draw' && !dirty.mapSettings && shape !== 'free' && ' Giữ toàn bộ hình trong lưới và tránh ô xám.'}
      </p>}
      <svg ref={svg} className="trajectory-map" viewBox={`-20 -20 ${width + 40} ${height + 40}`} role="img" aria-label="Bản đồ vẽ quỹ đạo, đơn vị mét"
        onPointerDown={e => {
          if (locked || runId || e.button !== 0 || drawing.current !== null || (mode === 'draw' && dirty.mapSettings)) return;
          const point = pointerPosition(e); if (!point) return;
          drawing.current = e.pointerId; setDragging(true); e.currentTarget.setPointerCapture(e.pointerId);
          if (mode === 'draw') { setRaw([point]); setError(''); }
          else updateDrawing(point);
        }}
        onPointerMove={pointer}
        onPointerUp={e => {
          if (drawing.current !== e.pointerId) return;
          pointer(e); drawing.current = null; setDragging(false);
        }}
        onPointerCancel={cancelDrawing} onLostPointerCapture={cancelDrawing}>
        <rect width={width} height={height} fill="#fff" />
        {displayMap.blocked.map(cell => { const [c, r] = cell.split(',').map(Number); return <rect key={cell} x={c! * 30} y={height - (r! + 1) * 30} width="30" height="30" fill="#94a3b8" />; })}
        {Array.from({ length: displayMap.cols + 1 }, (_, i) => <line key={`x${i}`} x1={i * 30} y1="0" x2={i * 30} y2={height} stroke="#dce3eb" />)}
        {Array.from({ length: displayMap.rows + 1 }, (_, i) => <line key={`y${i}`} x1="0" y1={i * 30} x2={width} y2={i * 30} stroke="#dce3eb" />)}
        {!run && <polyline points={line(raw)} fill="none" stroke="#64748b" strokeWidth="1.4" strokeDasharray="4 3" />}
        {!runId && outlinePreview.length > 0 && <polyline points={line(outlinePreview)} fill="none"
          stroke={route?.error ? '#b45309' : '#64748b'} strokeWidth="2" strokeDasharray="5 3" />}
        <polyline points={line(ref)} fill="none" stroke="#dc2626" strokeWidth="2.5" strokeDasharray="6 3" />
        <polyline points={line(actual)} fill="none" stroke="#2563eb" strokeWidth="2" />
        {ref[0] && <circle cx={xy(ref[0]).x} cy={xy(ref[0]).y} r="5" fill="#22c55e" stroke="#14532d" />}
        {ref[0] && ref[0].theta !== undefined && <path d="M 17 0 L 7 -4 L 7 4 Z" fill="#15803d"
          transform={`translate(${xy(ref[0]).x} ${xy(ref[0]).y}) rotate(${-ref[0].theta * 180 / Math.PI})`} />}
        {ref.at(-1) && <rect x={xy(ref.at(-1)!).x - 7} y={xy(ref.at(-1)!).y - 7} width="14" height="14" fill="none" stroke="#b45309" />}
        {midIndex != null && ref[midIndex] && <circle cx={xy(ref[midIndex]!).x} cy={xy(ref[midIndex]!).y} r="5" fill="#9333ea" />}
        {marker && <circle cx={xy(marker).x} cy={xy(marker).y} r={last ? 4 : 2} fill="#2563eb" />}
        <text x="0" y={height + 16} fontSize="11">X (m): {displayMap.originX} → {fmt(displayMap.originX + displayMap.cols * displayMap.cell, 2)}</text>
        <text x="0" y="-8" fontSize="11">Y (m): {displayMap.originY} → {fmt(displayMap.originY + displayMap.rows * displayMap.cell, 2)}</text>
      </svg>
      <div className="trajectory-metrics">
        <div>ω trái / phải (rad/s)<strong>{fmt(last?.omegaLeft, 3)} / {fmt(last?.omegaRight, 3)}</strong></div>
        <div>X / Y (m)<strong>{fmt(marker?.x, 3)} / {fmt(marker?.y, 3)}</strong></div>
        <div>θ (rad)<strong>{fmt(last?.theta ?? (!run ? route?.path[0]?.theta : undefined), 3)}</strong></div>
        <div>v (m/s) / ω xe (rad/s)<strong>{fmt(last?.velocity, 3)} / {fmt(last?.yawRate, 3)}</strong></div>
      </div>
      <div className="trajectory-charts">
        <div><h4>Vận tốc góc hai bánh (rad/s)</h4>
          <svg className="trajectory-series" viewBox="0 0 600 110" aria-label="Vận tốc góc bánh trái và bánh phải"><path d="M 0 5 V 105 M 0 55 H 600" fill="none" stroke="#94a3b8" />
            {(['omegaLeft', 'omegaRight'] as const).map((key, i) => <polyline key={key} fill="none" stroke={i ? '#dc2626' : '#2563eb'} strokeWidth="1.5"
              points={chartSamples.filter(s => s[key] !== undefined).map(s => `${s.time / Math.max(last?.time ?? 1, 0.001) * 600},${55 - s[key]! / omegaScale * 45}`).join(' ')} />)}</svg>
          <p>Trái: xanh · phải: đỏ · {last ? `0–${fmt(last.time, 2)} s · ±${fmt(omegaScale, 2)} rad/s` : 'Chưa có mẫu'}.</p>
          <p>{!run || guiRun ? `Nguồn: ω_L, ω_R do ESP32 trả qua ${runTransport}. Web tích phân midpoint theo Δt của từng mẫu.` : 'Lịch sử: vận tốc suy từ encoder HTTP.'}</p>
        </div>
        <div><h4>Sai số bám đường (m)</h4>
          <svg className="trajectory-series" viewBox="0 0 600 110" aria-label="Biểu đồ CTE theo thời gian"><path d="M 0 0 V 100 H 600" fill="none" stroke="#94a3b8" />
            <polyline fill="none" stroke="#7c3aed" strokeWidth="1.5" points={cteLine('cte')} />
            <polyline fill="none" stroke="#dc2626" strokeWidth="1.5" points={cteLine('meanCte')} />
            <polyline fill="none" stroke="#15803d" strokeWidth="1.5" points={cteLine('rmseCte')} /></svg>
          <p>CTE (tím): {fmt(last?.cte)} · Mean (đỏ): {fmt(last?.meanCte)} · RMSE (xanh): {fmt(last?.rmseCte)}.</p>
          <p>{last ? `0–${fmt(last.time, 2)} s · 0–${fmt(stats.max)} m` : 'Chưa có mẫu'}.</p>
        </div>
      </div>
      {run && <>
        <p>Robot: {run.definition.deviceId} · Lượt chạy: {run.id}<br />Bắt đầu: {new Date(run.startedAt).toLocaleString('vi-VN')} · Kết thúc: {run.endedAt ? new Date(run.endedAt).toLocaleString('vi-VN') : 'đang chạy'}</p>
        <p>{run.summary.reason}</p>
        {guiRun && run.definition.robot ? <p>{runTransport} ESP32 · v_ref {run.definition.robot.v_ref} m/s · Ts {run.definition.robot.Ts} s · mẫu đường {run.definition.spacing} m{last?.segment ? ` · chặng ${last.segment}` : ''}.</p> :
          <p>Lịch sử bộ điều khiển HTTP cũ · v đặt {run.definition.config?.speed ?? '—'} m/s.</p>}
        <div className="trajectory-metrics"><div>Thời gian (s)<strong>{fmt(duration, 2)}</strong></div><div>Khoảng cách đích (m)<strong>{fmt(run.summary.finalDistance ?? last?.distance)}</strong></div>
          <div>Max CTE (m)<strong>{fmt(stats.max)}</strong></div><div>Mean CTE (m)<strong>{fmt(stats.mean)}</strong></div><div>RMSE CTE (m)<strong>{fmt(stats.rmse)}</strong></div></div>
        <p>CTE = khoảng cách nhỏ nhất tới các đoạn tham chiếu. Mean và RMSE tính tích lũy trên {run.summary.count ?? run.samples.length} mẫu. Odometry không phải vị trí đo độc lập.</p>
        <div className="trajectory-actions"><button disabled={moreSamples} onClick={() => window.print()}>In báo cáo / Lưu PDF</button><button disabled={moreSamples} onClick={csv}>Tải bảng CSV</button>{moreSamples && <span>Đang tải tiếp lịch sử…</span>}</div>
        {actual.length > 500 && <p>Bảng hiển thị 500 mẫu cuối. CSV chứa tất cả mẫu đã tải.</p>}
        <div className="trajectory-table"><table><thead><tr><th>Thời gian (s)</th><th>Khoảng cách đích (m)</th><th>Vận tốc thực (m/s)</th><th>ω trái (rad/s)</th><th>ω phải (rad/s)</th>{!guiRun && <th>ETA (s)</th>}<th>CTE (m)</th><th>Mean (m)</th><th>RMSE (m)</th></tr></thead><tbody>{actual.slice(-500).map(s => <tr key={s.id}><td>{fmt(s.time, 2)}</td><td>{fmt(s.distance)}</td><td>{fmt(s.velocity)}</td><td>{fmt(s.omegaLeft)}</td><td>{fmt(s.omegaRight)}</td>{!guiRun && <td>{fmt(s.eta, 2)}</td>}<td>{fmt(s.cte)}</td><td>{fmt(s.meanCte)}</td><td>{fmt(s.rmseCte)}</td></tr>)}</tbody></table></div>
      </>}
    </div>
  </section>;
}
