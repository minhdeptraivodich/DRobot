import { useEffect, useState } from 'react';
import { mq2RelativePercent } from './robot-live-api';
import type { RobotHttpSource, RobotSensorSnapshot } from './robot-live-api';

const value = (n: number | null | undefined, digits = 0) => n == null ? '—' : n.toFixed(digits);

const thresholdPercent = (raw: number) => (raw / 4095 * 100).toFixed(2);
const thresholdLabel = (raw: number) => thresholdPercent(raw).replace('.', ',');

function GasThreshold({ saved, active, onSave }: { saved: number; active: boolean; onSave?: (threshold: number) => Promise<number> }) {
  const [text, setText] = useState(() => thresholdLabel(saved));
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  useEffect(() => setText(thresholdLabel(saved)), [saved]);
  const input = text.trim();
  const percent = /^\d{1,3}(?:[.,]\d{1,2})?$/.test(input) ? Number(input.replace(',', '.')) : NaN;
  const valid = percent >= 4.88 && percent <= 97.68;
  return <>
    {onSave && <>
      <form className="sensor-threshold" onSubmit={async event => {
        event.preventDefault();
        if (!valid || busy || active) return;
        setBusy(true); setFeedback('');
        try {
          const stored = await onSave(Math.round(percent * 4095 / 100));
          setText(thresholdLabel(stored)); setFeedback(`Đã lưu ngưỡng ${thresholdLabel(stored)}%.`);
        } catch (error) { setFeedback(error instanceof Error ? error.message : 'Không lưu được ngưỡng.'); }
        finally { setBusy(false); }
      }}>
        <label>Chỉnh ngưỡng cảnh báo (%)<input inputMode="decimal" maxLength={6} value={text} disabled={busy || active}
          onChange={event => { setText(event.target.value); setFeedback(''); }} /></label>
        <button type="submit" disabled={!valid || busy || active}>{busy ? 'Đang lưu…' : 'Lưu ngưỡng'}</button>
      </form>
      {feedback && <p className="robot-note" role="status">{feedback}</p>}
    </>}
  </>;
}

export function RobotSensorPanel({ latest, source, fresh, onSaveGasThreshold }:
  { latest: RobotSensorSnapshot | null; source?: RobotHttpSource; fresh: boolean;
    onSaveGasThreshold?: (threshold: number) => Promise<number> }) {
  const gas = source?.gasActive ?? latest?.gasActive ?? false;
  const unknown = !fresh || !latest?.mq2Sampled;
  const reading = fresh ? (latest?.mq2Gas ? latest.mq2Ppm : mq2RelativePercent(latest)) : null;
  const gasLabel = gas ? 'CẢNH BÁO — MQ-2 vượt ngưỡng máy chủ hoặc ESP32 đang giữ cảnh báo khí gas/khói' : unknown ? 'Chưa có mẫu MQ-2 mới — chưa xác định' : latest?.gasHighSamples ? 'Đang xác nhận vượt ngưỡng…' : 'MQ-2 chưa vượt ngưỡng đã đặt';
  return <section className={`panel robot-panel sensor-stack ${fresh ? '' : 'sensor-stale'}`}>
    <h3>2. Cảm biến & phản hồi thời gian thực</h3>
    {!fresh && <p className="sensor-warning" role="status">DỮ LIỆU CŨ / CHƯA KẾT NỐI — không dùng số cũ để xác nhận trạng thái xe.</p>}
    <article className="sensor-card">
      <h4>🌡 Nhiệt độ & độ ẩm — DHT22 · GPIO 4</h4>
      <div className="sensor-pair"><div><span>Nhiệt độ môi trường</span><strong className="sensor-temperature">{value(latest?.temperature, 1)} <small>°C</small></strong></div>
        <div><span>Độ ẩm không khí</span><strong className="sensor-humidity">{value(latest?.humidity, 1)} <small>%RH</small></strong></div></div>
      {latest && !latest.dhtOk && <p className="sensor-warning">DHT22 báo lỗi — kiểm tra dây GPIO 4.</p>}
    </article>
    <article className="sensor-card">
      <h4>🔥 Khí gas & khói — MQ-2 · GPIO 34</h4>
      <div className="sensor-pair"><div><span>{latest?.mq2Gas ? `${latest.mq2Gas} · ppm ước tính` : 'Mức tương đối (%)'}</span>
        <strong>{reading == null ? 'Chưa có giá trị' : `${value(reading, 2)} ${latest?.mq2Gas ? 'ppm' : '%'}`}</strong></div></div>
      <p className={`sensor-gas-alert ${gas ? 'alarm' : unknown ? 'unknown' : 'normal'}`} role="status">{gasLabel}</p>
      {gas && unknown && <p className="sensor-warning">Cảnh báo trước vẫn được giữ; mất mẫu không có nghĩa đã hết khí.</p>}
      {source && <GasThreshold saved={source.gasThreshold} active={gas} onSave={onSaveGasThreshold} />}
    </article>
    <article className="sensor-card">
      <h4>⚙ Encoder hai bánh & hệ thống</h4>
      <div className="sensor-pair"><div><span>Encoder trái</span><strong>{value(latest?.encoderLeft)} <small>xung</small></strong></div><div><span>Encoder phải</span><strong>{value(latest?.encoderRight)} <small>xung</small></strong></div></div>
      <dl className="sensor-system"><div><dt>Δ ticks trái / phải</dt><dd>{value(latest?.deltaLeft)} / {value(latest?.deltaRight)}</dd></div>
        <div><dt>PWM trái / phải có dấu</dt><dd>{value(latest?.pwmLeft)} / {value(latest?.pwmRight)}</dd></div>
        <div><dt>Bù cân bằng PI</dt><dd>{value(latest?.balanceTrim, 2)} PWM</dd></div>
        <div><dt>Wi-Fi RSSI</dt><dd>{value(latest?.wifiRssi)} dBm</dd></div>
        <div><dt>ESP32 đã chạy</dt><dd>{value(latest ? latest.uptimeMs / 1000 : null, 1)} s</dd></div></dl>
    </article>
  </section>;
}
