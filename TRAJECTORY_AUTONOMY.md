# Bản đồ tự hành theo GUI.py

Nếu đã chuyển dự án sang MQTT, dùng [MQTT protocol 5](ROBOT_MQTT.md) thay cho
cấu hình IP/TCP bên dưới; các bước vẽ và thông số điều khiển không đổi.

Trang **Bản đồ & tự hành** hiện gửi quỹ đạo và thông số như GUI Python qua TCP.
Backend không còn tính Pure Pursuit rồi gửi lệnh vận tốc HTTP cho lượt chạy mới
tại trang này. Lịch sử SQLite, báo cáo và CSV của các lượt cũ vẫn đọc được.

## Kết nối và sử dụng

1. Ngắt nguồn motor trước khi nạp. Nạp phiên bản mới của
   [`thucte-web.ino`](thucte-web/thucte-web.ino) với `CONTROL_MODE_TCP 1` trong
   `thucte-web/config.h`. Cần bản hỗ trợ `trajectory_api: 1`, không chỉ firmware
   cũ báo protocol 4. Không dùng `thucte/thucte.ino` gốc cho chức năng này.
2. Khởi động lại Backend và phục vụ Frontend đã build mới. Trong **Robot thật —
   dữ liệu**, lưu IP LAN của ESP32, HTTP cổng **80**, chu kỳ khuyến nghị **200 ms**
   (tối đa 500 ms), rồi chờ có mẫu. Backend tự kết nối TCP **8888** của IP đã lưu
   khi nhấn Bắt đầu; trình duyệt không kết nối TCP trực tiếp. Không mở cổng ESP32
   ra Internet. Truy cập từ xa qua Dashboard; máy Backend vẫn phải thấy ESP32.
3. Đóng GUI Python nếu đang kết nối. Firmware TCP chỉ cho một kết nối điều
   khiển. Điều khiển tay HTTP không dùng được trong chế độ này.
4. Chỉ bật lấy mẫu MQ-2 sau khi xác minh mạch bảo vệ ADC. Cần mẫu MQ-2 mới,
   không có cảnh báo và ESP32 báo đang dừng thì mới được bắt đầu.
5. Chọn robot và kiểu vẽ: **Tự do** (kéo một nét), **Tròn** (kéo đường kính),
   **Vuông** (kéo đường chéo). Có thể vẽ ngay sau khi chọn kiểu; bấm **Lưu bản đồ**
   nếu muốn ghi nhớ kiểu cho lần sau. Xem trước hình khi kéo, rồi thả tay để
   sinh quỹ đạo. Dùng **Sửa ô xám** → **Lưu bản đồ** để định nghĩa vùng cấm; đường đi qua ô xám bị từ chối. Đây không
   phải chức năng phát hiện hoặc tránh vật cản thật.
6. Xem lại tham số robot và hai bộ PID. Đặt xe ở điểm xanh, xoay theo hướng mũi
   tên đầu đường, xác nhận **Bắt đầu tự hành**. Nút **DỪNG TỰ HÀNH** gửi STOP;
   ẩn tab, đóng trang, mất kết nối hoặc mất heartbeat không được tự chạy lại.
   STOP được xác nhận ở mức phần mềm, không chứng minh xe đã dừng vật lý.
7. Xem đường thực, ω hai bánh và CTE/Mean/RMSE, hoặc chọn lượt cũ để tải CSV/in
   báo cáo. **Về bản nháp / đặt lại điểm đầu** chỉ đổi dữ liệu hiển thị; không
   điều khiển robot di chuyển.

## Mặc định từ GUI (1).py

| Nhóm | Giá trị |
|---|---|
| Lưới, ô, bo góc | 10 × 10; 0,50 m; 0,60 m |
| Savitzky–Golay | Bậc 3, cửa sổ 15; chỉ cho nét tự do |
| Khoảng mẫu quỹ đạo | 0,15 m |
| r; L (nửa khoảng cách bánh); Ts | 0,0325 m; 0,075 m; 0,050 s |
| v_ref; k_max; Ld | 0,30 m/s; 3,00 m⁻¹; 0,15 m |
| Trái: kp, ki, kd, k_ff, k_acc, c_ff | 3,160; 9,140; 0,106; 8,050; 0,000; 22,000 |
| Phải: kp, ki, kd, k_ff, k_acc, c_ff | 5,400; 23,000; 0,122; 5,450; 0,001; 6,620 |

Các nút **Lưu bản đồ**, **Lưu Pure Pursuit** và **Lưu PID** lưu riêng từng nhóm
theo mã robot trên trình duyệt hiện tại (không đồng bộ qua thiết bị). Chọn
**Mặc định** rồi **Lưu** để thay cấu hình đã lưu bằng bộ thông số mới. Không
gửi lệnh khi lưu; ESP32 nhận tham số đã lưu lúc **Bắt đầu tự hành**. Giá trị mặc định
là thông số tham chiếu, không thay cho đo/hiệu chuẩn xe. Tham số `r` và `L` của
lượt chạy không ghi đè hiệu chuẩn ở trang **Giám sát chuyển động**.

## Luồng dữ liệu

- Backend tính lại quỹ đạo từ nét vẽ, gửi tham số robot/PID, pose đầu và từng
  lô điểm `(x, y, θ)`. ESP32 chạy Pure Pursuit/PID và báo hoàn thành theo mã chặng.
  Hình kín chia hai chặng; chỉ gửi chặng sau khi ESP32 báo xong chặng trước.
- ESP32 gửi `ω_L`, `ω_R` từ encoder x2, cùng số thứ tự và thời gian đo. Web
  hiển thị giá trị nhận được, không suy ngược từ PWM. Backend tính
  `v = r(ω_R + ω_L)/2`, `ω = r(ω_R − ω_L)/(2L)` và tích phân midpoint như
  GUI.py; dùng Δt thực của mẫu thay cho Ts cố định. Dừng nếu mất mẫu thay vì nội suy.
- CTE là khoảng cách nhỏ nhất tới các đoạn tham chiếu. Mean và RMSE tính tích
  lũy theo từng mẫu, không phải phép đo vị trí độc lập để đánh giá trượt bánh.
- DB lưu tham số, bản đồ, tham chiếu và mẫu của từng lượt, không cần đổi schema.
  Lượt chạy cũ có thể không có mọi trường mới. Không có ETA giả cho lượt TCP.

Kiểm tra phần mềm bằng `npm.cmd test`, `npm.cmd run build` và
`python scripts/check_thucte_firmware.py`. Kiểm thử TCP dùng ESP32 giả lập,
không nạp hoặc điều khiển robot thật.
