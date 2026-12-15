# thucte-web — nạp để kết nối robot hiện tại với Dashboard

Muốn toàn bộ luồng ESP32 ↔ Backend dùng EMQX, xem
[Hướng dẫn MQTT/TLS](../ROBOT_MQTT.md) và bật `ROBOT_MQTT_ENABLED 1`.
Các bước còn lại của tài liệu này mô tả chế độ LAN HTTP/TCP cũ.

Firmware mới nằm trong `thucte-web/thucte-web.ino`. Không nạp lại
`thucte/thucte.ino` nếu muốn có HTTP `/sensors`.

## 1. Chuẩn bị trước khi nạp

1. **Ngắt nguồn motor**, giữ ESP32 cấp điện qua USB; kê robot để bánh không chạm đất.
2. Mở `thucte-web/config.h` bằng Arduino IDE:
   - `WIFI_SSID`, `WIFI_PASSWORD`: Wi-Fi **2,4 GHz** mà máy chạy Backend truy cập được.
   - `ROBOT_CONTROL_KEY`: phải khớp Backend; tệp đã được tạo từ cấu hình riêng hiện có.
   - `CONTROL_MODE_TCP 1`: dùng **Bản đồ tự hành** mới hoặc GUI Python.
     Dùng `0` nếu chỉ cần điều khiển tay HTTP từ Web.
3. Kiểm tra DHT22 DATA tại GPIO4; MQ-2 AO tại GPIO34; GND chung.
4. **Xác minh điện áp GPIO34 và mạch bảo vệ trước khi cấp nguồn cảm biến**:
   không nối AO có thể lên 5 V trực tiếp vào ESP32. Attenuation ADC và hệ số
   `MQ2_DIVIDER_RATIO` không phải mạch bảo vệ điện áp.
5. `MQ2_ADC_WIRING_CONFIRMED` mặc định `false`: ADC chưa lấy mẫu và **motor bị khóa**.
   Chỉ đổi thành `true` khi đã kiểm tra phần cứng thực tế.
   `MQ2_AO_RATIO_KNOWN` chỉ bật khi biết hệ số chia áp thực; nếu chưa biết,
   hệ thống vẫn đo điện áp GPIO34 nhưng để điện áp AO quy đổi là `null`.

Không gửi `config.h`, mật khẩu, khóa điều khiển hoặc binary chứa các thông tin đó
lên nhóm công khai. File riêng được bỏ qua trong `.gitignore`.

Nếu chưa có `config.h`, chạy từ thư mục dự án:

```powershell
python scripts/setup_thucte_web.py
```

Script chỉ tạo tệp mới nếu chưa tồn tại; không đổi khóa Backend, Wi-Fi cũ,
firmware gốc hoặc dữ liệu lịch sử.

## 2. Biên dịch và nạp bằng Arduino IDE

- Board package: **esp32 by Espressif Systems 3.3.12** đã được kiểm tra biên dịch.
- Chọn board tương ứng ESP32 30-Pin (thường là **ESP32 Dev Module**), đúng cổng COM.
- Cài từ Library Manager:
  - DHT sensor library by Adafruit **1.4.6**;
  - Adafruit Unified Sensor **1.1.15**;
  - ArduinoJson by Benoit Blanchon **6.21.5**.
- Mở `thucte-web.ino`, nhấn Verify rồi Upload khi motor vẫn ngắt nguồn.
- Mở Serial Monitor **115200 baud**. Gõ **i** rồi Enter để xem IP.

Không chạy sketch này bằng cách ghép thêm `.ino` gốc vào cùng thư mục:
Arduino sẽ biên dịch cả hai và trùng `setup()/loop()`.
Không tự nạp binary đã build với cấu hình chưa xác minh.

## 3. IP nào dùng để kết nối Web?

Serial in hai địa chỉ riêng:

- **STA IP (enter this IP in web)**: IP do router cấp, ví dụ `192.168.1.xxx`.
  **Dùng địa chỉ này** khi máy chạy Backend đang ở mạng LAN/router đó.
- **AP IP (local only)**: mặc định `192.168.4.1`, chỉ dùng khi máy tính kết nối
  trực tiếp Wi-Fi `ESP32_MFAC_Robot_WEB`. Mật khẩu AP nằm trong `config.h`,
  không còn dùng mật khẩu ngắn mặc định của sketch gốc.

