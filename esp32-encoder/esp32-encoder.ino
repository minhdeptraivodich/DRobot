#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <driver/gpio.h>
#include <sys/time.h>
#include "config.h"

#if ENCODER_LEFT_A < 0 || ENCODER_LEFT_B < 0 || ENCODER_RIGHT_A < 0 || ENCODER_RIGHT_B < 0
#error "Configure all four encoder GPIO pins in config.h for your actual hardware."
#endif
static_assert(ENCODER_SEND_INTERVAL_MS >= 50 && ENCODER_SEND_INTERVAL_MS <= 200, "Use 5..20 Hz");
static_assert(ENCODER_LEFT_A != ENCODER_LEFT_B && ENCODER_LEFT_A != ENCODER_RIGHT_A && ENCODER_LEFT_A != ENCODER_RIGHT_B && ENCODER_LEFT_B != ENCODER_RIGHT_A && ENCODER_LEFT_B != ENCODER_RIGHT_B && ENCODER_RIGHT_A != ENCODER_RIGHT_B, "Encoder GPIO pins must be distinct");

WiFiClientSecure tls;
PubSubClient mqtt(tls);
portMUX_TYPE encoderMux = portMUX_INITIALIZER_UNLOCKED;
volatile int64_t leftTicks = 0, rightTicks = 0;
volatile uint8_t leftState = 0, rightState = 0;
// Both A and B edges: quadrature x4. Invalid transitions are ignored.
DRAM_ATTR const int8_t transitions[16] = {0,-1,1,0, 1,0,0,-1, -1,0,0,1, 0,1,-1,0};
char streamId[80];
uint64_t sequenceNumber = 0;
int64_t lastTimestampMs = 0;
unsigned long lastSend = 0, lastWifiTry = 0, lastMqttTry = 0;

uint8_t IRAM_ATTR readPair(int a, int b) {
  return (gpio_get_level((gpio_num_t)a) << 1) | gpio_get_level((gpio_num_t)b);
}
void IRAM_ATTR leftISR() {
  portENTER_CRITICAL_ISR(&encoderMux);
  uint8_t state = readPair(ENCODER_LEFT_A, ENCODER_LEFT_B);
  leftTicks += transitions[(leftState << 2) | state]; leftState = state;
  portEXIT_CRITICAL_ISR(&encoderMux);
}
void IRAM_ATTR rightISR() {
  portENTER_CRITICAL_ISR(&encoderMux);
  uint8_t state = readPair(ENCODER_RIGHT_A, ENCODER_RIGHT_B);
  rightTicks += transitions[(rightState << 2) | state]; rightState = state;
  portEXIT_CRITICAL_ISR(&encoderMux);
}
void newStream() {
  snprintf(streamId, sizeof(streamId), "boot_%012llx_%08lx%08lx", (unsigned long long)ESP.getEfuseMac(), (unsigned long)esp_random(), (unsigned long)esp_random());
  sequenceNumber = 0;
  // Call newStream whenever firmware explicitly resets either counter, not only on boot.
}
void setup() {
  Serial.begin(115200);
  pinMode(ENCODER_LEFT_A, ENCODER_INPUT_MODE); pinMode(ENCODER_LEFT_B, ENCODER_INPUT_MODE);
  pinMode(ENCODER_RIGHT_A, ENCODER_INPUT_MODE); pinMode(ENCODER_RIGHT_B, ENCODER_INPUT_MODE);
  leftState = readPair(ENCODER_LEFT_A, ENCODER_LEFT_B); rightState = readPair(ENCODER_RIGHT_A, ENCODER_RIGHT_B);
  attachInterrupt(digitalPinToInterrupt(ENCODER_LEFT_A), leftISR, CHANGE);
  attachInterrupt(digitalPinToInterrupt(ENCODER_LEFT_B), leftISR, CHANGE);
  attachInterrupt(digitalPinToInterrupt(ENCODER_RIGHT_A), rightISR, CHANGE);
  attachInterrupt(digitalPinToInterrupt(ENCODER_RIGHT_B), rightISR, CHANGE);
  newStream();
  WiFi.mode(WIFI_STA); WiFi.setAutoReconnect(true); WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  tls.setCACert(MQTT_ROOT_CA); tls.setTimeout(3000);
  mqtt.setServer(MQTT_HOST, MQTT_PORT); mqtt.setBufferSize(768); mqtt.setSocketTimeout(3); mqtt.setKeepAlive(15);
  Serial.println("Encoder x4 monitoring only; no motor-control GPIO is changed.");
}
void loop() {
  unsigned long now = millis();
  if (WiFi.status() != WL_CONNECTED) {
    if (now - lastWifiTry > 5000) { lastWifiTry = now; WiFi.reconnect(); }
    return;
  }
  struct timeval tv; gettimeofday(&tv, nullptr);
  if (tv.tv_sec < 1700000000 || strlen(MQTT_ROOT_CA) == 0) return; // No insecure TLS fallback.
  if (!mqtt.connected()) {
    if (now - lastMqttTry > 5000) { lastMqttTry = now; mqtt.connect(streamId, MQTT_USERNAME, MQTT_PASSWORD); }
    return;
  }
  mqtt.loop();
  if (now - lastSend < ENCODER_SEND_INTERVAL_MS) return;
  lastSend = now;
  int64_t timestampMs = (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000;
  if (timestampMs <= lastTimestampMs) return; // NTP backward step: wait, never publish decreasing timestamps.
  int64_t left, right;
  portENTER_CRITICAL(&encoderMux); left = leftTicks; right = rightTicks; portEXIT_CRITICAL(&encoderMux);
  const int64_t safe = 9007199254740991LL;
  if (left > safe || left < -safe || right > safe || right < -safe || sequenceNumber >= (uint64_t)safe) return;
  struct tm utc; time_t seconds = tv.tv_sec; gmtime_r(&seconds, &utc);
  char iso[32], prefix[24]; strftime(prefix, sizeof(prefix), "%Y-%m-%dT%H:%M:%S", &utc);
  snprintf(iso, sizeof(iso), "%s.%03ldZ", prefix, (long)(tv.tv_usec / 1000));
  char body[512];
  snprintf(body, sizeof(body), "{\"device_id\":\"%s\",\"session_id\":\"%s\",\"timestamp\":\"%s\",\"sequence\":%llu,\"encoder_left\":%lld,\"encoder_right\":%lld,\"source\":\"device\"}", ROBOT_DEVICE_ID, streamId, iso, (unsigned long long)sequenceNumber++, (long long)left, (long long)right);
  lastTimestampMs = timestampMs;
  // PubSubClient publishes QoS 0, non-retained. Sequence may have gaps after loss.
  // A successful publish is NOT an acknowledgement that SQLite saved the sample.
  if (!mqtt.publish(MQTT_ENCODER_TOPIC, body, false)) Serial.println("MQTT publish failed; no offline backlog");
}
