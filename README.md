# Ảnh → G-code cho máy vẽ ESP32 + Pico

Web chuyển **ảnh đường nét** (tranh nét, chữ viết, sketch đen trắng) thành G-code cho máy vẽ của đồ án, rồi gửi qua Wi-Fi tới ESP32.
Firmware trong `esp32_plotter/` và `pico_cnc/` là **chuẩn duy nhất**: mọi lệnh, giới hạn và mô hình thời gian của web đều lấy từ đó (`FW` trong `js/core.js`).

```
index.html, styles.css, js/   web (JS thuần, không framework, không CDN)
esp32_plotter/                ESP32: SoftAP 192.168.4.1, POST /gcode /cmd /stop, WS /ws
pico_cnc/                     Pico: parser G-code, stepper X/Y, servo bút
test/                         script test + kết quả (ảnh test ở ../Anh_test)
```

## Cách dùng

1. Laptop bắt Wi-Fi AP của ESP32 (mặc định `192.168.4.1`).
2. Mở trực tiếp `index.html` bằng Chrome/Edge (không cần server).
3. Chọn ảnh → chỉnh ngưỡng nếu cần → xem trước → **Gửi lên máy**.
4. Nút **Kết nối** mở WebSocket `/ws` để theo dõi vị trí bút trực tiếp.
5. Các nút điều khiển:
   - Jog: gửi `G91 G1 X.. Y.. F..` rồi `G90`.
   - Home: `G28`. Máy về gốc logic (0,0) chứ không có công tắc hành trình.
   - Set Zero: `G92 X0 Y0`.
   - Nhấc/Hạ bút.
   - Tắt motor: `M18`. Trục quay tự do để đẩy tay, mất vị trí. **Pico không tự bật lại motor khi nhận lệnh di chuyển**: phải gửi `M17` (ô lệnh trực tiếp) trước khi jog hay vẽ, rồi Set Zero lại.
   - STOP: kiểm tra phản hồi của ESP32. Nếu không gửi được (lỗi HTTP hoặc quá 2 s không trả lời), web hiện thanh đỏ **"CHƯA DỪNG ĐƯỢC"** và tự gửi lại mỗi 1 s cho tới khi ESP32 xác nhận.
   - **Mẫu hiệu chuẩn**: sinh G-code đo máy, không cần ảnh (xem bên dưới).
   - **Gửi file .gcode có sẵn**: mở file làm sẵn (Inkscape, CAM…). File được mô phỏng từng dòng theo parser Pico, có xem trước và ước lượng thời gian (kể cả cung `G2`/`G3` I/J và `G4`), rồi gửi **nguyên văn** nếu hợp lệ. Nếu có lỗi, web liệt kê số dòng và lý do (20 lỗi đầu). Các lỗi bị chặn:
     - `G1X10` (thiếu dấu cách);
     - dòng `X.. Y..` không có `G` (Pico không nhớ G modal);
     - dòng có số thứ tự `N10 …`;
     - `G2`/`G3` dạng `R`;
     - `M3`/`M5`, dòng `Z` đứng một mình, `STOP` nằm trong file;
     - nhiều lệnh trên 1 dòng, dòng > 96 ký tự;
     - điểm ngoài vùng vẽ, kể cả điểm trên cung tròn;
     - file vượt ngưỡng SPIFFS.
   - **Lệnh trực tiếp**: gửi qua `/cmd`, tối đa 191 byte, không tự về Home. Web hiện phản hồi `← 200 ok` hoặc `← 409 Máy đang bận`.

## Quy trình chạy máy thật

1. **Bật nguồn** máy: driver động cơ, Pico, ESP32. Pico khởi động sẽ nhấc bút và coi vị trí hiện tại là (0,0).
2. **Đưa bút về góc gốc bằng tay.** Đó là góc X nhỏ nhất, Y nhỏ nhất, tức góc dưới-trái trên khung xem trước. Máy không có công tắc hành trình, nên góc này do bạn đặt.
   - Pico bật motor ngay khi khởi động nên trục bị khóa. Muốn đẩy tay: gửi `M18` (nút Tắt motor), đẩy xe trượt về góc gốc, rồi gửi **`M17`** để bật lại motor trước khi làm bước 5.
3. **Bắt Wi-Fi** của ESP32 trên laptop (SSID trong `esp32_plotter.ino`).
4. **Mở web**: mở `index.html` → bấm **Kết nối**. Ô trạng thái phải báo "Đã kết nối" và hiện "Idle".
5. **Set Zero** (`G92 X0 Y0`): lấy vị trí bút hiện tại làm (0,0).
   - Lần đầu chạy, nên jog thử 10 mm theo +X và +Y để chắc chiều trục khớp với khung xem trước. Nếu ngược chiều, sửa `INVERT_X/Y` trong firmware.
   - Sau khi jog thử, đưa bút về góc gốc rồi bấm Set Zero lại.
6. **Gửi file**: chọn ảnh (hoặc bấm **Mẫu hiệu chuẩn**) → kiểm tra khung xanh "G-code hợp lệ" → **Gửi lên máy**.
   - Trong lúc vẽ, chấm xanh trên khung xem trước cho biết vị trí bút.
   - Khi xong, ESP32 tự gửi `G28`: bút nhấc lên và về (0,0).
   - Bấm **STOP** thì máy dừng ngay, nhấc bút và **không** về gốc.

## Mẫu hiệu chuẩn (đo độ chính xác)

Nút **Mẫu hiệu chuẩn** sinh G-code trực tiếp, không qua xử lý ảnh, không RDP, không sắp thứ tự. Hình đặt ở góc dưới-trái vùng vẽ, cách gốc vùng vẽ 10 mm (lề 5 mm + 5 mm):

