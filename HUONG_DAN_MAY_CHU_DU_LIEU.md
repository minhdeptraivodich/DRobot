# Cấu hình Web Server nhận và lưu dữ liệu robot trên Windows

**Luồng dữ liệu:** ESP32 → **EMQX MQTT/TLS :8883** → **Node.js/Express trên
Windows** → **SQLite** → **Dashboard React / Socket.IO**.

Web Server phục vụ bản Dashboard đã build, API và Socket.IO trên cùng địa chỉ.
Không cần chạy Vite khi triển khai. Menu **Máy chủ dữ liệu** hiển thị kết nối
EMQX, mẫu cuối của từng robot và số lượng bản ghi đã lưu. Chế độ `start:data`
chỉ giám sát; không cho điều khiển motor hoặc nạp lệnh tự hành. Lịch sử vẫn xem được.

## 1. Chuẩn bị

- Máy Windows luôn bật, có Internet tới EMQX qua cổng 8883. Cài Node.js 22 LTS
  trở lên và npm; Python 3 chỉ cần nếu chạy công cụ sao lưu.
- Nếu chuyển sang máy khác, sao lưu SQLite ở máy cũ trước (mục 4). Không chép
  nguyên folder `node_modules` từ máy cũ; cài lại các phụ thuộc.
- Dừng xe và chỉ chạy **một Backend cho robot/database**. Không chạy đồng thời
  Backend dev cũ với Web Server mới trên cổng 3001 hoặc cùng một DB.
- Chế độ máy chủ dùng firmware MQTT hiện tại; **không cần nạp lại ESP32**.

## 2. Cấu hình và khởi động

Trong `backend/.env` riêng của máy server, giữ thông tin đăng nhập quản trị,
`API_KEY`, khóa `ROBOT_CONTROL_KEY` và các giá trị MQTT đang hoạt động.
Giữ `DATABASE_URL` trỏ tới DB muốn lưu, mặc định `file:./dev.db` trong
`backend/prisma`. Không chép đè `.env` bằng `.env.example`.

Ví dụ cho lần thử **chỉ trên máy server**, không gửi mật khẩu qua chat:

```dotenv
DATABASE_URL="file:./dev.db"
PORT=3001
FRONTEND_ORIGIN="http://127.0.0.1:3001"
AUTH_COOKIE_SECURE=false
ROBOT_TRANSPORT=mqtt
ROBOT_MQTT_HOST=f5211c21.ala.asia-southeast1.emqxsl.com
ROBOT_MQTT_PORT=8883
```

Các dòng trên không thay cho `AUTH_USERNAME`, `AUTH_PASSWORD_HASH`,
`ROBOT_MQTT_USERNAME`, `ROBOT_MQTT_PASSWORD` và `ROBOT_CONTROL_KEY`.
Nếu chuyển máy, cập nhật đường dẫn CA nếu có dùng `ROBOT_MQTT_CA_PATH`.
Giữ tài khoản MQTT Backend đã cấp đúng quyền topic trong
[hướng dẫn EMQX](ROBOT_MQTT.md).

Mở PowerShell trong `DRobotExam`, chạy:

```powershell
npm.cmd ci
npm.cmd run db:migrate
npm.cmd run build:data
npm.cmd run start:data
```

`db:migrate` chỉ áp dụng các migration còn thiếu và sinh Prisma Client; không
dùng lệnh reset database. Với DB đang có dữ liệu, thực hiện sao lưu trước.
Sau lần cài đặt đầu, có thể chạy `start_data_server.bat` để mở Web Server
từ bản build đã có. Nếu thay mã nguồn, chạy lại `build:data`.

## 3. Kiểm tra tiếp nhận và lưu

1. Mở `http://127.0.0.1:3001`, đăng nhập. `/api/health` chỉ kiểm tra Web Server
   và DB, không xác nhận ESP32 đã kết nối.
2. Vào **Robot thật — dữ liệu**, chọn hoặc lưu `ROBOT_01` và bật thu. Không nhập
   IP ESP32 khi đang dùng MQTT.
