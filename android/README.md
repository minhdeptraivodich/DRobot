# Hai ứng dụng Android DRobot

Android 8.0 trở lên. Hai APK có ID riêng và có thể cài cùng lúc:

| APK | Link từ `quan_ly_du_an.bat` | Chức năng |
| --- | --- | --- |
| `dist/DRobot-Dieu-Khien.apk` | Bật mục **2**, rồi **10** và nhập `MO` | Đăng nhập Web điều khiển; chạy tự hành, STOP. |
| `dist/DRobot-Giam-Sat.apk` | Bật mục **3**, rồi **4** | Đăng nhập Web giám sát; xem camera trực tiếp, cảm biến và tải CSV. |

Chép hai file APK sang điện thoại, mở từng file để cài. Nếu Android hỏi, chỉ cấp
quyền **Cài ứng dụng không rõ nguồn gốc** cho ứng dụng bạn dùng để mở file APK.

Mở app và dán dòng URL HTTPS mà Cloudflare in ra (không dán phần `HTTPS_URL=`).
Chỉ nhập link do chính máy chủ của bạn tạo. Link đổi thì bấm **Đổi link**,
không cần cài lại APK. Hai app vẫn cần truy cập máy chủ; không điều khiển
ngoại tuyến. Khi thử tự hành từ xa, bố trí người có thể dừng robot tại chỗ.
App giám sát xem camera, nhận diện lửa/khói khi máy chủ có model, và có thể
chọn IP camera đã duyệt trên máy chủ.

APK dùng Android System WebView. Các file CSV tải từ server có thể lưu qua
trình chọn tệp Android. Nếu web tạo bản xuất ngay trong trình duyệt (`blob:`),
dùng Chrome cho thao tác xuất đó.

## Đóng gói lại trên Windows

Cần JDK 17 trở lên, nền tảng Android SDK 35 và Build Tools 35.0.0. Không cần
Gradle hay mở tunnel để build.

```powershell
powershell -ExecutionPolicy Bypass -File .\build-apk.ps1
```

Có thể truyền `-JavaHome`, `-AndroidJar` và `-BuildTools` nếu dùng các thư mục
công cụ riêng. Khóa ký nằm ngoài dự án, tại `%LOCALAPPDATA%\DRobotExam\AndroidSigning`;
mật khẩu tệp khóa được Windows bảo vệ theo tài khoản. Giữ lại khóa ký để cập nhật
bản cài đã phát hành. Không gửi khóa cho người cài APK. Khi phát hành bản mới,
tăng `versionCode` và `versionName` trong `AndroidManifest.xml`.
