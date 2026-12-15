# Hệ thống giám sát 1 tầng

### Máy chủ dữ liệu Windows

Nếu cần server **riêng dùng InfluxDB** theo sơ đồ EMQX, xem
[MQTT Data Server](mqtt-data-server/README.md), cổng 3100.

Xem [hướng dẫn Web Server nhận MQTT và lưu SQLite](HUONG_DAN_MAY_CHU_DU_LIEU.md).
Chế độ `start:data` phục vụ Dashboard đã build và giám sát dữ liệu, không gửi lệnh motor.

### Robot đang dùng thucte.ino: firmware tích hợp Web

Dùng [thucte-web/README.md](thucte-web/README.md) để nạp firmware mới có HTTP,
DHT22/MQ-2 và STA Wi-Fi. Giữ encoder x2, PID/feedforward của nguồn thucte,
chọn độc quyền Web hoặc GUI TCP; không cần ghi đè sketch gốc.

### Chuẩn hóa thông số từ GUI.py và thucte.ino

Xem [CHUAN_HOA_THONG_SO.md](CHUAN_HOA_THONG_SO.md): phân biệt L/b và encoder x1/x2,
nạp bộ tham chiếu chủ động, lọc/lấy mẫu lại quỹ đạo, thống kê CTE và vận tốc góc.
Không tự thay hiệu chuẩn, PID hoặc dữ liệu cảm biến/lịch sử.

### Điều khiển web và reset encoder thật

**Bảng điều khiển theo ứng dụng Python + quỹ đạo từ robot thật:** xem [REAL_ROBOT_WEB.md](REAL_ROBOT_WEB.md).
Trang chuyển động chọn nguồn HTTP thật đã kết nối; lưu hiệu chuẩn rồi bật theo dõi,
không tự dùng `SIM_ROBOT_01` hoặc tự chốt ticks/vòng chưa đo xong.

Đã thêm khối điều khiển nhấn giữ W/A/S/D, nút DỪNG và reset cả hai encoder ESP32 về 0.
Cân bằng PI hai bánh từ sketch `esp32_robot_wifihuy.ino` đã được ghép vào firmware tổng;
web hiển thị PWM trái/phải và mức bù, giữ nguyên lịch sử cảm biến/encoder.
Cần nạp sketch mới trong `esp32-web-control/`; không chỉ reset số hiển thị.
Xem **[ROBOT_CONTROLS.md](ROBOT_CONTROLS.md)** trước khi nạp/thử với nguồn motor.

### Dữ liệu robot thật từ chương trình Python hiện có

Đăng nhập web → **Robot thật — dữ liệu** → nhập IP ESP32 → **Kết nối / lưu cấu hình**.
Đọc DHT22, MQ-2, pin, encoder, PWM/hướng, RSSI và uptime từ `/sensors`, lưu SQLite và cập nhật Socket.IO.
Nhánh thu dữ liệu không cần sửa firmware hay bật Python và không gửi lệnh động cơ.
Điều khiển/reset là tính năng riêng, chỉ bật thủ công với firmware mới như hướng dẫn phía trên.
Xem [ROBOT_SENSORS.md](ROBOT_SENSORS.md) để chạy, kiểm tra mạng và xem giới hạn.

### Đo ticks robot thật bằng Python

Nhấp đúp `start_encoder_monitor.bat` để xem ticks hai bánh từ `/sensors` của ESP32 và đo ticks/vòng.
Không cần MQTT hoặc Backend. Xem [hướng dẫn ứng dụng Python](tools/encoder-monitor/README.md).

## Bổ sung giám sát chuyển động Robot

Đã thêm encoder hai bánh, odometry Backend, lịch sử quỹ đạo X–Y, mô phỏng riêng,
flow Node-RED và sketch ESP32 MQTT. Xem **[ODOMETRY.md](ODOMETRY.md)** để cập nhật SQLite an toàn,
cấu hình phần cứng, chạy PowerShell, import flow và kiểm thử.

Windows: `start_all.bat` chạy ngay; `stop_all.bat` dừng ngay; `toggle_run.bat` đảo chạy/dừng.
`enable_autostart.bat` / `disable_autostart.bat` / `toggle_autostart.bat` điều khiển tự chạy khi đăng nhập
một cách độc lập, không xóa Database.

