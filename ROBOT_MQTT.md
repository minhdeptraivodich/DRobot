# ESP32 ↔ Backend qua MQTT/TLS (EMQX)

**Hướng dẫn cấu hình, nạp firmware và vận hành Dashboard trên Windows**

Chế độ MQTT (protocol 5) chuyển **toàn bộ giao tiếp robot**: DHT22, MQ-2, encoder,
PWM, điều khiển tay, dừng, reset encoder, tham số PID/Pure Pursuit, các chặng
quỹ đạo và hai vận tốc góc. ESP32 không mở HTTP, TCP điều khiển LAN hay SoftAP
trong chế độ này. Trình duyệt vẫn dùng HTTPS/Socket.IO với Backend; tài khoản
MQTT không nằm trong mã React. Không cần Node-RED hoặc chạy `start_mqtt_bridge.bat`
cho firmware tích hợp này.

**Trước khi bắt đầu:** ngắt nguồn motor, chỉ cấp ESP32 qua USB; giữ nguyên
`backend/.env`, cơ sở dữ liệu và hiệu chuẩn hiện có. Mở thư mục `DRobotExam`
làm thư mục làm việc cho các lệnh dưới đây. Tài khoản EMQX không phải tài khoản
đăng nhập Dashboard.

## 1. EMQX

- Deployment: `f5211c21.ala.asia-southeast1.emqxsl.com`, MQTT qua TLS **8883**.
  Tải **CA Certificate** từ màn hình Deployment. Không dùng cổng WebSocket 8084
  cho ESP32/Backend trong cấu hình này.
- Tạo **hai tài khoản khác nhau**, một cho Backend và một cho `ROBOT_01`.
  Dùng tài khoản riêng cho mỗi robot bổ sung. Không cho phép khách ẩn danh.
- Mở deployment **esp32-monitoring** → **Deployment Overview** →
  **MQTT Connection Information** → tải **CA Certificate**. Trong
  **Access Control**, mở mục xác thực (Authentication), thêm hai tài khoản
  MQTT và lưu mật khẩu cục bộ. Ví dụ tên người dùng: `drobot-backend` và
  `drobot-robot01`. Đây chỉ là tên gợi ý; mật khẩu phải riêng biệt.
- Trong **Access Control**, cấp đúng quyền và từ chối tất cả quyền còn lại:

| Tài khoản | Publish | Subscribe |
|---|---|---|
| ESP32 `ROBOT_01` | `drobot/robot/v1/ROBOT_01/event` | `drobot/robot/v1/ROBOT_01/command` |
| Backend | `drobot/robot/v1/+/command` | `drobot/robot/v1/+/event` |

  Với một robot, có thể giới hạn Backend vào topic `ROBOT_01` ở quyền Publish;
  quyền Subscribe cần cho phép đúng bộ lọc `drobot/robot/v1/+/event` mà Backend
  đăng ký. Kiểm tra rule deny mặc định áp dụng đúng. Không dùng chung topic với
  bridge cũ. Không gửi retained command hoặc tái sử dụng ID của robot đang hoạt động.

## 2. Cấu hình ESP32

1. Trong Arduino IDE, cài **esp32 by Espressif Systems 3.3.12** qua Boards
   Manager. Qua Library Manager, cài **PubSubClient 2.8.0**, **ArduinoJson
   6.21.5**, **DHT sensor library 1.4.6** và **Adafruit Unified Sensor 1.1.15**.
   Xem thêm [README firmware](thucte-web/README.md).
2. Sao chép `thucte-web/mqtt_config.h.example` thành `thucte-web/mqtt_config.h`
   nếu chưa có. Bật hiển thị đuôi file trong File Explorer để tránh đặt nhầm
   `mqtt_config.h.txt`. Chỉ sửa file `.h` riêng. Điền các trường sau:

