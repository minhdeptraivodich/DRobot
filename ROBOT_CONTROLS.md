# Reset hai encoder về 0 và điều khiển robot trên web

## 1. Cần nạp firmware mới một lần

Sketch cũ chỉ có `/cmd` và `/sensors`, chưa có lệnh reset encoder thật. Bản mới nằm tại:

**`esp32-web-control/esp32-web-control.ino`**

Đây là **firmware tổng**: điều khiển web/reset có xác thực, cảm biến, watchdog và PI
cân bằng hai bánh được ghép từ `esp32_robot_wifihuy.ino` bạn đã thử.
Không ghi đè hai file gốc trong `esp32_robot_wifi/` và `esp32_robot_wifihuy/`.
Giữ `MotorBalance.h` cùng thư mục với `.ino`; Arduino IDE sẽ biên dịch cùng sketch.
Giữ encoder x1, chân trái 32/33, phải 16/17, L298N phải 25/26/27, trái 23/18/19,
DHT22 chân 4, MQ-2 chân 34. Giữ phép đo pin tắt mặc định, không tự thay mạch điện/chia áp.

### Sơ đồ chân theo đúng file đã gửi

| Bộ phận | Chân ESP32 | Kết nối |
|---|---|---|
| Motor phải — L298N OUT1/OUT2 | 25 / 26 / 27 | ENA / IN1 / IN2 |
| Motor trái — L298N OUT4/OUT3 | 23 / 18 / 19 | ENB / IN3 / IN4; giữ thứ tự dây motor đã thử |
| Encoder trái | 32 / 33 | A (vàng) / B (xanh lá) |
| Encoder phải | 16 / 17 | A (vàng) / B (xanh lá) |
| DHT22 | 4 | DATA |
| MQ-2 | 34 | AO qua mạch bảo đảm điện áp GPIO không quá mức cho ESP32 |
| Đo pin (mặc định tắt) | 35 | Chỉ đấu qua chia áp đúng thiết kế, không đưa 12 V vào GPIO |

Nguồn motor cấp riêng cho L298N, **GND ESP32/L298N/encoder phải nối chung**.
Không cấp motor từ cổng 3.3 V/USB ESP32. Nếu điều khiển PWM qua ENA/ENB, kiểm tra
jumper enable của module theo đúng cấu hình đã thử, không để chân PWM bị nối cứng vào 5 V.
Không đưa tín hiệu encoder/AO 5 V trực tiếp vào GPIO ESP32; kiểm tra mức điện áp và chuyển mức nếu cần.

Trên máy này đã tạo **`esp32-web-control/config.h`** riêng, lấy thông tin Wi-Fi từ file gốc;
đồng thời thêm khóa riêng `ROBOT_CONTROL_KEY` vào `backend/.env`, không đổi mật khẩu đăng nhập/API Key cũ.
Hai khóa đã đồng bộ. Không cần chép khóa vào React, không gửi các file này cho người khác.
Lần ghép PI này **không thay Wi-Fi/khóa đang có trong `config.h`** bằng thông tin riêng trong file mới gửi.

1. **Ngắt nguồn motor hoặc kê chắc hai bánh khỏi mặt đất trước khi nạp/thử.**
2. Mở `esp32-web-control.ino` trong Arduino IDE.
3. Chọn board **ESP32 Dev Module**, ESP32 Arduino core **3.x**, đúng COM.
4. Cần thư viện **DHT sensor library** và **Adafruit Unified Sensor** như sketch cũ.
5. Kiểm tra `config.h`, rồi **Upload**. Không nạp nhầm sketch encoder chỉ giám sát.
6. Mở Serial Monitor **115200 baud**, gõ **i** + Enter để lấy IP sau khi nạp.
7. Nếu IP đổi, cập nhật IP trên web. Đừng mặc định IP trước đó còn đúng sau reboot/đổi Wi-Fi.

Đã biên dịch thành công với ESP32 core **3.3.5**, FQBN `esp32:esp32:esp32`.
**Chưa tự Upload, chưa gửi lệnh chạy tới robot thật.** Build `.bin/.elf` có chứa cấu hình riêng,
không công khai chúng. `config.h` và `.env` đã nằm trong `.gitignore`.

### Nếu cài sang máy khác

Copy `config.h.example` thành `config.h`, điền Wi-Fi và một khóa riêng ít nhất 24 ký tự,
đồng nhất với `ROBOT_CONTROL_KEY` trong `backend/.env`. Khóa khác API Key telemetry.
Hoặc, khi chưa có `config.h`, chạy công cụ tạo cấu hình cục bộ:

```powershell
python.exe .\scripts\setup_robot_web_control.py --wifi-from 'C:\duong-dan\esp32_robot_wifi.ino'
```

Công cụ không in bí mật, không sửa sketch gốc và không ghi đè `config.h` đã có.
Sau khi thay khóa Backend, khởi động lại Backend; sau khi thay khóa ESP32, nạp lại firmware.

## 2. Mở phần điều khiển

Trong PowerShell tại thư mục `DRobotExam`:

```powershell
.\start_all.bat
```

Mở **http://localhost:5173**, đăng nhập → **Robot thật — dữ liệu**.
Nhập IP ESP32, cổng 80, chu kỳ đọc **500 ms**, bấm **Kết nối / lưu cấu hình**.
Chờ số đo mới. Cần chu kỳ đọc không quá 1000 ms và dữ liệu mới dưới 2 giây.

Nếu nút bị khóa, xem lý do trong khối **Điều khiển robot & reset encoder thật**:

- Chưa nạp sketch mới / chưa có `control_protocol=1` trong `/sensors`.
- Chưa có khóa Backend hoặc khóa không khớp ESP32.
- Mất dữ liệu robot / bộ thu đang ngừng / chu kỳ đọc quá chậm.
- MQ-2 đang cảnh báo hoặc chưa có mẫu hợp lệ: **không cho chạy**.
- Robot đang có phiên điều khiển khác.

Chỉ đọc dữ liệu hoặc mở/đóng trang mà chưa nhấn giữ hướng **không tự gửi lệnh động cơ**.

## 3. Reset encoder thật về 0

1. Nhả các nút/phím và xác nhận xe đã dừng; chờ bánh đứng yên.
2. Bấm **Reset 2 encoder ESP32 về 0**, đọc và xác nhận hộp thoại.
3. Backend yêu cầu dừng trước, rồi gửi lệnh reset có xác thực tới ESP32.
4. ESP32 kiểm tra motor ở mức 0 và không có cạnh encoder trong ít nhất **250 ms**.
5. ESP32 khóa ngắt bằng `portMUX`, đặt **cả hai count về 0 trong cùng vùng khóa**,
   tăng `encoder_epoch`, rồi trả xác nhận.
6. Web đợi mẫu `/sensors` mới để hiển thị kết quả; **không tự gán số 0 giả trên giao diện**.

Nếu còn bánh quay/coasting, robot trả lỗi: chờ xe đứng yên rồi thử lại.
Nếu timeout, chưa thể khẳng định lệnh đã thực hiện; kiểm tra số mới trước khi thao tác tiếp.

Không xóa Database/lịch sử, không reset uptime hay tọa độ X/Y đã lưu. Bộ thu phát hiện epoch thay đổi
và lấy lại mốc delta (`encoder-reset`), không biến số đếm về 0 thành bước lùi lớn.
Khi bật liên kết encoder HTTP ở trang giám sát chuyển động, reset sẽ tạo baseline mới trong
cùng phiên, giữ X/Y/quãng đường. Không tự xóa/đặt lại các phiên odometry MQTT cũ.
Xem [REAL_ROBOT_WEB.md](REAL_ROBOT_WEB.md) để chọn nguồn thật và hiệu chuẩn.

## 4. Điều khiển tiến/lùi/trái/phải

1. Tắt chương trình Python điều khiển khác, kiểm tra khu vực trống, kê bánh khi thử lần đầu.
2. **Không cần bật hoặc xác nhận an toàn.** Bốn nút hướng dùng được khi robot có dữ liệu mới, Socket.IO đăng nhập hợp lệ và không có chủ điều khiển khác.
   Lần nhấn giữ đầu tiên tự lấy phiên nội bộ (Backend xác nhận Stop trước); chỉ chạy nếu cử chỉ còn được giữ sau xác nhận.
3. Chọn PWM phù hợp (0–255); mặc định giao diện **80/255**, không phải vận tốc m/s. PWM 0 yêu cầu dừng và không tự chạy lại khi tăng trở lại.
4. **Nhấn giữ** nút hướng hoặc phím:

| Phím | Lệnh |
|---|---|
| W / ↑ | Tiến |
| S / ↓ | Lùi |
| A / ← | Quay trái tại chỗ |
| D / → | Quay phải tại chỗ |
| Space / nút DỪNG | Yêu cầu dừng và hủy điều khiển |

