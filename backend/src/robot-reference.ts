// Nominal source parameters, NOT a measurement certificate or an active robot
// configuration. Importing this module never writes to a DB or sends commands.
// Sources: thucte/thucte.ino + GUI.py; HTTP adaptation: esp32-web-control.ino.
export const robotReference = {
  wheelRadiusM: 0.0325,
  halfWheelBaseM: 0.075,
  gearboxRatio: 21.3,
  encoderCyclesPerMotorRevolution: 11,
  controlPeriodMs: 50,
  referenceSpacingM: 0.15,
  sgWindow: 15,
  sgDegree: 3,
  pursuit: { speed: 0.70, lookahead: 0.10, maxCurvature: 1.00, tolerance: 0.10 },
  // For comparison/documentation only. WheelPid.h has a different controller.
  pidFeedforward: {
    left: { kp: 2.28, ki: 12.34, kd: 0.312, k_ff: 8.48, k_acc: 0.002, c_ff: 16.40 },
    right: { kp: 1.06, ki: 25.86, kd: 0.386, k_ff: 6.88, k_acc: 0.369, c_ff: 14.12 },
  },
} as const;

export type HttpEncoderMode = 'web-http-x1' | 'thucte-http-x2';
export type ReferenceEncoderMode = HttpEncoderMode | 'legacy-tcp-x2';
export function referenceCalibration(mode: ReferenceEncoderMode) {
  if (mode !== 'web-http-x1' && mode !== 'legacy-tcp-x2' && mode !== 'thucte-http-x2') throw new Error('Chế độ encoder không được hỗ trợ.');
  // The legacy sketch inverts both CHANGE-A counters. The web sketch uses
  // RISING-A and its right ISR has the opposite raw polarity to the legacy ISR.
  const edges = mode === 'web-http-x1' ? 1 : 2;
  return {
    wheelRadiusLeft: robotReference.wheelRadiusM,
    wheelRadiusRight: robotReference.wheelRadiusM,
    wheelBase: 2 * robotReference.halfWheelBaseM,
    ticksPerWheelRevolution: robotReference.gearboxRatio * robotReference.encoderCyclesPerMotorRevolution * edges,
    encoderSignLeft: -1 as const,
    encoderSignRight: (mode === 'web-http-x1' ? 1 : -1) as 1 | -1,
  };
}
// Protocol 3 = integrated thucte-web control, 4 = its TCP-owner/HTTP-monitor mode.
// Old configurations have no encoderMode; never reinterpret them as x2 silently.
export function assertProtocolEncoderMode(protocol: number | null | undefined, mode?: HttpEncoderMode) {
  if ((protocol === 3 || protocol === 4 || protocol === 5) && mode !== 'thucte-http-x2') {
    throw new Error('Firmware thucte-web đếm x2. Cần nạp và lưu tham chiếu thucte x2 trước khi tính quỹ đạo/tự hành.');
  }
  if ((protocol === 1 || protocol === 2) && mode === 'thucte-http-x2') {
    throw new Error('Firmware web x1 không khớp cấu hình thucte x2. Cần kiểm tra và lưu lại chế độ encoder.');
  }
}

export function wheelMotion(deltaTicks: number, ticksPerRevolution: number, radiusM: number, dtSeconds: number) {
  if (![deltaTicks, ticksPerRevolution, radiusM, dtSeconds].every(Number.isFinite) ||
      ticksPerRevolution <= 0 || radiusM <= 0 || dtSeconds <= 0) {
    throw new Error('Thông số quy đổi encoder phải hữu hạn; ticks/vòng, bán kính và dt phải dương.');
  }
  const radians = 2 * Math.PI * deltaTicks / ticksPerRevolution;
  const distanceM = radians * radiusM;
  return { radians, distanceM, angularVelocityRadS: radians / dtSeconds, linearVelocityMS: distanceM / dtSeconds };
}

export function linearToAngularVelocity(speedMS: number, radiusM: number) {
  if (!Number.isFinite(speedMS) || !Number.isFinite(radiusM) || radiusM <= 0) {
    throw new Error('Vận tốc phải hữu hạn và bán kính phải dương.');
  }
  return speedMS / radiusM;
}
