# Điều khiển như ứng dụng Python, giám sát chuyển động bằng robot thật

Nếu robot đang dùng `thucte.ino`, xem [thucte-web/README.md](thucte-web/README.md):
firmware tích hợp giữ encoder x2 và có HTTP. Không dùng bộ 234,3 ticks/vòng x1
cho firmware này; Web nhận protocol 3/4 và yêu cầu chọn/lưu tham chiếu x2.

## Hai trang dùng chung một mã robot

Mở **http://localhost:5173** và đăng nhập:

- **Robot thật — dữ liệu**: bảng điều khiển theo `robot_control_pyqt5.py` đã gửi.
  Trên màn hình rộng, cảm biến bên trái và cụm phím bên phải; điện thoại đặt điều khiển lên trước.
- **Giám sát chuyển động Robot**: chọn nguồn ESP32 HTTP thật, dùng encoder đã lưu để tính
  vị trí tương đối/quỹ đạo tại Backend. Không tự chọn `SIM_ROBOT_01` hoặc tạo chuyển động giả khi mất mạng.

Không cần bật Python/Node-RED/MQTT để dùng hai trang này. Các luồng MQTT/API và lịch sử mô phỏng
cũ vẫn được giữ, nhưng không được trộn vào **cùng robot đang gắn nguồn encoder HTTP**.

## 1. Kết nối và điều khiển

1. Dùng firmware tổng **`esp32-web-control/esp32-web-control.ino`** cùng `MotorBalance.h` và
   `config.h` riêng. Firmware gốc chỉ có `/cmd` không đáp ứng giao thức điều khiển web có xác thực.
2. ESP32 và máy chạy Backend ở cùng Wi-Fi/mạng LAN có thể truy cập nhau.
3. Ở **Robot thật — dữ liệu**, chọn mã thật (ví dụ `ROBOT_01`), IP ESP32 → **Kết nối / lưu cấu hình**.
   Cổng mặc định 80, chu kỳ 500 ms trong mục mở rộng. Chờ báo dữ liệu mới.
4. Khi nguồn robot hợp lệ, bốn nút hướng dùng được ngay — **không còn bước bật/xác nhận an toàn**.
   Mở trang không gửi lệnh motor. Lần nhấn giữ đầu tiên tự lấy quyền điều khiển có xác thực;
   Backend xác nhận dừng trước rồi mới gửi hướng, và chỉ gửi nếu bạn vẫn giữ nút/phím.
5. Nhấn giữ chuột/cảm ứng trên cụm phím hoặc giữ **W/A/S/D / mũi tên**; nhả để yêu cầu dừng.
   **Space / DỪNG** hủy phiên điều khiển. Không nhận phím lái khi đang nhập số/IP.

Thanh PWM **0–255**, mặc định **80** thay vì 180 trong Python để thử từ mức thấp.
Đưa về 0 khi đang giữ hướng sẽ yêu cầu dừng. Tăng trở lại **không tự chạy**; cần nhấn hướng mới.
Banner phân biệt lệnh đang giữ và hướng/PWM ESP32 báo về; nhận ACK không chứng minh bánh đã quay.

Giữ các bảo vệ: chủ điều khiển độc quyền, đăng nhập/Origin, heartbeat 200 ms, Backend 450 ms,
watchdog firmware 700 ms, dừng khi mất focus/chuyển tab/mất socket/dữ liệu cũ/khí gas cảnh báo.
Không bỏ khóa mất kết nối/khí gas/nguồn chưa hợp lệ chỉ để làm sáng nút. Lý do khóa luôn hiện ngay phía trên cụm phím.
Nhả trước khi lấy quyền xong, DỪNG, chuyển tab hoặc mất mạng đều hủy lần nhấn đang chờ;
phản hồi đến muộn không tự chạy xe. Sau khi nối lại, cần một lần nhấn hướng mới, không có hộp xác nhận.

### Giám sát và giọng nói

Cột cảm biến gồm DHT22, MQ-2/điện áp, ngưỡng ADC, pin khi có phép đo hợp lệ, encoder,
PWM từng bánh, bù PI, RSSI, uptime. Không đổi PWM thành m/s hoặc ADC thành ppm.
Ngưỡng chỉ có hiệu lực sau **Lưu ngưỡng**. Không xem thiếu mẫu là hết khí.

**Bật cảnh báo bằng giọng nói** cần thao tác người dùng; mặc định tắt. Dùng giọng trình duyệt/hệ điều hành,
ưu tiên giọng Việt cục bộ nếu có; có thể cần mạng tùy giọng. Không dùng gTTS/Google trực tiếp như Python.
Tắt tiếng không xóa cảnh báo đỏ và không mở khóa motor. Không coi đây là thiết bị báo gas đạt chuẩn.

Nút **Reset 2 encoder ESP32 về 0** là reset thật khi bánh đứng yên, khác nút Python chỉ đặt offset
trên giao diện. Giữ lịch sử; xem [ROBOT_CONTROLS.md](ROBOT_CONTROLS.md).

## 2. Bật quỹ đạo cho xe thật

