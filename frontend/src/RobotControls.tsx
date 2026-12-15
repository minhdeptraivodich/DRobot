import { useCallback, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { API_URL, getJson, queryString } from './api';
import type { RobotSensorSnapshot } from './robot-live-api';

type Direction = 'F' | 'B' | 'L' | 'R';
type Status = { configured: boolean; firmwareReady: boolean; canArm: boolean; canReset: boolean; reason: string; hasOwner: boolean; state: string };
type Ack = { ok: boolean; error?: string; data?: { leaseId?: string; encoderEpoch?: number } };
const initial: Status = { configured: false, firmwareReady: false, canArm: false, canReset: false, reason: 'Đang kiểm tra điều kiện điều khiển…', hasOwner: false, state: 'idle' };
class CommandRejectedError extends Error {}

export function RobotControls({ deviceId, latest = null, fresh = false }: { deviceId: string; latest?: RobotSensorSnapshot | null; fresh?: boolean }) {
  const [status, setStatus] = useState<Status>(initial);
  const [connected, setConnected] = useState(false);
  const [armed, setArmed] = useState(false);
  const [moving, setMoving] = useState<Direction | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [acquiring, setAcquiring] = useState(false);
  const [pwm, setPwm] = useState(80);
  const [message, setMessage] = useState('Nhấn giữ một hướng để điều khiển trực tiếp. Mở trang không tự chạy xe.');
  const [controlError, setControlError] = useState('');
  const socket = useRef<Socket | null>(null);
  const lease = useRef<string | null>(null);
  const motion = useRef<Direction | null>(null);
  const speed = useRef(pwm); speed.current = pwm;
  const generation = useRef(0), gesture = useRef(0), sequence = useRef(0);
  const heartbeat = useRef<ReturnType<typeof setInterval>>();
  const activeKey = useRef<string | null>(null);
  const armPending = useRef(false);
  const pendingArm = useRef<object | null>(null);
  const lifecycle = useRef(0), stopsInFlight = useRef(0);
  const currentDevice = useRef(deviceId); currentDevice.current = deviceId;
  const canDrive = useRef(false);
  canDrive.current = status.canArm && connected && !busy && !stopping && pwm > 0 &&
    (!status.hasOwner || !!lease.current || armPending.current);

  const clearMotion = useCallback(() => {
    generation.current++; clearInterval(heartbeat.current); heartbeat.current = undefined;
    motion.current = null; activeKey.current = null; setMoving(null);
  }, []);
  const command = useCallback((event: string, body: object, timeout = 1200): Promise<Ack> => new Promise((resolve, reject) => {
    const s = socket.current;
    if (!s?.connected) { reject(new Error('Mất Socket.IO; chưa xác nhận robot dừng.')); return; }
    s.timeout(timeout).emit(event, body, (error: Error | null, ack: Ack) => {
      if (error) reject(new Error('Không nhận xác nhận từ Backend. Chờ watchdog hoặc ngắt nguồn motor nếu cần.'));
      else if (!ack?.ok) reject(new CommandRejectedError(ack?.error || 'Robot từ chối yêu cầu.'));
      else resolve(ack);
    });
  }), []);
  const refresh = useCallback(async () => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)) return;
    const view = lifecycle.current;
    try {
      const result = await getJson<{ data: Status }>(`/api/robot-control/status?${queryString({ deviceId })}`);
      if (view === lifecycle.current && currentDevice.current === deviceId) setStatus(result.data);
    } catch (error) {
      if (view === lifecycle.current && currentDevice.current === deviceId) setStatus({ ...initial, reason: error instanceof Error ? error.message : 'Không lấy được trạng thái điều khiển.' });
    }
  }, [deviceId]);

  const stop = useCallback(async (disarm = false) => {
    if (currentDevice.current !== deviceId) return;
    const view = lifecycle.current;
    // A release during lease acquisition must cancel it, not leave an idle owner
    // whose delayed acknowledgement could start a gesture that has already ended.
    disarm ||= armPending.current;
    if (armPending.current) { pendingArm.current = null; armPending.current = false; setAcquiring(false); }
    stopsInFlight.current++;
    clearMotion(); setStopping(true);
    if (disarm) { lease.current = null; setArmed(false); }
    try {
      await command('robot:control:stop', { deviceId, disarm });
      if (view !== lifecycle.current || currentDevice.current !== deviceId) return;
      setMessage('Robot đã xác nhận lệnh dừng. Nhấn giữ hướng mới khi muốn tiếp tục.');
    } catch (error) {
      if (view !== lifecycle.current || currentDevice.current !== deviceId) return;
      lease.current = null; setArmed(false); setMessage(error instanceof Error ? error.message : 'Chưa xác nhận dừng.');
    } finally { if (view === lifecycle.current) { stopsInFlight.current--; setStopping(stopsInFlight.current > 0); } }
  }, [clearMotion, command, deviceId]);
  const stopRef = useRef(stop); stopRef.current = stop;

  useEffect(() => {
    lifecycle.current++; armPending.current = false; pendingArm.current = null; stopsInFlight.current = 0;
    setStatus(initial); setControlError(''); setAcquiring(false); setArmed(false); setBusy(false); setStopping(false); lease.current = null; clearMotion();
    // Same-origin polling GET may omit Origin. Start with WebSocket so the
    // authenticated control handshake carries the browser's Origin, including
    // through Vite's proxy. Do not weaken the backend's Origin/session guard.
    const s = io(API_URL || window.location.origin, { withCredentials: true, transports: ['websocket'] }); socket.current = s;
    s.on('connect', () => { setConnected(true); void refresh(); });
    s.on('disconnect', () => { armPending.current = false; pendingArm.current = null; setAcquiring(false); setConnected(false); lease.current = null; setArmed(false); clearMotion(); setMessage('Mất kết nối: Backend/watchdog sẽ yêu cầu dừng; cần nhấn hướng mới sau khi nối lại.'); });
    s.on('connect_error', (error: Error) => {
      setConnected(false);
      setControlError(error.message === 'UNAUTHORIZED' ? 'Phiên Socket.IO không hợp lệ hoặc hết hạn. Hãy đăng xuất rồi đăng nhập lại.' : `Không kết nối được Socket.IO: ${error.message}. Kiểm tra Backend và địa chỉ trang web.`);
    });
    s.on('robot:control:revoked', (event: { deviceId: string; reason: string }) => {
      if (event.deviceId !== deviceId) return;
      pendingArm.current = null; armPending.current = false; setAcquiring(false);
      lease.current = null; setArmed(false); clearMotion(); setMessage(event.reason); void refresh();
    });
    s.on('robot:control:status', (event: { deviceId: string; error?: string }) => { if (event.deviceId === deviceId) { if (event.error) setMessage(event.error); void refresh(); } });
    const timer = setInterval(() => void refresh(), 1000); void refresh();
    return () => {
      lifecycle.current++; clearInterval(timer); clearMotion();
      // Merely viewing/leaving the telemetry page must not stop somebody else's robot.
      if (lease.current || armPending.current) s.emit('robot:control:stop', { deviceId, disarm: true });
      s.disconnect(); if (socket.current === s) socket.current = null;
    };
  }, [deviceId, clearMotion, refresh]);

  function begin(direction: Direction) {
    if (!canDrive.current || motion.current || armPending.current || stopsInFlight.current || document.hidden || speed.current <= 0) return;
    motion.current = direction; const g = ++generation.current, view = lifecycle.current;
    setMoving(direction); setControlError('');
    const held = () => view === lifecycle.current && currentDevice.current === deviceId && g === generation.current && motion.current === direction;
    const startHeartbeat = () => {
      if (!held() || !lease.current || !canDrive.current || document.hidden || speed.current <= 0) return;
      gesture.current++;
      const send = () => {
        if (!held() || !lease.current) return;
        if (document.hidden) { void stopRef.current(true); return; }
        if (speed.current <= 0) { void stopRef.current(false); return; }
        void command('robot:control:drive', { deviceId, leaseId: lease.current, gesture: gesture.current,
          sequence: ++sequence.current, direction, pwm: speed.current }, 900).catch(error => {
          if (!held()) return;
          const text = error instanceof Error ? error.message : 'Lỗi điều khiển.';
          setControlError(text);
          void stopRef.current(true).finally(() => { if (view === lifecycle.current) setMessage(text); });
        });
      };
      send(); heartbeat.current = setInterval(send, 200);
    };
    if (lease.current) { startHeartbeat(); return; }
    // Acquire ownership only on a fresh press, never on page load/reconnect.
    // The backend still acknowledges a Stop before granting the lease.
    const request = {}; pendingArm.current = request; armPending.current = true; setAcquiring(true);
    void (async () => {
      try {
        const result = await command('robot:control:arm', { deviceId });
        if (pendingArm.current !== request || view !== lifecycle.current) return;
        if (!held() || document.hidden || !canDrive.current || speed.current <= 0) { void stopRef.current(true); return; }
        if (!result.data?.leaseId) throw new Error('Backend không cấp phiên điều khiển.');
        lease.current = result.data.leaseId; gesture.current = 0; sequence.current = 0; setArmed(true);
        startHeartbeat();
      } catch (error) {
        if (!held() || pendingArm.current !== request) return;
        setControlError(error instanceof Error ? error.message : 'Không lấy được quyền điều khiển.');
        clearMotion();
        // A confirmed rejection never granted us ownership: do not Stop another
        // controller. A timeout is uncertain, so cancel the outstanding request.
        if (!(error instanceof CommandRejectedError)) void stopRef.current(true);
        void refresh();
      } finally {
        if (pendingArm.current === request && view === lifecycle.current) {
          pendingArm.current = null; armPending.current = false; setAcquiring(false);
        }
      }
    })();
  }
  const beginRef = useRef(begin); beginRef.current = begin;
  useEffect(() => {
    const keyDirections: Record<string, Direction> = { w: 'F', ArrowUp: 'F', s: 'B', ArrowDown: 'B', a: 'L', ArrowLeft: 'L', d: 'R', ArrowRight: 'R' };
    const down = (event: KeyboardEvent) => {
      if (event.code === 'Space' && (lease.current || armPending.current)) { event.preventDefault(); void stopRef.current(true); return; }
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (document.hidden || event.repeat || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || target?.isContentEditable || target?.closest('input,textarea,select') || !canDrive.current) return;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (keyDirections[key] && !motion.current) { event.preventDefault(); activeKey.current = key; beginRef.current(keyDirections[key]); }
    };
    const up = (event: KeyboardEvent) => {
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (activeKey.current === key) { event.preventDefault(); void stopRef.current(false); }
    };
    const lost = () => { if (armPending.current || lease.current || motion.current) void stopRef.current(true); };
    const visibility = () => { if (document.hidden) lost(); };
    window.addEventListener('keydown', down); window.addEventListener('keyup', up);
    window.addEventListener('blur', lost); window.addEventListener('pagehide', lost); document.addEventListener('visibilitychange', visibility);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', lost); window.removeEventListener('pagehide', lost); document.removeEventListener('visibilitychange', visibility); };
  }, []);
  useEffect(() => { if ((armed || armPending.current) && (!connected || !status.canArm)) void stopRef.current(true); }, [armed, acquiring, connected, status.canArm]);
  useEffect(() => { if (pwm === 0 && motion.current) void stopRef.current(false); }, [pwm]);

  async function reset() {
    if (!status.canReset || busy || !connected || armPending.current || motion.current) return;
    if (!window.confirm('Reset THẬT cả hai bộ đếm encoder ESP32 về 0? Xe phải dừng và bánh đứng yên. Không xóa lịch sử Database, không đặt lại X/Y.')) return;
    const view = lifecycle.current;
    setControlError(''); clearMotion(); lease.current = null; setArmed(false); setBusy(true);
    try {
      const result = await command('robot:encoder:reset', { deviceId, confirm: true }, 2500);
      if (view !== lifecycle.current || currentDevice.current !== deviceId) return;
      setMessage(`ESP32 đã xác nhận reset encoder (epoch ${result.data?.encoderEpoch ?? 'mới'}). Chờ mẫu /sensors mới; không giả lập số 0 trên web.`);
    } catch (error) { if (view === lifecycle.current) setControlError(error instanceof Error ? error.message : 'Chưa xác nhận reset.'); }
    finally { if (view === lifecycle.current) { setBusy(false); void refresh(); } }
  }
  const disabled = !connected || !status.canArm || busy || stopping || pwm === 0 || (status.hasOwner && !lease.current && !acquiring);
  const lockReason = !connected ? 'Chưa có Socket.IO được xác thực. Đăng nhập/kết nối lại trước khi điều khiển.'
    : busy ? 'Đang chờ xác nhận từ robot…' : stopping ? 'Đang chờ xác nhận dừng; chưa nhận hướng mới.'
    : !status.canArm ? status.reason || 'Dữ liệu robot chưa đủ điều kiện chạy.'
    : status.hasOwner && !lease.current && !acquiring ? 'Robot có phiên điều khiển khác. Kiểm tra tab/cửa sổ đang mở.'
    : pwm === 0 ? 'PWM đang bằng 0. Tăng PWM rồi nhấn giữ hướng lại; xe không tự tiếp tục.' : '';
  const directionLabels = { F: 'TIẾN', B: 'LÙI', L: 'TRÁI', R: 'PHẢI', S: 'DỪNG' };
  function directionButton(direction: Direction, label: string, gridArea: string) {
    return <button type="button" className={`drive-button ${moving === direction ? 'pressed' : ''}`} style={{ gridArea }} disabled={disabled}
      onPointerDown={event => { event.preventDefault(); if (event.button !== 0 || motion.current) return; event.currentTarget.setPointerCapture(event.pointerId); begin(direction); }}
      onPointerUp={event => { event.preventDefault(); if (motion.current) void stop(false); }}
      onPointerCancel={() => { if (motion.current) void stop(true); }}
      onLostPointerCapture={() => { if (motion.current) void stop(false); }}
      onContextMenu={event => event.preventDefault()} aria-label={label}><span className="drive-arrow">{{ F: '▲', B: '▼', L: '◀', R: '▶' }[direction]}</span><span>{label}</span></button>;
  }
  return <section className="panel robot-panel robot-controls">
    <h3>3. Điều khiển chuyển động robot</h3>
    <p className="robot-note" role="status">Robot: <strong>{deviceId}</strong> · Socket.IO: <strong>{connected ? 'đã kết nối' : 'chưa kết nối'}</strong> · Firmware: <strong>{status.firmwareReady ? 'hỗ trợ điều khiển web' : 'chưa xác nhận'}</strong></p>
    <div className="robot-toolbar">
      <button type="button" className="drive-stop" disabled={!connected || !status.configured || !status.firmwareReady} onClick={() => void stop(true)}>■ DỪNG / HỦY (Space)</button>
    </div>
    <label className="drive-pwm">Tốc độ động cơ (PWM)<strong>{pwm} / 255</strong><input aria-label="PWM điều khiển robot" type="range" min="0" max="255" value={pwm} onChange={event => setPwm(Number(event.target.value))} /></label>
    {lockReason && <p className="drive-lock-reason" role="status"><strong>Nút hướng đang khóa:</strong> {lockReason}</p>}
    <div className="drive-pad">{directionButton('F', 'TIẾN (W / ↑)', 'forward')}{directionButton('L', 'TRÁI (A / ←)', 'left')}
      <button type="button" className="drive-stop" style={{ gridArea: 'stop' }} disabled={!connected || !status.configured || !status.firmwareReady} onClick={() => void stop(true)}>■ DỪNG</button>
      {directionButton('R', 'PHẢI (D / →)', 'right')}{directionButton('B', 'LÙI (S / ↓)', 'back')}</div>
    <div className={`drive-state-banner ${moving ? 'holding' : ''}`} role="status"><strong>{acquiring && moving ? 'Đang lấy quyền điều khiển — tiếp tục giữ hướng; nhả để hủy' : moving ? `Đang giữ hướng ${directionLabels[moving]} · gửi PWM ${pwm}` : disabled ? 'CHƯA ĐỦ ĐIỀU KIỆN ĐIỀU KHIỂN' : 'SẴN SÀNG — NHẤN GIỮ HƯỚNG ĐỂ CHẠY'}</strong><span>ESP32 báo: {latest?.direction ? directionLabels[latest.direction] : 'chưa có hướng'} · PWM {latest?.pwm ?? '—'} · {fresh ? 'mẫu mới' : 'dữ liệu cũ/chưa kết nối'}</span></div>
    <div className="robot-toolbar drive-reset"><button type="button" disabled={!status.canReset || !connected || busy || moving !== null || acquiring} onClick={() => void reset()}>Reset 2 encoder ESP32 về 0</button><span>Reset bộ đếm thật, giữ lịch sử và tọa độ đã lưu.</span></div>
    {status.reason && <p className="form-error" role="status">{status.reason}</p>}
    {!connected && <p className="form-error" role="status">Các nút đang khóa vì trình duyệt chưa có kết nối Socket.IO được xác thực với Backend.</p>}
    {status.hasOwner && !armed && !acquiring && !busy && <p className="form-error" role="status">Robot đang có phiên điều khiển khác. Hãy kiểm tra các tab/cửa sổ đang mở.</p>}
    {controlError && <p className="form-error" role="alert">{controlError}</p>}
    <p className="robot-note" role="status">{message}</p>
  </section>;
}
