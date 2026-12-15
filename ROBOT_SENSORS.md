# Đưa dữ liệu robot thật lên web — dựa trên `robot_control_pyqt5.py`

## Cách hoạt động

```text
ESP32 đang chạy esp32_robot_wifi.ino
  └─ GET http://IP_ROBOT/sensors
       └─ Backend Windows → SQLite → Socket.IO authenticated → React
```

Backend đọc cùng endpoint như `SensorWorker` của Python, mặc định **500 ms/lần**.
Không cần bật ứng dụng Python để web nhận số đo. Không thay firmware hoặc yêu cầu MQTT cho nhánh này.
Luồng EMQX/Node-RED và các API telemetry/odometry hiện có vẫn giữ nguyên, hoạt động độc lập.

**Nhánh thu này chỉ giám sát:** không gọi `/cmd`, không gửi lệnh chạy/dừng xe.
Đã có khối điều khiển/reset riêng, cần nạp firmware mới và bật thủ công; xem [ROBOT_CONTROLS.md](ROBOT_CONTROLS.md).
Nút **Ngừng đọc** chỉ dừng thu dữ liệu; nếu đang điều khiển web, mất dữ liệu mới sẽ kích hoạt hủy điều khiển/yêu cầu dừng.

## Chạy và kết nối

Mở PowerShell trong `DRobotExam`:

```powershell
# Khi cập nhật từ bản cũ: dừng Backend và sao lưu SQLite trước.
# Không cần chạy lại migration mỗi lần mở web sau khi đã cập nhật thành công.
npm.cmd run db:migrate
.\start_all.bat
```

1. Mở **http://localhost:5173**, đăng nhập bằng tài khoản hiện tại.
2. Chọn **Robot thật — dữ liệu**.
3. Nhập mã robot, ví dụ `ROBOT_01`.
4. Nhập IP ESP32 đang chạy, chẳng hạn **`10.128.52.179`** bạn đã cung cấp; không nhập `/cmd`,
   không nhập IP laptop thay IP robot. Cổng mặc định **80**.
5. Chu kỳ **500 ms** giống Python, có thể chỉnh **200–5000 ms**. Không tăng tần suất tùy tiện
   nếu robot điều khiển HTTP đang bị trễ; ESP32 dùng chung WebServer với chương trình điều khiển.
6. Bấm **Kết nối / lưu cấu hình**. Chờ trạng thái **Đang nhận dữ liệu** và thời gian nhận mẫu thay đổi.

Lưu cấu hình thành công chưa có nghĩa HTTP đã kết nối thành công. Khi timeout, web hiển thị lỗi,
giữ số đo cũ với nhãn dữ liệu cũ và Backend tự thử lại. Không thay lỗi cảm biến bằng số 0.
Cấu hình được lưu trong SQLite, nguồn đang bật tự tiếp tục khi Backend khởi động lại.
Đăng xuất/đóng trình duyệt không dừng Backend thu dữ liệu; người chưa đăng nhập không được đọc hoặc nhận socket.

## Các trường hiển thị

| Firmware / Python | Trên web |
|---|---|
| `dht_ok`, `temperature_c`, `humidity_pct` | Trạng thái DHT22, °C và %RH; báo lỗi/chưa có mẫu thay vì 0 |
| `mq2_sampled`, `mq2_raw` | Trạng thái phép đo MQ-2, ADC 0–4095 |
| `mq2_adc_voltage` | Điện áp đo tại GPIO34 |
| `pwm_left`, `pwm_right` (tùy firmware) | PWM có dấu thực tế từng motor, không phải vận tốc |
| `balance_trim`, `balance_enabled` (tùy firmware) | Mức bù PWM và trạng thái hỗ trợ PI trong firmware tổng |
| `mq2_ao_voltage` | Điện áp AO quy đổi theo hệ số firmware, không tự hiệu chỉnh phần cứng |
| `battery_enabled`, `battery_valid` | Chưa bật/chưa đấu hoặc phép đo không hợp lệ được hiển thị rõ |
| `battery_voltage`, `battery_percent` | V và % ước tính chỉ khi có phép đo hợp lệ |
| `enc_left`, `enc_right` | Ticks có dấu hai bánh, delta giữa hai mẫu |
| `direction`, `speed` | Hướng lệnh F/B/L/R/S và **PWM 0–255, không phải m/s** |
| `wifi_rssi_dbm`, `uptime_ms` | RSSI dBm và uptime giây |

Phần pin không tự bật `BATTERY_MONITOR_ENABLED` hay giả lập giá trị. Phần trăm pin là ước tính theo
điện áp từ firmware, không phải đo dung lượng/Ah. MQ-2 ADC/điện áp **không phải ppm**.

Ngưỡng MQ-2 mặc định **1600 ADC** chỉ để đối chiếu mặc định trong Python, cần tự hiệu chỉnh;
không phải một ngưỡng an toàn được bảo đảm. Hai mẫu liên tiếp trên/ngang ngưỡng mới bật cảnh báo;
nhả cảnh báo khi thấp hơn ngưỡng − 150 ADC. Mất kết nối hoặc `mq2_sampled=false` không tự xóa
cảnh báo đã có; UI ghi rõ chưa xác nhận hết khí. Giữ trạng thái cảnh báo qua reload/Backend restart.
Không dùng phần mềm này thay thiết bị báo gas/cháy đạt chuẩn. Không thêm giọng Google/gửi số đo tới dịch vụ ngoài.

## Lịch sử và Dashboard môi trường

