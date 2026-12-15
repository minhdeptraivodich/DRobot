// thucte.ino motion equations + HTTP sensor/control interface.
// ESP32 Arduino core 3.x (also has LEDC compatibility for core 2.x).
// Libraries: DHT sensor library, Adafruit Unified Sensor, ArduinoJson 6.x.
#include <WiFi.h>
#include <WebServer.h>
#include <DHT.h>
#include <ArduinoJson.h>
#include <esp_random.h>
#include <esp_arduino_version.h>
#include <initializer_list>
#include <lwip/sockets.h>
#include <errno.h>
#include "config.h"
#include "ThucTeMotion.h"
#include "TcpOutbox.h"
#ifndef ROBOT_MQTT_ENABLED
#define ROBOT_MQTT_ENABLED 0
#endif
#if ROBOT_MQTT_ENABLED
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <esp_timer.h>
#include <sys/time.h>
#include <atomic>
#include "mqtt_config.h"
#ifndef ROBOT_MQTT_MONITOR_ENABLED
#define ROBOT_MQTT_MONITOR_ENABLED 0
#endif
WiFiClientSecure mqttTls;
PubSubClient robotMqtt(mqttTls);
std::atomic<bool> mqttOnline(false);
String mqttCommandTopic,mqttEventTopic,mqttRid,mqttSid;
#if ROBOT_MQTT_MONITOR_ENABLED
String mqttMonitorTopic;
uint32_t lastMqttMonitor=0;
#endif
JsonObjectConst mqttArgs;
StaticJsonDocument<6144> mqttDocument;
uint32_t mqttTrajectorySeq=0,mqttHeartbeatSeq=0,lastMqttTry=0,lastMqttWheel=0;
bool mqttBatchTrajectory=false;
uint64_t mqttLastSessionIssued=0;
uint64_t mqttMonotonicMs() { return (uint64_t)esp_timer_get_time()/1000; }
#endif

static_assert(CONTROL_MODE_TCP==0 || CONTROL_MODE_TCP==1,"Select exactly one control owner.");
static_assert(ENCODER_SIGN_LEFT==1 || ENCODER_SIGN_LEFT==-1,"Invalid left encoder sign.");
static_assert(ENCODER_SIGN_RIGHT==1 || ENCODER_SIGN_RIGHT==-1,"Invalid right encoder sign.");
static_assert(TICKS_PER_WHEEL_REV>0,"Ticks per revolution must be positive.");
static_assert(MQ2_GAS_THRESHOLD>=200 && MQ2_GAS_THRESHOLD<=4000,"Invalid gas threshold.");
static_assert(MQ2_DIVIDER_RATIO>=1.0f,"AO divider ratio must be >=1.");

constexpr uint8_t L_PWM=23,L_A=18,L_B=19,R_PWM=25,R_A=26,R_B=27;
constexpr uint8_t ENC_L_A=32,ENC_L_B=33,ENC_R_A=16,ENC_R_B=17,DHT_PIN=4,MQ2_PIN=34;
constexpr uint32_t PWM_HZ=20000,COMMAND_TIMEOUT=700;
constexpr int MAX_POINTS=2000,MAX_BATCH=25,MAX_LINE=16384;
WebServer http(80);
WiFiServer tcp(8888);
WiFiClient client;
DHT dht(DHT_PIN,DHT22);
SemaphoreHandle_t stateMutex=nullptr;
portMUX_TYPE encoderMux=portMUX_INITIALIZER_UNLOCKED;
volatile int64_t encoderLeft=0,encoderRight=0;
volatile uint32_t lastEncoderEdge=0;
uint32_t encoderEpoch=0;
enum class Owner { None,WebManual,WebVelocity,TcpTrajectory };
Owner owner=Owner::None;
String bootId,webLease,closedLease,lastResetId,rxLine;
uint64_t highSequence=0;
uint32_t webRefreshed=0,tcpRefreshed=0,lastPidAt=0,reverseUntil=0;
uint32_t tcpLastStartId=0,tcpActiveSegment=0;
struct WheelSample {
  float left,right;
  uint32_t sequence,segment,elapsed;
  bool finished;
#if ROBOT_MQTT_ENABLED
  void formatMqtt(char *line,size_t size) const {
    snprintf(line,size,
      "{\"omega_L\":%.5f,\"omega_R\":%.5f,\"segment_finished\":%s,\"segment_id\":%lu,\"sample_seq\":%lu,\"dt_ms\":%lu}",
      left,right,finished?"true":"false",(unsigned long)segment,(unsigned long)sequence,(unsigned long)elapsed);
  }
#endif
};
constexpr size_t WHEEL_QUEUE_SIZE=48;
WheelSample wheelQueue[WHEEL_QUEUE_SIZE];
size_t wheelHead=0,wheelCount=0;
uint32_t wheelSequence=0;
bool reversing=false,tcpConnected=false,tcpAuthenticated=false,segmentFinished=false,tcpForceClose=false;
int pwmLeft=0,pwmRight=0;
float targetLeft=0,targetRight=0,omegaLeft=0,omegaRight=0;
int64_t previousLeft=0,previousRight=0;
thucte::RobotParams robotCfg;
thucte::WheelPID pidLeft(thucte::LEFT_GAINS),pidRight(thucte::RIGHT_GAINS);
thucte::Point points[MAX_POINTS];
thucte::Pose onboardPose;
int pointCount=0,pointIndex=0;
bool poseInitialized=false;
thucte::GasSafety gas(MQ2_GAS_THRESHOLD);
bool dhtOk=false,mq2Sampled=false;
float temperature=NAN,humidity=NAN,adcVoltage=0;
uint16_t mq2Raw=0;
uint32_t mq2Sequence=0,lastDhtAt=0,lastMq2At=0,lastNetworkLog=0,lastWifiRetry=0;
StaticJsonDocument<24576> tcpDocument; // Global, not on the small Arduino loop stack.
thucte::TcpOutbox<4096> tcpOutbox;

void IRAM_ATTR encoderLeftISR() {
  const bool a=digitalRead(ENC_L_A),b=digitalRead(ENC_L_B);
  portENTER_CRITICAL_ISR(&encoderMux);
  encoderLeft += a==b ? 1 : -1; lastEncoderEdge=millis();
  portEXIT_CRITICAL_ISR(&encoderMux);
}
void IRAM_ATTR encoderRightISR() {
  const bool a=digitalRead(ENC_R_A),b=digitalRead(ENC_R_B);
  portENTER_CRITICAL_ISR(&encoderMux);
  encoderRight += a==b ? -1 : 1; lastEncoderEdge=millis();
  portEXIT_CRITICAL_ISR(&encoderMux);
}
void encoderSnapshot(int64_t &left,int64_t &right,uint32_t &epoch) {
  portENTER_CRITICAL(&encoderMux);
  left=encoderLeft; right=encoderRight; epoch=encoderEpoch;
  portEXIT_CRITICAL(&encoderMux);
}
void writeDuty(uint8_t pin,uint8_t channel,int value) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(pin,value);
#else
  ledcWrite(channel,value);
