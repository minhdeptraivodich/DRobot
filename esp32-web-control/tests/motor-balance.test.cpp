#include "../MotorBalance.h"

#define CHECK(value) do { if (!(value)) return __LINE__; } while (0)
static bool near(float a, float b) { const float d = a - b; return d > -0.001f && d < 0.001f; }

static int runTests() {
  // 1. Idle/Stop/reset cannot be revived by the periodic PI task.
  MotorBalance idle;
  CHECK(!idle.update(1000, 100, 200));
  CHECK(idle.direction() == 'S' && idle.leftPwm() == 0 && idle.rightPwm() == 0);

  // 2. Supplied KP/KI/feed-forward; opposite encoder signs are normal.
  MotorBalance forward;
  CHECK(forward.command('F', 80, 0, 0, 0));
  CHECK(!forward.update(99, -30, 20));
  CHECK(forward.update(100, -30, 20));
  CHECK(near(forward.integral(), 0.6f));
  CHECK(near(forward.trim(), 80 * MotorBalance::FORWARD_TRIM + 3.1f));
  CHECK(forward.leftPwm() == 74 && forward.rightPwm() == 86);

  // 3. Heartbeat at unchanged direction/base PWM preserves PI and actual PWM.
  CHECK(!forward.command('F', 80, 150, -30, 20));
  CHECK(forward.leftPwm() == 74 && forward.rightPwm() == 86 && near(forward.integral(), 0.6f));
  CHECK(forward.update(200, -50, 40));
  CHECK(near(forward.integral(), 0.6f));

  // 4. Changing PWM or direction resets PI/baselines, reverse has no forward trim.
  CHECK(forward.command('F', 90, 200, -50, 40));
  CHECK(forward.trim() == 0 && forward.integral() == 0 && forward.leftPwm() == 90);
  CHECK(forward.command('B', 90, 200, -50, 40));
  CHECK(forward.update(300, -60, 60));
  CHECK(near(forward.trim(), -3.1f));
  CHECK(forward.leftPwm() == -93 && forward.rightPwm() == -87);

  // 5. Turning in place is not straight-line PI balancing.
  CHECK(forward.command('L', 80, 300, -60, 60));
  CHECK(!forward.active() && !forward.update(500, 500, 0));
  CHECK(forward.leftPwm() == -80 && forward.rightPwm() == 80 && forward.trim() == 0);
  CHECK(forward.command('R', 80, 500, 500, 0));
  CHECK(forward.leftPwm() == 80 && forward.rightPwm() == -80);

  // 6. Missing encoder/delayed loop freezes correction and does not wind up.
  MotorBalance missing;
  missing.command('F', 80, 0, 0, 0); missing.update(100, -30, 20);
  const float trim = missing.trim(), integral = missing.integral();
  CHECK(missing.update(200, -30, 40));
  CHECK(near(missing.trim(), trim) && near(missing.integral(), integral));
  CHECK(missing.update(501, -100, 100));
  CHECK(near(missing.trim(), trim) && near(missing.integral(), integral));

  // 7. Saturation/anti-windup and the 25%, 30-PWM, 255-base limits.
  MotorBalance limited;
  limited.command('F', 80, 0, 0, 0); limited.update(100, -1000, 1);
  CHECK(near(limited.trim(), 20) && near(limited.integral(), 0));
  CHECK(limited.leftPwm() == 60 && limited.rightPwm() == 100);
  limited.command('F', 200, 100, -1000, 1); limited.update(200, -2000, 2);
  CHECK(near(limited.trim(), 30));
  limited.command('F', 250, 200, -2000, 2); limited.update(300, -3000, 3);
  CHECK(near(limited.trim(), 5) && limited.leftPwm() == 245 && limited.rightPwm() == 255);
  limited.command('F', 255, 300, -3000, 3); limited.update(400, -4000, 4);
  CHECK(limited.trim() == 0 && limited.leftPwm() == 255 && limited.rightPwm() == 255);
  limited.command('F', 1, 400, -4000, 4); limited.update(500, -5000, 5);
  CHECK(limited.leftPwm() >= 0 && limited.rightPwm() <= 255);

  // 8. ESP32 signed count wrap and unsigned millis wrap preserve small deltas.
  MotorBalance wrapped;
  wrapped.command('B', 80, 0xfffffff0u, 2147483640, -2147483640);
  CHECK(wrapped.update(84, -2147483640, 2147483640));
  CHECK(near(wrapped.trim(), 0) && wrapped.leftPwm() == -80 && wrapped.rightPwm() == -80);

  // 9. Physical encoder reset/Stop clears all PI state, even with old pulses.
  missing.stop(600, 0, 0);
  CHECK(missing.direction() == 'S' && missing.trim() == 0 && missing.integral() == 0);
  CHECK(!missing.update(1000, -100, 100) && missing.leftPwm() == 0 && missing.rightPwm() == 0);
  CHECK(missing.command('F', 80, 1000, 0, 0));
  CHECK(missing.update(1100, -10, 10));
  CHECK(near(missing.trim(), 80 * MotorBalance::FORWARD_TRIM));

  // 10. Invalid/zero commands never create a moving controller.
  missing.command('F', 0, 1200, -10, 10);
  CHECK(!missing.active() && missing.leftPwm() == 0 && missing.rightPwm() == 0);
  missing.command('?', 80, 1300, -10, 10);
  CHECK(missing.direction() == 'S' && !missing.update(1400, -20, 20));
  return 0;
}

#ifdef MOTOR_BALANCE_FREESTANDING_TEST
// Standalone Windows LLVM without an installed CRT/Visual Studio toolchain.
extern "C" { int _fltused = 0; }
extern "C" __declspec(dllexport) int motor_balance_tests() { return runTests(); }
#else
int main() { return runTests(); }
#endif