AP không tự cung cấp Internet. Để giữ Cloudflare Tunnel hoạt động, ưu tiên
ESP32 kết nối router bằng STA và máy tính vẫn có Internet. Nếu máy tính nối AP
robot thì phải có đường Internet khác như Ethernet; firmware không tự chia sẻ mạng.

Trên máy chạy Backend, mở:

```text
http://IP_STA_CUA_ESP32/sensors
```

Phải nhận được JSON. Nhập **IP ESP32**, không nhập IP laptop và không nhập URL
Cloudflare vào ô IP robot. Wi-Fi khách/VLAN/client isolation có thể chặn thiết bị.

## 4. Kết nối Dashboard

1. Chạy Backend mới và Frontend mới sau khi robot đã dừng.
2. Mở **Robot thật — dữ liệu** → mã `ROBOT_01` hoặc mã robot của bạn.
3. Nhập IP STA, cổng HTTP **80**, chu kỳ **200 ms** nếu dùng quỹ đạo.
4. Lưu nguồn và kiểm tra thời điểm nhận mẫu đang thay đổi.
5. Vào **Giám sát chuyển động Robot** → chọn đúng nguồn.
6. Bấm **Nạp tham chiếu theo firmware thucte x2 (chưa lưu)**:

| Thông số danh định | Giá trị |
|---|---|
| r trái/phải | 0,0325 m |
| b = 2L | 0,15 m |
| Encoder | CHANGE trên A, x2 |
| Ticks/vòng | 468,6 |
| Dấu trái/phải | −1 / −1 |
| encoderMode | thucte-http-x2 |

7. Đối chiếu với robot thực, rồi **Lưu hiệu chuẩn & theo dõi robot thật**.
   Cấu hình cũ x1 không bị tự chuyển; Backend từ chối tích phân x2 với cấu hình cũ.
8. Kiểm tra chiều đếm khi đẩy/quay bánh tiến. Chỉ cấp nguồn motor sau khi đã
   xác nhận wiring, ngưỡng gas, chiều motor và có cách ngắt nguồn khẩn cấp.

Nếu nhập ticks hoặc dấu khác `config.h`, endpoint vận tốc sẽ từ chối thay vì
điều khiển sai. Nếu đã đo hiệu chuẩn khác danh định, cập nhật **cả firmware và
cấu hình Web** cho cùng một bộ; không đổi x2 thành x1 chỉ để bỏ thông báo lỗi.

## 5. Hai chế độ điều khiển độc quyền

### Web — CONTROL_MODE_TCP = 0

- HTTP `/sensors` cung cấp DHT22, MQ-2, encoder, PWM và trạng thái.
- `control_protocol = 3`.
- Điều khiển thủ công Web: PWM hai bánh, **không dùng PI cân bánh cũ**.
- Trang **Bản đồ tự hành** mới không dùng chế độ này; chọn TCP nếu cần gửi
  quỹ đạo và các thông số như GUI Python.
- TCP điều khiển không được mở; `GUI.py` không được điều khiển đồng thời.

### GUI TCP — CONTROL_MODE_TCP = 1

- Phải đổi cấu hình, biên dịch và nạp lại khi motor đã ngắt nguồn.
- `control_protocol = 4`: dùng **Bản đồ tự hành** trên Web hoặc GUI Python (chỉ
  một bên kết nối). Điều khiển tay và reset HTTP bị khóa.
- Dùng [Bản đồ tự hành](../TRAJECTORY_AUTONOMY.md) với nguồn robot HTTP 80 đã
  lưu; Backend dùng cùng IP để vào TCP **8888**. Nếu chạy Python, dùng
  `GUI_thucte_web.py` thay vì chạy trực tiếp `GUI.py`:

```powershell
python GUI_thucte_web.py
```

GUI gốc được giữ nguyên. Bộ chuyển tiếp thêm khóa, heartbeat 200 ms và yêu cầu
dừng khi đóng cửa sổ; không ghi khóa vào log. Cần các thư viện Python của GUI
gốc: numpy, scipy, matplotlib, tkinter.
Nhập IP STA hoặc AP đúng mạng máy tính. Khóa lấy từ `backend/.env` trên máy GUI,
phải khớp firmware; không đặt khóa trong mã nguồn GUI công khai.