Nhả hướng → yêu cầu dừng; sau khi robot xác nhận có thể nhấn hướng tiếp theo.
Không nhận phím lái khi đang nhập IP/số liệu. Không có chế độ tự chạy hoặc tự tránh vật cản.

### Cân bằng hai bánh từ sketch đã thử

- `MotorBalance.h`: PI chu kỳ **100 ms**, **Kp = 0.025**, **Ki = 0.06**.
- Bù đầu cho tiến: `PWM × (2224 − 2083) / (2224 + 2083)`; lùi không áp dụng bù đầu này.
  Đây là số đo thực nghiệm trong file bạn gửi, không phải ticks/vòng dùng để hiệu chuẩn odometry.
- Sai số = `(|Δticks trái| − |Δticks phải|) / Δt`. Encoder trái/phải có thể trái dấu;
  không đổi ISR hoặc giả vờ hai bộ đếm có cùng dấu.
- Mức bù bị giới hạn bởi **30 PWM**, **25% PWM đặt**, và **255 − PWM đặt**;
  có anti-windup. Không tích lũy thêm khi mất xung một bên hoặc chu kỳ bị trễ quá 300 ms;
  giữ mức bù trước đó như sketch gốc. Đây **không phải phát hiện kẹt bánh**.
- Tiến/lùi: `PWM trái = PWM đặt − bù`, `PWM phải = PWM đặt + bù`, sau đó gán dấu chiều chạy.
  Quay trái/phải tại chỗ dùng PWM đối chiều, **không chạy PI cân bằng thẳng**.
- Heartbeat cùng hướng/PWM chỉ gia hạn lệnh, không ghi đè PWM đã bù hoặc xóa tích phân.
  Đổi hướng/PWM, Stop, reset encoder đều lấy lại mốc và xóa PI.
- PI chạy trong task motor có mutex, sau kiểm tra timeout/Wi-Fi; không cấp thêm heartbeat,
  không tự chạy lại sau Stop/mất mạng. Watchdog độc lập 700 ms vẫn được giữ.

Web hiển thị **PWM đặt chung**, **PWM thực tế trái/phải có dấu**, và **mức bù PI**.
Dữ liệu này được lưu cùng snapshot; các bản ghi/firmware cũ không có trường mới hiển thị `—`,
không tự gán 0. Mẫu `/sensors` của firmware tổng có `balance_enabled: true`.

PI làm giảm chênh lệch **xung theo từng khoảng thời gian**, không ép hai tổng encoder về bằng nhau.
Giả định hai encoder có cùng số xung/vòng và bánh có kích thước phù hợp; trượt bánh, tải khác nhau,
mất xung hoặc hiệu chuẩn sai vẫn làm xe lệch. Không khẳng định cân bằng tuyệt đối chỉ vì compile/test đạt.
Lần đầu nạp bản tổng vẫn kê bánh, thử nhấn giữ/ngắt lệnh, sau đó kiểm tra với nguồn motor thực tế.

### Các lớp bảo vệ

- Chỉ socket đã đăng nhập, đúng Origin và chưa hết hạn mới gửi được lệnh; một robot có một chủ điều khiển.
- Trình duyệt gửi heartbeat mỗi **200 ms khi đang giữ hướng**, Backend không tự phát heartbeat chạy vô hạn.
- Không có heartbeat trong **450 ms** → Backend hủy phiên và yêu cầu dừng; không tự chạy lại khi nối mạng.
- Nhả nút/phím, chuyển tab, mất focus, mất socket/đăng xuất, lỗi mạng/cảm biến hoặc MQ-2 cảnh báo đều yêu cầu dừng/hủy theo tình huống.
- Mỗi lệnh có sequence tăng, boot ID, encoder epoch và mã cử chỉ; gói cũ sau Stop/reset/reboot không được khởi động lại xe.
- Tối đa một lệnh chạy đang gửi; heartbeat mới được gộp, Stop hủy request chạy đang chờ, không xếp sau hàng nghìn lệnh cũ.
- HTTP điều khiển timeout **350 ms**, không theo redirect; chỉ hai endpoint POST cố định, không nhận URL tùy ý từ trình duyệt.
- Firmware có **task watchdog độc lập** kiểm tra khoảng 20 ms, yêu cầu tắt motor khi mất Wi-Fi hoặc quá **700 ms** không có lệnh hợp lệ,
  kể cả khi WebServer/DHT chặn vòng lặp chính. Lease hết hạn không tự sống lại bằng heartbeat cũ.
