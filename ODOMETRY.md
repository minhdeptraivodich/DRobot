# Giám sát chuyển động Robot — hướng dẫn Windows / MQTT

Phần mở rộng này giữ nguyên Dashboard nhiệt độ/độ ẩm, Username/Password và API Key hiện có.
Backend là nơi duy nhất tích phân odometry; trình duyệt chỉ đọc pose đã lưu.

## 1. Thành phần được bổ sung

| Vị trí | Nội dung |
|---|---|
| `backend/src/odometry.ts` | Schema dữ liệu, hiệu chuẩn, công thức midpoint |
| `backend/src/odometry-service.ts` | Ghi tuần tự, transaction, deduplicate, quản lý stream/phiên |
| `backend/src/odometry-routes.ts` | API ghi bằng API Key; API đọc/điều khiển bằng đăng nhập |
| `backend/prisma/migrations/20261026000000_odometry/` | Migration chỉ thêm bảng, không sửa/xóa số đo môi trường |
| `frontend/src/RobotMonitor.tsx` | Thông số, lịch sử, cấu hình và điều khiển hiển thị |
| `frontend/src/TrajectoryCanvas.tsx` | Quỹ đạo tỷ lệ X/Y bằng nhau, zoom/pan, mũi tên |
| `node-red/encoder-flow.json` | Flow encoder độc lập, import được |
| `esp32-encoder/` | Sketch đọc quadrature hai bánh, MQTT/TLS |
| `backend/src/robot-simulator.ts` | Mô phỏng HTTP hoặc MQTT, không đụng simulator môi trường |

Database thêm `RobotDevice` (cấu hình), `EncoderStream` (boot/session từ ESP32),
`RobotSession` (phiên theo dõi có bản hiệu chuẩn riêng), `EncoderSample` và `RobotPose`.
Ticks/sequence được lưu dưới dạng SQLite REAL/Prisma Float để giữ số nguyên có dấu an toàn
trong phạm vi JavaScript ±9.007.199.254.740.991, không bị giới hạn Int 32-bit của Prisma.

## 2. Cập nhật an toàn bằng PowerShell

Mở PowerShell trong thư mục **DRobotExam** (chứa `package.json`):

```powershell
# Ngừng Node-RED/simulator/nguồn ghi trước khi sao lưu.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-startup.ps1 -Action Stop
# Nếu Backend được chạy theo cách khác, Ctrl+C ở terminal của Backend.
# Xác nhận Backend đã dừng trước khi copy; không copy nóng SQLite đang được ghi.
$backup = Join-Path $env:USERPROFILE ('Documents\DRobotExam-backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $backup
Copy-Item .\backend\prisma\dev.db $backup
Copy-Item .\backend\.env $backup
# Thư mục backup chứa bí mật: không chia sẻ/công khai.
npm.cmd ci
npm.cmd run db:migrate
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
.\start_all.bat
```

**Không chạy** `prisma migrate reset`, không xóa `dev.db`, không ghi đè `.env` đang dùng.
`db:migrate` dùng `migrate deploy`, không reset SQLite. Nếu Prisma báo `EPERM` khi đổi tên
`query_engine-windows.dll.node`, Backend hoặc Prisma Studio đang giữ DLL: dừng đúng chương trình đó
rồi thử lại. Không đóng tất cả tiến trình Node.js một cách tùy tiện.

Website: **http://localhost:5173**. Đăng nhập bằng tài khoản hiện có rồi chọn
**Giám sát chuyển động Robot** trong menu. Nếu chạy thủ công, dùng hai terminal:

```powershell
npm.cmd run dev:backend
# Terminal thứ hai:
npm.cmd run dev:frontend
```

## 3. Hiệu chuẩn robot thật — bắt buộc

Nhập mã robot, ví dụ `ROBOT_01`, mở phần **Cấu hình robot**, điền:

