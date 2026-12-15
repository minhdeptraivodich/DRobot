import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Activity, ArrowDownRight, ArrowRight, ArrowUpRight, Bell, CalendarDays,
  Check, ChevronLeft, ChevronRight, CircleAlert, Clock3, CloudDownload,
  Droplets, LayoutDashboard, Menu, Radio, RefreshCw, Router, Search,
  Settings2, ShieldCheck, Thermometer, Waves, WifiOff, X, LogOut, Eye, EyeOff, LockKeyhole,
  type LucideIcon,
} from 'lucide-react';
import {
  CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import { io } from 'socket.io-client';
import { API_URL, ApiError, getJson, postJson, queryString, type Device, type HistoryResponse, type Reading, type SeriesPoint } from './api';
import { RobotMonitor } from './RobotMonitor';
import { RobotLive } from './RobotLive';
import { TrajectoryPlanner } from './TrajectoryPlanner';

type View = 'dashboard' | 'history' | 'devices' | 'settings' | 'robot' | 'robot-live' | 'trajectory';
type Range = '1h' | '6h' | '24h' | '7d' | 'custom';
type Thresholds = { temperatureMax: number; humidityMin: number; humidityMax: number };
const initialThresholds: Thresholds = { temperatureMax: 32, humidityMin: 35, humidityMax: 75 };
const navItems: { id: View; label: string; icon: LucideIcon }[] = [
  { id: 'dashboard', label: 'Tổng quan', icon: LayoutDashboard },
  { id: 'robot-live', label: 'Robot thật — dữ liệu', icon: Radio },
  { id: 'robot', label: 'Giám sát chuyển động Robot', icon: Activity },
  { id: 'trajectory', label: 'Bản đồ & tự hành', icon: Activity },
  { id: 'history', label: 'Lịch sử dữ liệu', icon: Clock3 },
  { id: 'devices', label: 'Thiết bị', icon: Router },
  { id: 'settings', label: 'Cài đặt', icon: Settings2 },
];
const rangeItems: { id: Range; label: string }[] = [
  { id: '1h', label: '1 giờ' }, { id: '6h', label: '6 giờ' },
  { id: '24h', label: '24 giờ' }, { id: '7d', label: '7 ngày' },
  { id: 'custom', label: 'Tùy chọn' },
];

function dateTime(value?: string | null) {
  return value ? new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(value)) : 'Chưa có dữ liệu';
}
function timeOnly(value: string) {
  return new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value));
}
function relativeTime(value?: string | null, now = Date.now()) {
  if (!value) return 'Chưa ghi nhận';
  const seconds = Math.max(0, Math.floor((now - new Date(value).getTime()) / 1000));
  if (seconds < 5) return 'Vừa cập nhật';
  if (seconds < 60) return `${seconds} giây trước`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} phút trước`;
  return dateTime(value);
}
function rangeDates(range: Range, customFrom: string, customTo: string) {
  if (range === 'custom') {
    return { from: customFrom ? new Date(customFrom).toISOString() : undefined,
      to: customTo ? new Date(customTo).toISOString() : undefined };
  }
  const duration = { '1h': 3600_000, '6h': 6 * 3600_000, '24h': 24 * 3600_000, '7d': 7 * 24 * 3600_000 }[range];
  return { from: new Date(Date.now() - duration).toISOString(), to: new Date().toISOString() };
}
function localDateTimeInput(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
function loadThresholds(): Thresholds {
  try {
    const stored = JSON.parse(localStorage.getItem('iot-thresholds') ?? 'null') as Partial<Thresholds> | null;
    if (stored && Object.values(stored).every(value => typeof value === 'number' && Number.isFinite(value))) {
      return { ...initialThresholds, ...stored };
    }
  } catch { /* use defaults */ }
  return initialThresholds;
}

function StatusPill({ online, label }: { online: boolean; label: string }) {
  return <span className={`status-pill ${online ? 'online' : 'offline'}`}><span className="status-dot" />{label}</span>;
}

function EmptyState({ icon: Icon, title, text }: { icon: LucideIcon; title: string; text: string }) {
  return <div className="empty-state"><div className="empty-icon"><Icon size={23} /></div><strong>{title}</strong><p>{text}</p></div>;
}

function MetricCard({ kind, value, unit, updatedAt, trend }: {
  kind: 'temperature' | 'humidity'; value?: number; unit: string; updatedAt?: string;
  trend?: number;
}) {
  const temperature = kind === 'temperature';
  const Icon = temperature ? Thermometer : Droplets;
  return <div className={`metric-card ${kind}`}>
    <div className="metric-card-top"><div className="metric-icon"><Icon size={23} strokeWidth={2.2} /></div><span className="metric-tag">{temperature ? 'NHIỆT ĐỘ' : 'ĐỘ ẨM'}</span></div>
    <div className="metric-number">{value === undefined ? '—' : value.toFixed(1)}<span>{unit}</span></div>
    <div className="metric-bottom">
      <span><Clock3 size={14} /> {relativeTime(updatedAt)}</span>
      {trend !== undefined && trend !== 0 && <span className={`metric-trend ${trend > 0 ? 'up' : 'down'}`}>
        {trend > 0 ? <ArrowUpRight size={15} /> : <ArrowDownRight size={15} />}{Math.abs(trend).toFixed(1)}
      </span>}
    </div>
  </div>;
}

function ChartCard({ title, subtitle, data, color, dataKey, unit, icon: Icon }: {
  title: string; subtitle: string; data: SeriesPoint[]; color: string;
  dataKey: 'temperature' | 'humidity'; unit: string; icon: LucideIcon;
}) {
  return <section className="panel chart-panel">
    <div className="panel-heading"><div className="flex items-center gap-3"><div className="chart-icon" style={{ color, backgroundColor: `${color}16` }}><Icon size={18} /></div><div><h3>{title}</h3><p>{subtitle}</p></div></div><span className="chart-legend"><i style={{ background: color }} /> {unit}</span></div>
    {data.length ? <div className="chart-area"><ResponsiveContainer width="100%" height="100%">
      <LineChart data={data} margin={{ top: 14, right: 8, left: -22, bottom: 1 }}>
        <CartesianGrid vertical={false} stroke="#edf1f6" strokeDasharray="4 5" />
        <XAxis dataKey="timestamp" tickFormatter={timeOnly} stroke="#94a3b8" tickLine={false} axisLine={false} tick={{ fontSize: 11 }} minTickGap={26} dy={12} />
        <YAxis stroke="#94a3b8" tickLine={false} axisLine={false} tick={{ fontSize: 11 }} domain={['auto', 'auto']} tickFormatter={value => `${value}${dataKey === 'temperature' ? '°' : '%'}`} />
        <Tooltip contentStyle={{ borderRadius: 12, border: '1px solid #e8edf3', boxShadow: '0 12px 32px #15223818', fontSize: 12 }}
          labelFormatter={label => dateTime(String(label))} formatter={value => [`${Number(value).toFixed(1)} ${unit}`, title]} />
        <Line type="monotone" dataKey={dataKey} stroke={color} strokeWidth={2.6} dot={false} activeDot={{ r: 5, strokeWidth: 3, stroke: '#fff' }} isAnimationActive={false} />
      </LineChart>
    </ResponsiveContainer></div> : <EmptyState icon={Activity} title="Chưa có dữ liệu biểu đồ" text="Dữ liệu sẽ xuất hiện sau khi ESP32 hoặc trình mô phỏng gửi số đo." />}
  </section>;
}

type SessionUser = { username: string };

function LoginPage({ onLogin }: { onLogin: (username: string, password: string) => Promise<void> }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try { await onLogin(username, password); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Không thể đăng nhập.'); }
    finally { setBusy(false); }
  }

  return <main className="login-screen">
    <div className="login-decoration" aria-hidden="true" />
    <section className="login-card" aria-label="Đăng nhập hệ thống">
      <div className="login-logo"><ShieldCheck size={29} strokeWidth={2} /></div>
      <h1>Hệ thống giám sát 1 tầng</h1>
      <p className="login-description">Đăng nhập để xem dữ liệu nhiệt độ, độ ẩm và trạng thái thiết bị.</p>
      <form onSubmit={event => void submit(event)}>
        <label htmlFor="username">Tên đăng nhập</label>
        <div className="login-input-wrap"><input id="username" name="username" autoComplete="username" value={username} onChange={event => setUsername(event.target.value)} required minLength={3} placeholder="Tên đăng nhập" autoFocus /></div>
        <label htmlFor="password">Mật khẩu</label>
        <div className="login-input-wrap"><input id="password" name="password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required placeholder="Nhập mật khẩu" /><button type="button" className="toggle-password" onClick={() => setShowPassword(value => !value)} aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}>{showPassword ? <EyeOff size={19} /> : <Eye size={19} />}</button></div>
        {error && <div className="login-error" role="alert"><CircleAlert size={16} />{error}</div>}
        <button className="login-submit" type="submit" disabled={busy || !username || !password}><LockKeyhole size={18} />{busy ? 'Đang xác thực...' : 'Đăng nhập'}<ArrowRight size={18} /></button>
      </form>
    </section>
  </main>;
}

export default function App() {
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);
  const [loginError, setLoginError] = useState('');
  useEffect(() => {
    let active = true;
    void getJson<SessionUser>('/api/auth/me')
      .then(value => { if (active) setUser(value); })
      .catch(cause => { if (active) { setUser(null); setLoginError(cause instanceof ApiError && cause.status === 401 ? '' : 'Không thể kết nối máy chủ đăng nhập.'); } });
    return () => { active = false; };
  }, []);
  const onExpired = useCallback(() => setUser(null), []);
  const login = useCallback(async (username: string, password: string) => {
    const session = await postJson<SessionUser>('/api/auth/login', { username, password });
    setLoginError('');
    setUser(session);
  }, []);
  const logout = useCallback(async () => {
    await postJson('/api/auth/logout');
    setUser(null);
  }, []);
  if (user === undefined) return <div className="login-screen"><div className="login-loading"><RefreshCw className="spin" size={23} /> Đang kiểm tra phiên đăng nhập...</div></div>;
  if (user === null) return <><LoginPage onLogin={login} />{loginError && <div className="connection-banner">{loginError}</div>}</>;
  return <Dashboard username={user.username} onLogout={logout} onExpired={onExpired} />;
}

function Dashboard({ username, onLogout, onExpired }: { username: string; onLogout: () => Promise<void>; onExpired: () => void }) {
  const [view, setView] = useState<View>('dashboard');
  const [motionEnabled, setMotionEnabled] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [range, setRange] = useState<Range>('1h');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [page, setPage] = useState(1);
  const [latest, setLatest] = useState<Reading | null>(null);
  const [previous, setPrevious] = useState<Reading | null>(null);
  const [history, setHistory] = useState<HistoryResponse>({ data: [], pagination: { page: 1, limit: 15, total: 0, pages: 0 } });
  const [series, setSeries] = useState<SeriesPoint[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [connected, setConnected] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [thresholds, setThresholds] = useState<Thresholds>(loadThresholds);
  const [saved, setSaved] = useState(false);
  const refreshRef = useRef<() => void>(() => {});
  const requestId = useRef(0);

  const bounds = rangeDates(range, customFrom, customTo);
  const filterQuery = queryString({ deviceId: deviceId || undefined, from: bounds.from, to: bounds.to });

  const refresh = useCallback(async () => {
    const currentRequest = ++requestId.current;
    try {
      const currentBounds = rangeDates(range, customFrom, customTo);
      const currentFilterQuery = queryString({ deviceId: deviceId || undefined, from: currentBounds.from, to: currentBounds.to });
      const query = currentFilterQuery ? `?${currentFilterQuery}` : '';
      const [latestResponse, historyResponse, seriesResponse, devicesResponse] = await Promise.all([
        getJson<{ data: Reading | null; previous: Reading | null }>(`/api/telemetry/latest${deviceId ? `?${queryString({ deviceId })}` : ''}`),
        getJson<HistoryResponse>(`/api/telemetry/history?${queryString({ deviceId: deviceId || undefined, from: currentBounds.from, to: currentBounds.to, page, limit: 15 })}`),
        getJson<{ data: SeriesPoint[] }>(`/api/telemetry/series${query}`),
        getJson<{ data: Device[] }>('/api/devices'),
      ]);
      if (currentRequest !== requestId.current) return;
      setLatest(latestResponse.data);
      setPrevious(latestResponse.previous);
      setHistory(historyResponse);
      setSeries(seriesResponse.data);
      setDevices(devicesResponse.data);
      setError('');
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) { onExpired(); return; }
      if (currentRequest === requestId.current) setError(cause instanceof Error ? cause.message : 'Không thể tải dữ liệu từ máy chủ.');
    } finally { if (currentRequest === requestId.current) setLoading(false); }
  }, [range, customFrom, customTo, deviceId, page, onExpired]);
  refreshRef.current = () => { void refresh(); };

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    let active = true;
    void getJson<{ motionEnabled: boolean }>('/api/server/capabilities')
      .then(value => { if (active) setMotionEnabled(value.motionEnabled === true); })
      .catch(error => { if (active && error instanceof ApiError && error.status === 401) onExpired(); });
    return () => { active = false; };
  }, [onExpired]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    const socket = io(API_URL || window.location.origin, { transports: ['websocket', 'polling'], withCredentials: true });
    socket.on('connect', () => { setConnected(true); refreshRef.current(); });
    socket.on('disconnect', () => setConnected(false));
    socket.on('connect_error', error => { setConnected(false); if (error.message === 'UNAUTHORIZED') onExpired(); });
    socket.on('telemetry:new', (reading: Reading) => {
      if (!deviceId || reading.deviceId === deviceId) setLatest(reading);
      refreshRef.current();
    });
    return () => { socket.disconnect(); };
  }, [deviceId, onExpired]);
  useEffect(() => {
    const timer = window.setInterval(() => refreshRef.current(), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const selectedDevice = devices.find(device => device.deviceId === (deviceId || latest?.deviceId));
  const online = !!selectedDevice && now - new Date(selectedDevice.lastSeen).getTime() <= 30_000;
  const alerts = latest ? [
    ...(latest.temperature > thresholds.temperatureMax ? [`Nhiệt độ ${latest.temperature.toFixed(1)} °C vượt ngưỡng ${thresholds.temperatureMax} °C`] : []),
    ...(latest.humidity < thresholds.humidityMin ? [`Độ ẩm ${latest.humidity.toFixed(1)} %RH thấp hơn ngưỡng ${thresholds.humidityMin} %RH`] : []),
    ...(latest.humidity > thresholds.humidityMax ? [`Độ ẩm ${latest.humidity.toFixed(1)} %RH vượt ngưỡng ${thresholds.humidityMax} %RH`] : []),
  ] : [];
  const exportUrl = `${API_URL}/api/telemetry/export${filterQuery ? `?${filterQuery}` : ''}`;
  const settingsValid = Number.isFinite(thresholds.temperatureMax) && thresholds.temperatureMax >= -40 && thresholds.temperatureMax <= 125 &&
    Number.isFinite(thresholds.humidityMin) && thresholds.humidityMin >= 0 && thresholds.humidityMin <= 100 &&
    Number.isFinite(thresholds.humidityMax) && thresholds.humidityMax >= 0 && thresholds.humidityMax <= 100 &&
    thresholds.humidityMin < thresholds.humidityMax;

  function navigate(next: View) { setView(next); setMenuOpen(false); setPage(1); }
  function chooseRange(next: Range) {
    if (next === 'custom' && !customFrom && !customTo) {
      setCustomFrom(localDateTimeInput(new Date(Date.now() - 3600_000)));
      setCustomTo(localDateTimeInput(new Date()));
    }
    setRange(next); setPage(1);
  }
  function saveThresholds() {
    if (!settingsValid) return;
    localStorage.setItem('iot-thresholds', JSON.stringify(thresholds));
    setSaved(true); window.setTimeout(() => setSaved(false), 2400);
  }

  return <div className="app-shell">
    {menuOpen && <button className="mobile-scrim" aria-label="Đóng menu" onClick={() => setMenuOpen(false)} />}
    <aside className={`sidebar ${menuOpen ? 'open' : ''}`}>
      <div className="brand"><div className="brand-mark"><Waves size={23} strokeWidth={2.5} /></div><div className="brand-copy"><strong>Hệ thống giám sát 1 tầng</strong></div><button className="mobile-close" aria-label="Đóng menu" onClick={() => setMenuOpen(false)}><X size={20} /></button></div>
      <div className="sidebar-label">KHÔNG GIAN LÀM VIỆC</div>
      <nav className="nav-list" aria-label="Điều hướng chính">{navItems.map(item => <button key={item.id} className={`nav-item ${view === item.id ? 'active' : ''}`} onClick={() => navigate(item.id)}><item.icon size={19} strokeWidth={2} /><span>{item.label}</span>{view === item.id && <span className="nav-active-dot" />}</button>)}</nav>
      <div className="sidebar-footer"><div className="sidebar-help"><div className="help-icon"><Radio size={19} /></div><strong>ESP32 đang kết nối?</strong><p>Theo dõi dữ liệu môi trường của bạn theo thời gian thực.</p><button onClick={() => navigate('devices')}>Xem thiết bị <ArrowRight size={15} /></button></div><div className="sidebar-version"><span className="version-dot" /> HỆ THỐNG GIÁM SÁT <span>v1.0</span></div></div>
    </aside>

    <main className="main-area">
      <header className="topbar"><div className="topbar-left"><button className="menu-button" onClick={() => setMenuOpen(true)} aria-label="Mở menu"><Menu size={22} /></button><div className="breadcrumb">Không gian làm việc <ChevronRight size={14} /> <strong>{navItems.find(item => item.id === view)?.label}</strong></div></div><div className="topbar-right"><span className="topbar-date"><CalendarDays size={16} /> {new Intl.DateTimeFormat('vi-VN', { day: '2-digit', month: 'long', year: 'numeric' }).format(now)}</span><div className="topbar-separator" /><StatusPill online={connected} label={connected ? 'Server đã kết nối' : 'Mất kết nối Server'} /><span className="topbar-user">{username}</span><button type="button" className="logout-button" onClick={() => { void onLogout().catch(cause => setError(cause instanceof Error ? cause.message : 'Không thể đăng xuất.')); }} title="Đăng xuất"><LogOut size={16} /> Đăng xuất</button></div></header>
      <div className="content">
        <div className="page-heading"><div><div className="eyebrow"><span /> {view === 'trajectory' ? 'PURE PURSUIT · PATH TRACKING' : view === 'robot-live' ? 'ESP32 LIVE SENSOR DATA' : view === 'robot' ? 'RELATIVE ROBOT ODOMETRY' : 'LIVE ENVIRONMENT DATA'}</div><h1>{view === 'dashboard' ? 'Tổng quan môi trường' : navItems.find(item => item.id === view)?.label}</h1><p>{view === 'trajectory' ? 'Vẽ đường, làm mượt Savitzky–Golay, bám quỹ đạo và báo cáo sai số CTE.' : view === 'robot-live' ? 'DHT22, MQ-2, encoder và trạng thái hệ thống của robot thật.' : view === 'robot' ? 'Encoder hai bánh, vị trí tương đối và quỹ đạo được tính tại Backend.' : view === 'dashboard' ? 'Giám sát nhiệt độ và độ ẩm từ thiết bị ESP32 của bạn.' : view === 'history' ? 'Tra cứu và xuất dữ liệu cảm biến theo khoảng thời gian.' : view === 'devices' ? 'Theo dõi trạng thái các thiết bị đang gửi dữ liệu.' : 'Thiết lập ngưỡng cảnh báo môi trường theo nhu cầu của bạn.'}</p></div><button className="refresh-button" onClick={() => void refresh()}><RefreshCw size={16} /> Làm mới</button></div>

        {error && <div className="notice error" role="alert"><CircleAlert size={19} /><div><strong>Không thể đồng bộ dữ liệu</strong><p>{error}. Kiểm tra Backend rồi thử làm mới.</p></div><button onClick={() => void refresh()}>Thử lại</button></div>}
        {!connected && !loading && <div className="notice connection"><WifiOff size={18} /><div><strong>Kết nối thời gian thực bị gián đoạn</strong><p>Socket.IO sẽ tự kết nối lại. Dữ liệu vẫn có thể tải qua API nếu Server đang hoạt động.</p></div></div>}
        {alerts.length > 0 && view === 'dashboard' && <div className="notice alert" role="status"><Bell size={19} /><div><strong>Cảnh báo môi trường</strong><p>{alerts.join(' · ')}</p></div><button onClick={() => navigate('settings')}>Điều chỉnh <ArrowRight size={14} /></button></div>}

        {view === 'robot-live' && <RobotLive onExpired={onExpired} motionEnabled={motionEnabled} />}
        {view === 'trajectory' && <TrajectoryPlanner motionEnabled={motionEnabled} />}
        {view === 'robot' && <RobotMonitor onExpired={onExpired} onOpenControls={id => { localStorage.setItem('live-robot-device', id); setView('robot-live'); }} />}
        {view === 'dashboard' && <>
          <div className="section-header"><div><h2>Chỉ số hiện tại</h2><p>Dữ liệu mới nhất từ cảm biến của bạn</p></div><span className="live-indicator"><span /> CẬP NHẬT TRỰC TIẾP</span></div>
          <div className="metrics-grid"><MetricCard kind="temperature" value={latest?.temperature} unit="°C" updatedAt={latest?.timestamp} trend={latest && previous?.deviceId === latest.deviceId ? latest.temperature - previous.temperature : undefined} /><MetricCard kind="humidity" value={latest?.humidity} unit="%RH" updatedAt={latest?.timestamp} trend={latest && previous?.deviceId === latest.deviceId ? latest.humidity - previous.humidity : undefined} />
            <div className="metric-card device-metric"><div className="metric-card-top"><div className="metric-icon"><Router size={23} /></div><span className="metric-tag">THIẾT BỊ ESP32</span></div><div className="device-state"><span className={online ? 'pulse-dot' : 'pulse-dot muted'} />{online ? 'Đang hoạt động' : 'Ngoại tuyến'}</div><div className="device-detail"><span>{selectedDevice?.deviceId ?? 'Chưa có thiết bị'}</span>{selectedDevice?.source === 'simulator' && <span className="sim-badge">MÔ PHỎNG</span>}</div><div className="metric-bottom"><span><Clock3 size={14} /> {relativeTime(selectedDevice?.lastSeen, now)}</span><button className="device-more" onClick={() => navigate('devices')}>Chi tiết <ArrowRight size={13} /></button></div></div>
          </div>
          <div className="section-header chart-section-heading"><div><h2>Xu hướng theo thời gian</h2><p>Quan sát sự thay đổi của môi trường</p></div><span className="summary-count">{series.length} điểm dữ liệu</span></div>
          <div className="charts-grid"><ChartCard title="Nhiệt độ" subtitle="Biến thiên nhiệt độ trong khoảng đã chọn" data={series} color="#f0783d" dataKey="temperature" unit="°C" icon={Thermometer} /><ChartCard title="Độ ẩm" subtitle="Biến thiên độ ẩm trong khoảng đã chọn" data={series} color="#13a9c7" dataKey="humidity" unit="%RH" icon={Droplets} /></div>
          <HistoryPanel heading="Lịch sử đo gần đây" compact history={history} loading={loading} range={range} chooseRange={chooseRange} customFrom={customFrom} customTo={customTo} setCustomFrom={setCustomFrom} setCustomTo={setCustomTo} devices={devices} deviceId={deviceId} setDeviceId={value => { setDeviceId(value); setPage(1); }} page={page} setPage={setPage} exportUrl={exportUrl} onViewAll={() => navigate('history')} />
        </>}

        {view === 'history' && <HistoryPanel heading="Toàn bộ lịch sử" history={history} loading={loading} range={range} chooseRange={chooseRange} customFrom={customFrom} customTo={customTo} setCustomFrom={setCustomFrom} setCustomTo={setCustomTo} devices={devices} deviceId={deviceId} setDeviceId={value => { setDeviceId(value); setPage(1); }} page={page} setPage={setPage} exportUrl={exportUrl} />}

        {view === 'devices' && <section className="panel devices-panel"><div className="panel-heading"><div><h3>Danh sách thiết bị</h3><p>{devices.length} thiết bị đã từng kết nối</p></div><span className="summary-count">Ngừng gửi quá 30 giây: ngoại tuyến</span></div>{devices.length ? <div className="device-list">{devices.map(device => { const isOnline = now - new Date(device.lastSeen).getTime() <= 30_000; return <div className="device-row" key={device.deviceId}><div className="device-row-icon"><Router size={21} /></div><div className="device-row-name"><strong>{device.deviceId}</strong><span>Lần cuối: {dateTime(device.lastSeen)}</span></div>{device.source === 'simulator' && <span className="sim-badge">MÔ PHỎNG</span>}<div className="device-row-reading"><Thermometer size={15} /> {device.temperature.toFixed(1)} °C</div><div className="device-row-reading"><Droplets size={15} /> {device.humidity.toFixed(1)} %RH</div><StatusPill online={isOnline} label={isOnline ? 'Online' : 'Offline'} /><button className="icon-button" title="Xem dữ liệu" onClick={() => { setDeviceId(device.deviceId); navigate('dashboard'); }}><ArrowRight size={18} /></button></div>; })}</div> : <EmptyState icon={Router} title="Chưa có thiết bị" text="Gửi bản tin đầu tiên từ ESP32 hoặc chạy trình mô phỏng để bắt đầu." />}</section>}

        {view === 'settings' && <div className="settings-grid"><section className="panel settings-panel"><div className="panel-heading"><div className="flex items-center gap-3"><div className="setting-icon"><Bell size={19} /></div><div><h3>Ngưỡng cảnh báo</h3><p>Hiển thị cảnh báo trực tiếp trên dashboard</p></div></div></div><div className="setting-fields"><label>Nhiệt độ tối đa <span>°C</span><input type="number" min="-40" max="125" step="0.5" value={thresholds.temperatureMax} onChange={event => setThresholds({ ...thresholds, temperatureMax: Number(event.target.value) })} /></label><label>Độ ẩm tối thiểu <span>%RH</span><input type="number" min="0" max="100" step="1" value={thresholds.humidityMin} onChange={event => setThresholds({ ...thresholds, humidityMin: Number(event.target.value) })} /></label><label>Độ ẩm tối đa <span>%RH</span><input type="number" min="0" max="100" step="1" value={thresholds.humidityMax} onChange={event => setThresholds({ ...thresholds, humidityMax: Number(event.target.value) })} /></label></div>{!settingsValid && <p className="form-error">Vui lòng nhập ngưỡng hợp lệ; độ ẩm tối thiểu phải nhỏ hơn tối đa.</p>}<button className="primary-button" disabled={!settingsValid} onClick={saveThresholds}>{saved ? <Check size={17} /> : <ShieldCheck size={17} />}{saved ? 'Đã lưu' : 'Lưu cài đặt'}</button><p className="settings-note">Cài đặt được lưu trong trình duyệt này và áp dụng ngay cho số đo mới nhất.</p></section><section className="panel info-panel"><div className="info-illustration"><Waves size={42} /></div><h3>Vận hành hệ thống</h3><p>ESP32 gửi dữ liệu qua API được bảo vệ bằng API Key. Dashboard tự nhận số đo mới qua Socket.IO và lưu lịch sử trên SQLite.</p><div className="info-divider" /><div className="info-row"><span>API</span><strong>POST /api/telemetry</strong></div><div className="info-row"><span>Trạng thái Server</span><StatusPill online={connected} label={connected ? 'Kết nối' : 'Ngắt kết nối'} /></div><div className="info-row"><span>Khoảng offline</span><strong>30 giây</strong></div></section></div>}

        <footer className="footer"><span>© 2026 Hệ thống giám sát 1 tầng</span><span><span className="footer-dot" /> Dữ liệu thời gian thực từ ESP32</span></footer>
      </div>
    </main>
  </div>;
}

function HistoryPanel({ heading, compact = false, history, loading, range, chooseRange, customFrom, customTo, setCustomFrom, setCustomTo, devices, deviceId, setDeviceId, page, setPage, exportUrl, onViewAll }: {
  heading: string; compact?: boolean; history: HistoryResponse; loading: boolean; range: Range;
  chooseRange: (range: Range) => void; customFrom: string; customTo: string;
  setCustomFrom: (value: string) => void; setCustomTo: (value: string) => void;
  devices: Device[]; deviceId: string; setDeviceId: (value: string) => void;
  page: number; setPage: (page: number) => void; exportUrl: string; onViewAll?: () => void;
}) {
  return <section className="panel history-panel"><div className="history-heading"><div><h2>{heading}</h2><p>{history.pagination.total} bản ghi trong khoảng đã chọn</p></div><div className="history-actions">{onViewAll && <button className="text-button" onClick={onViewAll}>Xem tất cả <ArrowRight size={15} /></button>}<a className="export-button" href={exportUrl} download><CloudDownload size={16} /> Xuất CSV</a></div></div><div className="filter-bar"><div className="range-tabs">{rangeItems.map(item => <button key={item.id} className={range === item.id ? 'selected' : ''} onClick={() => chooseRange(item.id)}>{item.label}</button>)}</div><div className="device-select"><Search size={16} /><select aria-label="Lọc theo thiết bị" value={deviceId} onChange={event => setDeviceId(event.target.value)}><option value="">Tất cả thiết bị</option>{devices.map(device => <option key={device.deviceId} value={device.deviceId}>{device.deviceId}</option>)}</select></div></div>{range === 'custom' && <div className="custom-range"><label>Từ <input type="datetime-local" value={customFrom} onChange={event => setCustomFrom(event.target.value)} /></label><label>Đến <input type="datetime-local" value={customTo} onChange={event => setCustomTo(event.target.value)} /></label></div>}
    {loading ? <div className="table-loading"><RefreshCw className="spin" size={22} /> Đang tải dữ liệu...</div> : history.data.length ? <><div className="table-scroll"><table><thead><tr><th>STT</th><th>THỜI GIAN</th><th>THIẾT BỊ</th><th>NHIỆT ĐỘ</th><th>ĐỘ ẨM</th><th>NGUỒN</th></tr></thead><tbody>{history.data.slice(0, compact ? 8 : undefined).map((reading, index) => <tr key={reading.id}><td className="row-index">{(page - 1) * history.pagination.limit + index + 1}</td><td className="time-cell">{dateTime(reading.timestamp)}</td><td><span className="table-device"><span className="table-device-dot" />{reading.deviceId}</span></td><td><span className="table-value temperature"><Thermometer size={14} />{reading.temperature.toFixed(1)} °C</span></td><td><span className="table-value humidity"><Droplets size={14} />{reading.humidity.toFixed(1)} %RH</span></td><td>{reading.source === 'simulator' ? <span className="sim-badge">MÔ PHỎNG</span> : <span className="real-badge">ESP32</span>}</td></tr>)}</tbody></table></div><div className="table-footer"><span>Trang {page} / {Math.max(1, history.pagination.pages)} · {history.pagination.total} bản ghi</span><div className="pagination"><button aria-label="Trang trước" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft size={18} /></button><button aria-label="Trang sau" disabled={page >= history.pagination.pages} onClick={() => setPage(page + 1)}><ChevronRight size={18} /></button></div></div></> : <EmptyState icon={CalendarDays} title="Chưa có bản ghi" text="Thử chọn khoảng thời gian khác hoặc bắt đầu gửi dữ liệu từ thiết bị." />}</section>;
}
