#pragma once
#include <stdint.h>

// PI ported from esp32_robot_wifihuy.ino. No network, GPIO or Arduino dependency:
// this controller cannot start a motor without an explicit command from its caller.
class MotorBalance {
 public:
  static constexpr uint32_t INTERVAL_MS = 100;
  static constexpr float KP = 0.025f;
  static constexpr float KI = 0.06f;
  static constexpr float FORWARD_TRIM = (2224.0f - 2083.0f) / (2224.0f + 2083.0f);

  // Repeated 200 ms heartbeats MUST NOT reset PI or overwrite corrected outputs.
  bool command(char direction, int pwm, uint32_t now, int32_t left, int32_t right) {
    pwm = clampPwm(pwm);
    if (pwm == 0 || (direction != 'F' && direction != 'B' && direction != 'L' && direction != 'R')) {
      stop(now, left, right); return true;
    }
    if (direction == direction_ && pwm == basePwm_) return false;
    reset(now, left, right);
    direction_ = direction; basePwm_ = pwm;
    leftPwm_ = (direction == 'B' || direction == 'L') ? -pwm : pwm;
    rightPwm_ = (direction == 'B' || direction == 'R') ? -pwm : pwm;
    return true;
  }

  void stop(uint32_t now, int32_t left, int32_t right) {
    direction_ = 'S'; basePwm_ = leftPwm_ = rightPwm_ = 0;
    reset(now, left, right);
  }

  bool update(uint32_t now, int32_t left, int32_t right) {
    if (!active()) return false;
    const uint32_t elapsed = now - lastMs_;
    if (elapsed < INTERVAL_MS) return false;
    // Match the supplied x1 encoder logic: counts may have opposite signs.
    // Unsigned subtraction handles a signed 32-bit counter wrap on ESP32.
    const int32_t deltaLeft = static_cast<int32_t>(static_cast<uint32_t>(left) - static_cast<uint32_t>(lastLeft_));
    const int32_t deltaRight = static_cast<int32_t>(static_cast<uint32_t>(right) - static_cast<uint32_t>(lastRight_));
    lastLeft_ = left; lastRight_ = right; lastMs_ = now;
    const float dt = elapsed / 1000.0f;
    const float error = (absolute(static_cast<float>(deltaLeft)) - absolute(static_cast<float>(deltaRight))) / dt;
    const float limit = minimum(minimum(30.0f, basePwm_ * 0.25f), 255.0f - basePwm_);
    const float feedForward = direction_ == 'F' ? basePwm_ * FORWARD_TRIM : 0.0f;
    // Preserve the tested sketch's behavior: freeze correction/integration on a
    // missing encoder or a delayed sample. This is NOT a stall/obstacle detector.
    if (deltaLeft != 0 && deltaRight != 0 && elapsed <= 300) {
      const float candidate = clamp(integral_ + KI * error * dt, -limit, limit);
      const float requested = feedForward + KP * error + candidate;
      if ((requested >= -limit && requested <= limit) ||
          (requested > limit && error < 0) || (requested < -limit && error > 0)) integral_ = candidate;
      trim_ = clamp(feedForward + KP * error + integral_, -limit, limit);
    }
    // Both values are non-negative before rounding, equivalent to lroundf here.
    const int leftMagnitude = clampPwm(static_cast<int>(basePwm_ - trim_ + 0.5f));
    const int rightMagnitude = clampPwm(static_cast<int>(basePwm_ + trim_ + 0.5f));
    const int sign = direction_ == 'F' ? 1 : -1;
    leftPwm_ = sign * leftMagnitude; rightPwm_ = sign * rightMagnitude;
    return true;
  }

  char direction() const { return direction_; }
  int basePwm() const { return basePwm_; }
  int leftPwm() const { return leftPwm_; }
  int rightPwm() const { return rightPwm_; }
  float trim() const { return trim_; }
  float integral() const { return integral_; }
  bool active() const { return (direction_ == 'F' || direction_ == 'B') && basePwm_ > 0; }

 private:
  static float minimum(float a, float b) { return a < b ? a : b; }
  static float absolute(float value) { return value < 0 ? -value : value; }
  static float clamp(float value, float low, float high) { return value < low ? low : value > high ? high : value; }
  static int clampPwm(int value) { return value < 0 ? 0 : value > 255 ? 255 : value; }
  void reset(uint32_t now, int32_t left, int32_t right) {
    lastMs_ = now; lastLeft_ = left; lastRight_ = right; integral_ = trim_ = 0.0f;
  }
  uint32_t lastMs_ = 0;
  int32_t lastLeft_ = 0, lastRight_ = 0;
  float integral_ = 0.0f, trim_ = 0.0f;
  char direction_ = 'S';
  int basePwm_ = 0, leftPwm_ = 0, rightPwm_ = 0;
};
