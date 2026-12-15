# Web Server riêng: EMQX → InfluxDB → Dashboard

Đây là Web Dashboard của **máy chủ dữ liệu**, độc lập với Dashboard điều khiển
cổng 3001. Server riêng chạy cổng **3100** và ghi **InfluxDB 2.x** (không ghi vào
SQLite của Dashboard cũ). Server không gửi lệnh MQTT, không dùng khóa điều
khiển robot và trình duyệt không chứa thông tin MQTT/token InfluxDB.

```text
ESP32 ── MQTT/TLS 8883 ── EMQX Serverless ── bộ thu Node.js
                                                ├─ ghi InfluxDB
                                                └─ Web Dashboard đọc InfluxDB
```

Đây là các thành phần Web/DB trong sơ đồ. Broker vẫn là triển khai EMQX Cloud
hiện có; không cài thêm broker trên máy Windows. Camera điện thoại là nguồn
video độc lập; không cần cài ứng dụng di động riêng ngoài IP Webcam.

## 1. Chuẩn bị InfluxDB

1. Cài Node.js 22+ trên máy Windows. Chọn một cách để chạy InfluxDB **2.x có
   Flux** (không dùng InfluxDB 3 cho cấu hình này):

   **Không dùng Docker:** tải bản ZIP Windows x64 từ
   [hướng dẫn cài InfluxDB 2 chính thức](https://docs.influxdata.com/influxdb/v2/install/#windows).
    Kiểm tra SHA‑256 theo trang tải và giải nén. Trên máy Windows đã cài, nhấp
    đúp `DRobotExam\start_influxdb.bat`; launcher không mở thêm nếu InfluxDB
    đã chạy. Có thể kiểm tra tại `http://127.0.0.1:8086/health`.

    Nếu muốn bật thủ công, mở PowerShell tại thư mục chứa `influxd.exe`:

   ```powershell
   .\influxd.exe --http-bind-address 127.0.0.1:8086
   ```

   Giữ cửa sổ này mở. InfluxDB dùng thư mục dữ liệu của tài khoản Windows đang
   chạy nó. Không chạy InfluxDB bằng tài khoản khác nếu muốn dùng cùng dữ liệu.

   **Dùng Docker Desktop:** bật Linux containers (WSL 2), mở PowerShell trong
   `DRobotExam\mqtt-data-server` và chạy:
   ```powershell
   docker compose up -d
   ```

   InfluxDB mặc định chỉ mở tại `http://127.0.0.1:8086`; dữ liệu nằm trong
   volume Docker. Không dùng `docker compose down -v` nếu muốn giữ dữ liệu.
2. Mở `http://127.0.0.1:8086`, tạo tài khoản quản trị InfluxDB, tổ chức `drobot`
   và bucket `robot`. Đặt thời hạn lưu theo nhu cầu.
3. Trong mục **API Tokens** của InfluxDB, tạo **Custom API Token** chỉ có quyền
   **Read và Write** trên bucket `robot`. Chép token vào `.env` riêng của Web
   Server. Không dùng token quản trị tổng nếu không cần.

Nếu dùng InfluxDB có sẵn trên máy khác, đặt URL HTTPS đúng chứng chỉ. Tệp
Compose không cần dùng trong trường hợp đó.

## 2. Quyền MQTT trên EMQX

Tạo thêm tài khoản riêng cho máy chủ dữ liệu (ví dụ `iot_monitor`). Không cần
đổi mật khẩu hay quyền hiện có của `iot_backend` hoặc đổi khóa điều khiển.
Trong **Access Control → Authorization**, cấu hình:

| Tài khoản | Thay đổi |
|---|---|
| ESP32 `ROBOT_01` | Cho phép publish thêm `drobot/robot/v1/ROBOT_01/telemetry`. Giữ nguyên quyền `/event` và `/command` hiện có. |
| `iot_monitor` | Chỉ subscribe `drobot/robot/v1/ROBOT_01/telemetry`; từ chối publish và các topic khác. |

Topic phân biệt chữ hoa/chữ thường. Dùng đúng mã robot đã nạp vào ESP32.

## 3. Bật phát dữ liệu độc lập trên ESP32

Trong `DRobotExam\thucte-web\mqtt_config.h` đang dùng, thêm:

```cpp
#define ROBOT_MQTT_MONITOR_ENABLED 1
```

Giữ `ROBOT_MQTT_ENABLED 1` trong `config.h` và các thiết lập điều khiển hiện có.
**Ngắt nguồn motor**, nạp lại `thucte-web.ino`. Bản này phát một mẫu trên topic
`/telemetry` mỗi khoảng **5 giây** khi kết nối; nếu đang có lô vận tốc chờ gửi,
firmware ưu tiên lô đó. Topic dữ liệu không mang khóa điều khiển.

**Nếu chưa muốn nạp lại:** có thể dùng `MQTT_SOURCE=mirror`, cấp duy nhất quyền
subscribe `drobot/robot/v1/ROBOT_01/event` cho tài khoản giám sát. Lúc đó chỉ
đọc được khi Backend điều khiển hiện tại đang hỏi dữ liệu ESP32. Đây là cách
chạy thử; `push` mới là chế độ độc lập với Backend cũ. Không cần cấp quyền
publish `/command` cho tài khoản giám sát trong cả hai chế độ.

## 4. Cấu hình và chạy Web Server

Trên máy Windows đã cấu hình, nhấp đúp `DRobotExam\quan_ly_du_an.bat` để bật,
tắt hoặc xem trạng thái các dịch vụ. Chọn **1** để bật InfluxDB, hai Web và
Backend, hoặc **3** để bật Web 3100 và InfluxDB. Menu chỉ quản lý dịch vụ nội
bộ khi chọn **1**. Nếu muốn chia sẻ, chọn **4** để mở Cloudflare Quick Tunnel
cho Web 3100, nhận link `HTTPS_URL`, rồi dùng **5** để tắt riêng tunnel.
Link thử thay đổi mỗi lần bật lại, yêu cầu đăng nhập Web, cho xem/tải CSV,
xem camera trực tiếp và nhận diện lửa/khói nếu đã cấu hình. Chỉ được đổi sang
IP camera đã duyệt (xem mục 6); không gửi lệnh robot. Tunnel điều khiển là link riêng ở mục **10** và
yêu cầu đăng nhập Web điều khiển. Menu không dùng ngrok.
Nếu một dịch vụ đang chạy từ cửa sổ khác, menu không
bật trùng và không tự tắt; hãy dùng **Ctrl+C** tại cửa sổ đã mở dịch vụ đó.

Trong thư mục `mqtt-data-server`, chép `.env.example` thành `.env` **nếu chưa
có**. Không chép đè `backend/.env` của Dashboard điều khiển.

- `MQTT_HOST`, `MQTT_PORT=8883`: broker trong EMQX. Điền tài khoản giám sát
  mới vào `MQTT_USERNAME`, `MQTT_PASSWORD`. Nếu máy cần CA riêng, lấy từ EMQX,
  trỏ `MQTT_CA_PATH` vào file PEM. Không tắt kiểm tra TLS.
- `ROBOT_ID=ROBOT_01`, `MQTT_SOURCE=push`: khớp với cấu hình đã cấp quyền.
- `INFLUX_URL`, `INFLUX_ORG`, `INFLUX_BUCKET` và `INFLUX_TOKEN`: dựa vào mục 1.
- Tạo mật khẩu Web riêng bằng lệnh dưới. Chép hai dòng `AUTH_USERNAME` và
  `AUTH_PASSWORD_HASH` mà công cụ in ra vào `.env` của server mới. Khi mở web,
  nhập mật khẩu gốc bạn vừa gõ, không nhập hash.

```powershell
node ..\backend\scripts\create-admin-hash.mjs
npm.cmd ci
npm.cmd start
```

Mở **http://127.0.0.1:3100** trên máy server. Trang hiển thị mã robot, tình
trạng nhận MQTT và ghi InfluxDB, giá trị gần nhất, đồ thị 15 phút/1 giờ/24 giờ.
Để xác nhận lưu thật, **Mẫu cuối đã lưu** phải thay đổi và InfluxDB Explorer
phải thấy measurement `robot_telemetry`. `Đã đăng ký topic` mới xác nhận
subscribe; chưa có nghĩa ESP32 đã gửi hoặc DB đã ghi.
Sau lần cài đặt đầu, cũng có thể nhấp đúp `start_mqtt_data_server.bat` trong
`DRobotExam` để mở đúng server, không dùng `start_data_server.bat` cổng 3001.

`Đọc được` nghĩa là truy vấn InfluxDB thành công, kể cả bucket trống; nếu chưa
có mẫu mới, kiểm tra quyền publish của ESP32 và đúng topic. Nếu trạng thái
`Lỗi ghi dữ liệu`, kiểm tra bucket, tổ chức và quyền **Write** của token.

Để mở từ mạng khác, dùng một hostname HTTPS (ví dụ Cloudflare Tunnel) trỏ
về `http://127.0.0.1:3100`. Server chỉ nghe loopback và yêu cầu đăng nhập
HTTP Basic; **không mở cổng HTTP 3100 hoặc InfluxDB 8086 trực tiếp ra Internet**.

### Chia sẻ bằng ngrok, chỉ dùng tài khoản Web

1. Mở `start_mqtt_data_server.bat`. Cài ngrok và lưu authtoken trên máy chủ
   một lần. Launcher tìm `ngrok.exe` trong `.tools`, thư mục tải mặc định
   `Downloads\ngrok-v3-stable-windows-amd64`, hoặc `PATH`.
2. Tắt phiên ngrok dùng Google OAuth nếu đang chạy, rồi mở
   `start_mqtt_data_tunnel.bat`. Gửi link HTTPS ở dòng **Forwarding**.
   Launcher không dùng hoặc sửa `ngrok-robot.yml` cũ.
3. Cộng sự có thể thấy trang cảnh báo lần đầu của ngrok (**Visit Site**),
   sau đó nhập tài khoản Web 3100. Không cần cài phần mềm hay đăng nhập Google.
   Giữ cửa sổ ngrok mở; `Ctrl+C` tắt link, không tắt Web Server.

Link truy cập được từ Internet nên dùng mật khẩu Web riêng, dài và khó đoán.
Không gửi mật khẩu cùng link trong kênh công khai. Qua tunnel chỉ cho phép đọc,
nên không xóa được CSV; xóa trên máy chủ tại `http://127.0.0.1:3100`.
Launcher không chia sẻ cổng điều khiển 3001.

## 5. Tự động lưu CSV cho từng lượt chạy

Mục **Lịch sử lượt chạy (CSV)** đọc bản xuất từ Backend cổng 3001 chạy trên **cùng
máy**. Mỗi lượt đã kết thúc có mẫu được lưu thành một file, gồm cả lượt cũ trong
SQLite. Khi Backend hoặc Web Server tạm tắt, lượt đã lưu trong SQLite sẽ được lấy
bù khi cả hai chạy lại. Không cần mở trình duyệt hay nạp lại ESP32.

Nếu chưa cấu hình khóa, tạo một khóa riêng bằng `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`.
Thêm `RUN_ARCHIVE_TOKEN=<khóa vừa tạo>` vào **cả hai** file `backend/.env` và
`mqtt-data-server/.env` (chỉ một dòng trong mỗi file). Trong file thứ hai, thêm
`RUN_ARCHIVE_SOURCE_URL=http://127.0.0.1:3001` nếu cần chỉ định cổng Backend
(mặc định là 3001). Không dùng lại mật khẩu Web, MQTT hoặc token InfluxDB.
Khởi động lại hai server khi robot đã dừng an toàn.

- Chọn **Xem** để xem tối đa 60 mẫu đầu, **Tải CSV** để tải đủ dữ liệu, hoặc
  **Xóa** để xóa bản sao lưu. Trong chi tiết có hai mục **Quỹ đạo** và **Cảm
  biến**, mỗi mục có file CSV riêng. Mẫu cảm biến được lấy trong thời gian
  bắt đầu–kết thúc của chính lượt chạy, ưu tiên SQLite và dùng mẫu gốc trong
  InfluxDB nếu SQLite trống. Lượt cũ được bổ sung nếu nguồn còn dữ liệu.
  Xóa không đụng đến dữ liệu gốc. File đã xóa không bị tự sao lưu lại.
- Kho nằm tại `mqtt-data-server/run-archive/`. Web hiển thị dung lượng từng file
  và tổng dung lượng CSV. Không có tự động dọn theo tuổi; nếu sao lưu cả kho,
  giữ luôn các mục ẩn bên trong để bảo toàn trạng thái đồng bộ và xóa.

## 6. Camera điện thoại

1. Cho điện thoại Android và máy Windows vào cùng mạng Wi-Fi. Mở **IP Webcam**
   trên điện thoại, chọn **Start server**. Trên máy Windows, thử mở luồng
   `http://IP_DIEN_THOAI:8080/video` (thay IP/cổng bằng địa chỉ app hiển thị).
2. Thêm vào `mqtt-data-server/.env`, dùng IP LAN thực của điện thoại:

   ```dotenv
   CAMERA_URL=http://192.168.1.50:8080/video
   ```

   Nếu IP Webcam bật đăng nhập (Digest hoặc Basic), đặt thêm `CAMERA_USERNAME` và
   `CAMERA_PASSWORD` riêng. Không dùng lại mật khẩu Web. Để camera tắt, bỏ
   `CAMERA_URL`; telemetry và lịch sử vẫn hoạt động.
3. Khởi động lại riêng `start_mqtt_data_server.bat`. Đăng nhập
   `http://127.0.0.1:3100` và bấm **Mở camera**.

Khi điện thoại đổi Wi-Fi, nhập **IPv4 mới** vào ô **IP camera** trên Web
3100 tại máy chủ rồi nhấn **Lưu IP**. Không cần khởi động lại khi đổi từ
giao diện. IP riêng được lưu trên máy và ưu tiên hơn `CAMERA_URL`; cổng,
đường dẫn `/video` và tài khoản camera giữ nguyên.

Để cho tài khoản giám sát đổi IP từ tunnel, thêm
`CAMERA_TUNNEL_ALLOWED_IPS` vào `mqtt-data-server/.env`: danh sách tối đa 10
địa chỉ IPv4 riêng của camera đã xác minh, phân cách bằng dấu phẩy. Ví dụ:

```dotenv
CAMERA_TUNNEL_ALLOWED_IPS=192.168.1.48,192.168.1.49
```

Khởi động lại Web 3100 và tunnel giám sát. Trên link HTTPS đã đăng nhập,
gõ hoặc chọn IP đã duyệt từ gợi ý rồi bấm **Lưu IP**. Nếu danh sách trống, tunnel chỉ xem
camera; ô đổi IP vẫn dùng được từ Web nội bộ. Nên đặt DHCP reservation cho
điện thoại để IP đã duyệt không được cấp nhầm cho thiết bị khác.

Web chỉ chuyển luồng MJPEG khi có người xem; không lưu hình vào database.
Camera xem được tại máy chủ hoặc qua Quick Tunnel giám sát ở mục **4** sau
khi đăng nhập, không cần đặt `CAMERA_REMOTE=1`. Chỉ chia sẻ link và tài khoản
với người được phép xem. Không mở trực tiếp cổng IP Webcam ra Internet.

## 7. Hiển thị nồng độ khí MQ-2 ước tính

Chỉ bật ppm sau khi có thông số của **mạch thật** và đường đặc tuyến cho
**một loại khí mục tiêu**. Dùng `V_AO = V_ADC × hệ số chia áp`, sau đó tính
`R_s = R_L × (V_CC / V_AO − 1)` và
`ppm = 10^(m × log10(R_s/R_0) + b)`. Hệ số nhân trong công thức điện trở là
điện trở tải `R_L` (Ω), không phải điện áp. Không đổi trực tiếp số đếm ADC
thành ppm theo một tỉ lệ cố định.

Điền các giá trị đã xác minh vào `mqtt-data-server/.env` rồi khởi động lại Web
3100. Để bật ppm trên Web/app điều khiển, điền cùng bộ thông số vào
`backend/.env` và khởi động lại Backend 3001. Backend chỉ áp dụng hiệu chuẩn
cho `MQ2_DEVICE_ID` (mặc định `ROBOT_01`).

| Biến | Giá trị cần điền |
|---|---|
| `MQ2_GAS` | Khí theo đặc tuyến: `LPG`, `PROPANE`, `BUTANE`, `CH4` hoặc `H2`. |
| `MQ2_VCC_VOLTS` | Điện áp thực cấp cho mạch đo của MQ-2 (V). |
| `MQ2_DIVIDER_RATIO` | Tỉ số điện áp tại AO so với tại chân ADC. |
| `MQ2_RL_OHM`, `MQ2_R0_OHM` | Điện trở tải và điện trở tham chiếu đã hiệu chuẩn, theo Ω; `R_0` phải theo cùng mốc với đặc tuyến. |
| `MQ2_CURVE_M`, `MQ2_CURVE_B` | Hệ số cho đúng dạng `log10(ppm) = m × log10(R_s/R_0) + b`. |
| `MQ2_MIN_PPM`, `MQ2_MAX_PPM` | Khoảng áp dụng đã xác minh của đặc tuyến đó. |

Nếu chưa có đủ thông số, Web hiển thị **mức tín hiệu MQ-2 tương đối (%)** trên
thang đầu vào, không phải nồng độ khí. Khi có hiệu chuẩn, Web tính
giá trị ước tính cho mẫu có điện áp hợp lệ, bỏ trống giá trị ngoài khoảng
đặc tuyến. Mẫu cũ hiển thị theo cấu hình hiệu chuẩn hiện hành, vì vậy chỉ
diễn giải chúng nếu dùng cùng cảm biến và cùng mạch. Dữ liệu gốc trong
SQLite, InfluxDB, CSV tải xuống và ngưỡng khóa ADC không thay đổi. Không dùng số
ppm ước tính thay cho thiết bị đo an toàn đã được hiệu chuẩn.

## 8. Nhận diện lửa/khói từ IP Webcam

Mở **Camera trực tiếp → Nhận diện lửa/khói** trên Web 3100, link tunnel giám sát
hoặc app Giám sát sau khi đăng nhập. Chế độ
này lấy các khung hình từ luồng camera đang cấu hình, chạy mô hình trên CPU
và hiển thị khung nhận diện trên chính ảnh được phân tích. Khi phát hiện lớp
`fire`, giao diện hiện cảnh báo đỏ khoảng 5 giây kể từ lần phát hiện cuối;
chỉ nhận diện `smoke` thì không kích hoạt cảnh báo lửa. Nút **Mở camera**
vẫn xem video thường. Chỉ chạy khi người dùng bật; không gửi lệnh cho robot,
không thay đổi cảnh báo MQ-2 và không lưu ảnh. Nhận diện có thể bỏ sót hoặc
báo nhầm, không thay thế thiết bị báo cháy.

- `yolov8n.pt` trong thư mục dự án là trọng số nền COCO, không có lớp lửa
  hoặc khói. Tính năng dùng `best.pt` đã huấn luyện trong
  [kho của Abonia1](https://github.com/Abonia1/YOLOv8-Fire-and-Smoke-Detection)
  (bộ dữ liệu Fire-8 từ Roboflow, CC BY 4.0), đã chuyển sang
  `.tools/fire-model/best.onnx`. Mô hình dùng hai lớp `Fire`, `smoke` và
  bỏ qua lớp `default`.
- Python của máy chủ cần `onnxruntime`, `opencv-python` và `numpy`; có thể
  đặt `FIRE_PYTHON` trong `.env` nếu dùng Python ở đường dẫn riêng. Không
  nạp file `.pt` khi chạy Web. Nếu cần dựng lại ONNX từ trọng số đã xác
  minh, dùng `fire/export_model.py` trong môi trường có PyTorch, Ultralytics
  và ONNX; script kiểm tra checksum và chỉ giải tuần tự bằng `weights_only`.
- Có thể chạy `python mqtt-data-server/fire/worker.py .tools/fire-model/best.onnx --image DUONG_DAN_ANH`
  từ `DRobotExam` để thử ảnh có sẵn, không cần đốt lửa thử và không cần mở camera.
- Nút nhận diện chỉ xuất hiện khi có model ONNX, camera đã cấu hình và
  Dashboard được mở trực tiếp trên máy chủ. Tunnel không chuyển luồng này.
