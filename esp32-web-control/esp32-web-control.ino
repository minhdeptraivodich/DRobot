// Protocol 2: authenticated manual PI control + independent 50 ms wheel velocity PID.
// L298N right OUT1/OUT2: ENA=25 IN1=26 IN2=27; left OUT4/OUT3: ENB=23 IN3=18 IN4=19.
// Encoder left A/B=32/33; right A/B=16/17, x1 RISING A. DHT22=4; MQ-2 AO=34.
// ESP32 Arduino core 3.x; libraries: DHT sensor library + Adafruit Unified Sensor.
#include <WiFi.h>
#include <WebServer.h>
#include <DHT.h>
#include <esp_random.h>
#include <initializer_list>
#include "config.h"
#include "MotorBalance.h"
#include "WheelPid.h"

constexpr uint8_t ENA_RIGHT=25, IN1_RIGHT=26, IN2_RIGHT=27;
constexpr uint8_t ENB_LEFT=23, IN3_LEFT=18, IN4_LEFT=19;
constexpr uint8_t ENC_LEFT_A=32, ENC_LEFT_B=33, ENC_RIGHT_A=16, ENC_RIGHT_B=17;
constexpr uint8_t DHT_PIN=4, MQ2_PIN=34, BATTERY_PIN=35;
constexpr uint32_t COMMAND_TIMEOUT_MS=700, DHT_INTERVAL_MS=2000, MQ2_INTERVAL_MS=200;
constexpr float MQ2_DIVIDER_RATIO=1.0f; // NOT voltage protection; keep/check real wiring.
constexpr bool BATTERY_MONITOR_ENABLED=false;
constexpr float BATTERY_DIVIDER_RATIO=(12000.0f+3300.0f)/3300.0f, BATTERY_CALIBRATION=1.0f;
constexpr float BATTERY_EMPTY_V=9.6f, BATTERY_FULL_V=12.6f;
WebServer server(80);
DHT dht(DHT_PIN,DHT22);
portMUX_TYPE encoderMux=portMUX_INITIALIZER_UNLOCKED;
SemaphoreHandle_t motorMutex=nullptr;
volatile long encLeftCount=0, encRightCount=0;
volatile uint32_t lastEncoderEdgeMs=0;
uint32_t encoderEpoch=0, lastCommandMs=0;
uint64_t lastControlSeq=0;
String bootId, activeWebLease, closedWebLease, lastResetId;
int currentLeft=0,currentRight=0;
MotorBalance motorBalance; // All access, including safety-task PI updates, holds motorMutex.
WheelPid pidLeft(3.5f,63.6f,0),pidRight(1,74.2f,0.2f);
bool velocityMode=false,reversing=false;
uint32_t pidMs=0,reverseUntil=0;
long pidLeftCount=0,pidRightCount=0;
float targetLeft=0,targetRight=0,ticksPerRev=234.3f;
int signLeft=-1,signRight=1;
bool webActive=false, dhtOK=false, mq2Sampled=false, batteryValid=false;
float temperatureC=NAN,humidityPct=NAN,mq2AdcVoltage=0,mq2AoVoltage=0,batteryVoltage=NAN,batteryPercent=NAN;
uint16_t mq2Raw=0;
uint32_t lastDhtMs=0,lastMq2Ms=0,lastBatteryMs=0,lastWifiRetryMs=0,lastWifiLogMs=0;

