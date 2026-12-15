# Chuẩn hóa thông số từ GUI.py và thucte/thucte.ino

## Cập nhật firmware tích hợp

Đã có [thucte-web/README.md](thucte-web/README.md) cho robot cần giữ encoder x2
và PID/feedforward của `thucte.ino` đồng thời cung cấp HTTP. Protocol 3 là
điều khiển HTTP; protocol 4 dùng Bản đồ tự hành mới hoặc GUI Python qua TCP.
Với hai protocol này, nút nạp tham chiếu trên Web điền **468,6 ticks/vòng,
dấu −1/−1** và `encoderMode=thucte-http-x2`, không phải bộ x1 dưới đây.
Việc lưu là thao tác chủ động; Backend chặn dùng hiệu chuẩn x1 cũ để tính pose x2.
Hai tệp nguồn gốc vẫn không bị sửa.

## 1. Hai tệp cung cấp gì?

Hai tệp mới thuộc phân hệ chuyển động: encoder, vận tốc góc, midpoint odometry,
Pure Pursuit, PID + feedforward, lọc quỹ đạo Savitzky–Golay và thống kê CTE.
Chúng không có điện trở RL, R0, nguồn/chia áp MQ-2, đặc tuyến khí, ppm,
hoặc công thức hiệu chuẩn DHT22. Không dùng các hệ số động cơ để quy đổi cảm biến.

`GUI.py` và `thucte/thucte.ino` được giữ nguyên làm nguồn đối chiếu. Bộ tham
chiếu chuẩn hóa nằm trong `backend/src/robot-reference.ts`; đây là thông số
danh định trong mã, không phải biên bản đo thực tế.

## 2. Đơn vị và chế độ encoder

| Đại lượng | Giá trị từ mã mới | Cách dùng trong web |
|---|---|---|
| Bán kính bánh r | 0,0325 m | `wheelRadiusLeft`, `wheelRadiusRight` |
| L | 0,075 m, **nửa** khoảng cách tâm bánh | `wheelBase = b = 2L = 0,15 m` |
| Hộp số và encoder | 21,3 × 11 | 234,3 ticks/vòng ở x1 |
| `thucte.ino` | CHANGE trên A, x2 | 468,6 ticks/vòng, dấu −1/−1 theo hai ISR của tệp này |
| `esp32-web-control.ino` | RISING trên A, x1 | 234,3 ticks/vòng, dấu −1/+1 theo ISR bản web |
| Chu kỳ điều khiển danh định Ts | 0,050 s | Không thay dt mẫu thực bằng 0,050 s |
| Quỹ đạo tham chiếu | Khoảng mẫu 0,15 m | Lựa chọn chủ động; giữ mặc định web 0,05 m nếu chưa đổi |
| SG | Bậc 3, cửa sổ 15 | Chỉ lọc tọa độ tham chiếu, không lọc gas/độ ẩm |

Hai firmware khác nhau cả số cạnh đếm và dấu ISR phải. Không chỉ nhân/chia ticks
mà bỏ qua quy ước dấu. Các dấu trên vẫn cần được kiểm tra bằng quay bánh tiến.
Không tự chuyển cấu hình MQTT x4 hoặc dữ liệu cũ thành x1/x2.

Quy đổi SI thống nhất:

- Δφ = 2π × Δticks / N, đơn vị rad.
- Δs = r × Δφ, đơn vị m.
- ω_bánh = Δφ / Δt, đơn vị rad/s; v_bánh = Δs / Δt, đơn vị m/s.
- Δs_tâm = (Δs_phải + Δs_trái)/2; Δθ = (Δs_phải − Δs_trái)/b.
- Midpoint dùng θ_giữa = θ_cũ + Δθ/2, rồi cập nhật X/Y.

`wheelMotion()` được dùng trong bộ tích phân odometry. Δt vẫn lấy từ timestamp
thực của stream; nhánh HTTP hiện dùng thời điểm Backend nhận mẫu nên chịu ảnh
hưởng jitter mạng. Không tích phân thêm theo nhịp vẽ 50 ms hoặc socket nhận lại.

## 3. Cách áp dụng, không ghi đè hiệu chuẩn

1. Vào **Giám sát chuyển động Robot**, chọn đúng nguồn HTTP.
2. Trong cấu hình, bấm **Nạp tham chiếu cho firmware web x1 (chưa lưu)**.
3. Đối chiếu r, toàn bộ b, ticks/vòng và dấu với robot chạy
   `esp32-web-control`. Việc điền biểu mẫu chưa ghi DB hoặc gửi lệnh.
4. Dừng robot trước khi bấm Lưu. Lưu là thao tác chủ động; các phiên cũ giữ
   cấu hình gốc, không tính lại lịch sử theo tham chiếu mới.

Không có migration hoặc cập nhật tự động `dev.db`. Khi chưa có cấu hình, không
tự chọn 0,12 m hoặc 0,15 m làm khoảng cách đã đo; để trống để nhập/xác nhận.
Cấu hình đã lưu vẫn được nạp nguyên trạng.

