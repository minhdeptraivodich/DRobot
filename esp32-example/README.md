# ESP32 + DHT22/DHT11

1. Cài **Arduino IDE**, board package **esp32 by Espressif Systems** và thư viện **DHT sensor library by Adafruit** (kèm **Adafruit Unified Sensor**).
2. Sao chép `config.h.example` thành `config.h` trong thư mục này. Điền `WIFI_SSID`, `WIFI_PASSWORD`, `API_KEY` khớp với `backend/.env`, và `SERVER_URL`.
3. Đặt `DHT_PIN` theo chân DATA của cảm biến; `DHT_TYPE` là `DHT22` hoặc `DHT11`. Nối VCC/GND đúng điện áp theo module và dùng điện trở kéo lên DATA nếu cảm biến rời yêu cầu.
4. Trong Arduino IDE mở `esp32-example.ino`, chọn đúng board và cổng COM, nạp code. Mở Serial Monitor tốc độ **115200 baud**.

`SERVER_URL` local phải dùng địa chỉ IP LAN của máy chạy Backend, ví dụ `http://192.168.1.100:3001/api/telemetry`, không dùng `localhost` (trên ESP32, `localhost` là chính nó). ESP32 và máy tính phải cùng mạng Wi-Fi; mở TCP port 3001 trong firewall máy tính nếu cần.

Với HTTPS trên Internet, dùng hostname công khai và cấu hình `ROOT_CA` bằng chứng chỉ CA gốc PEM đáng tin cậy. Sketch sẽ từ chối gửi HTTPS nếu thiếu CA hoặc đồng hồ NTP chưa đồng bộ; mạng phải cho phép truy cập máy chủ NTP.
