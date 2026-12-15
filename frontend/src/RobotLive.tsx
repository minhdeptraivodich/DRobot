import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { io } from 'socket.io-client';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { API_URL, ApiError, getJson, postJson, queryString } from './api';
import { mq2RelativePercent } from './robot-live-api';
import type { RobotHttpSource, RobotSensorHistory, RobotSensorSnapshot } from './robot-live-api';
import { RobotControls } from './RobotControls';
import { RobotSensorPanel } from './RobotSensorPanel';
import './robot.css';
import './robot-live.css';

const display = (value: number | null | undefined, decimals = 0) => value == null ? '—' : value.toFixed(decimals);
const date = (s: string) => new Date(s).toLocaleString('vi-VN');
const time = (s: string) => new Date(s).toLocaleTimeString('vi-VN');

function SensorChart({ rows, kind }: { rows: RobotSensorSnapshot[]; kind: 'gas' | 'encoder' }) {
  const gas = kind === 'gas';
  const gasName = rows.find(row => row.mq2Gas)?.mq2Gas;
  const gasUnit = gasName ? `${gasName} · ppm ước tính` : 'Mức tương đối (%)';
  return <section className="panel robot-panel"><h3>{gas ? `MQ-2 — ${gasUnit}` : 'Encoder hai bánh — ticks tích lũy'}</h3>
    <div className="robot-encoder-chart"><ResponsiveContainer width="100%" height="100%"><LineChart data={rows} margin={{ top: 15, left: 10, right: 12, bottom: 10 }}>
      <CartesianGrid strokeDasharray="3 5" /><XAxis dataKey="receivedAt" tickFormatter={time} minTickGap={50} /><YAxis width={65} domain={gas ? [0, gasName ? 'auto' : 100] : ['auto', 'auto']} />
      <Tooltip labelFormatter={s => date(String(s))} /><Legend />
      {gas ? <Line name={gasUnit} dataKey={gasName ? (row: RobotSensorSnapshot) => row.mq2Ppm ?? null : mq2RelativePercent} stroke="#df7c16" dot={false} connectNulls={false} isAnimationActive={false} />
        : <><Line name="Encoder trái" dataKey="encoderLeft" stroke="#2563eb" dot={false} isAnimationActive={false} /><Line name="Encoder phải" dataKey="encoderRight" stroke="#13a9c7" dot={false} isAnimationActive={false} /></>}
    </LineChart></ResponsiveContainer></div>
  </section>;
}