## 4. Nâng cấp xử lý quỹ đạo và báo cáo

- Chuẩn hóa theo chiều dài cung trước SG để giảm phụ thuộc mật độ điểm chuột.
  Đường ngắn được nội suy đủ điểm cho cửa sổ 15, không bị từ chối chỉ vì ít điểm.
- Giữ hai đầu; **lấy mẫu lại sau SG** để khoảng tham chiếu đúng lựa chọn.
  Nút lấy 0,15 m chỉ thay bản nháp; không tự bắt đầu chuyển động.
- Kiểm tra bản đồ/ô chặn ở nét thô, sau SG và sau lấy mẫu lại; Backend kiểm tra
  lại đường được gửi. Duyệt lưới supercover bao gồm ô bị cắt và tiếp xúc góc/cạnh,
  không chỉ thử một số điểm cách nhau một phần tư ô. Đây là kiểm tra đường tâm, chưa mô hình hóa
  kích thước/thân robot hoặc cảm biến tránh vật cản.
- Lưu degree/window/khoảng mẫu/nhịp tiền xử lý với từng lượt chạy.
  Phiên cũ thiếu metadata vẫn đọc được, không gán thông số mới cho phiên cũ.
- CTE là khoảng cách tới đoạn thẳng tham chiếu gần nhất, không chỉ waypoint.
  Mean = ΣCTE/N; RMSE = √(ΣCTE²/N), với CTE không âm.
- Thống kê tích lũy cập nhật O(1) cho mỗi ID encoder mới; chỉ cập nhật sau khi
  lưu mẫu thành công. Không thêm thống kê khi timer đọc lại cùng ID.
- Mẫu lượt chạy mới lưu ω trái/phải, Mean/RMSE tích lũy, ID encoder, timestamp
  và receivedAt; CSV ghi đơn vị trong tên cột. ω được suy ra từ vận tốc bánh và
  bán kính của chính phiên hiệu chuẩn, không lấy PWM làm vận tốc.
- Web bổ sung đồ thị ω hai bánh và ba đường CTE/Mean/RMSE. Phiên cũ thiếu
  trường mới để trống, không sinh số liệu mô phỏng thay thế.
- Tổng kết lượt chạy đã hoàn tất dùng thống kê Backend, không nhầm một trang
  lịch sử chưa tải đủ là toàn bộ tập dữ liệu.

## 5. Phần cố ý không chép sang hệ thống hiện tại

- Firmware mới dùng SoftAP + TCP 8888 và chỉ gửi `omega_L/omega_R`; nó không
  cung cấp `/sensors`, DHT22/MQ-2 hay giao thức HTTP điều khiển có xác thực.
- Firmware TCP chưa có watchdog mất kết nối như bản web. Đóng/mất kết nối GUI
  không phải bằng chứng robot đã dừng. Không đưa TCP này lên Tunnel.
- PID + feedforward trong nguồn mới khác `WheelPid.h`: khác hệ số, thành phần
  tiền hướng và cách lấy đạo hàm. Các hệ số chỉ lưu để đối chiếu; không tự thay
  PID trên robot, không nạp firmware.
- Giữ khóa khí gas, heartbeat, watchdog, dừng khi mất pose, giảm tốc gần đích
  và điều kiện hoàn tất vòng kín của hệ thống web.
- Không tự chép cách bắt đầu chặng mới của GUI: bộ đệm TCP và tiêu chí tới đích
  của tệp đó không tương đương quản lý lượt chạy/phiên an toàn trên Backend.
- Không bổ sung ppm/AQI, phần trăm khí, RL/R0 hoặc bù nhiệt/ẩm khi chưa có
  thông số và hiệu chuẩn của cảm biến.

## 6. Kiểm tra

Tại thư mục dự án:

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
node --test scripts/quick-tunnel-proxy.test.mjs
```

Các test mới kiểm tra tham chiếu với chính tệp nguồn, chuyển x1/x2 cho cùng
pose SI, đơn vị rad/s/m/s, giá trị không hữu hạn, lọc đường ngắn, khoảng mẫu,
ô chặn, thống kê CTE tích lũy và trường báo cáo mới. Test điều khiển dùng writer
giả và SQLite tạm; không phát lệnh đến robot thực tế.

Kết quả ngày 26/11/2026: `npm test` đạt 57/57 (50 test TypeScript và 7 test
MQTT/flow); test gateway HTTPS đạt 1/1; typecheck và build hai workspace đạt.
Build frontend còn cảnh báo kích thước chunk lớn hơn 500 kB, không phải lỗi
biên dịch. Chưa biên dịch/nạp firmware hoặc kiểm nghiệm chuyển động trên board
trong lần chuẩn hóa này.

Để dùng giao diện mới, build lại Frontend và khởi động lại đúng dịch vụ sau khi
robot đã dừng. Nếu truy cập qua HTTPS Tunnel, chạy lại `start_https_tunnel.bat`
khi cần; link Quick Tunnel có thể thay đổi. Không tự khởi động lại dịch vụ
đang điều khiển robot chỉ để áp dụng thay đổi này.