Hệ thống giám sát nhiệt độ và độ ẩm ESP32: **React/Vite/TypeScript + Tailwind CSS + Recharts** ở giao diện, **Express/TypeScript + Socket.IO + Prisma/SQLite** ở máy chủ. Dữ liệu đi từ ESP32 hoặc trình mô phỏng qua cùng API HTTP và được lưu lâu dài trong SQLite.

## Cấu trúc

```text
backend/
  prisma/               Schema và migration SQLite
  src/server.ts          REST API, xác thực, Socket.IO, CSV
  src/simulator.ts       ESP32 giả lập, gửi HTTP định kỳ
  src/validation.ts      Kiểm tra dữ liệu đầu vào
frontend/
  src/App.tsx            Dashboard, lịch sử, thiết bị, cài đặt
  src/api.ts             Kiểu dữ liệu và API client
  src/styles.css         Thiết kế responsive
esp32-example/           Sketch Arduino + cấu hình mẫu
```

## Yêu cầu

- Node.js **20.19+** và npm.
- ESP32 + DHT22/DHT11 nếu sử dụng phần cứng.
- Một API Key riêng dài ít nhất 16 ký tự. Không đưa `backend/.env` hoặc `esp32-example/config.h` lên Git.

## Chạy trên máy tính

Lệnh dưới đây dùng PowerShell trong thư mục gốc dự án. Trên macOS/Linux, dùng `cp` thay cho `Copy-Item`.

```powershell
Copy-Item backend/.env.example backend/.env
```

Sửa `backend/.env`: thay `API_KEY` bằng chuỗi ngẫu nhiên riêng. Có thể tạo với PowerShell:

```powershell
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$rng.Dispose()
[BitConverter]::ToString($bytes).Replace('-', '')
```

Sau đó chạy:

```powershell
npm install
npm run db:migrate
npm run dev:backend
```

Mở cửa sổ terminal thứ hai trong thư mục gốc:

```powershell
npm run dev:frontend
```

Mở **http://localhost:5173**. Backend chạy tại **http://localhost:3001**. Vite chuyển tiếp `/api` và `/socket.io` sang Backend trong lúc phát triển. Database được tạo tại `backend/prisma/dev.db` theo `DATABASE_URL="file:./dev.db"` (đường dẫn tính từ thư mục schema của Prisma). Dashboard ban đầu hiện trạng thái trống; dữ liệu chỉ xuất hiện sau khi có bản tin HTTP thực.

Trên Windows, sau khi cài dependency và khởi tạo database, có thể chạy nhanh bằng `start_iot_backend.bat`, `start_iot_frontend.bat` và `start_iot_simulator.bat` trong ba cửa sổ. Các script tự dùng Node portable trong `.tools` nếu có, hoặc Node đã cài trong PATH.

### Tự chạy khi đăng nhập Windows (có thể bật/tắt)

Không cần gõ lệnh PowerShell. Nhấp đúp các file trong thư mục dự án:

| File | Chức năng |
| --- | --- |
| `enable_autostart.bat` | Bật tự chạy backend và frontend từ lần đăng nhập Windows tiếp theo. |
| `disable_autostart.bat` | Tắt tự chạy; không dừng các server đang chạy. |
| `start_all.bat` | Chạy ngay cả hai mà không cần đăng xuất/khởi động lại. |
| `stop_all.bat` | Dừng ngay các tiến trình Backend/Frontend nhận diện được của dự án; không xóa Database. |
| `toggle_run.bat` | Đảo chạy/dừng ngay, độc lập với tự chạy khi đăng nhập. |
| `toggle_autostart.bat` | Đảo bật/tắt tự chạy tại lần đăng nhập sau; không dừng server hiện tại. |

Cấu hình chỉ dành cho tài khoản Windows hiện tại, không cần quyền quản trị. File bật tạo shortcut `DRobotExam.lnk` trong thư mục Startup của người dùng; file tắt chỉ xóa shortcut này, không thay đổi mục khởi động của ứng dụng khác. Có thể kiểm tra shortcut bằng **Win+R → `shell:startup`**.

Backend và frontend chạy trong hai cửa sổ CMD thu nhỏ. Khi cần dừng, mở từng cửa sổ trên thanh tác vụ rồi đóng (hoặc nhấn **Ctrl+C** và xác nhận nếu được hỏi). Truy cập **http://localhost:5173** sau khi server khởi động xong; trình duyệt không tự mở. Các file `.bat` gọi PowerShell có sẵn của Windows ở bên trong, bạn không cần tự nhập lệnh; không thay đổi Execution Policy hệ thống.