export function RobotLive({ onExpired, motionEnabled = true }: { onExpired: () => void; motionEnabled?: boolean }) {
  const [sources, setSources] = useState<RobotHttpSource[]>([]);
  const [transport, setTransport] = useState<'http' | 'mqtt' | null>(null);
  const [deviceId, setDeviceId] = useState(() => localStorage.getItem('live-robot-device') || 'ROBOT_01');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('80');
  const [intervalMs, setIntervalMs] = useState('500');
  const [latest, setLatest] = useState<RobotSensorSnapshot | null>(null);
  const [history, setHistory] = useState<RobotSensorHistory>({ data: [], nextBefore: null });
  const [before, setBefore] = useState<number | undefined>();
  const [paused, setPaused] = useState(false);
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [showHistory, setShowHistory] = useState(false);
  const pending = useRef<RobotSensorSnapshot[]>([]);
  const latestRef = useRef<RobotSensorSnapshot | null>(null);
  const refreshRef = useRef<() => void>(() => {});
  const requestId = useRef(0);
  const source = sources.find(s => s.deviceId === deviceId);
  const fail = useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) onExpired();
    else setError(cause instanceof Error ? cause.message : 'Không đọc được dữ liệu robot.');
  }, [onExpired]);
  const refresh = useCallback(async () => {
    const request = ++requestId.current;
    const query = queryString({ deviceId });
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)) return;
    try {
      const [configs, current, saved, mode] = await Promise.all([
        getJson<{ data: RobotHttpSource[] }>('/api/robot-http/sources'),
        getJson<{ data: RobotSensorSnapshot | null }>(`/api/robot-http/latest?${query}`),
        getJson<RobotSensorHistory>(`/api/robot-http/history?${queryString({ deviceId, before, limit: 300 })}`),
        getJson<{ transport: 'http' | 'mqtt' }>('/api/robot-http/transport').catch(() => ({ transport: 'http' as const })),
      ]);
      if (request !== requestId.current) return;
      setSources(configs.data); setTransport(mode.transport);
      if (!latestRef.current || (current.data && current.data.id >= latestRef.current.id)) {
        latestRef.current = current.data; setLatest(current.data);
      }
      if (!paused) setHistory(previous => {
        if (before !== undefined) return saved;
        const rows = [...new Map([...saved.data, ...previous.data, ...pending.current].map(row => [row.id, row])).values()]
          .filter(row => row.deviceId === deviceId).sort((a, b) => a.id - b.id).slice(-300);
        return { data: rows, nextBefore: saved.nextBefore };
      });
      setError('');
    } catch (cause) { if (request === requestId.current) fail(cause); }
    finally { if (request === requestId.current) setLoading(false); }
  }, [deviceId, before, paused, fail]);
  refreshRef.current = () => { void refresh(); };

  useEffect(() => {
    requestId.current++;
    latestRef.current = null; pending.current = [];
    setLatest(null); setHistory({ data: [], nextBefore: null }); setBefore(undefined);
    localStorage.setItem('live-robot-device', deviceId);
  }, [deviceId]);
  const configText = source ? JSON.stringify([source.host, source.port, source.intervalMs]) : '';
  useEffect(() => {
    if (configText) {
      const [h, p, i] = JSON.parse(configText) as [string, number, number];
      setHost(h); setPort(String(p)); setIntervalMs(String(i));
    } else { setHost(''); setPort('80'); setIntervalMs('500'); }
  }, [deviceId, configText]);
  useEffect(() => { setLoading(true); void refresh(); return () => { requestId.current++; }; }, [refresh]);
  useEffect(() => {
    const socket = io(API_URL || window.location.origin, { withCredentials: true });
    socket.on('connect', () => { setConnected(true); refreshRef.current(); });
    socket.on('disconnect', () => setConnected(false));
    socket.on('connect_error', cause => { setConnected(false); if (cause.message === 'UNAUTHORIZED') onExpired(); });
    socket.on('robot:http-status', (value: RobotHttpSource) => {
      setSources(old => [...old.filter(s => s.deviceId !== value.deviceId), value].sort((a, b) => a.deviceId.localeCompare(b.deviceId)));
    });
    socket.on('robot:sensors', (row: RobotSensorSnapshot) => {
      if (row.deviceId !== deviceId || (latestRef.current && row.id <= latestRef.current.id)) return;
      latestRef.current = row;
      pending.current.push(row);
    });
    return () => { socket.disconnect(); };
  }, [deviceId, onExpired]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
      setLatest(latestRef.current);
      const additions = pending.current; pending.current = [];
      if (!paused && before === undefined && additions.length) setHistory(old => ({
        ...old, data: [...new Map([...old.data, ...additions].map(row => [row.id, row])).values()].sort((a, b) => a.id - b.id).slice(-300),
      }));
    }, 250);
    const fallback = window.setInterval(() => refreshRef.current(), 5000);
    return () => { clearInterval(timer); clearInterval(fallback); };
  }, [paused, before]);

  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true);
    try {
      // Host field intentionally accepts only a private IPv4, not an arbitrary URL or command path.
      await postJson('/api/robot-http/sources', { deviceId, ...(transport === 'mqtt' ? {} : { host: host.trim(), port: Number(port) }),
         intervalMs: Number(intervalMs), enabled: true });
      setBefore(undefined); setPaused(false); await refresh();
    } catch (cause) { fail(cause); } finally { setBusy(false); }
  }
  async function toggle() {
    if (!source) return;
    setBusy(true);
    try { await postJson('/api/robot-http/enabled', { deviceId, enabled: !source.enabled }); await refresh(); }
    catch (cause) { fail(cause); } finally { setBusy(false); }
  }
  async function saveGasThreshold(gasThreshold: number) {
    try {
      const { data } = await postJson<{ data: RobotHttpSource }>('/api/robot-http/gas-threshold', { deviceId, gasThreshold });
      setSources(old => old.map(row => row.deviceId === data.deviceId ? { ...row, gasThreshold: data.gasThreshold } : row));
      return data.gasThreshold;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      throw cause;
    }
  }
  const fresh = !!source?.enabled && !!source.lastReadingAt && !!latest && !source.lastError && now - Date.parse(latest.receivedAt) <= Math.min(2000, source.staleAfterMs);
  const mqtt = transport === 'mqtt';
  const status = !source ? mqtt ? 'Chưa lưu mã robot MQTT' : 'Chưa cấu hình IP' : !source.enabled ? 'Đã ngừng đọc — dữ liệu cũ' : fresh ? 'Đang nhận dữ liệu' : 'Chưa có dữ liệu mới / mất kết nối';
  const historyGas = history.data.find(row => row.mq2Gas)?.mq2Gas;
  return <div className="robot-monitor">
    <section className="panel robot-panel">
      <div className="panel-heading"><div><h3>1. {mqtt ? 'Kết nối ESP32 qua MQTT / EMQX' : 'Kết nối Wi-Fi ESP32'}</h3></div><span className={`status-pill ${fresh ? 'online' : 'offline'}`}>{status}</span></div>
      <form className="live-connection" onSubmit={event => void save(event)}>
        <label>Mã robot<input list="live-robot-sources" required pattern="(?:[A-Za-z0-9_]|-){1,64}" value={deviceId} onChange={e => setDeviceId(e.target.value)} /></label>
        <datalist id="live-robot-sources">{sources.map(s => <option key={s.deviceId} value={s.deviceId} />)}</datalist>
        {!mqtt && <label>IPv4 ESP32<input aria-label="IP robot HTTP" required placeholder="10.128.52.179" value={host} onChange={e => setHost(e.target.value)} /></label>}
        <div className="robot-toolbar live-main-actions"><button type="submit" disabled={busy || !transport}>{mqtt ? 'Lưu mã robot MQTT' : 'Kết nối / lưu cấu hình'}</button><button type="button" title="Chỉ bật/tắt bộ thu cảm biến, không phải nút dừng motor" disabled={busy || !source} onClick={() => void toggle()}>{source?.enabled ? 'Ngừng đọc' : 'Tiếp tục đọc'}</button></div>
        <details className="live-advanced"><summary>Cổng, chu kỳ đọc & hướng dẫn kết nối</summary><div className="live-advanced-inputs">
          {!mqtt && <label>Cổng HTTP<input aria-label="Cổng HTTP robot" type="number" min="1" max="65535" required value={port} onChange={e => setPort(e.target.value)} /></label>}
          <label>Chu kỳ đọc (ms)<input type="number" min="200" max="5000" step="100" required value={intervalMs} onChange={e => setIntervalMs(e.target.value)} /></label></div>
            </details>
      </form>
      <div className="robot-toolbar"><button onClick={() => void refresh()}>Làm mới</button><span>{connected ? 'Socket.IO: đã kết nối' : 'Socket.IO gián đoạn — REST thử lại'}</span>{source && <span title={source.sensorUrl}>ESP32: {mqtt ? `${source.deviceId} · MQTT/TLS` : `${source.host}:${source.port}`}</span>}</div>
      {source?.lastError && <div className="notice error" role="alert"><div><strong>Chưa đọc được ESP32</strong><p>{source.lastError}</p><p>{mqtt ? 'Kiểm tra Serial ESP32, mã robot, NTP, CA và quyền topic EMQX.' : 'Thử mở URL /sensors từ máy chạy Backend; kiểm tra IP, nguồn và Wi-Fi.'}</p></div></div>}
      {error && <div className="notice error" role="alert">{error}</div>}
      {latest && <p className="robot-note">Nhận {time(latest.receivedAt)} · Mẫu {latest.id} · {fresh ? 'Dữ liệu mới' : 'DỮ LIỆU CŨ — chưa xác nhận trạng thái xe'}</p>}
    </section>

    <div className="robot-console-grid">
      <RobotSensorPanel key={deviceId} latest={latest} source={source} fresh={fresh} onSaveGasThreshold={motionEnabled ? saveGasThreshold : undefined} />
      {motionEnabled ? <RobotControls deviceId={deviceId} latest={latest} fresh={fresh} /> :
        <section className="panel robot-panel"><h3>Điều khiển động cơ</h3><p>Chức năng điều khiển không khả dụng trên máy chủ này. Dữ liệu giám sát vẫn được tiếp nhận và lưu.</p></section>}
    </div>
    <details className="live-history" onToggle={event => setShowHistory(event.currentTarget.open)}><summary>4. Lịch sử cảm biến & biểu đồ encoder — dữ liệu đã lưu</summary>
    {showHistory && <div className="robot-monitor"><section className="panel robot-panel"><div className="robot-toolbar"><strong>{before === undefined ? 'Biểu đồ trực tiếp' : 'Đang xem lịch sử đã lưu'}</strong><span>{loading ? 'Đang tải…' : `${history.data.length} mẫu trong trang`}</span>
      <button disabled={history.nextBefore === null || loading || paused} onClick={() => setBefore(history.nextBefore ?? undefined)}>Xem mẫu cũ hơn</button>
      <button onClick={() => { setBefore(undefined); setPaused(false); refreshRef.current(); }}>Về trực tiếp / nạp bù</button>
      <button onClick={() => setPaused(v => !v)}>{paused ? 'Tiếp tục biểu đồ' : 'Tạm dừng biểu đồ'}</button></div>
    </section>
    <div className="charts-grid"><SensorChart rows={history.data} kind="gas" /><SensorChart rows={history.data} kind="encoder" /></div>
    <section className="panel robot-panel"><h3>Mẫu đã lưu gần cuối trang</h3><div className="table-scroll"><table><thead><tr><th>NHẬN LÚC</th><th>DHT °C / %</th><th>MQ-2 ({historyGas ? `${historyGas} · ppm ước tính` : 'mức tương đối %'})</th><th>ENC L / R</th><th>PWM / HƯỚNG</th><th>RSSI</th></tr></thead><tbody>
      {history.data.slice(-10).reverse().map(row => <tr key={row.id}><td>{date(row.receivedAt)}</td><td>{display(row.temperature, 1)} / {display(row.humidity, 1)}</td><td>{display(historyGas ? row.mq2Ppm : mq2RelativePercent(row), 2)}</td><td>{row.encoderLeft} / {row.encoderRight}</td><td>{display(row.pwm)} / {row.direction ?? '—'}</td><td>{display(row.wifiRssi)}</td></tr>)}
    </tbody></table></div>{!history.data.length && <p className="robot-note">Chưa có mẫu đã lưu cho robot này.</p>}</section></div>}
    </details>
  </div>;
}
