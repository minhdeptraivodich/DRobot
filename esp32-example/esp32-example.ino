#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <DHT.h>
#include <math.h>
#include <time.h>
#include "config.h"

DHT dht(DHT_PIN, DHT_TYPE);
const unsigned long SEND_INTERVAL_MS = 5000;
const unsigned long WIFI_RETRY_MS = 5000;
unsigned long lastSend = 0;
unsigned long lastWifiAttempt = 0;

void connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  unsigned long now = millis();
  if (lastWifiAttempt != 0 && now - lastWifiAttempt < WIFI_RETRY_MS) return;
  lastWifiAttempt = now;
  Serial.print("Connecting to Wi-Fi: ");
  Serial.println(WIFI_SSID);
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void sendReading(float temperature, float humidity) {
  String url = SERVER_URL;
  bool secure = url.startsWith("https://");
  if (secure && strlen(ROOT_CA) == 0) {
    Serial.println("HTTPS requires ROOT_CA in config.h");
    return;
  }
  if (secure && time(nullptr) < 1700000000) {
    Serial.println("Waiting for NTP clock before HTTPS request");
    return;
  }

  String payload = "{\"device_id\":\"" + String(DEVICE_ID) +
                   "\",\"temperature\":" + String(temperature, 1) +
                   ",\"humidity\":" + String(humidity, 1) + "}";
  HTTPClient http;
  http.setConnectTimeout(5000);
  http.setTimeout(8000);
  int status = -1;

  if (secure) {
    WiFiClientSecure client;
    client.setCACert(ROOT_CA);
    if (http.begin(client, url)) {
      http.addHeader("Content-Type", "application/json");
      http.addHeader("x-api-key", API_KEY);
      status = http.POST(payload);
      Serial.printf("HTTPS status: %d\n", status);
      if (status < 200 || status >= 300) Serial.println(http.getString());
      http.end();
    } else Serial.println("HTTPS begin failed");
  } else {
    WiFiClient client;
    if (http.begin(client, url)) {
      http.addHeader("Content-Type", "application/json");
      http.addHeader("x-api-key", API_KEY);
      status = http.POST(payload);
      Serial.printf("HTTP status: %d\n", status);
      if (status < 200 || status >= 300) Serial.println(http.getString());
      http.end();
    } else Serial.println("HTTP begin failed");
  }
  Serial.printf("T=%.1f C, H=%.1f %%RH\n", temperature, humidity);
}

void setup() {
  Serial.begin(115200);
  dht.begin();
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  connectWifi();
}

void loop() {
  connectWifi();
  unsigned long now = millis();
  if (lastSend != 0 && now - lastSend < SEND_INTERVAL_MS) return;
  lastSend = now;
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("Wi-Fi unavailable; waiting for reconnect");
    return;
  }
  float temperature = dht.readTemperature();
  float humidity = dht.readHumidity();
  if (!isfinite(temperature) || !isfinite(humidity) || humidity < 0 || humidity > 100) {
    Serial.println("Invalid sensor reading; skipped");
    return;
  }
  sendReading(temperature, humidity);
}