| Trường trong `mqtt_config.h` | Giá trị |
|---|---|
| `ROBOT_MQTT_DEVICE_ID` | `ROBOT_01` |
| `ROBOT_MQTT_HOST` | `f5211c21.ala.asia-southeast1.emqxsl.com` |
| `ROBOT_MQTT_PORT` | `8883` |
| `ROBOT_MQTT_USERNAME` và `ROBOT_MQTT_PASSWORD` | Tài khoản robot, không dùng tài khoản Backend |
| `ROBOT_MQTT_CA_PEM` | Nội dung CA tải từ EMQX; giữ cả dòng BEGIN/END CERTIFICATE |

Giữ cú pháp `R"PEM(` … `)PEM";` có sẵn. Thay **toàn bộ khối chứng chỉ mẫu**
giữa hai dấu này bằng PEM tải từ EMQX, không chèn thêm dòng BEGIN/END trùng.
Không gọi `setInsecure()` để bỏ xác minh TLS.

3. Trong `thucte-web/config.h` đặt `#define ROBOT_MQTT_ENABLED 1`, giữ Wi-Fi,
   khóa `ROBOT_CONTROL_KEY` và hiệu chuẩn encoder hiện có. `CONTROL_MODE_TCP`
   chỉ áp dụng ở chế độ cũ. Không thay xác nhận bảo vệ ADC hoặc ngưỡng MQ-2
   chỉ để kết nối broker.
4. Ngắt nguồn motor trước khi nạp. Mở `thucte-web/thucte-web.ino` trong Arduino
   IDE. Chọn đúng board (thường là **ESP32 Dev Module** với ESP32 30 chân) và
   cổng COM của USB. Bấm **Verify** rồi **Upload**. Không nạp `thucte.ino` gốc.
5. Mở **Serial Monitor** ở **115200 baud**, đợi kết nối rồi nhập `i`. Khi
   thấy `MQTT connected; time ready; device ROBOT_01`, mới chuyển sang kiểm tra
   Dashboard. Wi-Fi ESP32 cần là 2,4 GHz và có Internet, DNS, NTP và cổng
   8883. Bản mới cũng in `command clock esp-uptime`: thời hạn lệnh được tính
   theo đồng hồ chạy của ESP32, không cần khớp giờ Windows tới từng mili giây.
   Không commit `mqtt_config.h`, `config.h` hoặc chia sẻ binary chứa mật khẩu.

## 3. Backend và Dashboard

Thêm/sửa **chỉ** các dòng sau trong `backend/.env` riêng, không chép đè cả tệp:

```dotenv
ROBOT_TRANSPORT=mqtt
ROBOT_MQTT_HOST=f5211c21.ala.asia-southeast1.emqxsl.com
ROBOT_MQTT_PORT=8883
ROBOT_MQTT_USERNAME=<tai-khoan-backend>
ROBOT_MQTT_PASSWORD=<mat-khau-backend>
# Nếu cần CA riêng, dùng đường dẫn tuyệt đối:
# ROBOT_MQTT_CA_PATH=C:/path/to/emqx-ca.pem
```

Giữ `ROBOT_CONTROL_KEY` giống firmware và không đổi `DATABASE_URL`. Dùng mật
khẩu của **Backend** cho `.env`, không dùng mật khẩu robot. Thay các giá trị
trong dấu `<...>` bằng giá trị thật. Nếu dùng `ROBOT_MQTT_CA_PATH`, lưu CA cục bộ
và nhập đường dẫn tuyệt đối. Bật đồng bộ giờ tự động trên Windows.

Khi xe đã dừng, khởi động lại Backend để đọc `.env`. Nếu chạy bản phát triển,
mở **hai cửa sổ PowerShell** trong `DRobotExam` và chạy mỗi cửa sổ một lệnh:

```powershell
# Cửa sổ 1: Backend
npm.cmd run dev:backend

# Cửa sổ 2: Frontend
npm.cmd run dev:frontend
```