- Phiên nội bộ nhàn rỗi quá 30 giây bị hủy; lần nhấn giữ mới tự xin phiên mới, không có bước xác nhận giao diện.

Đây là bảo vệ phần mềm, **không phải dừng khẩn đạt chuẩn**. ACK Stop nghĩa firmware đã nhận/thực thi lệnh tắt,
không chứng minh xe đã đứng yên cơ học. Nếu không xác nhận dừng, dùng công tắc/ngắt nguồn motor khi cần;
không đứng trước xe hay đặt tay sát bánh khi đang cấp nguồn motor.

## 5. Tương thích chương trình Python cũ

Mặc định sketch mới đặt **`ALLOW_LEGACY_HTTP_CONTROL false`**: Python vẫn đọc `/sensors` được,
nhưng các nút điều khiển cũ gọi `/cmd` trả 403, **kể cả nút dừng của Python cũ**. Dùng nút dừng web hoặc công tắc motor.
Điều này tránh để endpoint GET không xác thực điều khiển xe ngoài phiên web.

Nếu thật sự cần Python cũ, có thể đặt flag `true` và nạp lại, nhưng chỉ dùng LAN riêng tin cậy,
chỉ chạy **một chương trình điều khiển** tại một thời điểm. Không dùng chế độ này trên Wi-Fi công cộng.
Không công khai port 80 của ESP32 ra Internet. HTTP LAN không mã hóa; khóa không thay cho mạng riêng an toàn.

## 6. Kiểm thử và giới hạn

### Lỗi Origin / phiên điều khiển

Kênh điều khiển dùng WebSocket ngay từ đầu để trình duyệt gửi `Origin` cả khi mở web
cùng địa chỉ qua Vite. HTTP polling cùng origin có thể thiếu header này; Backend vẫn
từ chối lệnh nếu thiếu/sai Origin hoặc phiên đã hết hạn, không tự bỏ kiểm tra.
Nếu gặp lỗi sau cập nhật, nhấn **Ctrl+F5** tại `http://localhost:5173`; đăng nhập lại nếu
phiên hết hạn. Không tự thêm origin bất kỳ hoặc bỏ bảo vệ để mở nút điều khiển.
Proxy phục vụ web cần chuyển tiếp WebSocket và giữ nguyên Origin.

Nếu các nút hướng vừa bật đã bị khóa trong cửa sổ nhúng, hãy tải lại bản web mới.
Trạng thái `document.hasFocus()` không được dùng riêng để phủ nhận thao tác bật,
vì một số WebView báo `false` dù người dùng đang tương tác. Sự kiện mất focus thực tế,
chuyển tab/ẩn trang, rời trang hoặc mất socket vẫn hủy phiên đang bật hoặc đang chờ bật.
Trang ẩn không được bắt đầu hoặc tiếp tục gửi heartbeat chạy. Không cần nạp lại Arduino
chỉ để áp dụng bản sửa giao diện này.

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
python.exe .\scripts\test_motor_balance.py --cxx g++
```

Test PI biên dịch và chạy **chính `MotorBalance.h`** trên máy tính, không thay bằng mô phỏng công thức khác.
Nếu máy chỉ có LLVM Windows độc lập (không có CRT), dùng `--cxx <duong-dan-clang.exe> --freestanding-windows`.
10 nhóm C++ kiểm tra dấu encoder, heartbeat không reset PI, giới hạn/anti-windup, quay/lùi,
mất xung/trễ mẫu, Stop/reset, tràn bộ đếm và `millis()`; không phát lệnh motor.

Test dùng SQLite riêng và writer/robot giả: không gửi lệnh tới robot thật. Kiểm tra chủ điều khiển,
release/Stop, heartbeat mất, disconnect, khí gas, khóa thiếu, firmware cũ, gói cũ, lệnh đang gửi,
hủy Arm đang chờ, reset chỉ khi đứng yên, lịch sử giữ nguyên, khóa không bị phát qua socket và POST không redirect.
Firmware đã compile, nhưng cần người dùng nạp và thử thực tế an toàn với đúng board/dây/motor/nguồn.

Các file chính: `esp32-web-control/`, `backend/src/robot-control.ts`, `frontend/src/RobotControls.tsx`.