- `wheelRadiusLeft`, `wheelRadiusRight`: bán kính bánh thực tế có tải, mét.
- `wheelBase`: khoảng cách giữa tâm hai bánh, mét.
- `ticksPerWheelRevolution`: số tick thực tế đo được khi **bánh xe** quay đủ một vòng.
- `encoderSignLeft`, `encoderSignRight`: +1 hoặc −1 sao cho bánh đi về trước có delta dương.
- `maxWheelSpeed`: giới hạn vận tốc bánh hợp lý theo phần cứng, m/s. Vượt giới hạn sẽ lấy lại mốc, không tích phân bước bất thường.
- `maxGapMs`: khoảng mất mẫu tối đa cho phép nối bước (mặc định giao diện 2000 ms).
- `disconnectMs`: thời gian ngừng nhận để báo mất kết nối (mặc định giao diện 3000 ms).

Không có giá trị mặc định cho kích thước, ticks/vòng hoặc vận tốc tối đa robot thật.
Giới hạn nhập số nhằm tránh tràn số, không thay thế tài liệu kỹ thuật động cơ.

Nếu encoder ghi PPR tại trục motor: xác định nhà sản xuất đang nói chu kỳ/kênh hay số cạnh đã đếm;
chỉ nhân tỷ số truyền và hệ số x1/x2/x4 khi chúng **chưa** nằm trong giá trị công bố.
Sketch mẫu đếm cả hai cạnh của A và B (**x4**). Cách chắc chắn nhất là đánh dấu bánh và đo tick
sau một/vài vòng bánh, đối chiếu hai bên. Phiên bản này dùng một ticks/vòng chung; nếu encoder/hộp số
hai bên khác nhau, cần mở rộng cấu hình thành ticks/vòng riêng trước khi sử dụng.

Lưu cấu hình kết thúc phiên hiện tại; bản hiệu chuẩn của các phiên cũ không đổi.
Backend trả **409** cho gói robot chưa cấu hình thay vì âm thầm đoán thông số.

## 4. Công thức và quy ước

Robot bắt đầu tại **(0,0)**, θ=0 hướng **+X**, quay ngược chiều kim đồng hồ là dương.
Với delta tick đã nhân dấu encoder:

```text
dSL = 2π × wheelRadiusLeft  × deltaLeft  / ticksPerWheelRevolution
dSR = 2π × wheelRadiusRight × deltaRight / ticksPerWheelRevolution
dS = (dSR + dSL) / 2
dθ = (dSR - dSL) / wheelBase
x += dS × cos(θ + dθ/2)
y += dS × sin(θ + dθ/2)
θ = normalize(θ + dθ) trong [-π, π]
vLeft = dSL/dt; vRight = dSR/dt; v = dS/dt; ω = dθ/dt
distance += |dS|
```

Với nhánh MQTT/API, `dt` lấy từ timestamp đo của ESP32, **không** lấy từ khoảng nhận request.
Nhánh robot HTTP `/sensors` có liên kết tùy chọn riêng: dùng timestamp Backend nhận snapshot vì
firmware HTTP không có UTC/NTP; vận tốc chịu ảnh hưởng jitter mạng. Xem [REAL_ROBOT_WEB.md](REAL_ROBOT_WEB.md).
Quãng đường là quãng đường tâm robot; quay tại chỗ lý tưởng không tăng quãng đường tâm.
Góc nội bộ radian; Dashboard hiển thị độ và độ/s. Frontend không tự tích phân.

## 5. Hợp đồng dữ liệu và xử lý gián đoạn

Topic riêng: `drobot/esp32/encoder`. Không đổi topic/flow nhiệt độ và độ ẩm.

```json
{
  "device_id": "ROBOT_01",
  "timestamp": "2026-10-26T10:00:00.000Z",
  "encoder_left": 1250,
  "encoder_right": 1300,
  "sequence": 105,
  "session_id": "boot_unique_id",
  "source": "device"
}
```

Đây chỉ là ví dụ cấu trúc, không phải số đo thật. Counts tích lũy, có dấu, không gửi riêng delta.
`timestamp` ISO 8601 có múi giờ; `sequence` nguyên không âm, tăng đơn điệu trong stream.
`source` mặc định `device`; simulator luôn gửi `simulator` và dùng mã `SIM_...`.

