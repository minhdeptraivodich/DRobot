#pragma once
#include <math.h>
#include <stdint.h>

namespace thucte {
inline float clamp(float x, float lo, float hi) { return fmaxf(lo, fminf(hi, x)); }
struct Gains { float kp, ki, kd, kff, kacc, cff; };
constexpr Gains LEFT_GAINS = {2.28f, 12.34f, 0.312f, 8.48f, 0.002f, 16.40f};
constexpr Gains RIGHT_GAINS = {1.06f, 25.86f, 0.386f, 6.88f, 0.369f, 14.12f};
constexpr float DEFAULT_TICKS = 21.3f * 2.0f * 11.0f;
struct RobotParams { float r=0.0325f, L=0.075f, Ts=0.050f, vref=0.70f, kmax=1.00f, ld=0.10f; };
struct Point { float x, y, theta; };
struct Pose { float x=0, y=0, theta=0; };

// Same PID + feedforward equations and integral bound as thucte.ino.
// Invalid/delayed samples reset the controller instead of producing a motor kick.
class WheelPID {
  float integral=0, previousError=0, previousTarget=0;
public:
  Gains gains;
  explicit WheelPID(Gains g):gains(g) {}
  void reset() { integral=previousError=previousTarget=0; }
  int update(float desired, float measured, float dt, bool running=true) {
    if (!running || !isfinite(desired) || !isfinite(measured) || !isfinite(dt) || dt<=0 || dt>0.2f ||
        (fabsf(desired)<1e-4f && fabsf(measured)<1e-3f)) { reset(); return 0; }
    const float error=desired-measured;
    integral=clamp(integral+error*dt,-120,120);
    const float derivative=(error-previousError)/dt;
    const float acceleration=(desired-previousTarget)/dt;
    float ff=gains.kff*desired+gains.kacc*acceleration;
    if (fabsf(desired)>1e-4f) ff += desired>0 ? gains.cff : -gains.cff;
    const float output=ff+gains.kp*error+gains.ki*integral+gains.kd*derivative;
    previousError=error; previousTarget=desired;
    return isfinite(output) ? (int)lroundf(clamp(output,-255,255)) : 0;
  }
};

inline float angularVelocity(int64_t deltaTicks, float ticks, float dt, int sign) {
  return (float)deltaTicks*sign*2.0f*3.14159265358979323846f/(ticks*dt);
}
inline void integrate(Pose &pose, float left, float right, const RobotParams &cfg, float dt) {
  const float v=cfg.r*(right+left)*0.5f;
  const float w=cfg.r*(right-left)/(2.0f*cfg.L);
  const float middle=pose.theta+0.5f*w*dt;
  pose.x+=v*dt*cosf(middle); pose.y+=v*dt*sinf(middle);
  pose.theta=atan2f(sinf(pose.theta+w*dt),cosf(pose.theta+w*dt));
}
struct PursuitResult { float left=0, right=0; bool reached=false; };
inline PursuitResult pursue(const Pose &pose, const Point *points, int count, int &index, const RobotParams &cfg) {
  PursuitResult result;
  if (!points || count<2) return result;
  const Point &goal=points[count-1];
  if (hypotf(goal.x-pose.x,goal.y-pose.y)<0.10f) { result.reached=true; return result; }
  float best=1e30f;
  int start=index>10 ? index-10 : 0;
  for (int i=start;i<count;i++) {
    const float dx=points[i].x-pose.x,dy=points[i].y-pose.y,d=dx*dx+dy*dy;
    if (d<best) { best=d; index=i; }
  }
  Point target=goal;
  for (int i=index;i<count;i++) {
    if (hypotf(points[i].x-pose.x,points[i].y-pose.y)>=cfg.ld) { target=points[i]; break; }
  }
  const float dx=target.x-pose.x,dy=target.y-pose.y;
  const float lateral=-sinf(pose.theta)*dx+cosf(pose.theta)*dy;
  const float ld=fmaxf(hypotf(dx,dy),1e-4f);
  float curvature=2.0f*lateral/(ld*ld);
  if (cfg.kmax>1e-6f) curvature=clamp(curvature,-cfg.kmax,cfg.kmax);
  const float omega=cfg.vref*curvature;
  result.left=(cfg.vref-omega*cfg.L)/cfg.r;
  result.right=(cfg.vref+omega*cfg.L)/cfg.r;
  return result;
}
inline void limitWheelSpeeds(float &left, float &right, float limit=22) {
  const float scale=fmaxf(1,fmaxf(fabsf(left),fabsf(right))/limit);
  left/=scale; right/=scale;
}

class GasSafety {
  uint16_t threshold;
  unsigned high=0;
  bool sampled=false,alarm=false;
  uint32_t sampledAt=0;
public:
  explicit GasSafety(uint16_t value=1600):threshold(value) {}
  void sample(uint16_t raw, uint32_t now) {
    if (sampled && now-sampledAt>1000) high=0;
    sampled=true; sampledAt=now;
    if (raw>=threshold) { if (high<2) high++; if (high>=2) alarm=true; }
    else { high=0; if (raw<threshold-150) alarm=false; }
  }
  bool active() const { return alarm; }
  bool fresh(uint32_t now) const { return sampled && now-sampledAt<=1000; }
  bool blocked(uint32_t now) const { return !fresh(now) || alarm; }
};
inline bool expired(uint32_t now, uint32_t refreshed, uint32_t timeout=700) { return now-refreshed>timeout; }
} // namespace thucte
