import { z } from 'zod';
import { deviceIdSchema } from './validation.js';
import { wheelMotion } from './robot-reference.js';

const safeInteger = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
export const encoderSchema = z.object({
  device_id: deviceIdSchema,
  session_id: z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/),
  timestamp: z.string().datetime({ offset: true }),
  sequence: safeInteger.refine(n => n >= 0),
  encoder_left: safeInteger,
  encoder_right: safeInteger,
  source: z.enum(['device', 'simulator']).default('device'),
  counter_reset: z.boolean().optional(),
}).strict();

export const robotConfigSchema = z.object({
  wheelRadiusLeft: z.number().finite().min(1e-6).max(10),
  wheelRadiusRight: z.number().finite().min(1e-6).max(10),
  wheelBase: z.number().finite().min(1e-6).max(100),
  ticksPerWheelRevolution: z.number().finite().min(1e-6).max(1e12),
  encoderSignLeft: z.union([z.literal(1), z.literal(-1)]),
  encoderSignRight: z.union([z.literal(1), z.literal(-1)]),
  encoderMode: z.enum(['web-http-x1', 'thucte-http-x2']).optional(),
  // Safety/transport settings, not assumed motor specifications.
  maxWheelSpeed: z.number().finite().positive().max(100),
  maxGapMs: z.number().int().min(250).max(60_000),
  disconnectMs: z.number().int().min(500).max(120_000),
}).strict();
export type RobotConfig = z.infer<typeof robotConfigSchema>;
export type EncoderInput = z.infer<typeof encoderSchema>;
export type Pose = {
  x: number; y: number; theta: number; distance: number;
  deltaLeft: number; deltaRight: number; speedLeft: number; speedRight: number;
  linearVelocity: number; angularVelocity: number;
  integrated: boolean; breakBefore: boolean; reason: string;
};
export type SampleState = {
  encoderLeft: number; encoderRight: number; timestamp: Date; receivedAt: Date; pose: Pose | null;
};

export function integrate(config: RobotConfig, input: EncoderInput, receivedAt: Date, previous?: SampleState | null): Pose {
  const base = previous?.pose ?? { x: 0, y: 0, theta: 0, distance: 0 };
  const baseline = (reason: string): Pose => ({
    x: base.x, y: base.y, theta: base.theta, distance: base.distance,
    deltaLeft: 0, deltaRight: 0, speedLeft: 0, speedRight: 0,
    linearVelocity: 0, angularVelocity: 0, integrated: false, breakBefore: true, reason,
  });
  if (!previous) return baseline('baseline');
  const dtMs = Date.parse(input.timestamp) - previous.timestamp.getTime();
  if (dtMs <= 0) throw new Error('Timestamp phải tăng trong cùng stream.');
  if (input.counter_reset || (input.encoder_left === 0 && input.encoder_right === 0 &&
      (previous.encoderLeft !== 0 || previous.encoderRight !== 0))) return baseline('counter-reset');
  if (dtMs > config.maxGapMs || receivedAt.getTime() - previous.receivedAt.getTime() > config.maxGapMs) return baseline('gap');
  const deltaLeft = (input.encoder_left - previous.encoderLeft) * config.encoderSignLeft;
  const deltaRight = (input.encoder_right - previous.encoderRight) * config.encoderSignRight;
  const dt = dtMs / 1000;
  const left = wheelMotion(deltaLeft, config.ticksPerWheelRevolution, config.wheelRadiusLeft, dt).distanceM;
  const right = wheelMotion(deltaRight, config.ticksPerWheelRevolution, config.wheelRadiusRight, dt).distanceM;
  if (Math.max(Math.abs(left), Math.abs(right)) / dt > config.maxWheelSpeed) return baseline('implausible-jump');
  const ds = (right + left) / 2;
  const dtheta = (right - left) / config.wheelBase;
  const mid = base.theta + dtheta / 2;
  return {
    x: base.x + ds * Math.cos(mid), y: base.y + ds * Math.sin(mid),
    theta: Math.atan2(Math.sin(base.theta + dtheta), Math.cos(base.theta + dtheta)),
    distance: base.distance + Math.abs(ds), deltaLeft, deltaRight,
    speedLeft: left / dt, speedRight: right / dt,
    linearVelocity: ds / dt, angularVelocity: dtheta / dt,
    integrated: true, breakBefore: false, reason: 'ok',
  };
}
