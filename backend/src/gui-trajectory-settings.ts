import { z } from 'zod';

export const boundedNumber = (lo: number, hi: number) => z.number().finite().min(lo).max(hi);
const n = boundedNumber;
const gains = z.object({ kp: n(0, 1000), ki: n(0, 1000), kd: n(0, 1000), k_ff: n(0, 1000), k_acc: n(0, 1000), c_ff: n(0, 255) }).strict();

export const guiRobotSchema = z.object({
  r: n(.005, .5), L: n(.01, .5), Ts: n(.02, .10), v_ref: n(.01, .70), k_max: n(.1, 20), Ld: n(.05, 2),
}).strict();
export const guiPidSchema = z.object({ left: gains, right: gains }).strict();
export const guiMapSchema = z.object({
  cols: n(2, 100).int(), rows: n(2, 100).int(), cell: n(0.01, 5), originX: z.literal(0), originY: z.literal(0),
  blocked: z.array(z.string().max(7).regex(/^(0|[1-9]\d*),(0|[1-9]\d*)$/)).max(10000),
}).strict().refine(map => new Set(map.blocked).size === map.blocked.length && map.blocked.every(key => {
  const [col, row] = key.split(',').map(Number);
  return col! < map.cols && row! < map.rows;
}), { path: ['blocked'], message: 'Ô xám bị trùng hoặc nằm ngoài bản đồ.' });
export const guiDrawingSchema = z.object({
  shape: z.enum(['free', 'circle', 'square']), radius: n(0, 5), degree: n(1, 6).int(), window: n(3, 101).int(),
}).strict().refine(drawing => drawing.window % 2 === 1 && drawing.window > drawing.degree, {
  path: ['window'], message: 'Cửa sổ SG phải lẻ và lớn hơn bậc đa thức.',
});
export const guiMapSettingsSchema = z.object({ map: guiMapSchema, drawing: guiDrawingSchema }).strict();