| Tình huống | Hành vi |
|---|---|
| Mẫu đầu của phiên | Lưu mốc; chưa tích phân |
| Cùng device/stream/sequence và nội dung | HTTP 200 duplicate; không ghi/phát event lần hai |
| Cùng sequence nhưng nội dung khác | HTTP 409 |
| Sequence hoặc timestamp giảm/không tăng | HTTP 409, không làm thay đổi mốc |
| ESP32 reboot | Firmware tạo `session_id` mới; Backend đóng stream cũ, tạo phiên mới tại (0,0) |
| Gói từ stream đã đóng | Reject 409; bản duplicate đã lưu có thể trả 200 nhưng không tích phân |
| Stream chưa từng thấy nhưng timestamp cũ | Reject 409, không thay thế stream mới hơn |
| Mất mẫu quá `maxGapMs` (thời gian đo hoặc nhận) | Giữ pose, lấy mốc mới, không ước đoán chuyển động lúc mất dữ liệu |
| Counter reset rõ ràng / nhảy phi lý | Giữ pose, lấy lại mốc, `breakBefore=true` |
| Đảo chiều / tick âm | Tích phân bình thường theo dấu delta |
| Backend/website khởi động lại | Đọc mốc, pose, phiên và cấu hình đã lưu từ SQLite |

**Firmware phải đổi session_id mỗi lần boot hoặc chủ động đặt lại bộ đếm.** Không thể phân biệt hoàn hảo
một counter reset tùy ý với một bước lùi hợp lệ chỉ từ hai count. Có thể gửi tùy chọn
`counter_reset: true` để lấy lại mốc trong cùng stream. Backend cũng bảo thủ khi cả hai count đồng thời
về 0 và dùng ngưỡng tốc độ để ngăn bước nhảy. Vì vậy chuyển động thật tình cờ đưa cả hai count về 0
có thể mất một bước tích phân; reset không về 0 và nằm trong ngưỡng không thể tự phát hiện chắc chắn.
Không sửa timestamp lùi bằng cách tích phân `abs(dt)`; chờ đồng bộ NTP trở lại hoặc tạo stream mới đúng quy tắc.

## 6. API và bảo mật

| Method | Endpoint | Quyền |
|---|---|---|
| POST | `/api/odometry` | Header `x-api-key`, giống telemetry |
| GET | `/api/odometry/devices` | Cookie đăng nhập |
| GET | `/api/odometry/latest?deviceId=ROBOT_01` | Cookie đăng nhập; pose phiên đang theo dõi hoặc null |
| GET | `/api/odometry/sessions?deviceId=ROBOT_01&page=1&limit=50` | Cookie đăng nhập; phiên mới nhất trước |
| GET | `/api/odometry/history?sessionId=ID&after=0&limit=2000` | Cookie đăng nhập; mẫu tăng dần theo ID |
| POST | `/api/odometry/config` | Cookie + Origin trong `FRONTEND_ORIGIN`; body `{deviceId,config}` |
| POST | `/api/odometry/sessions` | Cookie + Origin; body `{deviceId,reason:"new-session" hoặc "reset-origin"}` |

History trả `nextCursor` và `snapshotEnd`; truyền `after=nextCursor&through=snapshotEnd`
để đọc trang tiếp của cùng snapshot đến khi `nextCursor=null`. Giới hạn trang 2000 mẫu.
Session list tối đa 100/trang; nút **Tải thêm phiên cũ** trên Dashboard giúp xem các phiên cũ hơn.

Socket.IO `odometry:new` chỉ gửi vào phòng `authenticated` **sau transaction lưu thành công**;
`odometry:session` thông báo đổi cấu hình/phiên. Auth hết hạn/đăng xuất vẫn ngắt socket theo cơ chế cũ.
Không đưa API Key hoặc MQTT password vào React. Khi triển khai khác origin, thêm chính xác origin website
vào `FRONTEND_ORIGIN`; dùng HTTPS cho môi trường công khai. API Key không cấp quyền đọc Dashboard.

Một hàng đợi ghi chung bảo đảm không tích phân chồng khi nhiều HTTP request tới đồng thời;
SQLite + bộ tích phân này thiết kế cho **một Backend instance**, không dùng nhiều worker/instance ghi đồng thời.

## 7. Import Node-RED

1. Giữ nguyên flow môi trường đang chạy. Import file `node-red/encoder-flow.json` bằng menu **Import → select a file**.
2. Trong cấu hình môi trường của Node-RED (hoặc tab environment), đặt:
   - `ENCODER_MQTT_HOST`: hostname EMQX Cloud, không kèm `mqtts://`.
   - `ENCODER_API_KEY`: API_KEY Backend hiện tại.
   - `ENCODER_BACKEND_URL`: mặc định `http://127.0.0.1:3001/api/odometry`.
