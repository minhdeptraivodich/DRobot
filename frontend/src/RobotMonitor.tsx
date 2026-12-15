import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { io } from 'socket.io-client';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { API_URL, ApiError, getJson, postJson, queryString } from './api';
import type { RobotConfig, RobotDevice, RobotReading, RobotSession } from './robot-api';
import type { RobotHttpSource, RobotSensorSnapshot } from './robot-live-api';
import { TrajectoryCanvas } from './TrajectoryCanvas';
import { linearToAngularVelocity, referenceCalibration } from '../../backend/src/robot-reference';
import './robot.css';

type NumericConfig = Omit<RobotConfig, 'encoderMode'>;
const labels: Record<keyof NumericConfig, string> = {
  wheelRadiusLeft: 'Bán kính bánh trái (m)', wheelRadiusRight: 'Bán kính bánh phải (m)',
  wheelBase: 'Toàn bộ khoảng cách tâm bánh b (m)', ticksPerWheelRevolution: 'Ticks thực tế / vòng bánh',
  encoderSignLeft: 'Dấu encoder trái (+1 / −1)', encoderSignRight: 'Dấu encoder phải (+1 / −1)',
  maxWheelSpeed: 'Giới hạn tốc độ bánh hợp lý (m/s)', maxGapMs: 'Ngắt tích phân khi mất mẫu (ms)', disconnectMs: 'Báo mất kết nối sau (ms)',
};
const configKeys = Object.keys(labels) as (keyof NumericConfig)[];
const emptyForm = Object.fromEntries(configKeys.map(key => [key, key.startsWith('encoderSign') ? '1' : key === 'maxGapMs' ? '2000' : key === 'disconnectMs' ? '3000' : ''])) as Record<keyof NumericConfig, string>;
const realForm = { ...emptyForm, wheelRadiusLeft: '0.0325', wheelRadiusRight: '0.0325', wheelBase: '',
  encoderSignLeft: '-1', encoderSignRight: '1', maxWheelSpeed: '1' };
const simConfig: RobotConfig = { wheelRadiusLeft: 0.05, wheelRadiusRight: 0.05, wheelBase: 0.3, ticksPerWheelRevolution: 1000, encoderSignLeft: 1, encoderSignRight: 1, maxWheelSpeed: 2, maxGapMs: 2000, disconnectMs: 3000 };
const toForm = (config: RobotConfig) => Object.fromEntries(configKeys.map(key => [key, String(config[key])])) as typeof emptyForm;
const degrees = (radians: number) => radians * 180 / Math.PI;
const date = (s: string) => new Date(s).toLocaleString('vi-VN');

