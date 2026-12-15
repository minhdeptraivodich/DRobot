# Truy cập thử bằng HTTPS từ điện thoại

Trong **`quan_ly_du_an.bat`**, chọn **2** để bật Backend và Web điều khiển.
Khi Backend cổng 3001 đã chạy, chọn **10** và nhập `MO` để mở Cloudflare Tunnel
điều khiển. Menu chỉ dùng lại Backend đang chạy, không khởi động Backend từ
tunnel. Dừng robot an toàn, rồi chọn **11** để tắt riêng link điều khiển mà
không tắt Backend. Tunnel Web dữ liệu (**4/5**) là link riêng, chỉ giám sát.

## Chạy thủ công

1. Dừng robot trước khi đóng hoặc đổi các dịch vụ đang dùng để điều khiển.
2. Giữ Backend đang chạy; launcher sẽ kiểm tra và dùng lại, không tự khởi động lại.
3. Nhấp đúp `start_https_tunnel.bat`.
4. Đợi dòng `HTTPS_URL=https://....trycloudflare.com`.
5. Mở link trên điện thoại bằng Wi-Fi khác hoặc 4G/5G và đăng nhập Dashboard.

Máy tính phải luôn bật, có Internet và truy cập được ESP32. Firmware HTTP
không được công khai ra Internet. Bộ thu cảm biến đang bật sẽ tiếp tục chạy khi
Backend khởi động; mở link không tự phát lệnh motor.

## Bảo mật và giới hạn

- Đây là Quick Tunnel dùng thử, không có cam kết thời gian hoạt động; link đổi
  sau mỗi lần chạy. Không dùng thay cấu hình triển khai chính thức.
- Chỉ thư mục frontend đã build được phục vụ; không công khai Vite hoặc mã nguồn.
- Đăng nhập web vẫn bắt buộc khi đọc dữ liệu và kết nối Socket.IO.
- Cookie qua link HTTPS được gắn Secure. Gateway kiểm tra đúng origin HTTPS vừa
  cấp rồi chuyển Origin sang địa chỉ frontend cục bộ mà Backend đã cho phép.
  Không dùng wildcard CORS và không ghi đè `.env`.
- Tuyến ingest thiết bị và header `x-api-key` bị chặn qua link công khai.
  API Key cục bộ không bị thay đổi, tránh làm hỏng cấu hình thiết bị hiện có.
- Người có tài khoản Dashboard vẫn có quyền theo ứng dụng hiện tại, bao gồm
  điều khiển robot. Không chia sẻ tài khoản/link rộng rãi.
- Giữ cửa sổ chạy. Nhấn Ctrl+C để dừng Tunnel và các dịch vụ do cửa sổ đó khởi tạo.
  Dừng robot trước khi tắt dịch vụ. Không đặt chế độ tự khởi động Windows.
- Hoặc mở `stop_https_tunnel.bat`, dừng robot và nhập `DUNG` để tắt link.
  Backend đã chạy riêng và được launcher dùng lại sẽ không bị tắt.
- Log tạm đặt trong `.tools/quick-tunnel/`; không chứa mật khẩu do launcher in ra.
- Bản cloudflared tải từ GitHub chính thức của Cloudflare, đã kiểm tra SHA-256.

Nếu cổng 3001 đã bận, launcher chỉ dùng lại khi health/auth đúng như mong đợi.
Nếu cổng 8787 đã bận, launcher dừng và không tự diệt tiến trình khác.
Không mở cổng router hoặc tắt firewall. Trên mạng trường/công ty, đường hầm vẫn
có thể bị chặn bởi chính sách mạng ra ngoài.