3. Mở cấu hình broker **EMQX encoder**, nhập Username/Password MQTT, kiểm tra port 8883 và TLS.
   CA công khai được hệ điều hành tin cậy có thể để trống; CA riêng cần cấu hình CA và server name đúng.
   **Không tắt xác minh certificate.** MQTT credentials không nằm trong file export.
4. Nếu Node-RED chạy Ubuntu/VM/container khác máy Backend, `127.0.0.1` là chính máy/container đó:
   thay URL bằng địa chỉ Backend truy cập được. Chỉ mở firewall cần thiết; không gửi API Key qua HTTP Internet.
5. Deploy, kiểm tra MQTT connected và log. Backend phải có cấu hình robot trước khi gửi.

Flow bỏ gói retained để tránh phát lại một vị trí cũ. HTTP được gửi tuần tự với hàng đợi tối đa 200,
timeout 5 giây; lỗi/queue đầy ghi cảnh báo, **không có hàng đợi bền vững hay cam kết không mất mẫu**.
Không ghi log API Key. Kiểm tra HTTP 201/200 là đã xác nhận lưu; publish MQTT thành công chưa có nghĩa là SQLite đã lưu.
Không chạy bridge môi trường hiện tại thay cho flow encoder: bridge đó chỉ nhận nhiệt độ/độ ẩm và được giữ nguyên.

## 8. ESP32 hai encoder

1. Arduino IDE: board package **esp32 by Espressif Systems**, thư viện **PubSubClient**.
2. Mở `esp32-encoder/esp32-encoder.ino`; copy `config.h.example` thành `config.h`.
3. Điền Wi-Fi, EMQX hostname/port/user/password/root CA, device ID và **bốn GPIO thực tế**.
   GPIO mẫu là `-1` có chủ đích: sketch từ chối compile cho đến khi cấu hình, không tự đoán sơ đồ chân.
4. Chọn đúng board. Kiểm tra GPIO không trùng motor/flash/boot/UART và khả năng interrupt của board.
   Encoder output phải phù hợp điện áp GPIO **3,3 V**, chung GND; encoder 5 V cần mạch chuyển mức phù hợp.
5. `ENCODER_SEND_INTERVAL_MS=100` là 10 Hz; chỉnh 50..200 ms để đạt 20..5 Hz.
6. Cấu hình kích thước, ticks/vòng và dấu trong Dashboard rồi nạp sketch.

ISR đếm quadrature x4 có chiều; snapshot hai count được khóa đồng thời; tick không bị ngừng đếm khi MQTT reconnect.
NTP đồng bộ trước khi gửi timestamp/TLS. Mỗi boot tạo ID ngẫu nhiên mới; khi thêm lệnh reset counter vào firmware,
phải gọi `newStream()` tương ứng. Không có điều khiển motor trong sketch nên không tự chạy robot.
Đây là sketch giám sát riêng: khi ghép vào firmware điều khiển/môi trường hiện có, giữ nguyên nhiệm vụ cũ,
tránh xung đột chân, ISR và vòng lặp MQTT. Chưa compile/nạp kiểm tra trên board thực tế trong môi trường này.

PubSubClient publish **QoS 0**, không retained; subscribe QoS 1 không nâng publisher QoS 0 lên QoS 1.
Nếu cần giao nhận mạnh hơn, dùng MQTT client hỗ trợ publish QoS 1 và xác nhận ứng dụng; Backend đã deduplicate.
Không có backlog offline trên ESP32. Mạng/TLS blocking và nhiễu encoder có thể làm sai phép đo; với tần số xung cao
nên chuyển sang ESP32 PCNT/filter và kiểm tra tải ISR trước khi vận hành.

## 9. Mô phỏng riêng

Trong Dashboard chọn robot `SIM_ROBOT_01`, bấm **Nạp thông số MÔ PHỎNG** rồi **Lưu cấu hình**.
Thông số hư cấu dùng để kiểm thử: bán kính hai bánh 0,05 m, khoảng bánh 0,30 m, 1000 ticks/vòng,
dấu +1/+1, ngưỡng tốc độ 2 m/s. Không áp dụng các giá trị này cho robot thật.