Nếu máy chưa có thư viện Node, chạy `npm.cmd install` trước. Mở
`http://localhost:5173`, đăng nhập Dashboard. Nếu dùng bản Web build qua tunnel,
chạy `npm.cmd run build` rồi dùng cách khởi động tunnel/Backend hiện tại.

- Tab **Robot thật**: chọn `ROBOT_01`. Nếu chưa có nguồn, nhập mã đúng như
  firmware và bấm **Lưu mã robot MQTT**; không nhập IP ESP32. Mở mục nâng cao
  và đặt chu kỳ **200–500 ms** khi thử tự hành. Xác nhận trạng thái **Đang nhận
  dữ liệu**, có **mẫu mới** và dòng **MQTT protocol 5**. Kiểm tra DHT22, mẫu
  MQ-2 và encoder với nguồn motor vẫn ngắt.
- **Giám sát chuyển động Robot**: chỉ cần khi muốn tích phân X/Y riêng tại tab
  giám sát. Giữ hiệu chuẩn x2 đã lưu. Nếu còn cấu hình x1, kiểm tra thông số thật,
  chọn tham chiếu **thucte x2** rồi chủ động lưu. Không đổi ticks/dấu chỉ để
  bỏ lỗi hiển thị.
- Lịch sử SQLite, hiệu chuẩn, tuyến đường và bộ thông số Web đã lưu được giữ
  nguyên. Không cần migration. Dashboard và ESP32 có thể ở khác mạng nếu
  cả Backend và ESP32 truy cập được EMQX.
- Với gói có giới hạn lưu lượng, theo dõi mục **Traffic** trong EMQX. Đọc ở
  200–500 ms liên tục cả ngày có thể hết hạn mức; chỉ bật bộ thu nhanh khi
  cần thử xe và chọn **Ngừng đọc** sau khi đã dừng robot.

## 4. Điều khiển tay và tự hành

**Điều khiển tay:** ở tab **Robot thật**, kê bánh khỏi mặt đất, chuẩn bị công
tắc ngắt nguồn, rồi mới cấp nguồn motor. Đặt PWM thấp và **nhấn giữ** nút hướng;
nhả tay để dừng. Bấm **DỪNG / HỦY** nếu cần chấm dứt điều khiển. Quan sát PWM
ESP32 báo về và cả hai bánh; nếu có PWM mà bánh không quay, kiểm tra nguồn
motor và driver trước khi tăng PWM.

**Tự hành:** dừng điều khiển tay trước; không dùng GUI Python cùng lúc. Vào
**Bản đồ & tự hành**, chọn `ROBOT_01` và chờ **ESP32 MQTT sẵn sàng**. Chọn kiểu
đường rồi kéo vẽ ngay. Nếu đổi kích thước, bán kính bo hoặc ô xám, bấm **Lưu bản đồ**
trước khi vẽ. Nếu chỉnh tham số, bấm
**Lưu Pure Pursuit** hoặc **Lưu PID** trước khi bắt đầu. Thao tác lưu không gửi
lệnh motor. Thử trước một đường ngắn, thẳng và thoáng; đặt robot tại điểm đầu
và xoay theo mũi tên đầu đường. Khi khu vực trống và sẵn ngắt nguồn, bấm
**Bắt đầu tự hành**. Xem đồ thị `ω_L`, `ω_R`, độ lệch CTE và trạng thái lượt chạy.
Bấm **DỪNG TỰ HÀNH** nếu cần. Ô xám không phải cảm biến tránh vật cản.

## 5. Xử lý khi không kết nối hoặc không chạy

