export type Mq2Calibration = Readonly<{
  gas: string; vcc: number; divider: number; rl: number; r0: number;
  slope: number; intercept: number; min: number; max: number;
}>;
type Mq2Sample = { mq2_sampled?: boolean; mq2_adc_voltage?: number | null; mq2_raw?: number | null };
export function loadMq2Calibration(env: Record<string, string | undefined>): Mq2Calibration | undefined;
export function withMq2Ppm<T extends Mq2Sample>(sample: T, profile?: Mq2Calibration): T & { mq2_ppm?: number };