void IRAM_ATTR isrEncLeft(){
  portENTER_CRITICAL_ISR(&encoderMux);
  encLeftCount += digitalRead(ENC_LEFT_B)==HIGH ? 1 : -1;
  lastEncoderEdgeMs=millis();
  portEXIT_CRITICAL_ISR(&encoderMux);
}
void IRAM_ATTR isrEncRight(){
  portENTER_CRITICAL_ISR(&encoderMux);
  encRightCount += digitalRead(ENC_RIGHT_B)==HIGH ? 1 : -1;
  lastEncoderEdgeMs=millis();
  portEXIT_CRITICAL_ISR(&encoderMux);
}
void encoderSnapshot(long &left,long &right,uint32_t &epoch){
  portENTER_CRITICAL(&encoderMux);
  left=encLeftCount;right=encRightCount;epoch=encoderEpoch;
  portEXIT_CRITICAL(&encoderMux);
}
void writeMotor(uint8_t en,uint8_t a,uint8_t b,int speed){
  speed=constrain(speed,-255,255); ledcWrite(en,0);
  digitalWrite(a,speed>0?HIGH:LOW);digitalWrite(b,speed<0?HIGH:LOW);ledcWrite(en,abs(speed));
}
// The following Locked helpers are only called while holding motorMutex.
void stopLocked(){
  velocityMode=false;reversing=false;pidLeft.reset();pidRight.reset();targetLeft=targetRight=0;
  writeMotor(ENB_LEFT,IN3_LEFT,IN4_LEFT,0);writeMotor(ENA_RIGHT,IN1_RIGHT,IN2_RIGHT,0);
  currentLeft=currentRight=0;
  long left,right;uint32_t epoch;encoderSnapshot(left,right,epoch);
  motorBalance.stop(millis(),left,right);
  if(webActive) closedWebLease=activeWebLease;
  webActive=false;activeWebLease="";
}
void applyWheelPwmLocked(int l,int r){
  if(reversing){if((int32_t)(millis()-reverseUntil)<0)return;reversing=false;}
  if((currentLeft>0&&l<0)||(currentLeft<0&&l>0)||(currentRight>0&&r<0)||(currentRight<0&&r>0)){
    writeMotor(ENB_LEFT,IN3_LEFT,IN4_LEFT,0);writeMotor(ENA_RIGHT,IN1_RIGHT,IN2_RIGHT,0);
    currentLeft=currentRight=0;reversing=true;reverseUntil=millis()+20;return;
  }
  if(l!=currentLeft)writeMotor(ENB_LEFT,IN3_LEFT,IN4_LEFT,l);
  if(r!=currentRight)writeMotor(ENA_RIGHT,IN1_RIGHT,IN2_RIGHT,r);
  currentLeft=l;currentRight=r;
}
void driveLocked(char d,int v){
  if(velocityMode){velocityMode=false;pidLeft.reset();pidRight.reset();}
  long left,right;uint32_t epoch;encoderSnapshot(left,right,epoch);
  if(motorBalance.command(d,v,millis(),left,right))applyWheelPwmLocked(motorBalance.leftPwm(),motorBalance.rightPwm());
}
void updateMotorBalanceLocked(uint32_t now){
  if(velocityMode){
    uint32_t elapsed=now-pidMs;if(elapsed<50)return;
    long left,right;uint32_t epoch;encoderSnapshot(left,right,epoch);
    float dt=elapsed/1000.0f;
    float wl=(left-pidLeftCount)*signLeft*2.0f*PI/(ticksPerRev*dt);
    float wr=(right-pidRightCount)*signRight*2.0f*PI/(ticksPerRev*dt);
    pidMs=now;pidLeftCount=left;pidRightCount=right;
    applyWheelPwmLocked(pidLeft.update(targetLeft,wl,dt),pidRight.update(targetRight,wr,dt));return;
  }
  if(!motorBalance.active())return;
  long left,right;uint32_t epoch;encoderSnapshot(left,right,epoch);
  if(motorBalance.update(now,left,right))applyWheelPwmLocked(motorBalance.leftPwm(),motorBalance.rightPwm());
}
void safetyTask(void*){
  for(;;){
    bool online=WiFi.status()==WL_CONNECTED;
    xSemaphoreTake(motorMutex,portMAX_DELAY);
    uint32_t now=millis();
    if(!online || now-lastCommandMs>COMMAND_TIMEOUT_MS) stopLocked();
    else updateMotorBalanceLocked(now); // PI never refreshes lastCommandMs or revives a stopped lease.
    xSemaphoreGive(motorMutex);vTaskDelay(pdMS_TO_TICKS(10));
  }
}
bool controlAuthorized(){
  const char *key=ROBOT_CONTROL_KEY;
  if(strlen(key)<24 || strcmp(key,"replace-with-your-random-control-key")==0){server.send(503,"application/json","{\"ok\":false,\"error\":\"Configure control key\"}");return false;}
  String supplied=server.header("X-Robot-Key");
  uint8_t mismatch=supplied.length()==strlen(key)?0:1;
  for(size_t i=0;i<strlen(key);i++) mismatch |= (i<supplied.length()?supplied[i]:0)^key[i];
  if(mismatch){server.send(401,"application/json","{\"ok\":false,\"error\":\"Unauthorized\"}");return false;}
  return true;
}
bool unsignedValue(const String &s,uint64_t &n,uint64_t maximum){
  if(!s.length()||s.length()>16)return false;n=0;
  for(size_t i=0;i<s.length();i++){if(s[i]<'0'||s[i]>'9')return false;uint8_t d=s[i]-'0';if(n>(maximum-d)/10)return false;n=n*10+d;}
  return n<=maximum;
}
bool identifier(const String &s){
  if(!s.length()||s.length()>64)return false;
  for(size_t i=0;i<s.length();i++)if(!isalnum((unsigned char)s[i])&&s[i]!='_'&&s[i]!='-')return false;
  return true;
}
void reply(int code,const char *error=nullptr,uint64_t seq=0){
  if(error){server.send(code,"application/json",String("{\"ok\":false,\"error\":\"")+error+"\"}");return;}
  char serial[24];snprintf(serial,sizeof(serial),"%llu",(unsigned long long)seq);
  String json="{\"ok\":true,\"seq\":"+String(serial)+",\"boot_id\":\""+bootId+"\",\"encoder_epoch\":"+String(encoderEpoch)+"}";
  server.sendHeader("Cache-Control","no-store");server.send(code,"application/json",json);
}
void handleWebControl(){
  if(!controlAuthorized())return;
  uint64_t seq,pwm,epoch;
  String lease=server.arg("lease"),direction=server.arg("direction");
  if(!identifier(lease)||direction.length()!=1||!unsignedValue(server.arg("seq"),seq,9007199254740991ULL)||
     !unsignedValue(server.arg("pwm"),pwm,255)||!unsignedValue(server.arg("encoder_epoch"),epoch,4294967295ULL)){
    reply(400,"Invalid command");return;
  }
  char d=direction[0];if(d!='S'&&d!='F'&&d!='B'&&d!='L'&&d!='R'){reply(400,"Invalid direction");return;}
  xSemaphoreTake(motorMutex,portMAX_DELAY);
  // Authorized stop always works, even with an old boot/sequence. Never decreases high-water seq.
  if(d=='S'||pwm==0){
    stopLocked();closedWebLease=lease;if(seq>lastControlSeq)lastControlSeq=seq;
    xSemaphoreGive(motorMutex);reply(200,nullptr,seq);return;
  }
  if(server.arg("boot_id")!=bootId||epoch!=encoderEpoch||seq<=lastControlSeq||closedWebLease==lease||
     (webActive&&activeWebLease!=lease)){
    xSemaphoreGive(motorMutex);reply(409,"Stale boot epoch sequence or closed lease");return;
  }
  lastControlSeq=seq;webActive=true;activeWebLease=lease;lastCommandMs=millis();driveLocked(d,(int)pwm);
  xSemaphoreGive(motorMutex);reply(200,nullptr,seq);
}
void handleEncoderReset(){
  if(!controlAuthorized())return;
  uint64_t seq,epoch;String resetId=server.arg("reset_id");
  if(!identifier(resetId)||!unsignedValue(server.arg("seq"),seq,9007199254740991ULL)||
     !unsignedValue(server.arg("encoder_epoch"),epoch,4294967295ULL)||server.arg("boot_id")!=bootId){reply(400,"Invalid reset request");return;}
  xSemaphoreTake(motorMutex,portMAX_DELAY);
  if(resetId==lastResetId){xSemaphoreGive(motorMutex);reply(200,nullptr,seq);return;}
  if(currentLeft!=0||currentRight!=0||webActive||seq<=lastControlSeq||epoch!=encoderEpoch){
    xSemaphoreGive(motorMutex);reply(409,"Stop motors first or stale reset");return;
  }
  bool quiet;
  portENTER_CRITICAL(&encoderMux);
  quiet=millis()-lastEncoderEdgeMs>=250;
  if(quiet){encLeftCount=0;encRightCount=0;encoderEpoch++;}
  portEXIT_CRITICAL(&encoderMux);
  if(quiet){lastControlSeq=seq;lastResetId=resetId;motorBalance.stop(millis(),0,0);}
  xSemaphoreGive(motorMutex);
  if(!quiet){reply(409,"Wheels still moving wait and retry");return;}
  reply(200,nullptr,seq);
}
bool floatArg(const char *name,float &out,float lo,float hi){
  String text=server.arg(name);char *end=nullptr;out=strtof(text.c_str(),&end);
  return text.length()>0&&end&&*end=='\0'&&isfinite(out)&&out>=lo&&out<=hi;
}
void handleVelocity(){
  if(!controlAuthorized())return;
  uint64_t seq,epoch;float left,right,ticks,sl,sr;String lease=server.arg("lease");
  if(!identifier(lease)||!unsignedValue(server.arg("seq"),seq,9007199254740991ULL)||
    !unsignedValue(server.arg("encoder_epoch"),epoch,4294967295ULL)||
    !floatArg("omega_left",left,-22,22)||!floatArg("omega_right",right,-22,22)||
    !floatArg("ticks",ticks,1,100000)||!floatArg("sign_left",sl,-1,1)||!floatArg("sign_right",sr,-1,1)||
    fabsf(sl)!=1||fabsf(sr)!=1){reply(400,"Invalid velocity command");return;}
  xSemaphoreTake(motorMutex,portMAX_DELAY);
  if(server.arg("boot_id")!=bootId||epoch!=encoderEpoch||seq<=lastControlSeq||closedWebLease==lease||
    (webActive&&activeWebLease!=lease)){
    xSemaphoreGive(motorMutex);reply(409,"Stale velocity lease");return;
  }
  if(velocityMode&&(ticks!=ticksPerRev||(int)sl!=signLeft||(int)sr!=signRight)){
    xSemaphoreGive(motorMutex);reply(409,"Stop before calibration change");return;
  }
  if(!velocityMode){
    long l,r;uint32_t e;encoderSnapshot(l,r,e);motorBalance.stop(millis(),l,r);
    pidLeft.reset();pidRight.reset();pidLeftCount=l;pidRightCount=r;pidMs=millis();
  }
  velocityMode=true;ticksPerRev=ticks;signLeft=(int)sl;signRight=(int)sr;
  targetLeft=left;targetRight=right;webActive=true;activeWebLease=lease;lastControlSeq=seq;lastCommandMs=millis();
  xSemaphoreGive(motorMutex);reply(200,nullptr,seq);
}
void handleLegacyCommand(){
  if(!ALLOW_LEGACY_HTTP_CONTROL){reply(403,"Legacy cmd disabled use authenticated web control");return;}
  String d=server.arg("d");d.toUpperCase();uint64_t pwm;
  String speed=server.hasArg("v")?server.arg("v"):String("180");
  if(d.length()!=1||!unsignedValue(speed,pwm,255)||String("FBLRS").indexOf(d[0])<0){
    xSemaphoreTake(motorMutex,portMAX_DELAY);stopLocked();xSemaphoreGive(motorMutex);reply(400,"Invalid legacy command");return;
  }
  xSemaphoreTake(motorMutex,portMAX_DELAY);
  if(webActive&&d!="S"){xSemaphoreGive(motorMutex);reply(409,"Web controller active");return;}
  if(d=="S"||pwm==0)stopLocked();else{driveLocked(d[0],(int)pwm);lastCommandMs=millis();}
  xSemaphoreGive(motorMutex);server.send(200,"text/plain","OK");
}
void updateSensors(){
  uint32_t now=millis();
  if(BATTERY_MONITOR_ENABLED&&now-lastBatteryMs>=1000){
    lastBatteryMs=now;analogReadMilliVolts(BATTERY_PIN);uint32_t sum=0;
    for(int i=0;i<16;i++)sum+=analogReadMilliVolts(BATTERY_PIN);
    float measured=sum/16.0f/1000.0f*BATTERY_DIVIDER_RATIO*BATTERY_CALIBRATION;
    batteryValid=measured>=7.5f&&measured<=13.0f;
    if(batteryValid){batteryVoltage=isnan(batteryVoltage)?measured:0.8f*batteryVoltage+0.2f*measured;
      batteryPercent=constrain(100.0f*(batteryVoltage-BATTERY_EMPTY_V)/(BATTERY_FULL_V-BATTERY_EMPTY_V),0.0f,100.0f);
    }else{batteryVoltage=NAN;batteryPercent=NAN;}
  }
  if(now-lastMq2Ms>=MQ2_INTERVAL_MS){
    lastMq2Ms=now;uint32_t raw=0,mv=0;
    for(int i=0;i<8;i++){raw+=analogRead(MQ2_PIN);mv+=analogReadMilliVolts(MQ2_PIN);}
    mq2Raw=raw/8;mq2AdcVoltage=mv/8.0f/1000.0f;mq2AoVoltage=mq2AdcVoltage*MQ2_DIVIDER_RATIO;mq2Sampled=true;
  }
  if(now-lastDhtMs>=DHT_INTERVAL_MS){
    lastDhtMs=now;float h=dht.readHumidity(),t=dht.readTemperature();dhtOK=!isnan(h)&&!isnan(t);
    humidityPct=dhtOK?h:NAN;temperatureC=dhtOK?t:NAN;
    long l,r;uint32_t e;encoderSnapshot(l,r,e);
    Serial.printf("DHT22: %.1f C | %.1f %% | MQ2 ADC: %u | ENC L/R: %ld / %ld | epoch: %lu\n",temperatureC,humidityPct,mq2Raw,l,r,(unsigned long)e);
  }
}
void handleSensors(){
  long l,r;uint32_t e;encoderSnapshot(l,r,e);
  xSemaphoreTake(motorMutex,portMAX_DELAY);
  char direction=velocityMode?'F':motorBalance.direction();int speed=velocityMode?max(abs(currentLeft),abs(currentRight)):motorBalance.basePwm();uint64_t seq=lastControlSeq;
  int leftPwm=currentLeft,rightPwm=currentRight;float trim=motorBalance.trim();bool balanceEnabled=!velocityMode;
  xSemaphoreGive(motorMutex);
  char serial[24];snprintf(serial,sizeof(serial),"%llu",(unsigned long long)seq);
  String json;json.reserve(1000);
  json="{\"dht_ok\":"+String(dhtOK?"true":"false");
  json+=",\"temperature_c\":"+(dhtOK?String(temperatureC,1):String("null"));
  json+=",\"humidity_pct\":"+(dhtOK?String(humidityPct,1):String("null"));
  json+=",\"mq2_sampled\":"+String(mq2Sampled?"true":"false");json+=",\"mq2_raw\":"+String(mq2Raw);
  json+=",\"mq2_adc_voltage\":"+String(mq2AdcVoltage,3);json+=",\"mq2_ao_voltage\":"+String(mq2AoVoltage,3);
  json+=",\"battery_enabled\":"+String(BATTERY_MONITOR_ENABLED?"true":"false");
  json+=",\"battery_valid\":"+String(batteryValid?"true":"false");
  json+=",\"battery_voltage\":"+(batteryValid?String(batteryVoltage,2):String("null"));
  json+=",\"battery_percent\":"+(batteryValid?String(batteryPercent,0):String("null"));
  json+=",\"enc_left\":"+String(l);json+=",\"enc_right\":"+String(r);
  json+=",\"pwm_left\":"+String(leftPwm)+",\"pwm_right\":"+String(rightPwm);
  json+=",\"balance_trim\":"+String(trim,2)+",\"balance_enabled\":"+String(balanceEnabled?"true":"false");
  json+=",\"direction\":\""+String(direction)+"\",\"speed\":"+String(speed);
  json+=",\"wifi_rssi_dbm\":"+String(WiFi.RSSI())+",\"uptime_ms\":"+String(millis());
  json+=",\"boot_id\":\""+bootId+"\",\"encoder_epoch\":"+String(e)+",\"control_protocol\":2,\"web_control_seq\":"+String(serial)+"}";
  server.sendHeader("Cache-Control","no-store");server.send(200,"application/json",json);
}
void setup(){
  Serial.begin(115200);
  for(uint8_t p:{ENA_RIGHT,ENB_LEFT,IN1_RIGHT,IN2_RIGHT,IN3_LEFT,IN4_LEFT}){pinMode(p,OUTPUT);digitalWrite(p,LOW);}
  motorMutex=xSemaphoreCreateMutex();
  if(!motorMutex||!ledcAttach(ENA_RIGHT,1000,8)||!ledcAttach(ENB_LEFT,1000,8)){Serial.println("PWM/mutex error; motors disabled. Requires ESP32 core 3.x.");while(true)delay(1000);}
  for(uint8_t p:{ENC_LEFT_A,ENC_LEFT_B,ENC_RIGHT_A,ENC_RIGHT_B})pinMode(p,INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(ENC_LEFT_A),isrEncLeft,RISING);attachInterrupt(digitalPinToInterrupt(ENC_RIGHT_A),isrEncRight,RISING);
  char id[40];snprintf(id,sizeof(id),"boot_%08lx%08lx",(unsigned long)esp_random(),(unsigned long)esp_random());bootId=id;
  dht.begin();pinMode(MQ2_PIN,INPUT);analogReadResolution(12);analogSetPinAttenuation(MQ2_PIN,ADC_11db);
  if(BATTERY_MONITOR_ENABLED){pinMode(BATTERY_PIN,INPUT);analogSetPinAttenuation(BATTERY_PIN,ADC_11db);}
  const char *headers[]={"X-Robot-Key"};server.collectHeaders(headers,1);
  server.on("/sensors",HTTP_GET,handleSensors);server.on("/cmd",HTTP_GET,handleLegacyCommand);
  server.on("/web/control",HTTP_POST,handleWebControl);server.on("/web/encoder/reset",HTTP_POST,handleEncoderReset);
  server.on("/web/velocity",HTTP_POST,handleVelocity);
  server.on("/",HTTP_GET,[]{server.send(200,"text/plain","ESP32 web control v1 + encoder PI balance. Read /sensors. Control/reset require POST and X-Robot-Key.\n");});
  server.onNotFound([]{server.send(404,"text/plain","Not found");});
  // Independent watchdog can stop motors even if WebServer/DHT blocks the main loop.
  if(xTaskCreatePinnedToCore(safetyTask,"motor_safety",4096,nullptr,2,nullptr,0)!=pdPASS){Serial.println("Safety task error; refusing to start.");while(true)delay(1000);}
  WiFi.mode(WIFI_STA);WiFi.setAutoReconnect(true);WiFi.begin(WIFI_SSID,WIFI_PASSWORD);server.begin();
  Serial.println("Web firmware ready. Type i + Enter for IP. Keep motor power disconnected while configuring.");
}
void loop(){
  uint32_t now=millis();bool online=WiFi.status()==WL_CONNECTED;bool requested=false;
  for(int i=0;i<16&&Serial.available();i++){char c=(char)Serial.read();if(c=='i'||c=='I')requested=true;}
  if(requested||now-lastWifiLogMs>=5000){lastWifiLogMs=now;if(online){Serial.print("Robot IP: ");Serial.println(WiFi.localIP());Serial.print("Cam bien: http://");Serial.print(WiFi.localIP());Serial.println("/sensors");}else Serial.println("Waiting for Wi-Fi 2.4 GHz");}
  if(!online&&now-lastWifiRetryMs>=20000){lastWifiRetryMs=now;WiFi.reconnect();}
  if(online)server.handleClient();updateSensors();delay(1);
}