1. Vào **Giám sát chuyển động Robot** → chọn **Nguồn ESP32** đúng mã/IP đã kết nối.
2. Khi chưa hiệu chuẩn, web vẫn hiện **ticks thật**, nhưng X/Y/vận tốc để `—`, không dùng thông số mô phỏng.
3. Mở cấu hình và kiểm tra:
   - Bán kính mỗi bánh: điền sẵn **0,0325 m** theo kích thước đã cung cấp.
   - Toàn bộ khoảng cách tâm hai bánh phải theo hiệu chuẩn. Mã nguồn mới `GUI.py`/`thucte.ino`
     dùng nửa khoảng cách **L = 0,075 m**, tương ứng **b = 0,15 m** danh định.
     Không tự ghi đè giá trị 0,12 m đã lưu của phiên cũ; xem [CHUAN_HOA_THONG_SO.md](CHUAN_HOA_THONG_SO.md).
   - **Ticks thực tế/vòng bánh**: nhập số đã hiệu chuẩn đúng chế độ x1. Để trống mặc định;
     221/224 đo thử trước đây không tự chốt thành hiệu chuẩn cuối cùng.
   - Dấu trái −1/phải +1 điền theo chiều đếm đã quan sát, **phải kiểm tra lại khi đẩy/quay bánh theo hướng tiến**.
   - Tốc độ tối đa hợp lý, ngưỡng mất mẫu và thời gian báo mất kết nối là giới hạn kiểm tra, không phải đặc tính motor đã đo.
4. Bấm **Lưu hiệu chuẩn & theo dõi robot thật**. Với cấu hình đã lưu, có thể dùng
   **Bắt đầu theo dõi encoder thật** sau khi xác nhận.
5. Đẩy robot/quay bánh an toàn hoặc điều khiển từ trang điều khiển. Trang chuyển động nhận X/Y/θ,
   vận tốc, quãng đường và quỹ đạo từ chính bộ đếm thật. Bật ghi quỹ đạo **không gửi lệnh motor**.

Hiệu chuẩn dùng một số ticks/vòng chung; nếu hai bánh thực sự có độ phân giải encoder khác nhau,
cần chuẩn hóa/hiệu chuẩn phù hợp trước khi tin vận tốc/góc, không dùng PI để thay thế hiệu chuẩn odometry.
Đây là **dead reckoning**, không phải GPS/IMU/SLAM. Trượt bánh và sai số kích thước/ticks tạo sai số tích lũy.

### Các tình huống không được nối đường sai

- Mẫu đầu là baseline, không tạo bước nhảy từ 0 tới số ticks tích lũy.
- Reset encoder/đổi `encoder_epoch`/ESP32 reboot/lấy lại mốc: ngắt đoạn, giữ tọa độ và quãng đường trước đó,
  không tính số về 0 thành bước lùi lớn. **Đặt lại gốc (0,0)** là thao tác riêng mở phiên mới và giữ phiên cũ.
- Mất mẫu/quá tốc độ hợp lý: bỏ tích phân đoạn không tin cậy; không tự lấp quãng đường đã mất.
- Backend khởi động lại: nguồn/stream HTTP lưu trong SQLite, tiếp tục theo dõi nếu đã bật.
- Đổi IP/cổng nguồn hoặc ngừng rồi bật lại ghi quỹ đạo: stream/phiên mới, không nối hai nguồn vật lý thành một đường.
- Khi robot mất mạng, chỉ giữ đường đã lưu với nhãn dữ liệu cũ; không phát điểm mô phỏng thay thế.

**Ngừng ghi quỹ đạo HTTP** không dừng motor và không ngừng thu cảm biến.
**Ngừng đọc** dừng bộ thu; nếu đang điều khiển thì mất dữ liệu mới sẽ hủy quyền chạy.
Muốn dừng xe, dùng nút **DỪNG** hoặc công tắc nguồn motor khi cần.

## Luồng dữ liệu và bảo mật

`ESP32 /sensors → snapshot SQLite → OdometryService chung → encoder/pose SQLite → Socket.IO → web`

- Mỗi snapshot mới có `sequence = snapshot.id`; `source = device`, stream HTTP riêng được lưu bền vững.
- Nhánh HTTP dùng timestamp **Backend nhận mẫu**, do firmware HTTP không có timestamp UTC/NTP.
  Network jitter ảnh hưởng ước lượng vận tốc. Nhánh MQTT/API vẫn dùng timestamp đo do thiết bị gửi.
- Tính vị trí chỉ tại Backend; giao diện không tự tích phân, không replay toàn bộ snapshots cũ thành quỹ đạo mới.
- Khi đã chọn HTTP, API/MQTT kể cả có API Key không được thay stream của cùng mã robot.
  Tắt liên kết HTTP trước khi chuyển transport; robot khác vẫn hoạt động bình thường.
- API bật/tắt: `POST /api/robot-http/odometry {deviceId, enabled}` cần cookie đăng nhập và Origin được cho phép.
- Lỗi tính quỹ đạo (`odometryLastError`) tách khỏi lỗi đọc cảm biến (`lastError`), không giả mạo robot offline hoặc tạo tọa độ thay thế.

## Kiểm thử

`npm.cmd run typecheck`, `npm.cmd test`, `npm.cmd run build`.
Test HTTP bridge dùng robot giả/SQLite riêng, kiểm tra hiệu chuẩn bắt buộc, dấu encoder, X/Y thật từ samples,
reset/reboot giữ pose, reload/resume, nguồn độc quyền, đổi nguồn, ngừng ghi không xóa dữ liệu, API bảo vệ và lỗi theo dõi tách biệt.
Kiểm thử trình duyệt dùng fixture riêng, không nạp firmware hoặc phát lệnh tới robot thật.
