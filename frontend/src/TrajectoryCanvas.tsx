import { useEffect, useRef, type MutableRefObject } from 'react';
import type { RobotReading } from './robot-api';

// Trajectory pixels are retained between packets. Only append new segments at 10 fps;
// redraw all points on resize/zoom/pan/history change, never on each MQTT packet.
export function TrajectoryCanvas({ points, current }: { points: MutableRefObject<RobotReading[]>; current: MutableRefObject<RobotReading | null> }) {
  const container = useRef<HTMLDivElement>(null);
  const path = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const camera = useRef({ x: 0, y: 0, scale: 90, dirty: true });
  const drag = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    camera.current.dirty = true; // Clear retained pixels when switching real/history/empty data refs.
    const host = container.current!, canvas = path.current!, top = overlay.current!;
    const ctx = canvas.getContext('2d')!, marker = top.getContext('2d')!;
    let w = 0, h = 0, drawn = 0, lastFirst = -1, lastPoint: RobotReading | undefined;
    const resize = new ResizeObserver(() => { camera.current.dirty = true; });
    resize.observe(host);
    const screen = (x: number, y: number) => ({ x: w / 2 + (x - camera.current.x) * camera.current.scale, y: h / 2 - (y - camera.current.y) * camera.current.scale });
    const draw = () => {
      const rect = host.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      if (w !== rect.width || h !== rect.height) {
        w = rect.width; h = rect.height;
        for (const c of [canvas, top]) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
        camera.current.dirty = true;
      }
      const rows = points.current;
      const first = rows[0]?.id ?? -1;
      if (first !== lastFirst || drawn > rows.length || (drawn && rows[drawn - 1] !== lastPoint)) camera.current.dirty = true;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      marker.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (camera.current.dirty) {
        ctx.clearRect(0, 0, w, h); drawn = 0;
        const { scale, x, y } = camera.current;
        const step = Math.pow(10, Math.floor(Math.log10(90 / scale)));
        ctx.strokeStyle = '#e8edf5'; ctx.lineWidth = 1; ctx.fillStyle = '#718096'; ctx.font = '11px system-ui';
        ctx.beginPath();
        for (let gx = Math.ceil((x - w / 2 / scale) / step) * step; gx <= x + w / 2 / scale; gx += step) {
          const p = screen(gx, 0); ctx.moveTo(p.x, 0); ctx.lineTo(p.x, h); ctx.fillText(gx.toFixed(Math.max(0, -Math.log10(step))), p.x + 3, h - 12);
        }
        for (let gy = Math.ceil((y - h / 2 / scale) / step) * step; gy <= y + h / 2 / scale; gy += step) {
          const p = screen(0, gy); ctx.moveTo(0, p.y); ctx.lineTo(w, p.y); ctx.fillText(gy.toFixed(Math.max(0, -Math.log10(step))), 8, p.y - 4);
        }
        ctx.stroke(); ctx.fillText('X (m) →', w - 65, h - 30); ctx.fillText('Y (m) ↑', 8, 18);
        const origin = screen(0, 0); ctx.strokeStyle = '#b9c8df'; ctx.beginPath(); ctx.moveTo(origin.x, 0); ctx.lineTo(origin.x, h); ctx.moveTo(0, origin.y); ctx.lineTo(w, origin.y); ctx.stroke();
        camera.current.dirty = false;
      }
      if (drawn < rows.length) {
        ctx.strokeStyle = '#2563eb'; ctx.lineWidth = 2; ctx.beginPath();
        if (drawn) { const p = screen(rows[drawn - 1].pose.x, rows[drawn - 1].pose.y); ctx.moveTo(p.x, p.y); }
        for (let i = drawn; i < rows.length; i++) {
          const row = rows[i], p = screen(row.pose.x, row.pose.y);
          if (row.pose.breakBefore || !i) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
      }
      drawn = rows.length; lastFirst = first; lastPoint = rows.at(-1);
      marker.clearRect(0, 0, w, h);
      if (rows.length) {
        const start = screen(rows[0].pose.x, rows[0].pose.y);
        marker.fillStyle = '#16a34a'; marker.beginPath(); marker.arc(start.x, start.y, 5, 0, Math.PI * 2); marker.fill(); marker.font = '12px system-ui'; marker.fillText('Bắt đầu', start.x + 9, start.y - 8);
      }
      const row = current.current;
      if (row) {
        const p = screen(row.pose.x, row.pose.y);
        marker.save(); marker.translate(p.x, p.y); marker.rotate(-row.pose.theta);
        marker.fillStyle = row.source === 'simulator' ? '#e58a16' : '#1d4ed8'; marker.strokeStyle = '#fff'; marker.lineWidth = 2;
        marker.beginPath(); marker.moveTo(15, 0); marker.lineTo(-10, -9); marker.lineTo(-5, 0); marker.lineTo(-10, 9); marker.closePath(); marker.fill(); marker.stroke(); marker.restore();
      }
    };
    const wheel = (e: WheelEvent) => { e.preventDefault(); camera.current.scale = Math.max(2, Math.min(20000, camera.current.scale * Math.exp(-e.deltaY * 0.001))); camera.current.dirty = true; };
    host.addEventListener('wheel', wheel, { passive: false });
    const timer = window.setInterval(draw, 100); draw();
    return () => { resize.disconnect(); window.clearInterval(timer); host.removeEventListener('wheel', wheel); };
  }, [points, current]);
  const zoom = (factor: number) => { camera.current.scale = Math.max(2, Math.min(20000, camera.current.scale * factor)); camera.current.dirty = true; };
  return <div>
    <div className="robot-toolbar"><button onClick={() => zoom(1.4)} aria-label="Phóng to">+</button><button onClick={() => zoom(1 / 1.4)} aria-label="Thu nhỏ">−</button><button onClick={() => { camera.current = { x: 0, y: 0, scale: 90, dirty: true }; }}>Khung nhìn ban đầu</button><span>Kéo để pan · Lăn chuột hoặc +/− để zoom · X/Y cùng tỷ lệ</span></div>
    <div className="trajectory-canvas" ref={container} role="img" aria-label="Quỹ đạo tương đối X Y, đơn vị mét"
      onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); drag.current = { x: e.clientX, y: e.clientY }; }}
      onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}
      onPointerMove={e => { if (!drag.current) return; camera.current.x -= (e.clientX - drag.current.x) / camera.current.scale; camera.current.y += (e.clientY - drag.current.y) / camera.current.scale; drag.current = { x: e.clientX, y: e.clientY }; camera.current.dirty = true; }}>
      <canvas ref={path} /><canvas ref={overlay} />
    </div>
  </div>;
}
