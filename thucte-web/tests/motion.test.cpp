#include "../ThucTeMotion.h"
#include "../TcpOutbox.h"
#include <assert.h>
#include <stdio.h>

static void closeTo(float a,float b,float tolerance=1e-4f) { assert(fabsf(a-b)<tolerance); }
int main() {
  using namespace thucte;
  closeTo(DEFAULT_TICKS,468.6f);
  RobotParams cfg;
  closeTo(2*cfg.L,0.15f);
  closeTo(angularVelocity(-234,DEFAULT_TICKS,0.5f,-1),234*2*3.14159265f/(468.6f*0.5f));
  WheelPID pid(LEFT_GAINS);
  const float desired=2,measured=1,dt=0.05f,error=1;
  const float expected=8.48f*desired+0.002f*(desired/dt)+16.40f+
    2.28f*error+12.34f*(error*dt)+0.312f*(error/dt);
  assert(pid.update(desired,measured,dt)==(int)lroundf(expected));
  assert(pid.update(NAN,measured,dt)==0);
  assert(pid.update(desired,measured,0)==0);
  assert(pid.update(desired,measured,0.3f)==0);
  assert(pid.update(desired,measured,dt,false)==0);
  assert(pid.update(0,0,dt)==0);
  assert(pid.update(10000,-10000,dt)==255);
  WheelPID pidRight(RIGHT_GAINS);
  const float expectedRight=6.88f*desired+0.369f*(desired/dt)+14.12f+
    1.06f*error+25.86f*(error*dt)+0.386f*(error/dt);
  assert(pidRight.update(desired,measured,dt)==(int)lroundf(expectedRight));
  Pose pose;
  integrate(pose,2,2,cfg,0.05f);
  closeTo(pose.x,0.0325f*2*0.05f); closeTo(pose.y,0);
  Pose turn;
  integrate(turn,1,3,cfg,0.05f);
  closeTo(turn.theta,0.0325f*(3-1)/(2*0.075f)*0.05f);
  const Point path[]={{0,0,0},{1,0,0}};
  int index=0;
  Pose origin;
  auto result=pursue(origin,path,2,index,cfg);
  closeTo(result.left,0.7f/0.0325f); closeTo(result.right,result.left); assert(!result.reached);
  Pose end; end.x=0.95f;
  assert(pursue(end,path,2,index,cfg).reached);
  float left=10,right=30; limitWheelSpeeds(left,right);
  closeTo(right,22); closeTo(left/right,1.0f/3);
  GasSafety gas;
  assert(gas.blocked(0));
  gas.sample(1600,100); assert(!gas.active()); assert(!gas.blocked(100));
  gas.sample(1600,300); assert(gas.active()); assert(gas.blocked(300));
  gas.sample(1450,500); assert(gas.active());
  gas.sample(1449,700); assert(!gas.active()); assert(!gas.blocked(700));
  assert(gas.blocked(1701));
  GasSafety gap;
  gap.sample(1700,100); gap.sample(1700,1500); assert(!gap.active());
  gap.sample(1700,1700); assert(gap.active());
  assert(!expired(700,0)); assert(expired(701,0));
  assert(!expired(100,0xffffff00u,700)); // millis() wrap is unsigned.
  TcpOutbox<16> out;
  assert(out.pushLine("abcdef",6)); assert(out.pending()==7);
  out.consume(4);
  assert(out.pushLine("123456789",9)); // Wrap around without interleaving lines.
  assert(!out.pushLine("full",4));
  char collected[20]={0}; int n=0;
  while (out.pending()) {
    const size_t size=out.contiguous();
    memcpy(collected+n,out.data(),size); n+=size; out.consume(size);
  }
  assert(strcmp(collected,"ef\n123456789\n")==0);
  assert(out.pushLine("stop",4)); out.clear(); assert(out.pending()==0);
  puts("thucte motion/PID, gas hysteresis, stale sample and watchdog tests: PASS");
}
