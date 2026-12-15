export type RobotHttpSource = {
  deviceId: string; host: string; port: number; intervalMs: number; enabled: boolean;
  gasThreshold: number; gasActive: boolean; gasHighSamples: number;
  lastReadingAt: string | null; lastError: string | null; online: boolean;
  sensorUrl: string; staleAfterMs: number; transport?: 'http' | 'mqtt';
  odometryEnabled: boolean; odometryStreamId: string | null; odometryLastError: string | null;
};
export type RobotSensorSnapshot = {
  id: number; deviceId: string; receivedAt: string;
  dhtOk: boolean; temperature: number | null; humidity: number | null;
  mq2Sampled: boolean; mq2Raw: number | null; mq2AdcVoltage: number | null; mq2AoVoltage: number | null;
  mq2Ppm?: number | null; mq2Gas?: string;
  gasThreshold: number; gasActive: boolean; gasHighSamples: number;
  batteryEnabled: boolean; batteryValid: boolean; batteryVoltage: number | null; batteryPercent: number | null;
  encoderLeft: number; encoderRight: number; deltaLeft: number; deltaRight: number;
  sampleState: 'baseline' | 'ok' | 'gap' | 'reboot' | 'encoder-reset'; direction: 'F' | 'B' | 'L' | 'R' | 'S' | null;
  pwm: number | null; wifiRssi: number | null; uptimeMs: number;
  bootId: string | null; encoderEpoch: number | null; controlProtocol: 1 | 2 | 3 | 4 | 5 | null; controlSeq: number | null;
  pwmLeft: number | null; pwmRight: number | null; balanceTrim: number | null; balanceEnabled: boolean | null;
};
export type RobotSensorHistory = { data: RobotSensorSnapshot[]; nextBefore: number | null };

export function mq2RelativePercent(sample: RobotSensorSnapshot | null): number | null {
  const raw = sample?.mq2Sampled ? sample.mq2Raw : null;
  return raw != null && Number.isFinite(raw) && raw >= 0 && raw <= 4095 ? raw / 4095 * 100 : null;
}
