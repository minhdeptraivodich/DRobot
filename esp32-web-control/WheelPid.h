#pragma once
#include <math.h>
// Input: wheel angular velocity rad/s. Output: signed 8-bit PWM.
// Gains from CL01 pp.21-22; derivative on measurement avoids setpoint kick.
class WheelPid {
  float kp,ki,kd,integral=0,previous=0; bool initialized=false;
public:
  WheelPid(float p,float i,float d):kp(p),ki(i),kd(d){}
  void reset(){integral=previous=0;initialized=false;}
  int update(float target,float measured,float dt){
    if(!isfinite(target)||!isfinite(measured)||dt<=0||dt>0.2f||fabsf(target)<0.001f){reset();return 0;}
    float error=target-measured;
    float derivative=initialized?-(measured-previous)/dt:0;previous=measured;initialized=true;
    float candidate=integral+ki*error*dt;
    float u=kp*error+candidate+kd*derivative;
    if((u<=255&&u>=-255)||(u>255&&error<0)||(u< -255&&error>0))integral=candidate;
    integral=fmaxf(-255,fminf(255,integral));
    u=kp*error+integral+kd*derivative;
    // Never reverse a wheel solely to correct speed overshoot.
    return (int)lroundf(target>0?fmaxf(0,fminf(255,u)):fminf(0,fmaxf(-255,u)));
  }
};