Nếu cổng backend (mặc định 3001, đọc `PORT` từ `backend/.env`) hoặc frontend (5173) đã có chương trình sử dụng, launcher bỏ qua phần đó để tránh chạy trùng. Nếu website không hoạt động, kiểm tra ứng dụng chiếm cổng và thông báo trong cửa sổ server. Đây là chế độ phát triển hiện có của dự án, không phải Windows Service và không tự khôi phục sau lỗi. Không tự chạy simulator/MQTT bridge hoặc thay đổi firewall. Sau khi di chuyển/đổi tên thư mục dự án, chạy lại `enable_autostart.bat` để cập nhật đường dẫn.

Kiểm tra kiểu và build:

```powershell
npm run typecheck
npm run build
npm test
```

## Kiểm tra API

Trong PowerShell, `curl.exe` là chương trình curl thực:

```powershell
curl.exe http://localhost:3001/api/health
curl.exe -X POST http://localhost:3001/api/telemetry -H "Content-Type: application/json" -H "x-api-key: API_KEY_CUA_BAN" -d '{"device_id":"ESP32_01","temperature":28.5,"humidity":65.2}'
curl.exe "http://localhost:3001/api/telemetry/latest"
curl.exe "http://localhost:3001/api/telemetry/history?deviceId=ESP32_01&limit=20&page=1"
curl.exe "http://localhost:3001/api/telemetry/series?deviceId=ESP32_01"
curl.exe "http://localhost:3001/api/devices"
curl.exe -o telemetry.csv "http://localhost:3001/api/telemetry/export?deviceId=ESP32_01"
```

PowerShell cũng có thể gửi JSON bằng `Invoke-RestMethod`:

```powershell
$body = @{ device_id='ESP32_01'; temperature=28.5; humidity=65.2 } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://localhost:3001/api/telemetry -Headers @{ 'x-api-key'='API_KEY_CUA_BAN' } -ContentType 'application/json' -Body $body
```

`POST /api/telemetry` nhận `device_id` (chữ, số, `_`, `-`), nhiệt độ `-40..125`, độ ẩm `0..100`, `timestamp` ISO 8601 có offset tùy chọn; Server tự tạo timestamp UTC nếu thiếu. Trình mô phỏng thêm `source: "simulator"`; bản tin thường mặc định `device`. Server trả **201** khi lưu xong, **401** khi sai API Key và **400** khi dữ liệu sai. Các API đọc nhận `deviceId`, `from`, `to`; lịch sử còn nhận `page` và `limit` (tối đa 100). Biểu đồ dùng các điểm trung bình theo khoảng thời gian để không tải quá nhiều bản ghi. WebSocket phát `telemetry:new` sau mỗi lần ghi thành công.

## Mô phỏng khi chưa có ESP32

Sau khi Backend chạy, mở cửa sổ terminal thứ ba:

```powershell
npm run simulate
```

Lệnh gửi dữ liệu hợp lý mỗi 5 giây qua **cùng endpoint** với ESP32. Dashboard gắn nhãn **MÔ PHỎNG** cho các bản ghi này. Nhấn **Ctrl+C** để dừng. Có thể cấu hình `SIM_DEVICE_ID`, `SIM_INTERVAL_MS`, `SIM_SERVER_URL` bằng biến môi trường. Không có chế độ tạo dữ liệu giả trực tiếp trong biểu đồ.

## ESP32 thật

Xem [hướng dẫn Arduino](esp32-example/README.md). Để lấy IP LAN của máy chạy Backend trên Windows:

```powershell
ipconfig
```

Lấy địa chỉ IPv4 của adapter Wi-Fi (ví dụ `192.168.1.100`) và đặt `SERVER_URL` trong `esp32-example/config.h` thành `http://192.168.1.100:3001/api/telemetry`. Đảm bảo ESP32 và máy tính cùng mạng, `HOST=0.0.0.0` trong `backend/.env`, và firewall cho phép TCP 3001. Nếu router bật client isolation, hai thiết bị sẽ không liên lạc được. Dùng API Key giống Backend. Thiết bị thật được hiển thị không cần sửa Frontend.

## Cài đặt và trạng thái