3. Vào **Máy chủ dữ liệu**. Xác nhận **Backend đã kết nối EMQX**, `ROBOT_01`
   **Đang nhận mẫu**, và thời điểm mẫu cuối thay đổi. Số đếm SQLite làm mới tối
   đa mỗi 15 giây.
4. **Lịch sử dữ liệu** để lọc và xuất CSV; **Bản đồ & tự hành → Lượt chạy đã lưu**
   để xem lại đường chạy, vận tốc bánh và CTE. Trong `start:data` nút chạy bị khóa.

| SQLite | Dữ liệu |
|---|---|
| `SensorReading` | Nhiệt độ, độ ẩm và thời gian |
| `RobotSensorSnapshot` | DHT22, MQ-2, encoder, PWM, hướng và trạng thái kết nối |
| `TrajectoryRun` | Quỹ đạo tham chiếu, cài đặt PID/Pure Pursuit, thời gian và kết quả các lượt đã chạy |
| `TrajectorySample` | Vận tốc góc hai bánh, odometry và CTE của từng lượt |

Sở thích vẽ và tham số lưu trong trình duyệt được tách theo địa chỉ web. Khi
mở URL mới, các tùy chọn riêng của trình duyệt có thể cần nhập lại. Thông số
gắn với từng lượt trong SQLite vẫn đi cùng bản sao lưu.

Nếu trang trắng dù `/api/health` vẫn OK, kiểm tra đã chạy bản build mới chưa.
Chế độ `start:data` tự cho phép origin `127.0.0.1` và `localhost` trên cổng
đang nghe; các địa chỉ HTTPS vẫn phải có trong `FRONTEND_ORIGIN`.

## 4. Sao lưu và chuyển lịch sử

```powershell
python scripts/backup_server_db.py
```

Công cụ dùng API sao lưu SQLite, kiểm tra `quick_check`, lưu bản có dấu thời
gian trong `.tools/data-backups`. Nó không reset hay ghi đè DB thật. Với DB
khác mặc định, chỉ rõ `--db` và nếu muốn, `--out` tới thư mục lưu riêng.

Muốn chuyển lịch sử: sao lưu ở máy cũ; dừng Backend ở máy đích; giữ bản lưu
DB hiện có ở đích trước khi thay; đưa bản sao lưu vào vị trí khớp `DATABASE_URL`;
rồi chạy `npm.cmd run db:migrate` và `npm.cmd run start:data`. Không chép riêng
`dev.db` khi đang có tiến trình ghi và không phục hồi trong lúc Web Server đang chạy.
Không đưa DB hoặc bản sao lưu vào thư mục public.

## 5. Truy cập từ xa bằng HTTPS

Chế độ máy chủ luôn nghe trên **127.0.0.1**. Không mở trực tiếp cổng 3001,
cổng Vite 5173 hay cổng điều khiển ESP32 ra Internet.

- Dùng một **Cloudflare Tunnel có hostname cố định** (hoặc reverse proxy tương
  đương có HTTPS) trỏ tới `http://127.0.0.1:3001` và chuyển được WebSocket.
- Đặt `FRONTEND_ORIGIN` bằng đúng origin HTTPS, ví dụ `https://robot.example.com`
  (đổi sang tên miền thật), `AUTH_COOKIE_SECURE=true`, rồi khởi động lại server.
  Không dùng wildcard. Bảo vệ Dashboard bằng tài khoản riêng; có thể thêm
  Cloudflare Access nếu triển khai vào mạng công cộng.
- Nếu chỉ dùng laptop cục bộ, giữ thiết lập mục 2. Không bật cookie không bảo
  mật khi phục vụ Internet. Không dùng Quick Tunnel thay cho địa chỉ chính thức.

Chưa mở tunnel, đổi firewall hay khởi động dịch vụ trên một máy khác. Cần
tên miền/tunnel và quyền trên máy triển khai để làm bước đó.