| Hình | Đo gì |
|---|---|
| Hình vuông 100 × 100 mm | Kích thước thật theo X và Y. Lệch thì hiệu chỉnh `STEPS_PER_MM_X/Y` theo công thức `mới = cũ × 100 / đo được`. Đo thêm 2 đường chéo để kiểm tra độ vuông góc. |
| Đường tròn Ø80, 360 cạnh | Đường kính đo theo X và theo Y (méo thành elip nếu hai trục lệch nhau), độ khép kín ở điểm đầu/cuối (độ rơ). |
| 8 nhóm × 5 vạch dài 30 mm, khoảng cách 2; 1,5; 1; 0,8; 0,6; 0,4; 0,3; 0,2 mm | Khoảng cách nhỏ nhất mà các vạch còn tách rời. Kết quả phụ thuộc cả nét bút lẫn độ rơ. Mọi vạch đều tiếp cận theo chiều +X nên độ rơ trục X không ảnh hưởng. |

Firmware đổi tọa độ sang bước bằng cách cắt phần lẻ (`(long)(mm·80)`), nên mỗi điểm có thể lệch tối đa 1 bước (0,0125 mm). Sai số này nhỏ hơn nhiều so với độ rộng nét bút.

ESP32 cần có header CORS (đã thêm vào `esp32_plotter.ino`). Nếu trình duyệt hỏi quyền truy cập mạng cục bộ, chọn **Cho phép**.

## G-code sinh ra (khớp parser Pico)

```
G21 G90          ; applyModalWords
G0 Z1            ; Z>0 → Z_ANGLE_UP (Z_MAP_MODE 0)
G0 F4800         ; rapidRate — F modal RIÊNG của G0
G1 F3000         ; feedRate  — F modal của G1, đặt 1 lần
G0 X.. Y..       ; mỗi nét: chạy không tới điểm đầu
G1 Z0            ;          hạ bút
G1 X.. Y..       ;          vẽ (2 chữ số thập phân; 1 bước = 1/80 mm)
G0 Z1            ;          nhấc bút
```

- Không có lệnh kết thúc. Khi hết file (không bị STOP), ESP32 tự gửi `G28`: nhấc bút, về (0,0).
- Không bao giờ sinh dòng `Z…` đứng một mình, vì Pico hiểu dòng đó là góc servo.
- Không dùng `M3`/`M5`, vì hai lệnh này bật chân spindle.
- Mỗi dòng ≤ 96 ký tự (`MAX_LINE_LEN`).
- Bộ kiểm tra chạy theo **danh sách trắng**: chỉ chấp nhận đúng các dạng lệnh trên. Lệnh bị chặn khi:
  - điểm nằm ngoài vùng vẽ (kể cả điểm của lệnh G0);
  - `G0` chạy khi bút đang hạ;
  - F vượt 4800;
  - file vượt ngưỡng an toàn của SPIFFS.

## Ước lượng thời gian = mô phỏng firmware

`estimateJob()` chạy "khô" chính file G-code giống hệt cách ESP32 và Pico xử lý:

| Thành phần | Theo firmware |
|---|---|
| Chuyển động | `moveTo()`: bước = `(long)(mm·80)` / `(mm·79)`; mỗi bước `10 µs + d`; `dMin = 1e6/(v·80)`, `dMax = 4·dMin`; ramp tuyến tính theo bước, dài `v²/(2·400)·80` bước, tỉ lệ ≥ 0.15; **dừng hẳn ở cuối mỗi dòng** |
| Bút | (105−50−1)·8 ms + 120 ms = **552 ms**, chỉ tính khi góc servo thực sự đổi |
| Truyền | ESP32 gửi từng dòng, chờ "ok": mặc định **8 ms/dòng** (ước lượng, chỉnh được) |
| Cuối job | `G28` do ESP32 gửi: về (0,0) bằng tốc độ G0 |

## Quy trình xử lý ảnh

| Bước | Nội dung |
|---|---|
| Tiền xử lý | Ảnh xám → thu nhỏ còn ≤ 1000 px → làm mờ → ngưỡng Otsu (chỉnh tay được) → bỏ đốm < 40 px² (tính ở 1000 px) → *lấp lỗ* |
| Đường tâm | Zhang-Suen → dựng đồ thị → cắt gai và gộp nút giao theo bán kính nét cục bộ → nối nét đi thẳng qua chỗ giao → *chấm đặc thành vòng tròn* |
| Đường viền | Marching squares, dùng cho nét rất dày hoặc hình tô đặc |
| Tối ưu (mm) | *Làm mượt* → đổi sang mm → RDP 0,25 mm → bỏ nét < 1 mm → *cắt nền trắng* (khung bao của các nét sẽ vẽ) → nối đầu mút < 0,5 mm → sắp thứ tự theo láng giềng gần nhất |

Các mục in nghiêng có công tắc bật/tắt trên giao diện.

## Test

```sh
node test/run-tests.js                 # mô hình firmware, định dạng G-code, test âm, ảnh PNG
# ở thư mục cha (Do_an_chuyen_nganh_IoT):
python -m http.server 5173 --bind 127.0.0.1
node test/run-browser.js               # 6 ảnh ../Anh_test qua chính trang web (cả JPEG)
node test/run-e2e.js                   # web mới + web nhúng ↔ ESP32 giả lập (test/mock-esp32.js):
                                       # STOP lỗi/timeout, 409, M18, lệnh trực tiếp, file .gcode có sẵn
```

Kết quả nằm trong `test/output/`:
- `*.gcode`: G-code.
- `*_app.png`: ảnh chụp giao diện.
- `*_preview.png`: dựng lại từ G-code, có đoạn G28.
- `*_strokes.png`: mỗi nét một màu.
- `summary.md`, `summary.json`: bảng số liệu.
