export type RobotConfig = {
  wheelRadiusLeft: number; wheelRadiusRight: number; wheelBase: number;
  ticksPerWheelRevolution: number; encoderSignLeft: 1 | -1; encoderSignRight: 1 | -1;
  maxWheelSpeed: number; maxGapMs: number; disconnectMs: number;
  encoderMode?: 'web-http-x1' | 'thucte-http-x2';
};
export type RobotDevice = { deviceId: string; config: RobotConfig; activeSessionId: string | null };
export type RobotSession = {
  id: string; deviceId: string; source: string; config: RobotConfig; reason: string;
  startedAt: string; endedAt: string | null;
};
export type RobotReading = {
  id: number; deviceId: string; sessionId: string; streamSessionId: string; source: string;
  sequence: number; encoderLeft: number; encoderRight: number; timestamp: string; receivedAt: string;
  pose: {
    x: number; y: number; theta: number; distance: number;
    deltaLeft: number; deltaRight: number; speedLeft: number; speedRight: number;
    linearVelocity: number; angularVelocity: number;
    integrated: boolean; breakBefore: boolean; reason: string;
  };
};