```powershell
npm.cmd run simulate:robot
```

Mặc định gửi HTTP vào Backend hiện tại, 10 Hz. Simulator lần lượt chạy thẳng, rẽ trái/phải,
quay tại chỗ, lùi, dừng; gửi duplicate/gói cũ và một sequence chưa lưu đến muộn (mong đợi HTTP 409);
ngừng gửi rồi reboot với stream mới.
Nhấn Ctrl+C để dừng; `ROBOT_SIM_HZ` chỉnh 5..20. Dữ liệu được gắn nhãn **MÔ PHỎNG** và lưu như phiên riêng.

Để đi qua broker + Node-RED thật (cấu hình MQTT/CA trong `backend/.env` hoặc biến môi trường trước):

```powershell
$env:ROBOT_SIM_TRANSPORT='mqtt'
$env:ROBOT_SIM_HZ='10'
npm.cmd run simulate:robot
Remove-Item Env:ROBOT_SIM_TRANSPORT
Remove-Item Env:ROBOT_SIM_HZ
```

Biến MQTT simulator: `MQTT_HOST`, `MQTT_PORT` (8883), `MQTT_USERNAME`, `MQTT_PASSWORD`,
`MQTT_CA_PATH` tùy chọn, `MQTT_ENCODER_TOPIC` (mặc định topic encoder).
Chế độ MQTT publish QoS 1, có giai đoạn ngắt/kết nối lại broker; HTTP chỉ mô phỏng khoảng im lặng,
không chứng minh luồng MQTT hoạt động. `ROBOT_SIM_URL` đổi gốc URL Backend ở chế độ HTTP.

### Checklist Dashboard

- Sau hai mẫu hợp lệ: X/Y/vận tốc thay đổi; quay tại chỗ đổi θ nhưng gần như không dịch tâm.
- Stop simulator: sau `disconnectMs` hiện mất kết nối.
- Ctrl+R → chọn mục robot: khôi phục phiên hiện tại từ DB; chọn phiên trước để xem đường cũ.
- Pause biểu đồ: Backend vẫn ghi, thông số vẫn cập nhật; Resume nạp bù lịch sử.
- Xóa quỹ đạo hiển thị có xác nhận: chỉ ẩn điểm cũ trong trình duyệt, pose và Database không đổi;
  dữ liệu mới tiếp tục vẽ, reload hoặc chọn lại phiên để xem lại.
- **Phiên mới** và **Đặt lại gốc** đều tạo một phiên theo dõi tại (0,0), θ=0, distance=0;
  chúng không reset encoder vật lý, không điều khiển motor và không xóa phiên cũ.
- Zoom/pan không đổi pose; nút khung nhìn đưa camera về gốc, không đặt lại tọa độ robot.

Canvas giữ pixel đường cũ và chỉ thêm đoạn mới ở tối đa 10 fps; thay đổi khung nhìn mới vẽ lại đường.
Thông số/Recharts cập nhật theo batch 4 fps, encoder chart tối đa 600 điểm lấy thưa;
history API phân trang và có snapshot cursor. Toàn bộ quỹ đạo phiên hiện được nạp vào bộ nhớ trình duyệt:
phiên rất dài vẫn cần thêm cơ chế level-of-detail/giới hạn phiên khi triển khai lâu dài.

## 10. Tự chạy khi đăng nhập Windows / bật tắt ngay

| File / Action | Tác dụng |
|---|---|
| `enable_autostart.bat` / `Enable` | Bật chạy tại lần đăng nhập Windows tiếp theo |
| `disable_autostart.bat` / `Disable` | Tắt lần đăng nhập tiếp theo; không dừng server đang chạy |
| `toggle_autostart.bat` / `ToggleAutostart` | Đảo bật/tắt tự chạy; không đổi trạng thái server hiện tại |
| `start_all.bat` / `Start` | Chạy Backend + Frontend ngay |
| `stop_all.bat` / `Stop` | Dừng ngay tiến trình dự án nhận diện được; không xóa DB, không tắt autostart |
| `toggle_run.bat` / `Toggle` | Có tiến trình dự án → Stop; không có → Start |
| `Restart` | Stop rồi Start |
| `Status` | In trạng thái autostart và các tiến trình nhận diện được |

