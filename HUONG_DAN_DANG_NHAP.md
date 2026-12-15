# Hệ thống giám sát 1 tầng – hướng dẫn cập nhật bảo mật

Phiên bản này bổ sung **đăng nhập bằng Username + Password**. Các API đọc dữ liệu, CSV và Socket.IO bắt buộc có phiên đăng nhập; `POST /api/telemetry` vẫn dùng `x-api-key` riêng để Node-RED gửi dữ liệu.

> **Trước khi cập nhật:** Sao lưu `~/projects/DRobotExam/backend/.env` và `~/projects/DRobotExam/backend/prisma/dev.db` khi đã dừng Backend. Không đính kèm hay đưa các file bí mật này lên Internet.

## A. Cập nhật source trong Ubuntu 22.04/VMware

1. Trên Windows, giải nén `DRobotExam_BaoMat.zip` để được thư mục `DRobotExam/` (không chứa mật khẩu, cơ sở dữ liệu hoặc `node_modules`).
2. Chia sẻ thư mục Windows chứa `DRobotExam/` qua VMware Shared Folders. Giả sử bên Ubuntu thấy `/mnt/hgfs/DRobotExam_BaoMat/DRobotExam/` (đường dẫn có thể khác tùy bạn cấu hình).
3. Trên Ubuntu, dừng Node-RED và Backend ngắn hạn để tránh ghi SQLite trong lúc sao lưu và migration:

```bash
sudo systemctl stop nodered.service
sudo systemctl stop drobot-backend.service
cd ~/projects/DRobotExam
mkdir -p ~/drobot-backup
cp backend/.env ~/drobot-backup/backend.env.bak
cp backend/prisma/dev.db ~/drobot-backup/dev.db.bak
```

4. Sao chép **mã nguồn mới** vào thư mục đang chạy; không xóa thư mục cũ và không ghi đè `.env`/`dev.db`:

```bash
rsync -av \
  --exclude='node_modules' \
  --exclude='backend/.env' \
  --exclude='backend/prisma/dev.db*' \
  /mnt/hgfs/DRobotExam_BaoMat/DRobotExam/ \
  ~/projects/DRobotExam/
```

Nếu đường dẫn Shared Folder của bạn khác, thay đúng đường dẫn phía trước. Không dùng `rsync --delete`.

## B. Tạo mật khẩu quản trị (không lưu mật khẩu dạng rõ)

```bash
cd ~/projects/DRobotExam
node backend/scripts/create-admin-hash.mjs
```

Nhập mật khẩu mới dài ít nhất **12 ký tự** hai lần. Ký tự nhập được che bằng `*`.

Chương trình in ra hai dòng sau (giá trị hash thực tế dài hơn):

```dotenv
AUTH_USERNAME=admin
AUTH_PASSWORD_HASH=scrypt$SALT$HASH
```

Mở file:

```bash
nano ~/projects/DRobotExam/backend/.env
```

Thêm **hai dòng do chương trình tạo** vào `.env`, giữ nguyên `DATABASE_URL`, `API_KEY`, `PORT`, `FRONTEND_ORIGIN` và cấu hình MQTT cũ. **Không lấy `scrypt$SALT$HASH` trong ví dụ làm giá trị thật.** Nếu muốn tài khoản khác `admin`, đổi `AUTH_USERNAME` thành tên gồm chữ/số, dấu chấm, gạch ngang hoặc gạch dưới (3–64 ký tự).

Trong lúc thử bằng HTTP nội bộ:

```dotenv
AUTH_COOKIE_SECURE=false
FRONTEND_ORIGIN="http://localhost:5173,http://127.0.0.1:5173,http://localhost"
HOST=127.0.0.1
```

`HOST=127.0.0.1` phù hợp khi Node-RED, Vite/Caddy và Backend cùng chạy **bên trong Ubuntu**; không cần mở Backend trực tiếp ra mạng LAN. Nếu đang truy cập giao diện ở một origin khác, bổ sung chính xác origin đó vào `FRONTEND_ORIGIN`.