| Dấu hiệu | Kiểm tra theo thứ tự |
|---|---|
| Tab Robot thật vẫn hỏi IPv4 | Khởi động lại Backend sau khi đặt `ROBOT_TRANSPORT=mqtt`, rồi tải lại Dashboard mới. |
| Serial báo `time waiting` | Kiểm tra Wi-Fi có Internet, DNS và có chặn NTP không. Chưa đồng bộ giờ thì không dùng MQTT để chạy. |
| Serial báo `MQTT offline; time ready` | Kiểm tra broker, cổng 8883, tài khoản robot, CA PEM và quyền Subscribe topic `/command`. |
| Serial đã báo MQTT connected nhưng Web chưa có mẫu | Kiểm tra mã `ROBOT_01`, nguồn đã bật, quyền topic và khóa đồng nhất. Nếu Serial không có `command clock esp-uptime`, nạp firmware MQTT mới và khởi động lại Backend; bản cũ có thể từ chối yêu cầu khi đồng hồ Windows và ESP32 lệch nhau. |
| Web có mẫu tốt nhưng không chạy | Kiểm tra protocol 5, MQ-2 không cảnh báo, robot đang dừng, không có phiên điều khiển khác. Điều khiển tay phải nhấn giữ nút hướng; tự hành cần quỹ đạo hợp lệ và đã lưu các chỉnh sửa. |
| Bị ngắt giữa lượt chạy | Dừng và kiểm tra Wi-Fi/EMQX, mẫu MQ-2, nhật ký lượt chạy và heartbeat. Không tăng thời hạn hay bỏ watchdog để che lỗi. |

Nếu nhật ký báo **quá 1,3 giây không nhận mẫu trạng thái MQTT**, xe dừng vì
mất giám sát, không phải đã tới đích. Bản firmware có `trajectory batch v2`
gộp mẫu vận tốc gửi qua EMQX nhưng vẫn giữ từng mẫu PID và số thứ tự gốc.
Cần khởi động lại Backend mới để dùng chế độ này. Điều kiện dừng khi mất
mẫu, cảnh báo MQ-2 hoặc mất heartbeat vẫn giữ nguyên.

Kiểm tra kết nối từ máy Backend (chỉ đọc trạng thái, không điều khiển motor):

```powershell
Test-NetConnection f5211c21.ala.asia-southeast1.emqxsl.com -Port 8883
curl.exe http://localhost:3001/api/health
```

`TcpTestSucceeded: True` chỉ xác nhận mở được cổng, không xác nhận TLS hoặc
quyền MQTT. `{"status":"ok",...}` chỉ xác nhận API Backend hoạt động; phải kiểm tra
**mẫu mới, protocol 5** trên Dashboard để xác nhận cả đường truyền.

## Hành vi mất mạng

- Backend hỏi trạng thái qua MQTT và chỉ ghi câu trả lời khớp yêu cầu, không
  tái sử dụng mẫu cũ. Dữ liệu chạy tự hành được ESP32 gửi theo từng mẫu PID.
- Lệnh gửi không retain, không xếp hàng gửi lại sau khi mất broker, hết hạn sau
  tối đa 400 ms theo đồng hồ đơn điệu của ESP32. Độ trễ mạng vẫn có thể làm
  gói hết hạn trước khi tới nơi. Lệnh thay đổi trạng thái cần xác nhận ứng dụng. Dùng MQTT QoS 0
  để không thử lại lệnh motor đã cũ; mất gói có thể làm lượt chạy dừng.
- Chốt chặn gồm khóa robot, ID phiên ESP32 đổi sau khi kết nối lại, số thứ tự,
  khóa MQ‑2, nguồn điều khiển độc quyền và watchdog firmware. Khi mất kết nối
  hoặc mất phản hồi, không tự chạy lại. STOP qua Internet không thay thế
  nút ngắt nguồn tại chỗ.
- Trước khi thử trên sàn: kê bánh, giới hạn tốc độ, xác minh dừng khi nhả nút,
  đóng tab, mất Wi‑Fi hoặc mất EMQX. Xác nhận STOP ở mức phần mềm không chứng
  minh bánh đã dừng vật lý.

Để quay về cách cũ, chỉ khi xe đã dừng: đổi `ROBOT_TRANSPORT=http`, nạp firmware
với `ROBOT_MQTT_ENABLED 0` và chọn `CONTROL_MODE_TCP` tương ứng. Không cấu hình
hai đường điều khiển cùng lúc.