Pure Pursuit và PID/feedforward trong chế độ TCP thực hiện trên ESP32 theo
công thức của `thucte.ino`; có thêm kiểm tra tham số, giới hạn tốc độ, xác thực,
watchdog và khóa gas. Chặng 2 của đường kín chỉ gửi sau khi firmware báo hoàn
thành chặng 1, không nối chặng mới vào bộ đệm cũ.

## 6. Bảo vệ và giới hạn

- ESP32 không tự chạy sau khởi động, kết nối mạng hoặc nhận heartbeat.
- Watchdog kiểm tra khoảng 10 ms; quá hạn lệnh/heartbeat 700 ms yêu cầu dừng.
  Đây là ngưỡng phần mềm, chưa phải độ trễ dừng vật lý đã đo.
- Mất Wi-Fi/khách TCP, gas cảnh báo, MQ-2 chưa có mẫu hoặc mẫu quá 1 giây sẽ
  khóa/dừng. Luồng điều khiển độc lập với thao tác đọc DHT/HTTP trong vòng lặp.
- Gas cục bộ: hai lần lấy mẫu ADC cao liên tiếp từ 1600 trở lên kích hoạt;
  chỉ nhả khi dưới 1450. Khoảng mất mẫu không được tính thành hai mẫu liên tục.
  `mq2_sampled` chỉ xác nhận có mẫu ADC mới, không tự chẩn đoán heater hoặc dây AO
  còn hoạt động đúng; phải kiểm tra phần cứng độc lập.
- Ngưỡng gas máy chủ và firmware là hai lớp; alarm ESP32 không bị che nếu
  ngưỡng giao diện đặt cao hơn. Cần hiệu chỉnh ngưỡng theo phần cứng; không
  diễn giải ADC/điện áp là ppm, AQI hay chứng nhận không khí an toàn.
- Đảo chiều PWM có khoảng ngắt tối thiểu 20 ms theo phần mềm. Không coi phản
  hồi HTTP ACK là xác nhận bánh đã quay/dừng thực sự.
- Nút reset encoder yêu cầu robot dừng và không có cạnh encoder trong 250 ms.
- TCP dùng hàng đợi JSON có giới hạn và ghi socket không chặn; nhận dạng chặng
  giúp GUI bỏ phản hồi hoàn thành của chặng cũ. Tắc mạng/thiếu heartbeat vẫn có
  thể dừng lượt chạy thay vì cố tiếp tục với dữ liệu cũ.
- Không đo pin trong bản này: các trường pin trả `false/null`, không giả lập %.
- Không công khai trực tiếp cổng 80/8888 của ESP32 lên Internet. Điện thoại từ xa
  truy cập Dashboard qua Tunnel; Backend giữ kết nối LAN tới robot.

## 7. Phân biệt kiểm thử và kiểm nghiệm

- Biên dịch target ESP32 chỉ xác nhận mã/thư viện tương thích; không tự flash.
- Test C++ chạy chính `ThucTeMotion.h` trên máy tính, kiểm tra công thức PID,
  midpoint, vận tốc, giới hạn, gas hysteresis và phép kiểm tra timeout.
- Test Backend dùng payload/HTTP/DB giả để kiểm tra protocol 3/4, bảo toàn lịch sử,
  chặn trộn x1/x2 và khóa điều khiển Web trong chế độ TCP.
- Test GUI dùng socket/GUI giả, không mở cửa sổ hoặc kết nối robot.
- Chưa kiểm nghiệm phần cứng: nguồn, chia áp, chiều dây, nhiệt MQ-2, thông số PID,
  tải CPU/mạng, độ trễ dừng và độ chính xác phải thử trên robot thực.

Kiểm tra lại bằng lệnh (không upload):

```powershell
python scripts/check_thucte_firmware.py
python -m unittest discover -s tests -p test_gui_thucte_web.py
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
```

Script compile dùng cấu hình ví dụ không có mật khẩu thật và biên dịch cả hai
chế độ. Các thư viện dùng để kiểm tra trên máy này nằm riêng trong
`.tools/arduino-user/libraries`; nếu dùng Arduino IDE, cài ba thư viện ở mục 2
vào Library Manager của IDE.