- Thiết bị **Online** khi thời điểm Server nhận bản tin cuối (`receivedAt`) cách hiện tại không quá **30 giây**. Trạng thái được tính lại mỗi giây trên giao diện và mỗi lần gọi API, kể cả khi cảm biến gửi timestamp đo cũ.
- Nếu Socket.IO ngắt kết nối, dashboard có thông báo riêng và tự kết nối lại. Frontend cũng làm mới qua REST mỗi 30 giây.
- Ngưỡng cảnh báo nhiệt độ/độ ẩm nằm ở trang **Cài đặt**, lưu trong `localStorage` của trình duyệt. Mỗi trình duyệt có thể đặt ngưỡng riêng.
- Dữ liệu cũ không bị ghi đè. CSV xuất theo bộ lọc hiện tại, theo từng batch 1.000 dòng để tránh giữ cả tập dữ liệu trong RAM.

## Triển khai Internet với HTTPS

Trên VPS, cài Node.js 20.19+, sao chép mã nguồn, tạo `backend/.env`, chạy `npm ci`, `npm run db:migrate`, `npm run build`; chạy `npm run start -w backend` bằng trình quản lý dịch vụ (ví dụ systemd). Chỉ mở port 80/443 công khai. Đặt Caddy hoặc reverse proxy TLS tương đương trước ứng dụng: chuyển `/api/*` và `/socket.io/*` đến Backend port 3001, phục vụ `frontend/dist` cho các đường dẫn còn lại. Cấu hình `FRONTEND_ORIGIN` là origin HTTPS của website. Nếu frontend và API ở hai domain khác nhau, đặt `VITE_API_URL=https://api.example.com` **trước khi build Frontend** và thêm origin Frontend vào `FRONTEND_ORIGIN`.

Ví dụ Caddyfile khi frontend và API cùng domain:

```caddyfile
iot.example.com {
    handle /api/* {
        reverse_proxy 127.0.0.1:3001
    }
    handle /socket.io/* {
        reverse_proxy 127.0.0.1:3001
    }
    handle {
        root * /srv/iot/frontend/dist
        try_files {path} /index.html
        file_server
    }
}
```

Với ESP32 dùng HTTPS, thiết lập `SERVER_URL` thành `https://iot.example.com/api/telemetry` và cấu hình CA gốc tin cậy trong `ROOT_CA`. Không đưa API Key vào URL. Nên giới hạn truy cập trang quản trị và endpoint đọc bằng lớp xác thực của reverse proxy nếu dữ liệu không công khai. SQLite phù hợp một máy chủ ghi; khi cần nhiều instance, đổi Prisma datasource sang PostgreSQL và tạo migration tương ứng.

## Sao lưu và khôi phục

Dừng Backend trước khi sao chép `backend/prisma/dev.db` sang nơi lưu trữ an toàn; sau đó có thể khởi động lại. Nếu cần sao lưu khi hệ thống đang chạy, dùng lệnh SQLite `.backup` thay vì sao chép trực tiếp file đang ghi. Khi khôi phục, dừng Backend, thay file DB bằng bản sao lưu, giữ cùng schema/migration rồi khởi động lại. Sao lưu định kỳ và thử khôi phục trên máy riêng.

## API tóm tắt

| Phương thức | Đường dẫn | Chức năng |
| --- | --- | --- |
| POST | `/api/telemetry` | ESP32 gửi dữ liệu, yêu cầu header `x-api-key` |
| GET | `/api/telemetry/latest` | Số đo mới nhất và trước đó |
| GET | `/api/telemetry/history` | Lịch sử có phân trang, lọc thời gian/thiết bị |
| GET | `/api/telemetry/series` | Chuỗi điểm cho biểu đồ |
| GET | `/api/telemetry/export` | Tải CSV |
| GET | `/api/devices` | Thiết bị và trạng thái |
| GET | `/api/health` | Trạng thái API và database |

Các endpoint đọc/CSV và Socket.IO yêu cầu đăng nhập Username/Password; các ví dụ GET phía trên sẽ trả 401 nếu chưa gửi cookie phiên hợp lệ. API Key chỉ cấp quyền ghi từ thiết bị/Node-RED, không thay thế đăng nhập Dashboard. Khi đưa lên Internet phải dùng HTTPS và cân nhắc thêm giới hạn truy cập tại reverse proxy.


## Đăng nhập và bảo mật Dashboard

Phiên bản này yêu cầu Username/Password trước khi đọc API/CSV và nhận Socket.IO. Xem hướng dẫn cập nhật, tạo mật khẩu quản trị và kiểm thử tại [HUONG_DAN_DANG_NHAP.md](HUONG_DAN_DANG_NHAP.md).