Ví dụ PowerShell:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-startup.ps1 -Action Status
# Bật tự chạy và chạy ngay (hai thao tác độc lập):
.\enable_autostart.bat
.\start_all.bat
# Tắt tự chạy và dừng ngay:
.\disable_autostart.bat
.\stop_all.bat
```

Chỉ áp dụng người dùng Windows hiện tại, không cần Administrator. Shortcut tại **Win+R → shell:startup**,
tên `DRobotExam.lnk`. Đổi vị trí thư mục dự án thì chạy Enable lại. Startup hiện dùng dev server,
không phải Windows Service, không tự phục hồi khi chương trình lỗi, không tự chạy Node-RED/MQTT/simulator.

Stop chỉ nhận diện CMD launcher `.bat` và CLI TSX/Vite có đường dẫn chính xác của dự án;
không kill theo tên `node.exe` hay theo port. Chương trình chạy bằng lệnh khác có thể không được nhận diện:
dùng Ctrl+C trong terminal của nó. Khi port bị ứng dụng khác chiếm, Start bỏ qua và cảnh báo, không dừng ứng dụng đó.
Stop dùng Windows `taskkill /T /F` trên cây tiến trình đã nhận diện: dừng cả cửa sổ và con; transaction chưa commit
được SQLite rollback khi mở lại. Nên Ctrl+C khi muốn shutdown mềm và luôn dừng nguồn ghi trước sao lưu.

## 11. Kết quả kiểm tra và giới hạn

Đã chạy `npm.cmd run typecheck`, `npm.cmd run build`, `npm.cmd test` thành công.
19 bài test (12 TypeScript + 4 bridge cũ + 3 flow encoder), gồm công thức các hướng chuyển động, encoder signs,
gap/reset/jump, dữ liệu sai, ghi đồng thời, duplicate/order, reboot, session reset, history/reload,
API Key, đăng nhập, Origin, Socket.IO sau lưu và logout; test dùng SQLite tạm riêng, không ghi vào DB thật.
Smoke test HTTP gửi 40 mẫu theo nhịp 20 Hz và kiểm tra mỗi mẫu có một event sau commit.
Flow JSON và function được kiểm thử FIFO, khóa chống hoàn tất trùng, giới hạn queue, dữ liệu sai,
retained, API Key và TLS; vẫn cần import/deploy kiểm thử trên Node-RED thực tế.

Đã chạy toàn bộ simulator HTTP với cấu hình 20 Hz trên SQLite tạm. Đã kiểm tra trình duyệt: quỹ đạo,
reload khôi phục lịch sử, Pause/Resume nạp bù, xóa hiển thị không xóa DB, reset origin tạo phiên mới,
chọn lại phiên cũ; bố cục không tràn ngang ở khung nhìn rộng 375 px. Không có lỗi console trong lần kiểm tra.
Đã kiểm tra Stop/Start trên Windows: port dự án được đóng/mở đúng, server kiểm thử riêng không bị dừng;
ToggleAutostart tắt rồi bật lại thành công. Trạng thái cuối: Backend/Frontend chạy, tự chạy đăng nhập bật.

Chưa có thông số robot thực, không có board/encoder/EMQX/Node-RED để xác minh vật lý end-to-end.
Chưa benchmark bền vững 20 Hz trên máy đích hoặc kiểm tra ISR ở tốc độ motor thực.
Mất dữ liệu không được suy đoán bù: đoạn di chuyển không biết bị bỏ qua để tránh bước nhảy.
Odometry không cung cấp GPS, vị trí tuyệt đối hoặc độ chính xác tuyệt đối; trượt bánh/sai hiệu chuẩn tích lũy sai số.
Pose lưu riêng, cấu hình snapshot và module integrator tách rời để có thể bổ sung IMU/LiDAR/SLAM sau này.

Build có cảnh báo bundle Frontend >500 kB, không phải lỗi build. `npm audit` tại lần kiểm tra hiện báo
5 mục mức high trong cây dependency hiện tại (body-parser, Zod, Prisma/config/deepmerge-ts);
chưa tự nâng major Prisma/Zod hay chạy `audit fix --force` vì có thể phá tương thích dự án.
Cần rà soát/nâng cấp có kiểm thử riêng trước khi công khai Internet.
