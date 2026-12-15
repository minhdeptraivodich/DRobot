import { useCallback, useEffect, useState } from 'react';
import { Database, Radio, RefreshCw, Server } from 'lucide-react';
import { ApiError, getJson } from './api';

type Overview = {
  mode: 'data-server' | 'dashboard'; motionEnabled: boolean; storage: string; checkedAt: string; uptimeSeconds: number;
  transport: 'http' | 'mqtt'; mqttReady: boolean | null;
  totals: { environment: number; snapshots: number; runs: number; samples: number };
  sources: { deviceId: string; lastReadingAt: string | null; status: 'receiving' | 'waiting' | 'disabled' | 'error' }[];
};
const statusText = { receiving: 'Đang nhận mẫu', waiting: 'Chưa có mẫu mới', disabled: 'Đã ngừng thu', error: 'Lỗi tiếp nhận' };
const fmt = new Intl.NumberFormat('vi-VN');
const date = (value: string) => new Date(value).toLocaleString('vi-VN');

export function DataServerPanel({ onExpired }: { onExpired: () => void }) {
  const [data, setData] = useState<Overview>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(r => r + 1), []);
  useEffect(() => {
    let active = true, pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const value = await getJson<Overview>('/api/server/status');
        if (active) { setData(value); setError(''); }
      } catch (e) {
        if (active && e instanceof ApiError && e.status === 401) onExpired();
        else if (active) setError(e instanceof Error ? e.message : 'Không đọc được trạng thái máy chủ.');
      } finally { pending = false; }
    };
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => { active = false; clearInterval(timer); };
  }, [revision, onExpired]);
  return <div className="robot-monitor">
    <section className="panel robot-panel">
      <div className="panel-heading"><div><h3><Server size={18} /> Tiếp nhận và lưu trữ dữ liệu</h3>
        <p>ESP32 → {data?.transport === 'http' ? 'HTTP' : 'EMQX MQTT/TLS'} → Backend → SQLite → Dashboard</p></div>
        <button type="button" className="refresh-button" onClick={refresh}><RefreshCw size={16} /> Kiểm tra lại</button>
      </div>
      {error && <p className="form-error" role="alert">{error} {data && 'Các số bên dưới là kết quả kiểm tra trước đó.'}</p>}
      {!data && !error && <p>Đang kiểm tra máy chủ…</p>}
      {data && <>
        <div className="robot-toolbar">
          <span><Database size={16} /> {data.storage} · Đọc được cơ sở dữ liệu</span>
          <span><Radio size={16} /> {data.transport === 'http' ? 'HTTP nội bộ' : data.mqttReady ? 'Backend đã kết nối EMQX' : 'Backend chưa kết nối EMQX'}</span>
          <span>{data.motionEnabled ? 'Chế độ Dashboard thường' : 'Chế độ máy chủ dữ liệu · khóa lệnh motor'}</span>
        </div>
        <p className="robot-note">Cập nhật {date(data.checkedAt)} · uptime {fmt.format(Math.floor(data.uptimeSeconds / 60))} phút.</p>
        <div className="robot-metrics">
          {([
            ['Mẫu môi trường', data.totals.environment], ['Mẫu trạng thái robot', data.totals.snapshots],
            ['Lượt chạy', data.totals.runs], ['Mẫu quỹ đạo', data.totals.samples],
          ] as const).map(([name, count]) => <div className="panel robot-metric" key={name}><span>{name}</span><strong>{fmt.format(count)}</strong></div>)}
        </div>
      </>}
    </section>
    {data && <section className="panel robot-panel"><h3>Nguồn robot đã cấu hình</h3>
      {data.sources.length ? <div className="table-scroll"><table><thead><tr><th>Mã robot</th><th>Trạng thái tiếp nhận</th><th>Mẫu cuối đã lưu</th></tr></thead>
        <tbody>{data.sources.map(row => <tr key={row.deviceId}><td>{row.deviceId}</td><td>{statusText[row.status]}</td>
          <td>{row.lastReadingAt ? date(row.lastReadingAt) : '—'}</td></tr>)}</tbody></table></div> :
        <p>Chưa có nguồn. Vào Robot thật — dữ liệu và lưu mã robot MQTT.</p>}
    </section>}
  </div>;
}