#endif
}
void writeMotor(uint8_t en,uint8_t a,uint8_t b,uint8_t channel,int value) {
  value=constrain(value,-255,255);
  writeDuty(en,channel,0);
  digitalWrite(a,value>0?HIGH:LOW); digitalWrite(b,value<0?HIGH:LOW);
  writeDuty(en,channel,abs(value));
}
// All *Locked functions run with stateMutex held, including the safety task.
void setOutputsLocked(int left,int right) {
  writeMotor(L_PWM,L_A,L_B,0,left); writeMotor(R_PWM,R_A,R_B,1,right);
  pwmLeft=left; pwmRight=right;
}
void stopLocked() {
  if (owner==Owner::WebManual || owner==Owner::WebVelocity) closedLease=webLease;
  owner=Owner::None; webLease=""; targetLeft=targetRight=0; reversing=false;
  pidLeft.reset(); pidRight.reset(); setOutputsLocked(0,0);
}
void applyLocked(int left,int right,uint32_t now) {
  if (reversing) { if ((int32_t)(now-reverseUntil)<0) return; reversing=false; }
  if ((pwmLeft>0&&left<0)||(pwmLeft<0&&left>0)||(pwmRight>0&&right<0)||(pwmRight<0&&right>0)) {
    setOutputsLocked(0,0); reversing=true; reverseUntil=now+20; return;
  }
  setOutputsLocked(left,right);
}
bool networkReady() {
#if ROBOT_MQTT_ENABLED
  return mqttOnline.load();
#else
  return WiFi.status()==WL_CONNECTED || (ENABLE_AP && WiFi.softAPgetStationNum()>0);
#endif
}
void controlTask(void*) {
  for (;;) {
    const bool online=networkReady();
    xSemaphoreTake(stateMutex,portMAX_DELAY);
    const uint32_t now=millis();
    const bool web=owner==Owner::WebManual || owner==Owner::WebVelocity;
    if (owner!=Owner::None && (gas.blocked(now) || !online ||
        (web && thucte::expired(now,webRefreshed,COMMAND_TIMEOUT)) ||
        (owner==Owner::TcpTrajectory && (!tcpConnected || thucte::expired(now,tcpRefreshed,COMMAND_TIMEOUT))))) {
      if (owner==Owner::TcpTrajectory) tcpForceClose=true;
      stopLocked(); pointCount=0; pointIndex=0; segmentFinished=false; wheelCount=0;
    }
    const uint32_t elapsed=now-lastPidAt;
    if (elapsed>=(uint32_t)lroundf(robotCfg.Ts*1000)) {
      int64_t left,right; uint32_t epoch; encoderSnapshot(left,right,epoch);
      const float dt=elapsed/1000.0f;
      omegaLeft=thucte::angularVelocity(left-previousLeft,TICKS_PER_WHEEL_REV,dt,ENCODER_SIGN_LEFT);
      omegaRight=thucte::angularVelocity(right-previousRight,TICKS_PER_WHEEL_REV,dt,ENCODER_SIGN_RIGHT);
      previousLeft=left; previousRight=right; lastPidAt=now;
      if (elapsed>200) { if (owner==Owner::TcpTrajectory) tcpForceClose=true; stopLocked(); }
      else if (owner==Owner::TcpTrajectory) {
        thucte::integrate(onboardPose,omegaLeft,omegaRight,robotCfg,dt);
        const auto result=thucte::pursue(onboardPose,points,pointCount,pointIndex,robotCfg);
        if (result.reached) { stopLocked(); segmentFinished=true; }
        else {
          targetLeft=result.left; targetRight=result.right;
          thucte::limitWheelSpeeds(targetLeft,targetRight);
          applyLocked(pidLeft.update(targetLeft,omegaLeft,dt),pidRight.update(targetRight,omegaRight,dt),now);
        }
        if (wheelCount>=WHEEL_QUEUE_SIZE) { stopLocked(); tcpForceClose=true; wheelCount=0; }
        else wheelQueue[(wheelHead+wheelCount++)%WHEEL_QUEUE_SIZE]=
          {omegaLeft,omegaRight,++wheelSequence,tcpActiveSegment,elapsed,segmentFinished};
      } else if (owner==Owner::WebVelocity) {
        applyLocked(pidLeft.update(targetLeft,omegaLeft,dt),pidRight.update(targetRight,omegaRight,dt),now);
      }
    }
    xSemaphoreGive(stateMutex);
    vTaskDelay(pdMS_TO_TICKS(10));
  }
}
bool identifier(const String &s) {
  if (!s.length() || s.length()>64) return false;
  for (size_t i=0;i<s.length();i++) if (!isalnum((unsigned char)s[i])&&s[i]!='_'&&s[i]!='-') return false;
  return true;
}
bool unsignedNumber(const String &s,uint64_t &value,uint64_t maximum) {
  if (!s.length() || s.length()>16) return false;
  value=0;
  for (size_t i=0;i<s.length();i++) {
    if (s[i]<'0'||s[i]>'9') return false;
    const uint8_t digit=s[i]-'0';
    if (value>(maximum-digit)/10) return false;
    value=value*10+digit;
  }
  return true;
}
String requestArg(const char *name) {
#if ROBOT_MQTT_ENABLED
  return String(mqttArgs[name] | "");
#else
  return http.arg(name);
#endif
}
bool floatArg(const char *key,float &value,float minimum,float maximum) {
  const String text=requestArg(key); char *end=nullptr;
  value=strtof(text.c_str(),&end);
  return text.length() && end && *end=='\0' && isfinite(value) && value>=minimum && value<=maximum;
}
bool keyMatches(const String &supplied) {
  const char *key=ROBOT_CONTROL_KEY; const size_t length=strlen(key);
  if (length<24 || length>128 || strcmp(key,"replace-with-your-random-control-key")==0) return false;
  uint8_t mismatch=supplied.length()==length ? 0 : 1;
  for (size_t i=0;i<length;i++) mismatch|=(i<supplied.length()?supplied[i]:0)^key[i];
  return mismatch==0;
}
void sendPayload(int code,const String &json) {
#if ROBOT_MQTT_ENABLED
  String envelope=String("{\"kind\":\"reply\",\"rid\":\"")+mqttRid+"\",\"body\":"+json+"}";
  if (!robotMqtt.publish(mqttEventTopic.c_str(),envelope.c_str(),false)) mqttOnline.store(false);
#else
  http.sendHeader("Cache-Control","no-store"); http.send(code,"application/json",json);
#endif
}
void respond(int code,const char *error=nullptr,uint64_t sequence=0) {
  String json;
  if (error) json=String("{\"ok\":false,\"error\":\"")+error+"\"}";
  else {
    char n[24]; snprintf(n,sizeof(n),"%llu",(unsigned long long)sequence);
    json=String("{\"ok\":true,\"seq\":")+n+",\"boot_id\":\""+bootId+"\",\"encoder_epoch\":"+String(encoderEpoch)+"}";
  }
  sendPayload(code,json);
}
bool httpAuthorized() {
#if ROBOT_MQTT_ENABLED
  return mqttRid.length()==32; // Envelope authenticated before these handlers run.
#else
  if (!keyMatches(http.header("X-Robot-Key"))) { respond(401,"Unauthorized or control key not configured"); return false; }
  return true;
#endif
}
bool webMoveAllowedLocked(uint64_t sequence,uint64_t epoch,const String &lease) {
  return (ROBOT_MQTT_ENABLED ? !tcpConnected : !CONTROL_MODE_TCP) && !gas.blocked(millis()) && networkReady() &&
    requestArg("boot_id")==bootId && epoch==encoderEpoch && sequence>highSequence &&
    lease!=closedLease && (owner==Owner::None || webLease==lease);
}
void handleControl() {
  if (!httpAuthorized()) return;
  uint64_t sequence,epoch,pwm; const String lease=requestArg("lease"),direction=requestArg("direction");
  if (!identifier(lease) || direction.length()!=1 ||
      !unsignedNumber(requestArg("seq"),sequence,9007199254740991ULL) ||
      !unsignedNumber(requestArg("encoder_epoch"),epoch,4294967295ULL) ||
      !unsignedNumber(requestArg("pwm"),pwm,255) || String("FBLRS").indexOf(direction[0])<0) {
    respond(400,"Invalid command"); return;
  }
  xSemaphoreTake(stateMutex,portMAX_DELAY);
#if ROBOT_MQTT_ENABLED
  if (sequence<=highSequence || requestArg("boot_id")!=bootId || epoch!=encoderEpoch ||
      (tcpConnected && !(direction=="S" && lease=="emergency_stop"))) {
    xSemaphoreGive(stateMutex); respond(409,"Stale manual command or trajectory owns robot"); return;
  }
  if (tcpConnected && direction=="S") tcpForceClose=true;
#endif
  if (direction=="S" || pwm==0) {
    if (owner==Owner::TcpTrajectory) tcpForceClose=true;
    stopLocked(); pointCount=0; segmentFinished=false; closedLease=lease;
    if (sequence>highSequence) highSequence=sequence;
    xSemaphoreGive(stateMutex); respond(200,nullptr,sequence); return;
  }
  if (!webMoveAllowedLocked(sequence,epoch,lease)) {
    xSemaphoreGive(stateMutex); respond(409,"Web move blocked: mode gas wiring sample age boot epoch lease or sequence"); return;
  }
  if (owner!=Owner::WebManual) { pidLeft.reset(); pidRight.reset(); }
  owner=Owner::WebManual; webLease=lease; highSequence=sequence; webRefreshed=millis();
  int left=pwm,right=pwm;
  if (direction=="B") left=right=-(int)pwm;
  if (direction=="L") left=-(int)pwm;
  if (direction=="R") right=-(int)pwm;
  applyLocked(left,right,millis());
  xSemaphoreGive(stateMutex); respond(200,nullptr,sequence);
}
void handleVelocity() {
  if (!httpAuthorized()) return;
  uint64_t sequence,epoch; float left,right,ticks,sl,sr; const String lease=requestArg("lease");
  if (!identifier(lease) || !unsignedNumber(requestArg("seq"),sequence,9007199254740991ULL) ||
      !unsignedNumber(requestArg("encoder_epoch"),epoch,4294967295ULL) ||
      !floatArg("omega_left",left,-22,22) || !floatArg("omega_right",right,-22,22) ||
      !floatArg("ticks",ticks,1,100000) || !floatArg("sign_left",sl,-1,1) || !floatArg("sign_right",sr,-1,1)) {
    respond(400,"Invalid velocity"); return;
  }
  // Refuse an old x1 calibration rather than silently controlling with x2 counts.
  if (fabsf(ticks-TICKS_PER_WHEEL_REV)>0.001f || sl!=ENCODER_SIGN_LEFT || sr!=ENCODER_SIGN_RIGHT) {
    respond(409,"Use thucte x2 calibration matching config.h ticks and encoder signs"); return;
  }
  xSemaphoreTake(stateMutex,portMAX_DELAY);
  if (!webMoveAllowedLocked(sequence,epoch,lease)) {
    xSemaphoreGive(stateMutex); respond(409,"Velocity blocked by mode gas stale sample or command state"); return;
  }
  if (owner!=Owner::WebVelocity) {
    pidLeft.reset(); pidRight.reset();
    uint32_t e; encoderSnapshot(previousLeft,previousRight,e); lastPidAt=millis();
  }
  owner=Owner::WebVelocity; targetLeft=left; targetRight=right;
  webLease=lease; highSequence=sequence; webRefreshed=millis();
  xSemaphoreGive(stateMutex); respond(200,nullptr,sequence);
}
void handleReset() {
  if (!httpAuthorized()) return;
  uint64_t sequence,epoch; const String resetId=requestArg("reset_id");
  if (!identifier(resetId) || !unsignedNumber(requestArg("seq"),sequence,9007199254740991ULL) ||
      !unsignedNumber(requestArg("encoder_epoch"),epoch,4294967295ULL) || requestArg("boot_id")!=bootId) {
    respond(400,"Invalid reset"); return;
  }
  xSemaphoreTake(stateMutex,portMAX_DELAY);
  if (resetId==lastResetId) { xSemaphoreGive(stateMutex); respond(200,nullptr,sequence); return; }
  if ((ROBOT_MQTT_ENABLED ? tcpConnected : CONTROL_MODE_TCP) || owner!=Owner::None || pwmLeft || pwmRight || epoch!=encoderEpoch || sequence<=highSequence) {
    xSemaphoreGive(stateMutex); respond(409,"Stop robot before reset or invalid mode"); return;
  }
  bool quiet;
  portENTER_CRITICAL(&encoderMux);
  quiet=millis()-lastEncoderEdge>=250;
  if (quiet) { encoderLeft=encoderRight=0; encoderEpoch++; }
  portEXIT_CRITICAL(&encoderMux);
  if (quiet) {
    previousLeft=previousRight=0; omegaLeft=omegaRight=0;
    lastPidAt=millis(); lastResetId=resetId; highSequence=sequence; pidLeft.reset(); pidRight.reset();
  }
  xSemaphoreGive(stateMutex);
  if (!quiet) respond(409,"Wheels are still moving"); else respond(200,nullptr,sequence);
}
void updateSensors() {
  const uint32_t now=millis();
  if (MQ2_ADC_WIRING_CONFIRMED && now-lastMq2At>=200) {
    lastMq2At=now; uint32_t raw=0,mv=0;
    for (int i=0;i<8;i++) { raw+=analogRead(MQ2_PIN); mv+=analogReadMilliVolts(MQ2_PIN); }
    xSemaphoreTake(stateMutex,portMAX_DELAY);
    mq2Raw=raw/8; adcVoltage=mv/8.0f/1000.0f; mq2Sampled=true; mq2Sequence++;
    gas.sample(mq2Raw,millis());
    xSemaphoreGive(stateMutex);
  }
  if (now-lastDhtAt>=2000) {
    lastDhtAt=now; const float h=dht.readHumidity(),t=dht.readTemperature();
    const bool valid=isfinite(h)&&isfinite(t)&&h>=0&&h<=100&&t>=-40&&t<=80;
    xSemaphoreTake(stateMutex,portMAX_DELAY);
    dhtOk=valid; temperature=valid?t:NAN; humidity=valid?h:NAN;
    xSemaphoreGive(stateMutex);
  }
}
String sensorPayload() {
  int64_t left,right; uint32_t epoch; encoderSnapshot(left,right,epoch);
  xSemaphoreTake(stateMutex,portMAX_DELAY);
  const bool validDht=dhtOk,sampled=mq2Sampled&&gas.fresh(millis()),alarm=gas.active(),blocked=gas.blocked(millis());
  const float t=temperature,h=humidity,volts=adcVoltage,wl=omegaLeft,wr=omegaRight;
  const int pl=pwmLeft,pr=pwmRight; const uint16_t raw=mq2Raw; const uint64_t seq=highSequence;
  const uint32_t sampleSequence=mq2Sequence; const Owner currentOwner=owner;
  xSemaphoreGive(stateMutex);
  char l[32],r[32],s[32];
  snprintf(l,sizeof(l),"%lld",(long long)left); snprintf(r,sizeof(r),"%lld",(long long)right);
  snprintf(s,sizeof(s),"%llu",(unsigned long long)seq);
  char direction='S';
  if (pl>0&&pr>=0 || pr>0&&pl>=0) direction='F';
  else if (pl<0&&pr<=0 || pr<0&&pl<=0) direction='B';
  else if (pl<0&&pr>0) direction='L';
  else if (pl>0&&pr<0) direction='R';
  String json; json.reserve(1700);
  json="{\"dht_ok\":"+String(validDht?"true":"false");
  json+=",\"temperature_c\":"+(validDht?String(t,1):String("null"));
  json+=",\"humidity_pct\":"+(validDht?String(h,1):String("null"));
  json+=",\"mq2_sampled\":"+String(sampled?"true":"false")+",\"mq2_raw\":"+String(raw);
  json+=",\"mq2_adc_voltage\":"+(sampled?String(volts,3):String("null"));
  json+=",\"mq2_ao_voltage\":"+(sampled&&MQ2_AO_RATIO_KNOWN?String(volts*MQ2_DIVIDER_RATIO,3):String("null"));
  json+=",\"mq2_alarm\":"+String(alarm?"true":"false")+",\"mq2_blocked\":"+String(blocked?"true":"false");
  json+=",\"mq2_sequence\":"+String(sampleSequence);
  json+=",\"battery_enabled\":false,\"battery_valid\":false,\"battery_voltage\":null,\"battery_percent\":null";
  json+=",\"enc_left\":"+String(l)+",\"enc_right\":"+String(r);
  json+=",\"pwm_left\":"+String(pl)+",\"pwm_right\":"+String(pr);
  json+=",\"balance_trim\":null,\"balance_enabled\":false";
  json+=",\"direction\":\""+String(direction)+"\",\"speed\":"+String(max(abs(pl),abs(pr)));
  json+=",\"wifi_rssi_dbm\":"+(WiFi.status()==WL_CONNECTED?String(WiFi.RSSI()):String("null"));
  json+=",\"uptime_ms\":"+String(millis())+",\"boot_id\":\""+bootId+"\",\"encoder_epoch\":"+String(epoch);
  json+=",\"control_protocol\":"+String(ROBOT_MQTT_ENABLED?5:CONTROL_MODE_TCP?4:3)+",\"web_control_seq\":"+String(s);
  json+=",\"firmware_id\":\"thucte-web-v1\",\"encoder_mode\":\"change-a-x2\"";
  json+=",\"ticks_per_revolution\":"+String(TICKS_PER_WHEEL_REV,3);
  json+=",\"encoder_sign_left\":"+String(ENCODER_SIGN_LEFT)+",\"encoder_sign_right\":"+String(ENCODER_SIGN_RIGHT);
  json+=",\"omega_L\":"+String(wl,4)+",\"omega_R\":"+String(wr,4);
  json+=",\"control_owner\":\""+String(currentOwner==Owner::None?"none":currentOwner==Owner::TcpTrajectory?"tcp":"web")+"\"";
#if ROBOT_MQTT_ENABLED
  char clock[24]; snprintf(clock,sizeof(clock),"%llu",(unsigned long long)mqttMonotonicMs());
  json+=",\"mqtt_clock_ms\":"+String(clock);
  json+=",\"mqtt_trajectory_v\":2";
#endif
  json+="}";
  return json;
}
void handleSensors() { sendPayload(200,sensorPayload()); }
bool jsonNumber(JsonVariantConst value,float &out,float lo,float hi) {
  if (!value.is<float>() && !value.is<long>()) return false;
  out=value.as<float>(); return isfinite(out)&&out>=lo&&out<=hi;
}
bool readGains(JsonObjectConst object,thucte::Gains &g) {
  return jsonNumber(object["kp"],g.kp,0,1000)&&jsonNumber(object["ki"],g.ki,0,1000)&&
    jsonNumber(object["kd"],g.kd,0,1000)&&jsonNumber(object["k_ff"],g.kff,0,1000)&&
    jsonNumber(object["k_acc"],g.kacc,0,1000)&&jsonNumber(object["c_ff"],g.cff,0,255);
}
void disconnectTcp() {
  client.stop(); tcpOutbox.clear();
  xSemaphoreTake(stateMutex,portMAX_DELAY);
  stopLocked(); tcpConnected=tcpAuthenticated=false; pointCount=pointIndex=0;
  wheelCount=wheelHead=0; segmentFinished=poseInitialized=false;
  xSemaphoreGive(stateMutex);
}
void tcpReply(const String &line,bool telemetry=false) {
#if ROBOT_MQTT_ENABLED
  if (!mqttSid.length()) return;
  String envelope=String("{\"kind\":\"trajectory\",\"sid\":\"")+mqttSid+"\",\"boot_id\":\""+bootId+"\"";
  if (mqttRid.length()) envelope+=",\"rid\":\""+mqttRid+"\"";
  envelope+=",\"body\":"+line+"}";
  if (!robotMqtt.publish(mqttEventTopic.c_str(),envelope.c_str(),false)) mqttOnline.store(false);
#else
  if (!tcpOutbox.pushLine(line.c_str(),line.length()) && !telemetry) disconnectTcp();
#endif
}
void tcpError(const char *message) {
  tcpReply(String("{\"ok\":false,\"error\":\"")+message+"\"}");
}
void flushTcp() {
  if (!client.connected() || !tcpOutbox.pending()) return;
  // NetworkClient inherits a default availableForWrite() that can return zero.
  // Use the socket's nonblocking send instead; never wait for a slow GUI.
  const size_t length=tcpOutbox.contiguous()>1024 ? 1024 : tcpOutbox.contiguous();
  const int sent=::send(client.fd(),tcpOutbox.data(),length,MSG_DONTWAIT);
  if (sent>0) tcpOutbox.consume(sent);
  else if (sent<0 && errno!=EAGAIN && errno!=EWOULDBLOCK && errno!=EINTR) disconnectTcp();
}
void processTcpLine() {
  if (!CONTROL_MODE_TCP && !ROBOT_MQTT_ENABLED) return;
  tcpDocument.clear();
  const auto error=deserializeJson(tcpDocument,rxLine);
  if (error || !tcpDocument.is<JsonObject>()) {
    xSemaphoreTake(stateMutex,portMAX_DELAY); stopLocked(); pointCount=0; xSemaphoreGive(stateMutex);
    tcpError("Invalid JSON"); return;
  }
  const JsonObjectConst object=tcpDocument.as<JsonObjectConst>();
  if (!ROBOT_MQTT_ENABLED && (!object["key"].is<const char*>() || !keyMatches(String(object["key"].as<const char*>())))) {
    xSemaphoreTake(stateMutex,portMAX_DELAY); stopLocked(); tcpAuthenticated=false; xSemaphoreGive(stateMutex);
    tcpError("Unauthorized"); client.stop(); return;
  }
  const char *type=object["type"] | "";
  xSemaphoreTake(stateMutex,portMAX_DELAY);
  if (tcpForceClose) { xSemaphoreGive(stateMutex); return; }
  tcpAuthenticated=true; tcpRefreshed=millis();
  if (strcmp(type,"heartbeat")==0) { xSemaphoreGive(stateMutex); return; }
  if (strcmp(type,"stop")==0) {
    stopLocked(); pointCount=0; pointIndex=0; segmentFinished=false; wheelCount=0;
    xSemaphoreGive(stateMutex); tcpReply("{\"ok\":true,\"type\":\"stopped\"}"); return;
  }
  if (strcmp(type,"params")==0) {
    stopLocked(); pointCount=pointIndex=0; segmentFinished=poseInitialized=false; wheelCount=0;
    thucte::RobotParams candidate; thucte::Gains gl,gr;
    const auto robot=object["robot_pure_pursuit"];
    const auto pid=object["pid_feedforward"];
    const bool valid=jsonNumber(robot["r"],candidate.r,0.005,0.5)&&jsonNumber(robot["L"],candidate.L,0.01,0.5)&&
      jsonNumber(robot["Ts"],candidate.Ts,0.02,0.1)&&jsonNumber(robot["v_ref"],candidate.vref,0.01,0.7)&&
      jsonNumber(robot["k_max"],candidate.kmax,0.1,20)&&jsonNumber(robot["Ld"],candidate.ld,0.05,2)&&
      readGains(pid["left"].as<JsonObjectConst>(),gl)&&readGains(pid["right"].as<JsonObjectConst>(),gr);
    if (valid) { robotCfg=candidate; pidLeft.gains=gl; pidRight.gains=gr; }
    xSemaphoreGive(stateMutex);
    if (!valid) tcpError("Invalid robot or PID parameters");
    else tcpReply(String("{\"ok\":true,\"type\":\"params\",\"trajectory_api\":1,\"boot_id\":\"")+bootId+"\"}");
    return;
  }
  if (strcmp(type,"init_pose")==0) {
    thucte::Pose pose;
    const bool valid=owner==Owner::None&&jsonNumber(object["x"],pose.x,-1000,1000)&&
      jsonNumber(object["y"],pose.y,-1000,1000)&&jsonNumber(object["theta"],pose.theta,-10000,10000);
    if (valid) { onboardPose=pose; poseInitialized=true; }
    xSemaphoreGive(stateMutex);
    if (!valid) tcpError("Invalid init pose or robot still moving");
    else tcpReply("{\"ok\":true,\"type\":\"init_pose\"}");
    return;
  }
  if (strcmp(type,"traj_batch")==0 || strcmp(type,"ref_point")==0) {
    if (owner!=Owner::None) { xSemaphoreGive(stateMutex); tcpError("Stop before changing trajectory"); return; }
    if (segmentFinished) { pointCount=pointIndex=0; segmentFinished=false; } // Do not append leg 2 to leg 1.
    const bool batch=strcmp(type,"traj_batch")==0;
    const JsonArrayConst array=object["points"].as<JsonArrayConst>();
    const int count=batch ? array.size() : 1;
    bool valid=(!batch || !array.isNull())&&count>0&&count<=MAX_BATCH&&pointCount+count<=MAX_POINTS;
    thucte::Point pending[MAX_BATCH];
    for (int i=0;i<count&&valid;i++) {
      JsonVariantConst item=object;
      if (batch) item=array[i];
      valid=jsonNumber(item["x"],pending[i].x,-1000,1000)&&jsonNumber(item["y"],pending[i].y,-1000,1000)&&
        jsonNumber(item["theta"],pending[i].theta,-10000,10000);
    }
    if (valid) {
      for (int i=0;i<count;i++) points[pointCount++]=pending[i];
      if (!poseInitialized) { onboardPose.x=points[0].x; onboardPose.y=points[0].y; onboardPose.theta=points[0].theta; poseInitialized=true; }
    }
    if (!valid) pointCount=pointIndex=0;
    xSemaphoreGive(stateMutex);
    if (!valid) tcpError("Invalid batch or trajectory full");
    else if (object["ack"]==true) tcpReply("{\"ok\":true,\"type\":\"traj_batch\"}");
    return;
  }
  if (strcmp(type,"start")==0 || strcmp(type,"traj_end")==0) {
    const bool validId=object["command_id"].is<uint32_t>() && object["command_id"].as<uint32_t>()>tcpLastStartId;
    if (!validId || owner!=Owner::None || pointCount<2 || gas.blocked(millis()) || !tcpConnected) {
      xSemaphoreGive(stateMutex); tcpError("Start blocked: mode path gas wiring or connection"); return;
    }
    tcpLastStartId=object["command_id"].as<uint32_t>(); tcpActiveSegment=tcpLastStartId;
    pointIndex=0; owner=Owner::TcpTrajectory; segmentFinished=false;
    pidLeft.reset(); pidRight.reset();
    uint32_t e; encoderSnapshot(previousLeft,previousRight,e); lastPidAt=millis();
    const uint32_t segment=tcpActiveSegment, baseline=wheelSequence;
    xSemaphoreGive(stateMutex);
    tcpReply(String("{\"ok\":true,\"type\":\"started\",\"segment_id\":")+String(segment)+
      ",\"sample_seq\":"+String(baseline)+"}"); return;
  }
  xSemaphoreGive(stateMutex); tcpError("Unsupported command");
}
void updateTcp() {
  if (!CONTROL_MODE_TCP) return;
  xSemaphoreTake(stateMutex,portMAX_DELAY);
  const bool closeRequested=tcpForceClose; tcpForceClose=false;
  xSemaphoreGive(stateMutex);
  if (closeRequested) { client.stop(); tcpOutbox.clear(); rxLine=""; }
  if (!client || !client.connected()) {
    xSemaphoreTake(stateMutex,portMAX_DELAY);
    if (tcpConnected) { stopLocked(); pointCount=pointIndex=0; segmentFinished=poseInitialized=false; }
    tcpConnected=tcpAuthenticated=false; tcpLastStartId=tcpActiveSegment=0; wheelCount=wheelHead=0;
    xSemaphoreGive(stateMutex);
    client.stop();
    tcpOutbox.clear();
    WiFiClient next=tcp.available();
    if (!next) return;
    client=next; client.setNoDelay(true); rxLine="";
    xSemaphoreTake(stateMutex,portMAX_DELAY); tcpConnected=true; tcpRefreshed=millis(); xSemaphoreGive(stateMutex);
  }
  // Bound work per loop so sensor sampling and watchdog observation cannot starve.
  for (int n=0;n<2048 && client.available();n++) {
    const char c=client.read();
    if (c=='\n') { processTcpLine(); rxLine=""; if (!client.connected()) break; }
    else if (c!='\r') {
      if (rxLine.length()>=MAX_LINE) {
        xSemaphoreTake(stateMutex,portMAX_DELAY); stopLocked(); pointCount=0; xSemaphoreGive(stateMutex);
        tcpError("Line too long"); client.stop(); rxLine=""; break;
      }
      rxLine+=c;
    }
  }
  for (int n=0;n<16 && client.connected() && tcpOutbox.pending()<3600;n++) {
    xSemaphoreTake(stateMutex,portMAX_DELAY);
    if (!wheelCount || tcpForceClose) { xSemaphoreGive(stateMutex); break; }
    const auto sample=wheelQueue[wheelHead];
    wheelHead=(wheelHead+1)%WHEEL_QUEUE_SIZE; wheelCount--;
    xSemaphoreGive(stateMutex);
    char line[220];
    snprintf(line,sizeof(line),
      "{\"omega_L\":%.5f,\"omega_R\":%.5f,\"segment_finished\":%s,\"segment_id\":%lu,\"sample_seq\":%lu,\"dt_ms\":%lu}",
      sample.left,sample.right,sample.finished?"true":"false",(unsigned long)sample.segment,
      (unsigned long)sample.sequence,(unsigned long)sample.elapsed);
    tcpReply(line);
  }
  flushTcp();
}
#if ROBOT_MQTT_ENABLED
bool hexToken(const char *text) {
  if (!text || strlen(text)!=32) return false;
  for (size_t n=0;n<32;n++) if (!isxdigit((unsigned char)text[n])) return false;
  return true;
}
uint64_t mqttWallTime() {
  timeval tv{};
  gettimeofday(&tv,nullptr);
  if (tv.tv_sec<1700000000) return 0; // No verified wall clock yet.
  return (uint64_t)tv.tv_sec*1000+tv.tv_usec/1000;
}
void clearMqttTrajectory() {
  xSemaphoreTake(stateMutex,portMAX_DELAY);
  if (owner==Owner::TcpTrajectory) stopLocked();
  tcpConnected=tcpAuthenticated=tcpForceClose=false;
  pointCount=pointIndex=0; wheelCount=wheelHead=0; segmentFinished=poseInitialized=false;
  tcpLastStartId=tcpActiveSegment=0;
  xSemaphoreGive(stateMutex);
  mqttSid=""; mqttTrajectorySeq=mqttHeartbeatSeq=lastMqttWheel=0;
  mqttBatchTrajectory=false;
}
void mqttMessage(char *topic,byte *payload,unsigned int length) {
  if (!mqttOnline.load() || mqttCommandTopic!=topic || length==0 || length>4096) return;
  mqttDocument.clear();
  if (deserializeJson(mqttDocument,(const char *)payload,length,DeserializationOption::NestingLimit(8)) ||
      !mqttDocument.is<JsonObject>()) return;
  const char *rid=mqttDocument["rid"] | "";
  if (!hexToken(rid) || !keyMatches(String(mqttDocument["key"] | ""))) return;
  const String kind=mqttDocument["kind"] | "";
  const uint64_t issued=mqttDocument["issued_ms"].as<uint64_t>();
  if (kind!="sensors") {
    const uint64_t now=mqttMonotonicMs(),expires=mqttDocument["expires_ms"].as<uint64_t>();
    // Sensor reads bootstrap clock measurement without any motion authority.
    // All mutating requests expire on the ESP32 monotonic clock, not on NTP.
    if (String(mqttDocument["timebase"] | "")!="esp-uptime" || bootId!=String(mqttDocument["boot_id"] | "") ||
        !issued || issued>now || expires<=now || expires<=issued || expires-issued>400) return;
  }
  mqttRid=rid;
  mqttArgs=mqttDocument["body"].as<JsonObjectConst>();
  if (kind=="sensors") handleSensors();
  else if (kind=="manual") handleControl();
  else if (kind=="velocity") handleVelocity();
  else if (kind=="reset") handleReset();
  else if (kind=="trajectory" && !mqttArgs.isNull()) {
    const char *sid=mqttDocument["sid"] | "";
    const String type=mqttArgs["type"] | "";
    const uint32_t sequence=mqttDocument["packet_seq"].as<uint32_t>();
    if (type=="heartbeat" && mqttBatchTrajectory && mqttSid.length() && mqttSid==sid &&
        mqttDocument["heartbeat_seq"].is<uint32_t>()) {
      const uint32_t beat=mqttDocument["heartbeat_seq"].as<uint32_t>();
      if (beat>mqttHeartbeatSeq) {
        xSemaphoreTake(stateMutex,portMAX_DELAY);
        if (tcpConnected && !tcpForceClose) { tcpRefreshed=millis(); mqttHeartbeatSeq=beat; }
        xSemaphoreGive(stateMutex);
      }
    } else if (hexToken(sid) && sequence) {
      if (!mqttSid.length() && type=="params" && sequence==1 && issued>mqttLastSessionIssued) {
        xSemaphoreTake(stateMutex,portMAX_DELAY);
        const bool idle=owner==Owner::None && !pwmLeft && !pwmRight && !gas.blocked(millis());
        if (idle) { tcpConnected=true; tcpRefreshed=millis(); }
        xSemaphoreGive(stateMutex);
        if (idle) { mqttSid=sid; mqttLastSessionIssued=issued; }
      }
      if (mqttSid==sid && (sequence==mqttTrajectorySeq+1 || (type=="stop" && sequence>mqttTrajectorySeq))) {
        mqttTrajectorySeq=sequence;
        if (type=="params" && sequence==1) mqttBatchTrajectory=mqttArgs["mqtt_batch"]==true;
        rxLine=""; serializeJson(mqttArgs,rxLine);
        processTcpLine();
        if (type=="stop") clearMqttTrajectory();
      }
    }
  }
  mqttArgs=JsonObjectConst();
  mqttRid="";
}
void publishMqttWheelBatch() {
  constexpr size_t maxBatch=8;
  WheelSample batch[maxBatch];
  const uint32_t now=millis();
  xSemaphoreTake(stateMutex,portMAX_DELAY);
  if (!wheelCount || tcpForceClose || (!segmentFinished && wheelCount<maxBatch && now-lastMqttWheel<150)) {
    xSemaphoreGive(stateMutex); return;
  }
  const size_t count=wheelCount<maxBatch ? wheelCount : maxBatch;
  for (size_t i=0;i<count;i++) batch[i]=wheelQueue[(wheelHead+i)%WHEEL_QUEUE_SIZE];
  wheelHead=(wheelHead+count)%WHEEL_QUEUE_SIZE; wheelCount-=count;
  xSemaphoreGive(stateMutex);
  lastMqttWheel=now;
  String packed("{\"samples\":["); packed.reserve(1800);
  for (size_t i=0;i<count;i++) {
    char line[220]; batch[i].formatMqtt(line,sizeof(line));
    if (i) packed+=',';
    packed+=line;
  }
  packed+="]}";
  tcpReply(packed,true);
}
void updateMqtt() {
  if (WiFi.status()!=WL_CONNECTED || !mqttWallTime() || !robotMqtt.connected() || !mqttOnline.load()) {
    mqttOnline.store(false);
    if (mqttSid.length()) clearMqttTrajectory();
    if (robotMqtt.connected()) robotMqtt.disconnect();
    if (WiFi.status()!=WL_CONNECTED || !mqttWallTime() || millis()-lastMqttTry<3000) return;
    lastMqttTry=millis();
    const String id=String("drobot-")+ROBOT_MQTT_DEVICE_ID;
    if (!robotMqtt.connect(id.c_str(),ROBOT_MQTT_USERNAME,ROBOT_MQTT_PASSWORD)) return;
    // Change command epoch on every new broker session. Packets retained from
    // earlier sessions cannot move the robot, even if still within their TTL.
    char idText[40]; snprintf(idText,sizeof(idText),"mqtt_%08lx%08lx",(unsigned long)esp_random(),(unsigned long)esp_random());
    bootId=idText;
    if (!robotMqtt.subscribe(mqttCommandTopic.c_str(),0)) { robotMqtt.disconnect(); return; }
    mqttOnline.store(true);
  }
  xSemaphoreTake(stateMutex,portMAX_DELAY);
  const bool closeSession=tcpForceClose || (tcpConnected && thucte::expired(millis(),tcpRefreshed,COMMAND_TIMEOUT));
  xSemaphoreGive(stateMutex);
  if (closeSession) clearMqttTrajectory();
  if (!robotMqtt.loop()) { mqttOnline.store(false); return; }
  if (mqttBatchTrajectory && mqttSid.length() && mqttOnline.load()) { publishMqttWheelBatch(); return; }
  for (int n=0;n<8 && mqttSid.length() && mqttOnline.load();n++) {
    xSemaphoreTake(stateMutex,portMAX_DELAY);
    if (!wheelCount || tcpForceClose) { xSemaphoreGive(stateMutex); break; }
    const WheelSample s=wheelQueue[wheelHead];
    wheelHead=(wheelHead+1)%WHEEL_QUEUE_SIZE; wheelCount--;
    xSemaphoreGive(stateMutex);
    char line[220]; s.formatMqtt(line,sizeof(line));
    tcpReply(line,true);
  }
}
#endif
#if ROBOT_MQTT_ENABLED && ROBOT_MQTT_MONITOR_ENABLED
void publishMonitorTelemetry() {
  if (!mqttOnline.load() || !robotMqtt.connected() || millis()-lastMqttMonitor<5000) return;
  xSemaphoreTake(stateMutex,portMAX_DELAY);
  // If the active trajectory has a queued wheel packet, let it go first.
  const bool congested=wheelCount>=4 || tcpForceClose;
  xSemaphoreGive(stateMutex);
  if (congested) return;
  lastMqttMonitor=millis();
  const String payload=sensorPayload();
  robotMqtt.publish(mqttMonitorTopic.c_str(),payload.c_str(),false);
}
#endif
void setup() {
  Serial.begin(115200);
  for (const uint8_t pin:{L_PWM,L_A,L_B,R_PWM,R_A,R_B}) { pinMode(pin,OUTPUT); digitalWrite(pin,LOW); }
  stateMutex=xSemaphoreCreateMutex();
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  const bool pwmReady=ledcAttach(L_PWM,PWM_HZ,8)&&ledcAttach(R_PWM,PWM_HZ,8);
#else
  const bool pwmReady=ledcSetup(0,PWM_HZ,8)>0&&ledcSetup(1,PWM_HZ,8)>0;
  ledcAttachPin(L_PWM,0); ledcAttachPin(R_PWM,1);
#endif
  if (!stateMutex || !pwmReady) { Serial.println("PWM/mutex failed. Motors disabled."); while (true) delay(1000); }
  stopLocked();
  for (const uint8_t pin:{ENC_L_A,ENC_L_B,ENC_R_A,ENC_R_B}) pinMode(pin,INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(ENC_L_A),encoderLeftISR,CHANGE);
  attachInterrupt(digitalPinToInterrupt(ENC_R_A),encoderRightISR,CHANGE);
  char id[40]; snprintf(id,sizeof(id),"thucte_%08lx%08lx",(unsigned long)esp_random(),(unsigned long)esp_random()); bootId=id;
  dht.begin(); pinMode(MQ2_PIN,INPUT); analogReadResolution(12); analogSetPinAttenuation(MQ2_PIN,ADC_11db);
#if ROBOT_MQTT_ENABLED
  if (!identifier(ROBOT_MQTT_DEVICE_ID) || !robotMqtt.setBufferSize(4608)) {
    Serial.println("Invalid MQTT ID/buffer. Motors disabled."); while (true) delay(1000);
  }
  mqttCommandTopic=String("drobot/robot/v1/")+ROBOT_MQTT_DEVICE_ID+"/command";
  mqttEventTopic=String("drobot/robot/v1/")+ROBOT_MQTT_DEVICE_ID+"/event";
#if ROBOT_MQTT_MONITOR_ENABLED
  mqttMonitorTopic=String("drobot/robot/v1/")+ROBOT_MQTT_DEVICE_ID+"/telemetry";
#endif
  mqttTls.setCACert(ROBOT_MQTT_CA_PEM);
  mqttTls.setHandshakeTimeout(4);
  robotMqtt.setServer(ROBOT_MQTT_HOST,ROBOT_MQTT_PORT);
  robotMqtt.setCallback(mqttMessage);
  robotMqtt.setSocketTimeout(2);
  robotMqtt.setKeepAlive(10);
  configTime(0,0,"pool.ntp.org","time.google.com");
#else
  const char *headers[]={"X-Robot-Key"}; http.collectHeaders(headers,1);
  http.on("/sensors",HTTP_GET,handleSensors);
  http.on("/web/control",HTTP_POST,handleControl);
  http.on("/web/velocity",HTTP_POST,handleVelocity);
  http.on("/web/encoder/reset",HTTP_POST,handleReset);
  http.on("/",HTTP_GET,[]{ http.send(200,"text/plain","thucte-web: HTTP /sensors; authenticated control. Encoder CHANGE-A x2.\n"); });
  http.onNotFound([]{ http.send(404,"text/plain","Not found"); }); // No unauthenticated /cmd.
#endif
  WiFi.mode(ENABLE_AP && !ROBOT_MQTT_ENABLED ? WIFI_AP_STA : WIFI_STA); WiFi.setAutoReconnect(true);
  if (ENABLE_AP && !ROBOT_MQTT_ENABLED) {
    if (strlen(AP_PASSWORD)<12 || !WiFi.softAP(AP_SSID,AP_PASSWORD)) Serial.println("AP disabled: check AP password/config.");
    else { Serial.print("AP IP (local only): "); Serial.println(WiFi.softAPIP()); }
  }
  if (strlen(WIFI_SSID) && strcmp(WIFI_SSID,"YOUR_WIFI_2_4_GHZ")!=0) WiFi.begin(WIFI_SSID,WIFI_PASSWORD);
  if (!ROBOT_MQTT_ENABLED) { http.begin(); if (CONTROL_MODE_TCP) tcp.begin(); }
  lastPidAt=millis();
  if (xTaskCreatePinnedToCore(controlTask,"thucte_control",8192,nullptr,2,nullptr,0)!=pdPASS) {
    stopLocked(); Serial.println("Control task failed. Motors disabled."); while (true) delay(1000);
  }
  Serial.println("Ready. Use i + Enter for IP. Motor power OFF while configuring.");
  if (!MQ2_ADC_WIRING_CONFIRMED) Serial.println("MQ-2 wiring not confirmed: motor commands remain blocked.");
}
void loop() {
  const uint32_t now=millis(); bool showIp=false;
  for (int n=0;n<16&&Serial.available();n++) { const char c=Serial.read(); if (c=='i'||c=='I') showIp=true; }
  if (showIp || now-lastNetworkLog>=5000) {
    lastNetworkLog=now;
    if (WiFi.status()==WL_CONNECTED) {
      Serial.print("STA IP: "); Serial.println(WiFi.localIP());
#if ROBOT_MQTT_ENABLED
      Serial.printf("MQTT %s; time %s; device %s; command clock esp-uptime; trajectory batch v2\n",
        mqttOnline.load()?"connected":"offline",mqttWallTime()?"ready":"waiting",ROBOT_MQTT_DEVICE_ID);
#else
      Serial.print("Sensors: http://"); Serial.print(WiFi.localIP()); Serial.println("/sensors");
#endif
    } else Serial.println("STA not connected. Check Wi-Fi 2.4 GHz / config.h.");
    if (ENABLE_AP && !ROBOT_MQTT_ENABLED) { Serial.print("AP IP (not Internet): "); Serial.println(WiFi.softAPIP()); }
  }
  if (WiFi.status()!=WL_CONNECTED && now-lastWifiRetry>=20000) { lastWifiRetry=now; WiFi.reconnect(); }
  updateSensors();
#if ROBOT_MQTT_ENABLED
  updateMqtt();
#if ROBOT_MQTT_MONITOR_ENABLED
  publishMonitorTelemetry();
#endif
#else
  http.handleClient(); updateTcp();
#endif
  delay(1);
}