export function RobotMonitor({ onExpired, onOpenControls }: { onExpired: () => void; onOpenControls?: (deviceId: string) => void }) {
  const [devices, setDevices] = useState<RobotDevice[]>([]);
  const [httpSources, setHttpSources] = useState<RobotHttpSource[]>([]);
  const [raw, setRaw] = useState<RobotSensorSnapshot | null>(null);
  const [deviceId, setDeviceId] = useState(() => {
    const saved = localStorage.getItem('live-robot-device');
    return saved && !saved.startsWith('SIM_') ? saved : 'ROBOT_01';
  });
  const [sessions, setSessions] = useState<RobotSession[]>([]);
  const [sessionPage, setSessionPage] = useState(1);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [selection, setSelection] = useState('live');
  const [form, setForm] = useState({ ...realForm });
  const [encoderMode, setEncoderMode] = useState<RobotConfig['encoderMode']>();
  const [latest, setLatest] = useState<RobotReading | null>(null);
  const [series, setSeries] = useState<RobotReading[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [paused, setPaused] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [connected, setConnected] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [reload, setReload] = useState(0);
  const points = useRef<RobotReading[]>([]);
  const displayPose = useRef<RobotReading | null>(null);
  const buffer = useRef<RobotReading[]>([]);
  const pendingLatest = useRef<RobotReading | null>(null);
  const loadingRef = useRef(false);
  const pausedRef = useRef(false);
  const displayAfter = useRef(0);
  const metadataRequest = useRef(0);
  const deviceRef = useRef(deviceId);
  deviceRef.current = deviceId;
  const selectedDevice = devices.find(d => d.deviceId === deviceId);
  const httpSource = httpSources.find(s => s.deviceId === deviceId);
  const noPoints = useRef<RobotReading[]>([]), noPose = useRef<RobotReading | null>(null);
  const sessionId = selection === 'live' ? selectedDevice?.activeSessionId : selection;
  const session = sessions.find(s => s.id === sessionId);
  const currentSession = useRef(sessionId);
  currentSession.current = sessionId;

  const fail = useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) onExpired();
    else setError(cause instanceof Error ? cause.message : 'Không thể tải dữ liệu robot.');
  }, [onExpired]);

  const metadata = useCallback(async () => {
    const request = ++metadataRequest.current;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)) return;
    try {
      const [deviceResult, sessionResult, olderResult, sourceResult, rawResult] = await Promise.all([
        getJson<{ data: RobotDevice[] }>('/api/odometry/devices'),
        getJson<{ data: RobotSession[]; total: number }>(`/api/odometry/sessions?${queryString({ deviceId, limit: 50, page: 1 })}`),
        sessionPage > 1 ? getJson<{ data: RobotSession[] }>(`/api/odometry/sessions?${queryString({ deviceId, limit: 50, page: sessionPage })}`) : Promise.resolve({ data: [] as RobotSession[] }),
        getJson<{ data: RobotHttpSource[] }>('/api/robot-http/sources'),
        getJson<{ data: RobotSensorSnapshot | null }>(`/api/robot-http/latest?${queryString({ deviceId })}`),
      ]);
      if (request !== metadataRequest.current || deviceRef.current !== deviceId) return;
      setDevices(deviceResult.data);
      setHttpSources(sourceResult.data);
      setRaw(old => rawResult.data && (!old || rawResult.data.id >= old.id) ? rawResult.data : old);
      setSessions(old => [...new Map([...(sessionPage === 1 ? [] : old), ...olderResult.data, ...sessionResult.data].map(s => [s.id, s])).values()]
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id)));
      setSessionTotal(sessionResult.total);
    } catch (cause) { if (request === metadataRequest.current && deviceRef.current === deviceId) fail(cause); }
  }, [deviceId, sessionPage, fail]);

  useEffect(() => { void metadata(); const timer = window.setInterval(() => void metadata(), 5000); return () => clearInterval(timer); }, [metadata]);
  useEffect(() => { localStorage.setItem('robot-device', deviceId); setRaw(null); setSelection('live'); setSessions([]); setSessionPage(1); displayAfter.current = 0; setCleared(false); }, [deviceId]);
  const configText = selectedDevice ? JSON.stringify(selectedDevice.config) : '';
  const hasHttpSource = !!httpSource;
  useEffect(() => {
    const config = configText ? JSON.parse(configText) as RobotConfig : undefined;
    setForm(config ? toForm(config) : { ...(deviceId.startsWith('SIM_') ? emptyForm : realForm) });
    setEncoderMode(config?.encoderMode);
  }, [deviceId, configText, hasHttpSource]);

  useEffect(() => {
    let active = true;
    points.current = []; buffer.current = []; pendingLatest.current = null; displayPose.current = null;
    setLatest(null); setSeries([]); loadingRef.current = true; setLoading(true);
    async function restore() {
      try {
        const rows: RobotReading[] = [];
        if (sessionId) {
          let after = 0, through: number | undefined;
          while (active) {
            const response = await getJson<{ data: RobotReading[]; nextCursor: number | null; snapshotEnd: number }>(`/api/odometry/history?${queryString({ sessionId, after, through, limit: 2000 })}`);
            rows.push(...response.data);
            through = response.snapshotEnd;
            if (response.nextCursor === null) break;
            after = response.nextCursor;
          }
        }
        if (!active) return;
        const merged = [...new Map([...rows, ...buffer.current].map(row => [row.id, row])).values()].sort((a, b) => a.id - b.id);
        buffer.current = [];
        pendingLatest.current = merged.at(-1) ?? null;
        setLatest(pendingLatest.current);
        if (!pausedRef.current) {
          points.current = merged.filter(row => row.id > displayAfter.current);
          displayPose.current = pendingLatest.current;
        }
        setError('');
      } catch (cause) { if (active) fail(cause); }
      finally { if (active) { loadingRef.current = false; setLoading(false); } }
    }
    void restore();
    return () => { active = false; };
  }, [sessionId, reload, fail]);

  useEffect(() => {
    const socket = io(API_URL || window.location.origin, { withCredentials: true });
    socket.on('connect', () => { setConnected(true); setReload(n => n + 1); void metadata(); });
    socket.on('disconnect', () => setConnected(false));
    socket.on('connect_error', e => { setConnected(false); if (e.message === 'UNAUTHORIZED') onExpired(); });
    socket.on('odometry:session', (event: { deviceId: string }) => { if (event.deviceId === deviceId) void metadata(); });
    socket.on('robot:http-status', (source: RobotHttpSource) => setHttpSources(old => [...old.filter(s => s.deviceId !== source.deviceId), source].sort((a, b) => a.deviceId.localeCompare(b.deviceId))));
    socket.on('robot:sensors', (row: RobotSensorSnapshot) => { if (row.deviceId === deviceId) setRaw(old => !old || row.id > old.id ? row : old); });
    socket.on('odometry:new', (row: RobotReading) => {
      if (row.deviceId !== deviceId) return;
      if (row.sessionId !== currentSession.current) { if (selection === 'live') void metadata(); return; }
      if (!pendingLatest.current || row.id > pendingLatest.current.id) pendingLatest.current = row;
      if (loadingRef.current || !pausedRef.current) buffer.current.push(row);
    });
    return () => { socket.disconnect(); };
  }, [deviceId, selection, metadata, onExpired]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (pendingLatest.current) setLatest(pendingLatest.current);
      if (loadingRef.current || pausedRef.current) return;
      displayPose.current = pendingLatest.current;
      const additions = buffer.current.sort((a, b) => a.id - b.id); buffer.current = [];
      for (const row of additions) if (row.id > displayAfter.current && row.id > (points.current.at(-1)?.id ?? 0)) points.current.push(row);
      const rows = points.current;
      // Bound Recharts to <= 600 evenly spaced historical samples (including latest).
      const step = Math.max(1, Math.ceil(rows.length / 599));
      const chart: RobotReading[] = [];
      for (let i = 0; i < rows.length; i += step) chart.push(rows[i]);
      if (rows.length && chart.at(-1) !== rows.at(-1)) chart.push(rows[rows.length - 1]);
      setSeries(chart);
    }, 250);
    return () => clearInterval(timer);
  }, []);

  async function saveConfig(event: FormEvent) {
    event.preventDefault(); setBusy(true);
    try {
      if (selectedDevice && !window.confirm('Lưu cấu hình sẽ kết thúc phiên hiện tại. Dữ liệu cũ được giữ nguyên. Tiếp tục?')) return;
      const config: RobotConfig = { ...Object.fromEntries(configKeys.map(key => [key, Number(form[key])])) as NumericConfig,
        ...(encoderMode ? { encoderMode } : {}) };
      await postJson('/api/odometry/config', { deviceId, config });
      if (httpSource) await postJson('/api/robot-http/odometry', { deviceId, enabled: true });
      setSelection('live'); displayAfter.current = 0; setCleared(false); await metadata(); setReload(n => n + 1); setError('');
    } catch (cause) { fail(cause); } finally { setBusy(false); }
  }
  function fillReference() {
    if (!httpSource || !raw || deviceId.startsWith('SIM_') || busy) return;
    const mode = [3, 4, 5].includes(raw.controlProtocol ?? 0) ? 'thucte-http-x2' : 'web-http-x1';
    const description = mode === 'thucte-http-x2' ? 'thucte-web CHANGE A/x2: 468,6 ticks/vòng, dấu trái −1/phải −1' : 'esp32-web-control RISING A/x1: 234,3 ticks/vòng, dấu trái −1/phải +1';
    if (!window.confirm(`Nạp tham chiếu ${description}; b = 2L = 0,15 m. Đây không phải số đã đo hiệu chuẩn. Chỉ điền biểu mẫu, chưa lưu hoặc gửi lệnh. Tiếp tục?`)) return;
    const reference = referenceCalibration(mode);
    setForm(old => ({ ...old, ...Object.fromEntries(Object.entries(reference).map(([key, value]) => [key, String(value)])) }));
    setEncoderMode(mode);
  }
  async function newSession(reason: 'new-session' | 'reset-origin') {
    if (!window.confirm('Bắt đầu tại (0,0), hướng +X và quãng đường 0; giữ nguyên phiên cũ trong Database. Tiếp tục?')) return;
    setBusy(true);
    try { await postJson('/api/odometry/sessions', { deviceId, reason }); setSelection('live'); displayAfter.current = 0; setCleared(false); await metadata(); setReload(n => n + 1); }
    catch (cause) { fail(cause); } finally { setBusy(false); }
  }
  async function toggleRealTracking() {
    if (!httpSource || !selectedDevice || busy) return;
    if (!httpSource.odometryEnabled && !window.confirm('Đã kiểm tra ticks/vòng, bán kính, khoảng cách tâm bánh và dấu encoder? Chỉ lấy encoder từ nguồn đang chọn; không gửi lệnh chạy.')) return;
    setBusy(true);
    try {
      await postJson('/api/robot-http/odometry', { deviceId, enabled: !httpSource.odometryEnabled });
      setSelection('live'); await metadata(); setReload(n => n + 1); setError('');
    } catch (cause) { fail(cause); } finally { setBusy(false); }
  }
  const allowPose = !httpSource || selection !== 'live' || (!!httpSource.odometryEnabled && latest?.source === 'device' && latest.streamSessionId === httpSource.odometryStreamId);
  const reading = allowPose ? latest : null;
  const pose = reading?.pose;
  const config = session?.config ?? selectedDevice?.config;
  const angularConfig = session?.id === reading?.sessionId ? session?.config :
    selectedDevice?.activeSessionId === reading?.sessionId ? selectedDevice?.config : undefined;
  const rawFresh = !!httpSource?.enabled && !httpSource.lastError && !!raw && now - Date.parse(raw.receivedAt) <= Math.min(2000, httpSource.staleAfterMs);
  const disconnected = !reading || now - Date.parse(reading.receivedAt) > (config?.disconnectMs ?? 3000) || (!!httpSource && selection === 'live' && !rawFresh);
  const status = selection !== 'live' ? 'Phiên lịch sử' : httpSource && !httpSource.odometryEnabled ? rawFresh ? 'Encoder thật — chưa bật quỹ đạo' : 'Chưa có encoder thật mới' : disconnected ? 'Mất kết nối / chưa có mẫu' : !pose?.integrated ? 'Đang lấy mốc encoder' : (pose.deltaLeft !== 0 || pose.deltaRight !== 0) ? 'Có chuyển động encoder' : 'Đứng yên theo encoder';
  const liveRaw = httpSource && selection === 'live' ? raw : null;
  const metrics: [string, number | undefined, string, number?][] = [
    ['Encoder trái', liveRaw?.encoderLeft ?? reading?.encoderLeft, 'ticks', 0], ['Encoder phải', liveRaw?.encoderRight ?? reading?.encoderRight, 'ticks', 0],
    ['Δ ticks trái', pose?.deltaLeft ?? liveRaw?.deltaLeft, 'ticks', 0], ['Δ ticks phải', pose?.deltaRight ?? liveRaw?.deltaRight, 'ticks', 0],
    ['Tốc độ bánh trái', pose?.speedLeft, 'm/s'], ['Tốc độ bánh phải', pose?.speedRight, 'm/s'],
    ['Vận tốc góc bánh trái', pose && angularConfig ? linearToAngularVelocity(pose.speedLeft, angularConfig.wheelRadiusLeft) : undefined, 'rad/s'],
    ['Vận tốc góc bánh phải', pose && angularConfig ? linearToAngularVelocity(pose.speedRight, angularConfig.wheelRadiusRight) : undefined, 'rad/s'],
    ['Tọa độ X', pose?.x, 'm'], ['Tọa độ Y', pose?.y, 'm'], ['Góc hướng θ', pose && degrees(pose.theta), '°'],
    ['Vận tốc tuyến tính', pose?.linearVelocity, 'm/s'], ['Vận tốc góc', pose && degrees(pose.angularVelocity), '°/s'], ['Tổng quãng đường tâm robot', pose?.distance, 'm'],
  ];

  return <div className="robot-monitor">
    <section className="panel robot-panel real-tracking-panel"><h3>Robot thật — dùng encoder từ kết nối Wi-Fi</h3>
      <div className="robot-toolbar"><label>Nguồn ESP32 <select aria-label="Nguồn robot thật" value={httpSource ? deviceId : ''} onChange={e => setDeviceId(e.target.value)}><option value="" disabled>Chọn nguồn robot thật đã lưu</option>{httpSources.filter(s => !s.deviceId.startsWith('SIM_')).map(s => <option key={s.deviceId} value={s.deviceId}>{s.deviceId} · {s.transport === 'mqtt' ? 'MQTT/TLS' : `${s.host}:${s.port}`}</option>)}</select></label>
        {onOpenControls && <button type="button" onClick={() => onOpenControls(deviceId)}>Mở bảng điều khiển / kết nối robot thật</button>}
        <button type="button" disabled={!httpSource || !selectedDevice || busy} onClick={() => void toggleRealTracking()}>{httpSource?.odometryEnabled ? 'Ngừng ghi quỹ đạo (không dừng xe)' : 'Bắt đầu theo dõi encoder thật'}</button></div>
      {httpSource ? <p className="robot-note"><strong>{httpSource.odometryEnabled ? 'ĐANG CHỌN ENCODER THẬT' : 'Chưa bật ghi quỹ đạo'}</strong> · {httpSource.sensorUrl} · {rawFresh ? 'có mẫu mới' : 'mẫu cũ/chưa kết nối'} · {connected ? 'Socket.IO đã kết nối' : 'Socket.IO gián đoạn — REST nạp bù'}</p> : <p className="robot-note">Chưa có nguồn cho mã robot này. Mở bảng điều khiển để lưu nguồn ESP32.</p>}
      {!selectedDevice && httpSource && <p className="sensor-warning" role="status">Đang hiển thị ticks thật, chưa tính X/Y vì chưa có hiệu chuẩn. Điền cấu hình bên dưới rồi bấm “Lưu hiệu chuẩn & theo dõi robot thật”. Không lấy ticks/vòng của mô phỏng.</p>}
      {httpSource?.odometryLastError && <p className="form-error" role="alert">Lỗi tính quỹ đạo: {httpSource.odometryLastError}</p>}
      {httpSource?.lastError && <p className="form-error" role="alert">Lỗi đọc encoder thật: {httpSource.lastError}</p>}
    </section>
    <div className="notice connection"><div><strong>Dead Reckoning — vị trí tương đối, không phải GPS</strong><p>Encoder không đo vị trí tuyệt đối. Trượt bánh và sai số hiệu chuẩn gây sai số tích lũy; không bảo đảm chính xác tuyệt đối. Không sử dụng IMU, LiDAR hay SLAM.</p></div></div>
    {error && <div className="notice error" role="alert">{error}</div>}
    <section className="panel robot-panel">
      <div className="robot-toolbar"><label>Robot / lịch sử <input aria-label="Mã robot" list="robot-devices" value={deviceId} maxLength={64} onChange={e => setDeviceId(e.target.value)} /></label><datalist id="robot-devices">{[...new Set([...httpSources.map(s => s.deviceId), ...devices.map(d => d.deviceId)])].map(id => <option key={id} value={id} />)}</datalist>
        <label>Phiên <select aria-label="Chọn phiên robot" value={selection} onChange={e => { setSelection(e.target.value); displayAfter.current = 0; setCleared(false); }}><option value="live">Trực tiếp — khôi phục phiên hiện tại</option>{sessions.map(s => <option key={s.id} value={s.id}>{s.source === 'simulator' ? '[MÔ PHỎNG] ' : ''}{date(s.startedAt)} · {s.reason} · {s.id.slice(-6)}</option>)}</select></label>
        {sessions.length < sessionTotal && <button onClick={() => setSessionPage(n => n + 1)}>Tải thêm phiên cũ</button>}
        <button onClick={() => { void metadata(); setReload(n => n + 1); }}>Tải lại lịch sử</button>
        <span className={`status-pill ${!disconnected && selection === 'live' ? 'online' : 'offline'}`}>{status}</span>
        {allowPose && (reading?.source ?? session?.source) === 'simulator' && <span className="sim-badge">MÔ PHỎNG — KHÔNG PHẢI ROBOT THẬT</span>}
      </div>
      <div className="robot-toolbar"><button disabled={busy || !selectedDevice} onClick={() => void newSession('new-session')}>Bắt đầu phiên theo dõi mới</button><button disabled={busy || !selectedDevice} onClick={() => void newSession('reset-origin')}>Đặt lại gốc (0,0)</button>
        <button onClick={() => { if (window.confirm('Chỉ xóa đường đang hiển thị, KHÔNG xóa Database và KHÔNG đặt lại tọa độ. Tiếp tục?')) { displayAfter.current = Math.max(pendingLatest.current?.id ?? 0, points.current.at(-1)?.id ?? 0); points.current = []; buffer.current = []; setSeries([]); setCleared(true); } }}>Xóa quỹ đạo hiển thị</button>
        <button onClick={() => { pausedRef.current = !paused; setPaused(!paused); if (paused) setReload(n => n + 1); }}>{paused ? 'Tiếp tục biểu đồ (nạp bù)' : 'Tạm dừng biểu đồ'}</button></div>
      {(loading || paused || cleared) && <p className="robot-note">{loading ? 'Đang khôi phục lịch sử từ SQLite… ' : ''}{paused ? 'Biểu đồ đang tạm dừng. ' : ''}{cleared ? 'Đã ẩn đường cũ; tải lại trang để khôi phục. ' : ''}</p>}
      {reading && <p className="robot-note">Nhận: {date(reading.receivedAt)} · Đo: {date(reading.timestamp)} · Seq {reading.sequence} · Stream {reading.streamSessionId} · Mẫu: {pose?.reason}</p>}
      {!allowPose && <p className="robot-note">Chưa có quỹ đạo thuộc nguồn robot đang chọn. Không nối tọa độ/mẫu mô phỏng cũ vào robot thật.</p>}
      <TrajectoryCanvas points={allowPose ? points : noPoints} current={allowPose ? displayPose : noPose} />
    </section>
    <div className="robot-metrics">{metrics.map(([label, value, unit, digits]) => <div className="panel robot-metric" key={label}><span>{label}</span><strong>{value === undefined ? '—' : value.toFixed(digits ?? 3)} <small>{unit}</small></strong></div>)}</div>
    <section className="panel robot-panel"><h3>Encoder theo thời gian — {allowPose ? series.length : 0} điểm hiển thị</h3>
      <div className="robot-encoder-chart"><ResponsiveContainer width="100%" height="100%"><LineChart data={allowPose ? series : []} margin={{ left: 12, right: 16, top: 10, bottom: 10 }}><CartesianGrid strokeDasharray="3 5" /><XAxis dataKey="timestamp" tickFormatter={s => new Date(String(s)).toLocaleTimeString('vi-VN')} minTickGap={35} /><YAxis width={70} /><Tooltip labelFormatter={s => date(String(s))} /><Legend /><Line name="Encoder trái (ticks)" dataKey="encoderLeft" stroke="#2563eb" dot={false} isAnimationActive={false} /><Line name="Encoder phải (ticks)" dataKey="encoderRight" stroke="#e58a16" dot={false} isAnimationActive={false} /></LineChart></ResponsiveContainer></div>
    </section>
    <details className="panel robot-panel" open={!selectedDevice}><summary>Cấu hình robot thật — bắt buộc hiệu chuẩn để tính X/Y</summary>
      {httpSource && <div className="robot-note"><strong>Tham chiếu GUI.py + thucte.ino:</strong> r = 0,0325 m; L = 0,075 m là nửa khoảng cách, nên b = 0,15 m.
        <p>thucte.ino và thucte-web đếm CHANGE A/x2: 468,6 ticks/vòng, dấu −1/−1; esp32-web-control đếm RISING A/x1: 234,3 ticks/vòng, dấu −1/+1. Không dùng lẫn hai bộ.</p>
        <p>Firmware báo protocol {raw?.controlProtocol ?? 'chưa rõ'} · Chế độ hiệu chuẩn: {encoderMode ?? 'cấu hình cũ, chưa gắn chế độ'}.
          {raw?.controlProtocol === 4 && ' Chế độ TCP: Bản đồ tự hành hoặc GUI Python; không dùng điều khiển tay Web.'}</p>
        <button type="button" disabled={busy || !raw || deviceId.startsWith('SIM_')} onClick={fillReference}>Nạp tham chiếu theo firmware {[3, 4, 5].includes(raw?.controlProtocol ?? 0) ? 'thucte x2' : 'web x1'} (chưa lưu)</button>
        <p>Bộ tham chiếu chỉ điền biểu mẫu, không thay hiệu chuẩn trong Database và không đổi PID. Kiểm tra thực tế rồi mới Lưu.</p>
      </div>}
      <form onSubmit={e => void saveConfig(e)}><div className="robot-config">{configKeys.map(key => <label key={key}>{labels[key]}<input aria-label={labels[key]} type="number" step="any" required value={form[key]} onChange={e => setForm(old => ({ ...old, [key]: e.target.value }))} /></label>)}</div><div className="robot-toolbar"><button type="submit" disabled={busy || !deviceId}>{httpSource ? 'Lưu hiệu chuẩn & theo dõi robot thật' : `Lưu cấu hình cho ${deviceId || 'robot'}`}</button></div></form>
    </details>
    <details className="panel robot-panel"><summary>Công cụ mô phỏng riêng — không dùng cho xe thật</summary><div className="robot-toolbar"><button type="button" onClick={() => setDeviceId('SIM_ROBOT_01')}>Chọn robot mô phỏng riêng</button><button type="button" disabled={!deviceId.startsWith('SIM_')} onClick={() => setForm(toForm(simConfig))}>Nạp thông số MÔ PHỎNG (sau đó Lưu)</button></div></details>
  </div>;
}
