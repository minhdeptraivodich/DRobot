# Ứng dụng Python xem ticks hai bánh ESP32

Ứng dụng desktop Tkinter đọc **GET `http://IP_ROBOT/sensors`** của sketch `esp32_robot_wifi.ino` bạn đã cung cấp.
Không thay firmware, không cần MQTT/Node-RED/Backend và không ghi SQLite.
Không gửi `/cmd` hay điều khiển động cơ; không tự lấy IP hoặc mật khẩu Wi-Fi từ sketch.

## Chạy trên Windows

Yêu cầu Python **3.10+ có Tkinter** (bản cài từ python.org thường đã có). Không cần `pip install`.

Nhấp đúp **`DRobotExam/start_encoder_monitor.bat`**, hoặc dùng PowerShell trong thư mục `DRobotExam`:

```powershell
python.exe .\tools\encoder-monitor\encoder_monitor.py
```

1. Robot chạy sketch hiện tại và kết nối Wi-Fi 2,4 GHz. Máy tính phải truy cập được IP robot trong LAN.
2. Mở Arduino Serial Monitor **115200 baud**, gõ **i** rồi Enter để xem **Robot IP**.
3. Có thể thử mở `http://IP_ROBOT/sensors` trong trình duyệt. JSON phải có `enc_left`, `enc_right`.
4. Nhập IP thật vào ứng dụng, ví dụ `192.168.1.50` (chỉ là ví dụ), bấm **Kết nối**.
5. Đọc ticks tích lũy, chênh lệch từ mẫu trước và chênh lệch từ mốc của cả hai bánh.

Chu kỳ mặc định 200 ms (~5 Hz); chỉnh 100–2000 ms trước khi kết nối. Đọc mạng ở luồng riêng,
giao diện không bị treo khi robot mất mạng. Ngắt chỉ dừng việc đọc, **không phải nút dừng xe**.
Chỉ sử dụng trên LAN tin cậy; firmware hiện tại không có xác thực endpoint điều khiển.

## Đo ticks/vòng để cấu hình web

1. Kê bánh khỏi mặt đất, bảo đảm động cơ dừng và không có chương trình khác gửi lệnh chạy.
2. Đánh dấu vị trí mỗi bánh, bấm **Lấy mốc / về 0 hiển thị**. Nút này không reset count trên robot.
3. Quay bánh trái đủ **5 vòng cùng một chiều**, rồi bánh phải đủ **5 vòng cùng một chiều**.
   Không bấm Lấy mốc giữa hai bánh nếu muốn giữ cả hai kết quả trong cùng phép đo.
4. Chờ số ticks cập nhật ổn định, nhập số vòng thật sự đã quay ở từng ô, bấm **Tính ticks/vòng**.
5. Bấm **Sao chép kết quả** để gửi lại kết quả; nên lặp lại 2–3 lần kiểm tra độ ổn định.

Công thức: `ticks/vòng = abs(count cuối - count tại mốc) / số vòng`.
Số âm hoàn toàn hợp lệ. Quay theo chiều bánh sẽ lăn tiến để xác định dấu encoder sau này.
Nếu bánh chưa quay hoặc ticks quay tới/lui triệt tiêu, ứng dụng không báo 0 ticks/vòng như một hiệu chuẩn hợp lệ.

**Sketch hiện tại đếm x1** (cạnh RISING của A, đọc chiều theo B). Kết quả đo ứng với x1;
không nhân thêm 4 khi giữ nguyên sketch. Đổi sang x2/x4 thì phải đo lại.
Thông số bạn cung cấp: bán kính bánh chủ động **0,0325 m**, khoảng cách tâm hai bánh **0,12 m**,
không phải 0,06 m. Khối lượng và kích thước thân xe không cần cho việc đọc ticks này.
Chưa tự điền ticks/vòng hay thay cấu hình robot thật trên web.

Nếu `uptime_ms` giảm, ứng dụng lấy lại mốc và cảnh báo reboot; phải đo lại. Trường hợp bộ đếm uptime
quay vòng sau khoảng 49,7 ngày cũng được xử lý bảo thủ như reboot. Nếu firmware không có uptime,
không thể tự phát hiện reboot chắc chắn. Counter reset tùy ý hoặc tràn `long` trong firmware không
thể luôn phân biệt với chuyển động đảo chiều: hãy Lấy mốc và đo lại nếu thấy số bất thường.
Ngắt rồi bấm Kết nối lại sẽ lấy mốc mới từ mẫu đầu; không tiếp tục một phép hiệu chuẩn đang dang dở.

## Nếu không kết nối được

- Xác nhận IP trên Serial Monitor; IP có thể đổi sau reboot.
- Máy tính và ESP32 phải truy cập được nhau; tránh Wi-Fi guest/client isolation/VPN cản LAN.
- Thử URL `/sensors` bằng trình duyệt trước; không nhập IP máy tính/Backend thay IP ESP32.
- Nếu ticks không đổi khi quay bánh: kiểm tra encoder trái **32/33**, phải **16/17**, nguồn và GND.
- Tín hiệu A/B phải phù hợp GPIO ESP32 **3,3 V**. Không đưa tín hiệu 5 V hoặc nguồn motor 12 V vào GPIO.

## Kiểm thử

```powershell
python.exe -m unittest discover -s .\tools\encoder-monitor -p "test_*.py" -v
```

Test dùng HTTP server tạm trên máy tính, không gửi lệnh tới robot thật. Cần kiểm tra thực tế với IP/encoder của bạn.
Đã chạy 6/6 test thành công trên Python 3.13.7 / Tk 8.6, gồm kiểm tra giao diện nhận mẫu,
mất kết nối, phục hồi, lấy lại mốc sau uptime giảm và không gửi theo redirect sang endpoint điều khiển.