Khi **công khai qua HTTPS** (Caddy/Cloudflare Tunnel), cập nhật `FRONTEND_ORIGIN` sang địa chỉ HTTPS thực tế và đặt:

```dotenv
AUTH_COOKIE_SECURE=true
```

Đồng thời **không công khai port 3001**. Phiên dùng cookie HttpOnly/SameSite=Lax; trên HTTP nội bộ không có cờ Secure, do đó tuyệt đối không xuất bản trang qua HTTP công khai.

## C. Migration SQLite không xóa dữ liệu cảm biến

```bash
cd ~/projects/DRobotExam
npm ci
npm run db:migrate
npm run build
```

Migration mới chỉ thêm bảng `AuthSession`, không xóa bảng `SensorReading`. `npm run db:migrate` chạy `prisma migrate deploy` và `prisma generate` theo package.json hiện tại.

Nếu có lỗi, **chưa khởi động lại** cho đến khi khắc phục; giữ bản sao `.env` và SQLite vừa tạo. Kiểm tra `DATABASE_URL` vẫn là `file:./dev.db` (tính từ thư mục `backend/prisma`).

## D. Chạy lại dịch vụ

```bash
sudo systemctl start drobot-backend.service
sudo systemctl start nodered.service
systemctl is-active drobot-backend.service
systemctl is-active nodered.service
curl -i http://127.0.0.1:3001/api/health
```

Nếu Backend không khởi động:

```bash
sudo journalctl -u drobot-backend.service -n 60 --no-pager
```

Kiểm tra quyền truy cập API khi chưa đăng nhập:

```bash
curl -i http://127.0.0.1:3001/api/telemetry/latest
```

**Kết quả đúng: HTTP 401**. Ngược lại `/api/health` vẫn trả 200.

Nếu đang dùng Vite, mở Terminal Ubuntu riêng:

```bash
cd ~/projects/DRobotExam
npm run dev:frontend
```

Mở `http://localhost:5173` trong Firefox Ubuntu. Trang **Hệ thống giám sát 1 tầng** sẽ yêu cầu Username và Password. Đăng nhập đúng rồi xem Dashboard. Nhấn **Đăng xuất** sẽ xóa phiên và ngắt Socket.IO tương ứng. Mỗi phiên hết hạn sau 8 giờ.

Nếu đang dùng Caddy phục vụ bản tĩnh ở `/var/www/drobotexam`, cần chép lại bản build frontend sau khi build:

```bash
sudo cp -a ~/projects/DRobotExam/frontend/dist/. /var/www/drobotexam/
sudo systemctl restart caddy.service
```

## E. Kiểm thử bảo mật

- Trước khi đăng nhập: `/api/telemetry/latest`, `/history`, `/series`, `/devices`, `/export` trả 401; Socket.IO bị từ chối.
- Đăng nhập đúng: website/biểu đồ/CSV nhận dữ liệu, Socket.IO nhận `telemetry:new`.
- Đăng nhập sai 5 lần trong 15 phút từ cùng IP: tạm khóa đăng nhập IP đó trong 15 phút; khởi động lại Backend sẽ đặt lại bộ đếm (phù hợp demo đơn máy, không phải hệ thống chống brute-force phân tán).
- Đăng xuất: Cookie hết hạn, Socket.IO của phiên bị ngắt, API trả 401.
- Node-RED **tiếp tục dùng API Key cũ** trong Header `x-api-key` khi POST `/api/telemetry`. Không đặt cookie đăng nhập trong Node-RED.
- Đổi mật khẩu quản trị bằng cách tạo hash mới rồi đổi `AUTH_PASSWORD_HASH`, restart Backend: các phiên cũ bị vô hiệu hóa.

> Không đặt Username/Password hoặc mật khẩu MQTT vào code React, không commit `.env`, Database, file cert chứa khóa riêng. Trước khi công khai Website cần cấu hình HTTPS và cân nhắc thêm bảo vệ Cloudflare Access / giới hạn IP cho trang quản trị Node-RED.