- Mỗi lần đọc hợp lệ lưu một `RobotSensorSnapshot` đầy đủ, phát `robot:sensors` sau commit.
- Biểu đồ MQ-2 và encoder hiển thị tối đa 300 mẫu/trang; **Xem mẫu cũ hơn** để đọc lịch sử trước.
- Pause biểu đồ không dừng Backend ghi dữ liệu; thông số hiện tại vẫn cập nhật. Resume/Về trực tiếp nạp bù từ DB.
- DHT hợp lệ được chép vào bảng `SensorReading` cũ tối đa **1 mẫu / 2 giây** để phần Tổng quan,
  biểu đồ nhiệt độ/độ ẩm, lịch sử và CSV cũ vẫn dùng được. Khi DHT lỗi không thêm số đo giả.
- Nếu đồng thời gửi DHT cùng mã thiết bị qua MQTT và HTTP, có thể có số đo môi trường trùng thời điểm;
  chọn một nguồn cho cùng robot nếu muốn tránh trùng.
- Timestamp là thời điểm Windows nhận HTTP, vì firmware HTTP không gửi timestamp UTC/NTP cho từng mẫu cảm biến.
- Uptime giảm được coi là reboot/wrap: delta đầu tiên về 0, không tạo bước nhảy. Mất mẫu dài hoặc đổi IP
  cũng lấy lại mốc. Mặc định chỉ thu delta ticks; để tính quỹ đạo từ encoder HTTP thật,
  chọn nguồn và lưu hiệu chuẩn ở **Giám sát chuyển động Robot** như [REAL_ROBOT_WEB.md](REAL_ROBOT_WEB.md).
- Mỗi nguồn mặc định 2 Hz có khoảng 172.800 snapshot/ngày: sao lưu/giám sát dung lượng nếu thu lâu dài.
  Không tự xóa dữ liệu, không có chính sách retention mặc định.

**Không cần chốt 221/224 ticks/vòng để xem các số thô này.** Odometry MQTT/API vẫn giữ cho các robot
không bị liên kết HTTP; không tự áp thông số đo thử hoặc suy ra quỹ đạo mét cho robot thật khi chưa hiệu chuẩn.

## Kết nối mạng và bảo mật

Backend phải truy cập được IP ESP32 giống máy chạy Python. Nếu Python trên một máy khác,
kiểm tra URL `/sensors` ngay trên máy chạy Backend, không chỉ trên điện thoại/laptop khác.
Wi-Fi trường/công ty có thể chia VLAN hoặc bật client isolation dù cùng tên Wi-Fi.
Không cần mở firewall rộng hoặc công khai port 80 của robot ra Internet; ưu tiên mạng LAN riêng tin cậy.

Collector chỉ chấp nhận IPv4 riêng `10/8`, `172.16/12`, `192.168/16`; không chấp nhận hostname,
loopback, địa chỉ metadata/link-local, URL tùy ý hay endpoint điều khiển. Request chỉ là GET `/sensors`,
không theo redirect, không dùng HTTP proxy môi trường, timeout toàn bộ 2500 ms, phản hồi tối đa 64 KB.
Không gửi API Key Backend cho ESP32. Firmware HTTP gốc không có xác thực nên chỉ dùng trên LAN tin cậy.

API mới đều cần cookie đăng nhập:

| Method | API | Nội dung |
|---|---|---|
| GET | `/api/robot-http/sources` | Cấu hình/trạng thái kết nối |
| POST | `/api/robot-http/sources` | `{deviceId,host,port,intervalMs,gasThreshold,enabled}` |
| POST | `/api/robot-http/enabled` | `{deviceId,enabled}` |
| GET | `/api/robot-http/latest?deviceId=ROBOT_01` | Mẫu đầy đủ mới nhất hoặc null |
| GET | `/api/robot-http/history?deviceId=ROBOT_01&limit=300` | Trang gần nhất tăng dần theo ID |

History trả `nextBefore`; truyền `before=nextBefore` để lấy trang cũ hơn. Mỗi trang tối đa 1000 mẫu.
POST còn kiểm tra Origin trong `FRONTEND_ORIGIN`. Tối đa 10 nguồn; một IP/cổng không được gắn hai mã robot.
Socket `robot:http-status` và `robot:sensors` chỉ gửi phòng `authenticated`, dùng cơ chế hết hạn/logout cũ.

## Migration và kiểm tra

Migration `20261028000000_robot_http_sensors` chỉ thêm `RobotHttpSource` và `RobotSensorSnapshot`,
không reset/xóa/sửa bảng cũ. Giữ nguyên `.env`, mật khẩu và API Key hiện tại.
Không chạy `migrate reset`. Nếu Prisma báo EPERM, dừng đúng Backend giữ DLL rồi thử generate lại.

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
```

Test mới kiểm tra trường dữ liệu, missing/null, gas hysteresis, lỗi mạng, reboot, disable/restart,
rollback khi lỗi SQLite, socket sau lưu, đăng nhập/Origin, giới hạn LAN và không theo redirect sang `/cmd`.
Test tự động dùng SQLite tạm và reader/HTTP server giả, không điều khiển hoặc ghi vào robot thật.

Đã chạy TypeScript, build và **25/25 bài test** thành công. Đã kiểm tra giao diện ở khung nhìn
375 px với cả trạng thái đang nhận và mất kết nối, không tràn ngang; kiểm tra Pause/Resume,
giá trị null khi cảm biến lỗi, pin chưa bật/pin hợp lệ và cảnh báo MQ-2 còn giữ khi mất mẫu.
Đã sửa mẫu kiểm tra mã robot để tương thích quy tắc regex `v` của trình duyệt mới.
Các kết quả này xác nhận phần mềm bằng dữ liệu kiểm thử, không thay cho kiểm tra đường mạng tới robot thật.

Các file bổ sung chính: `backend/src/robot-http*.ts`, migration Prisma mới,
`frontend/src/RobotLive.tsx`, `robot-live-api.ts`, `robot-live.css`.
