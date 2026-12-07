# MERGE_PLAN — Ghép gcode-converter (ESP32-S3) với Pixel2Plot (server MQTT)

Giai đoạn 0: khảo sát, chưa sửa code. Ngày 2026-12-07.

Viết tắt:
- **FW-S3**: `gcode-converter-main/esp32s3_plotter/esp32s3_plotter.ino`
- **SRV**: `CNC_plotter_operator-main/server/src/`
- **SIM**: `CNC_plotter_operator-main/simulator/sim.js`
- **PROTO**: `CNC_plotter_operator-main/docs/mqtt-protocol.md`

> Đường dẫn `*-main/` ở trên là hai bản giải nén cũ lúc khảo sát (2026-12-07). Chúng đã được dời vào `_backup_giai_doan_1/_archive_zip_cu/` **bên ngoài** repo và không còn dùng. Trong repo này: FW-S3 = `gcode-converter/esp32s3_plotter/esp32s3_plotter.ino`, SRV = `server/src/`, SIM = `simulator/sim.js`, PROTO = `docs/mqtt-protocol.md`. Các mục L7, L8 bên dưới mô tả hai bản cũ đó tại thời điểm khảo sát.

---

## 1. Những chỗ code khác với bản mô tả bối cảnh

Phần này nên đọc trước, vì vài điểm ảnh hưởng thẳng tới nguyên tắc 1 và 2.

| # | Bản mô tả nói | Code thực tế | Ảnh hưởng |
|---|---|---|---|
| L1 | Core 1 phát xung bước bằng "timer/ISR" | **Không có timer hay ISR.** `moveTo()` và `arcInterpolate()` phát xung bằng busy-wait `delayMicroseconds()` trong `motionTask`. STOP được kiểm tra ở mỗi bước qua `aborted()`. | Không đổi hướng làm. Chỉ cần sửa lại thuật ngữ trong tài liệu. |
| L2 | Core 1 "chuyên phát xung bước", parse lệnh ở core 0 | **Parser G-code chạy ở core 1.** `motionTask` gọi `executeLine()` rồi `processGCode()`. Core 0 chỉ cắt comment, cắt dòng còn 96 ký tự rồi đẩy chuỗi vào `motionQueue`. | Mọi sửa trong `processGCode` (ví dụ tách feed Z khỏi XY) là **chạm core 1** → cần bạn duyệt (Quyết định 3). Mục 6.2 có phương án làm ở core 0. |
| L3 | Servo nâng/hạ bút thuộc core 1 | `servoTask` chạy ở **core 0** (LEDC 50 Hz, 8 ms/độ, settle 120 ms). Core 1 chỉ đặt góc đích (`zServoMoveTo`) rồi chờ bằng `zServoWaitDone()`, trong đó gọi `vTaskDelay(1)`. | Vẫn giữ nguyên. Cần lưu ý: core 0 cũng gọi được `zServoMoveTo` trực tiếp, và `doStop()` đang làm như vậy. |
| L4 | Thông số 350×350 mm, 80 mm/s, G0 không có F chạy 50 mm/s | Đúng như FW-S3: `MAX_SPEED_MM_S 80`, `DEFAULT_RAPID_MM_S 50`, `DEFAULT_FEED_MM_S 25`, `ACCEL 400`, 80/79 bước/mm. Kích thước 350×350 **chỉ có ở web** (`core.js:59`, "jog 7 × 50 mm mỗi trục, Y còn dư ~30 mm"). | **Firmware không có soft limit.** Lệnh ra ngoài vùng vẽ vẫn bị chạy. Hiện chỉ server và web kiểm tra vùng vẽ. |
| L5 | `rapidRate` và `feedRate` là thông số cố định | Đây là biến **modal toàn cục, giữ nguyên giữa các job**. Một lệnh `G0 F…` hay `G1 F…` từ job trước vẫn còn tác dụng ở job sau. `absMode`/`mmMode` cũng vậy (ví dụ một lần jog `G91` mà quên `G90`). | Firmware MQTT phải đặt lại modal ở đầu mỗi job, xem mục 6.3. |
| L6 | Đã có `M2` nhưng firmware vẫn tự chạy `G28` | Đúng. `gcodeTask` (core 0) tự đẩy thêm `G28` khi hết file mà không bị STOP. | Có thể sửa ở core 0. |
| L7 | Repo gcode-converter đang ổn định | Git của `gcode-converter-main` **đang có thay đổi chưa commit**: thư mục `esp32s3_plotter/` chưa được track, `js/core.js`, `app.js`, `index.html`, `README.md` và test đã sửa, còn `esp32_plotter/` và `pico_cnc/` đã bị xóa (staged). | Phải commit phần này trước khi tạo branch, xem Quyết định 5. |
| L8 | `CNC_plotter_operator-main` là một repo | Thư mục này **không phải git repo**, có lẽ được giải nén từ file zip. | Không tạo branch trực tiếp được, xem Quyết định 5. |
| L9 | Simulator làm đúng PROTO | Gần đúng, nhưng có vài chỗ lệch nhỏ. PAUSE phát `event: "PEN_UP"`, không có trong bảng event. HOME đi `HOMING → IDLE` mà không phát `READY`. Khi bị E-Stop, sim **xóa `jobId`** rồi mới báo `ERROR`. Sim chấp nhận gói đến sai thứ tự. | Bảng đối chiếu ở mục 3 ghi rõ firmware sẽ theo PROTO hay theo SIM ở từng chỗ. **Đã sửa (2026-12-07):** sim theo firmware MQTT ở cả 4 chỗ; `server/test/sim-protocol.test.js` kiểm từng chỗ. |
| L10 | Thời gian ước lượng của server có thể so với `core.js` | `estimate()` trong `converter.js:697` tính theo **danh sách nét (paths)**, không tính theo file G-code. Công thức dùng hình thang lý tưởng, không có `ratio ≥ 0.15`, `dMax = 4·dMin`, 10 µs mỗi xung, servo 552 ms (server tính 560 ms). | Giai đoạn 1 cần thêm một hàm ước lượng **từ G-code** ở server, hoặc dùng lại `estimateJob` của `core.js`. |
| L11 | Server gửi feed vẽ F900 | Đúng, nhưng 900 mm/phút (15 mm/s) chỉ là trần lấy từ repo HTrang, "chưa có số đo". Web S3 đang vẽ thật ở `G1 F3000` (50 mm/s). | Xem Quyết định 4. |

---

## 2. Bản đồ chức năng

### 2.1 Firmware ESP32-S3 (`esp32s3_plotter.ino`, 1145 dòng)

| Lớp | Hàm / task | Core | Vào → ra |
|---|---|---|---|
| Cấu hình | `#define` dòng 40–113 | – | Chân GPIO, bước/mm, tốc độ, servo, giới hạn dòng và job |
| **Chuyển động** *(không sửa)* | `moveTo`, `arcInterpolate` (Bresenham và ramp) | 1 | mm, tốc độ → xung STEP/DIR, `posX/posY` |
| **Parser** *(không sửa nếu chưa được duyệt)* | `motionTask` → `executeLine` → `processGCode`, `applyModalWords`, `parseParm/hasParm` | 1 | `MotionCmd{gen,endPos,line}` → chuyển động hoặc servo. Cập nhật `gDone`, `gJobDonePos` |
| Servo | `servoTask`, `zServoMoveTo`, `zServoWaitDone`, `zValueToAngle` | 0 (task), 1 (gọi) | góc → LEDC |
| STOP | `doStop()` (`gStopGen++`, nâng bút) | gọi được từ mọi task | Hủy dòng đang chạy và các dòng đã xếp |
| Cầu nối giữa hai core | `queueLine`, `waitMotionIdle`, `claimBusy`, `motionQueue` (32 dòng), `hostMutex` | 0 | chuỗi → hàng đợi |
| Job | `gcodeTask`: đọc `gJobBuf` (PSRAM, 4 MB), đẩy từng dòng, **tự chạy G28 ở cuối** | 0 | PSRAM → `queueLine` |
| Lệnh lẻ | `cmdTask`, `usbTask` | 0 | `/cmd`, Serial → `queueLine` |
| **Mạng (sẽ thay)** | `netTask` (SoftAP), `setupServer` (`/gcode /cmd /stop /clear`, WS `/ws`), `statusTask` (đẩy WS mỗi 250 ms), web UI nhúng `UI[]` | 0 | HTTP/WS |
| Khởi động | `setup()`: GPIO, PSRAM, RTOS, servo, bật motor, mạng, các task, `motionTask` ở core 1, tắt WDT core 1 | 1 rồi xóa `loop` | – |

### 2.2 Server Pixel2Plot (`server/src/`)

| File | Vai trò | Điểm vào / ra |
|---|---|---|
| `index.js` | Khởi động Express, broker, MQTT client, status service | – |
| `config.js` | Cổng, `transfer.chunkSize = 2048`, `fileAckTimeoutMs = 30000`, heartbeat 5 s / timeout 15 s, `workArea` lấy từ profile | – |
| `machine-profile.js` | **Thông số máy** (120×80, F900, rapid 9000, …) và `validateGcode()` (kiểm theo danh sách trắng) | Được `converter.js`, `dispatcher.js`, `api.js`, `db.js` đọc |
| `converter.js` | Ảnh → nét → G-code, `autoTune` (worker `tune-worker.js`), `estimate()`, chấm IoU | REST `/api/drawings…` |
| `trace-paths.js` | Dò nét (đường tâm, đường viền, tô gạch) | – |
| `dispatcher.js` | Hàng đợi FIFO cho từng máy, `tryDispatch` (`START_JOB` rồi các gói), `onMachineEvent`, `control` (pause/resume/cancel) | MQTT `cnc/<id>/cmd`, `cnc/<id>/file` |
| `statusService.js` | Nghe `cnc/+/status`, kiểm hợp lệ, cập nhật DB, watchdog nhịp tim | MQTT → DB → realtime |
| `mqttBroker.js` | Aedes nhúng: xác thực bằng token máy, ACL theo topic, payload trạng thái ≤ 4096 B, không retain | TCP :1883 |
| `mqttClient.js` | Client nội bộ của server | – |
| `api.js` | REST: drawings, jobs, admin (machines, `POST /machines/:id/home` gửi `HOME`) | HTTP |
| `realtime.js` | WebSocket tới trình duyệt | – |
| `db.js` | SQLite: users, machines (`work_width/height` mặc định lấy từ profile, **có kẹp vào trần**), jobs, job_events | – |
| `auth.js`, `accounts.js`, `sessions.js`, `google-auth.js` | Đăng nhập, phiên, OAuth | – |

`web/` gồm SPA (`app.js` khoảng 1950 dòng, `preview.js`, `edit-workspace.js`) và `simulator/sim.js` (bản hiện thực tham chiếu của PROTO).

### 2.3 Web tĩnh gcode-converter (`js/core.js`, `js/app.js`)

`core.js` chứa `FW` (bản sao thông số FW-S3), xử lý ảnh (Otsu, Zhang-Suen, marching squares, RDP, sắp thứ tự nét), sinh G-code theo dạng riêng (`G0 F4800`, `G1 F3000`, không có M2), `validate` và `estimateJob()`. Hàm `estimateJob()` mô phỏng từng dòng sát với firmware.

**G-code của web tĩnh sẽ không qua được `validateGcode` của server** (thiếu `G0 Z…` ở dòng 3, thiếu M2, có dòng `G0 F…`). Việc này liên quan tới Giai đoạn 4.

---

## 3. Đối chiếu giao thức PROTO ↔ FW-S3

Ký hiệu: ✅ có sẵn, dùng lại được · 🟡 có một phần · ❌ phải viết mới

| Mục PROTO | FW-S3 hiện có | Cần làm (core 0) |
|---|---|---|
| Wi-Fi STA, tự kết nối lại | ❌ chỉ có SoftAP | `WiFi.mode(WIFI_STA)`, auto-reconnect, đọc cấu hình từ `secrets.h` (gợi ý dùng NVS sau) |
| Kết nối MQTT: `clientId` = `username` = mã máy, `password` = token, keep-alive 30 s | ❌ | MQTT client, xem Quyết định 6 về thư viện |
| LWT `cnc/<id>/status` `{"state":"OFFLINE","event":"LWT"}` QoS 1, không retain | ❌ | Cấu hình will khi kết nối |
| QoS 1 cho mọi bản tin | ❌ | Cần thư viện publish được QoS 1. **PubSubClient chỉ publish QoS 0**, nên không dùng được |
| Subscribe `cmd`, `file` | ❌ | – |
| `START_JOB` {jobId,size,chunks,crc32} → `RECEIVING`; nếu không rảnh thì `FILE_ERROR` `"BUSY"` | 🟡 có `claimBusy`, buffer PSRAM `gJobBuf` (4 MB) | Kiểm `size ≤ gJobCap`, reset `gJobLen`. Nếu nhận lại `START_JOB` cùng `jobId` thì bỏ qua (như SIM) |
| Gói `file` {jobId,seq,total,crc32,data base64} | 🟡 có buffer | Giải base64, `esp_rom_crc32_le` từng gói rồi `memcpy` nối tiếp vào PSRAM. **Thiếu hoặc sai thứ tự** (seq ≠ số chờ) → `FILE_ERROR`. **Trùng** (seq < số chờ, do QoS 1 gửi lại) → bỏ qua. Payload khoảng 2,8 KB, nên buffer MQTT phải ≥ 4 KB |
| Timeout 30 s chưa đủ gói → bỏ file, báo lỗi kèm `jobId`, về `IDLE` | ❌ | Bộ đếm thời gian ở core 0 |
| Đủ gói: kiểm `size` và CRC toàn file → `FILE_OK`, rồi `READY`/`JOB_READY`, rồi `DRAWING` | ❌ | Đề xuất thêm: quét file ở core 0 **trước** `FILE_OK`, nếu có tọa độ ngoài 350×350 thì `FILE_ERROR` `"OUT_OF_BOUNDS"` (soft limit, không chạm core 1). Trường `error` vốn là chuỗi tự do nên không phá giao thức |
| `DRAWING` + `progress` 0–100, gửi khi tăng ≥ 2 % | 🟡 có `gJobDonePos / gJobTotal` (theo byte) | Tính % theo byte đã chạy xong. Server kiểm `0 ≤ progress ≤ 100` và là số |
| `PAUSE`: dừng sau dòng hiện tại, nâng bút → `PAUSED` | ❌ (chỉ có STOP) | Xem mục 6.1, làm được hoàn toàn ở core 0 |
| `RESUME`: hạ bút nếu trước đó đang hạ, chạy tiếp | ❌ | Mục 6.1 |
| `CANCEL` → dừng, nâng bút, xóa file, `CANCELLED` rồi `IDLE` | 🟡 `doStop()` | `doStop` + `waitMotionIdle` + chờ servo xong, rồi mới phát `CANCELLED` (PROTO yêu cầu đã nâng bút xong) |
| `HOME` (thoát `ERROR`) | 🟡 `G28` (soft: nâng bút, về 0,0) | Phụ thuộc Quyết định 1 |
| `HEARTBEAT` mỗi 5 s | ❌ | Task định kỳ ở core 0 |
| `READY` khi boot xong / sau khi về gốc | ❌ | Boot: `BOOT → (HOMING) → IDLE` + `READY`, `jobId: null` |
| `JOB_DONE` → `IDLE` với `jobId: null` | 🟡 có điểm kết thúc của `gcodeTask` | Phát `JOB_DONE` kèm `jobId`, sau đó `IDLE` |
| `ERROR` (E-Stop, Limit) | ❌, chưa có phần cứng | Quyết định 1 |
| `RECONNECTED`, gửi bù sự kiện sau khi có mạng lại, **vẽ tiếp khi mất Wi-Fi** | ❌ | Hàng đợi sự kiện chờ gửi (vài chục mục) trong RAM. Job đã nằm trong PSRAM nên vẽ tiếp được, chỉ cần tách luồng vẽ khỏi luồng mạng |
| Mỗi lần đổi `state` gửi một bản tin; bản tin ≤ 4 KiB | ❌ | Bản tin của firmware dưới 200 B |
| Mất điện → mất job | ✅ (PSRAM vốn mất khi mất điện) | Boot báo `IDLE` + `READY`, `jobId: null`. Server tự đánh dấu `needs_inspection` (đã có trong `dispatcher.onMachineEvent`) |
| §7 G-code: `G21`, `G90`, `G0 Z5`, `G1 Z0 F300`, `G0/G1 X Y F`, `M2`, `;` | ✅ chạy được (đã đối chiếu `processGCode`) | Có hai điểm cần sửa, xem 6.2 và 6.4 |

**Chỗ có thể phải đổi giao thức (nguyên tắc 4, chưa tự đổi):**

- **P1. Bản tin capability** cho trường hợp soft-home (Quyết định 1). PROTO chưa có. Đề xuất: thêm trường **tùy chọn** `caps` vào bản tin `READY` lúc boot, ví dụ `{"caps":{"homing":"soft","limits":false,"estop":false,"area":[350,350],"fw":"v4.0-S3-MQTT"}}`. `statusService` chỉ kiểm các trường đã biết nên trường lạ không làm hỏng server hay SIM, tức là tương thích ngược. Dù vậy đây vẫn là thay đổi hợp đồng, nên cần bạn duyệt.
- **P2. `error: "OUT_OF_BOUNDS"`** khi quét file: chỉ là một giá trị mới cho trường chuỗi đã có.
- **P3. Cách ghi "data base64 tối đa 2048 byte" dễ hiểu sai.** Server cắt **2048 byte gốc**, nên chuỗi base64 dài khoảng 2732 ký tự. Chỉ cần sửa câu chữ trong tài liệu.

Không thấy chỗ nào **không thể** hiện thực trên ESP32-S3.

---

## 4. Thông số máy bị lệch và các chỗ hardcode

### 4.1 Bảng lệch

| Thông số | FW-S3 (thật) | Web S3 `core.js` | Server `machine-profile.js` |
|---|---|---|---|
| Vùng vẽ | – (không có soft limit) | 350 × 350 | **120 × 80** |
| Tốc độ tối đa | 80 mm/s (`F` bị kẹp ở 4800) | 80 | – |
| G0 không có F | 50 mm/s | 50 | **rapidFeed = 150 mm/s (9000 mm/phút)** |
| G1 không có F | 25 mm/s | 25 | – |
| Feed vẽ mặc định / tối đa | – | F3000 | **F900 / tối đa 900** |
| Travel có kiểm soát tối đa | – | – | 2400 mm/phút |
| Gia tốc | 400 | 400 | 400 |
| Bước/mm X / Y | 80 / 79 | 80 / 79 | 80 / 79 |
| Đổi trạng thái bút | (105−50−1)·8 + 120 = **552 ms** | 552 | **560 ms** (`(105−50)·8+120`) |
| Dòng tối đa | 96 | 96 | 96 |
| Job tối đa | 4 MB PSRAM | 4000 KB | upload ảnh 5 MB, G-code không giới hạn |

### 4.2 Các chỗ hardcode cần sửa ở Giai đoạn 1

| File:dòng | Nội dung |
|---|---|
| `server/src/machine-profile.js:3-14` | `workArea 120×80`, `drawFeed 900`, `controlledTravelMax 2400`, `rapidFeed 150*60`, `penTransitionSeconds` |
| `server/src/db.js:50-51, 116-117, 145-147` | Mặc định cột `work_width/height` và giá trị seed của máy lấy từ profile. **Máy đã có trong DB vẫn giữ 120×80** vì câu UPDATE chỉ kẹp các giá trị vượt trần, nên cần thêm migration |
| `server/src/api.js:240, 259` | Thông báo lỗi "Vùng máy HTrang tối đa 120 × 80 mm" |
| `web/app.js:449, 1274` | Fallback `{ w: 120, h: 80 }` |
| `web/index.html:492-501` | Ô `widthMm`/`heightMm` có `value/max 120/80` và chữ "Tối đa 120 × 80 mm" |
| `web/index.html:619, 622` | `drawFeed max 900`, `controlledTravelFeed max 2400` |
| `web/index.html:784-786` | Ô `workWidth/workHeight` trong trang quản trị, `max 120/80` |
| `docs/api.md:30`, `docs/machine-profile.md:7-12` | Mô tả dải giá trị cũ |
| `server/test/auto-tune.test.js:9,61-62`, `path-edits.test.js:9`, `tracing.test.js:50`, `tools/benchmark-tuning.js:14` | `area = {120, 80}` trong test và benchmark. Các file này **nên giữ 120×80** làm vùng thử cố định để số liệu benchmark không đổi, và tách khỏi profile |
| `server/src/converter.js:697-720` | `estimate()` dùng mô hình khác firmware (L10) |
| FW-S3 `#define` 67–90, `core.js:21-36, 59` | Phía firmware và web: phải khớp với `machine-profile.json` |

**Đề xuất nguồn thông số duy nhất:** đặt `machine-profile.json` ở gốc repo hợp nhất. `machine-profile.js` đọc file JSON này. Thêm `tools/check-firmware-profile.js` để parse các `#define` trong `.ino` (và `FW` trong `core.js` nếu giữ) rồi so với JSON, chạy được bằng `npm test`. Firmware không đọc JSON lúc chạy, mà dùng script kiểm này để phát hiện lệch.

---

## 5. Cấu trúc thư mục (cây thật trên branch `feat/mqtt-firmware`)

Repo hợp nhất: `Gnut1111/CNC_plotter_operator`. Không di chuyển thư mục nào của nhóm. Chỉ thêm `machine-profile.json`, `tools/`, `gcode-converter/` (subtree) và firmware mới trong `firmware/`.

```
CNC_plotter_operator/
├── machine-profile.json           NGUỒN THÔNG SỐ DUY NHẤT (mới)
├── MERGE_PLAN.md                  (mới)
├── README.md, CONTRIBUTING.md, CLAUDE.md
├── server/                        Pixel2Plot (Node, Express, aedes) — nhóm Web/Server
├── web/                           SPA Pixel2Plot — nhóm Web/Server
├── simulator/                     sim.js (tham chiếu PROTO) — nhóm Web/Server
├── hardware/                      README: tình trạng thực tế + thiết kế theo đề cương
├── firmware/
│   ├── README.md
│   ├── esp32s3_mqtt/              FIRMWARE MỚI (Giai đoạn 2)
│   │   ├── esp32s3_mqtt.ino       khối chuyển động + parser chép NGUYÊN từ esp32s3_plotter.ino,
│   │   │                          lớp mạng viết lại bằng MQTT
│   │   ├── secrets.example.h      giá trị giả; secrets.h thật nằm trong .gitignore (**/secrets.h)
│   │   └── README.md              FQBN, tùy chọn build, cách biên dịch bằng arduino-cli
│   └── legacy/                    esp32_plotter.ino, pico_cnc.ino (tham khảo)
├── gcode-converter/               git subtree (giữ lịch sử, có commit mốc b3c81110)
│   ├── esp32s3_plotter/           firmware HTTP/SoftAP ĐÃ KIỂM CHỨNG — giữ để đo và dự phòng
│   │   ├── esp32s3_plotter.ino
│   │   └── secrets.example.h      SOFTAP_PASSWORD
│   ├── js/firmware-model.js       mô hình thời gian dùng chung (web tĩnh + server)
│   ├── js/core.js, index.html     web tĩnh (số phận quyết ở Giai đoạn 4)
│   └── test/
├── tools/                         (mới)
│   ├── check-firmware-profile.js  #define / FW trong core.js khớp JSON; feed không vượt trần firmware
│   ├── check-secrets.js           không file nào ngoài secrets.h chứa mật khẩu/token thật
│   ├── position-drift.js          mô phỏng float32 phép tính vị trí của firmware
│   ├── feed-ladder.js, make-timing-set.js
│   └── check-motion-core.js       (Giai đoạn 2) khối chuyển động không đổi so với mốc
└── docs/                          mqtt-protocol.md, machine-profile.md, api.md, timing/, ...
```

Về việc giữ nguyên core 1: trong `.ino` mới, mình sẽ đặt hai comment marker `// ==== BEGIN MOTION CORE (do not edit) ====` và `END` bao quanh khối từ `GPIO NHANH` tới hết `motionTask`. `check-motion-core.js` so khối này với bản gốc và báo lỗi nếu khác dù chỉ một byte.

---

## 6. Thiết kế sơ bộ cho các điểm khó của Giai đoạn 2

### 6.1 PAUSE / RESUME mà không chạm core 1

- **PAUSE (core 0):**
  1. Đặt cờ `paused` để `gcodeTask` ngừng đẩy dòng mới.
  2. Giữ `hostMutex` rồi **rút hết** các dòng còn nằm trong `motionQueue` bằng `xQueueReceive` từ core 0, đồng thời trừ `gQueued` tương ứng. Như vậy chỉ còn đúng dòng mà core 1 đang chạy.
  3. Chờ `gDone == gQueued`.
  4. Ghi lại `resumePos = gJobDonePos` (byte cuối của dòng đã chạy xong) và `penWasDown = (zCurrentAngle == Z_ANGLE_DOWN)`.
  5. Đẩy dòng `G0 Z5` để nâng bút.
  6. Báo `PAUSED`.
- **RESUME:** nếu `penWasDown` thì đẩy `G1 Z0`, sau đó `gcodeTask` đọc tiếp từ `resumePos`. Các biến modal (feed, abs) vẫn đúng, vì những dòng bị rút ra chưa hề được core 1 chạy.
- **Giới hạn cần biết:** "sau dòng hiện tại" có thể kéo dài nhiều giây, vì một dòng `G1` 300 mm ở 15 mm/s mất 20 s. G-code của server chia nét thành nhiều đoạn ngắn, nên thực tế thường dưới 1 s.

### 6.2 `G1 Z0 F300` đặt `feedRate = 5 mm/s`

- **Phương án A (đề xuất, không chạm core 1):** trước khi `queueLine`, core 0 bỏ từ `F` khỏi những dòng **chỉ có Z** (không có X/Y). Servo có tốc độ cố định, nên F trên dòng Z vốn không có tác dụng gì.
- **Phương án B:** sửa `processGCode` để bỏ qua F khi dòng chỉ có Z. Cách này chạm core 1, cần bạn duyệt.

### 6.3 Biến modal còn sót từ job trước (L5)

Ở đầu mỗi job, core 0 đẩy thêm `G21 G90` và `G0 F3000` (đưa `rapidRate` về 50 mm/s, đúng mặc định). `feedRate` không cần reset, vì mọi dòng G1 vẽ của server đều mang F. Toàn bộ việc này làm ở core 0.

### 6.4 M2 và G28

**Đề xuất:** với job MQTT, **bỏ việc tự chạy `G28`**. File của server đã kết thúc bằng `G0 X0 Y0` (về gốc) rồi `M2` (nâng bút), nên G28 là thừa. `validateGcode` đã bắt buộc hai dòng cuối này, vì vậy mọi file hợp lệ đều tự về gốc. Hành vi này sẽ được ghi vào PROTO §7.

### 6.5 Thư viện MQTT (Quyết định 6)

| Lựa chọn | Ưu | Nhược |
|---|---|---|
| **esp-mqtt** (`mqtt_client.h`, có sẵn trong core 3.3.8 đã cài) | Không phải cài thêm; publish QoS 1; có outbox; buffer chỉnh được; xử lý được bản tin lớn | Task nội bộ của thư viện **không ghim được core** trong bản build Arduino (sdkconfig không có `MQTT_USE_CORE_x`, struct `task_t` chỉ có priority). Task này có thể chạy ở core 1 khi `motionTask` rảnh. Không gây chen xung bước, vì `motionTask` có ưu tiên `configMAX-2` và chiếm core trong lúc phát xung. Ngắt Wi-Fi vẫn ở core 0. |
| 256dpi **arduino-mqtt** (lwmqtt) | Chạy ngay trong task core 0 của mình; publish QoS 1 | Phải cài thêm thư viện; publish QoS 1 chặn tới khi có PUBACK (chỉ ở core 0, chấp nhận được) |
| PubSubClient | Phổ biến | **Không publish được QoS 1**, nên loại |

Mình đề xuất **esp-mqtt**.

### 6.6 Toolchain

**Đã xử lý:** dùng `arduino-cli` đi kèm Arduino IDE 2.x (`<thư mục IDE>/resources/app/lib/backend/resources/arduino-cli.exe`) với `--config-file` của IDE (`~/.arduinoIDE/arduino-cli.yaml`), nên dùng lại core esp32 3.3.8 và thư viện đã cài trong sketchbook. FQBN ghi trong README của từng firmware.

---

## 7. Kế hoạch kiểm thử (tóm tắt, chi tiết ở Giai đoạn 3)

- **Giai đoạn 1:** test so `estimate` của server với `estimateJob` của `core.js` trên cùng file G-code, yêu cầu lệch < 10 %. Test `check-firmware-profile`.
- **Giai đoạn 2/3:**
  - Script `tools/mqtt-trace.js` ghi lại chuỗi bản tin `cnc/<id>/status` của SIM và của firmware trên cùng một job, rồi so trình tự state/event (bỏ qua `ts`).
  - Test server cho các việc: chia gói, CRC32, chuyển trạng thái của dispatcher (với client MQTT giả), gói trùng/thiếu, timeout.
- **Checklist máy thật:** nhận job, vẽ, pause giữa bài, resume, stop/cancel, rút điện, mất Wi-Fi, gửi job vượt 350×350, gửi job khi máy bận.

---

## 8. Quyết định cần bạn trả lời

1. **Phần cứng đã có công tắc hành trình X/Y và nút E-Stop chưa?** Nếu đã có thì cho mình biết GPIO và kiểu đấu (NO/NC, có pull-up hay không). Nếu chưa có thì làm soft-home và đánh dấu TODO.
2. **Có duyệt trường tùy chọn `caps` trong bản tin `READY` (P1) và `error: "OUT_OF_BOUNDS"` (P2) không?**
3. **Tách feed Z khỏi feed XY:** chọn phương án A (core 0, đề xuất) hay B (sửa `processGCode`, chạm core 1)?
4. **Trần feed vẽ của server:** giữ F900 (15 mm/s) như hiện tại, hay nâng lên F3000 mà web S3 đang vẽ thật? Rapid sẽ đặt 50 mm/s theo firmware. Có cần thêm số "draw feed tối đa đã kiểm chứng" vào `machine-profile.json` không?
5. **Git:**
   - (a) Có commit các thay đổi đang dở trong `gcode-converter-main` trước không?
   - (b) Repo hợp nhất đặt ở đâu? (Đã chốt: repo GitHub của nhóm, xem §9 mục 5.)
6. **Thư viện MQTT:** dùng esp-mqtt (đề xuất) hay arduino-mqtt?
7. **Toolchain:** cho phép tải `arduino-cli` portable (6.6a) hay bạn tự build (6.6b)?
8. **Bỏ G28 tự động** cho job MQTT và dựa vào `G0 X0 Y0` + `M2` có sẵn trong file (6.4): đồng ý không?

---

## 9. Quyết định đã chốt (2026-12-07)

| # | Chốt |
|---|---|
| 1 | Chưa có công tắc hành trình và E-Stop: soft-home. Vẫn hiện thực đủ đường `ERROR → HOME → IDLE`, ERROR sinh từ lỗi logic. Khối endstop/E-Stop khai báo sẵn sau `#define ENABLE_ENDSTOPS 0`. |
| 2 | Duyệt `caps` (tùy chọn, trong bản tin READY) và `error: "OUT_OF_BOUNDS"`. Phải cập nhật PROTO, SIM (kèm 3 chỗ lệch L9) và server (OUT_OF_BOUNDS là lỗi job, không đặt `needs_inspection`). Soft limit áp cho cả lệnh lẻ qua `cmd`. |
| 3 | Ở core 0. Dòng chỉ gồm `G0/G1 Z… [F…]`: góc = `zValueToAngle(Z)` của firmware; bằng `Z_ANGLE_UP` → `PENUP`, bằng `Z_ANGLE_DOWN` → `PENDOWN`; góc khác hoặc dòng có thêm từ khác → không đổi, bỏ F, cảnh báo. Hằng số lấy từ `machine-profile.json` (`servo.*`, được `check-firmware-profile.js` kiểm với `.ino`); firmware C++ gọi thẳng `zValueToAngle()`. F mặc định (`G0` F3000, `G1/G2/G3` F1500) chỉ được thêm cho tới khi job tự đặt F. `normalizeJobLine` có unit test; 9 file mẫu ở cả dạng server và web tĩnh chạy như trên firmware HTTP vừa khởi động. Tiến độ tính theo byte của file gốc. |
| 4 | `drawFeedMax` 3000, `drawFeedDefault` 1800, `drawFeedVerifiedMax` null cho tới khi đo; `rapidFeed` 3000. Có `tools/feed-ladder.js`. |
| 5 | (a) mốc firmware `b3c811101463e83c7d1d800a2740df39a05971a2`. (b) repo `Gnut1111/CNC_plotter_operator`, gcode-converter nhập bằng `git subtree add --prefix=gcode-converter` (không squash), branch `feat/mqtt-firmware` (theo CONTRIBUTING.md). Push branch + mở Pull Request, không commit thẳng `main`. |
| 6 | arduino-mqtt (lwmqtt), task MQTT riêng ghim core 0, buffer ≥ 6 KB, publish có timeout, hàng đợi sự kiện tách khỏi `gcodeTask`. Đo khoảng cách nhịp tim lớn nhất khi vẽ nét dài; > 10 s thì dừng lại báo. |
| 7 | Dùng `arduino-cli` đi kèm Arduino IDE với cấu hình của IDE (dùng lại core 3.3.8 và thư viện đã cài). FQBN đầy đủ ghi trong README của từng firmware. Firmware HTTP mốc giữ `PartitionScheme=default`; firmware MQTT dùng bảng phân vùng lớn hơn. |
| 8 | Bỏ G28 tự động cho job MQTT; luôn nâng bút ở cuối job, khi STOP và khi CANCEL. Lệnh lẻ qua Serial/cmd giữ G28. |
| 9 | Jog qua MQTT: chỉ khi IDLE, qua soft limit. Core 0 tính đích bằng số bước nguyên `posSteps + round(delta_mm × bước/mm)`, gửi `G90 G1` với số mm sao cho `(long)(mm × bước/mm) == target`; có test dò toàn bộ vị trí Y. Không dùng G91. |
| 10 | Firmware MQTT quét file trước `FILE_OK`: có G91 → `FILE_ERROR` với `error: "G91_NOT_ALLOWED"`. |
| 11 | Mật khẩu SoftAP đã nằm trong lịch sử public: giữ lịch sử, chuyển ra `secrets.h` bằng commit sau subtree, đổi mật khẩu thật trên máy. `npm test` chạy `tools/check-secrets.js`. |
| 12 | `hardware/README.md` tách "tình trạng thực tế" và "thiết kế theo đề cương". Firmware theo Quyết định 1 (`caps`: `limits:false`, `estop:false`). |
| 13 | Kích thước bản vẽ mặc định `defaultDrawingMm` 150 mm; vùng vẽ là giới hạn máy, không phải khổ giấy. |
| 14 | Giai đoạn 2 chạy song song với việc đo thời gian. Firmware HTTP mốc phải biên dịch và nạp được suốt Giai đoạn 2. |
| 15 | **Firmware đã kiểm chứng (`gcode-converter/esp32s3_plotter/`) là chuẩn hành vi.** Tài liệu, giao thức, server, web hay mô hình nói khác thì sửa chúng theo firmware. Hằng số, ngưỡng, ánh xạ mà core 0 / server / mô hình cần thì lấy từ `.ino` (qua `machine-profile.json` có kiểm, hoặc gọi thẳng hàm của khối chuyển động), không chép tay, không suy từ đặc tả. |

## 10. Trạng thái

- Giai đoạn 1: đã duyệt, đã đưa vào branch `feat/mqtt-firmware` (commit tách theo chủ đề).
- Bước 3 (nhập repo, bảo mật, PENUP/PENDOWN, 150 mm, công cụ đo): xong, **chưa push**. Chờ báo bạn cùng nhóm.
- Giai đoạn 2: bắt đầu sau lần push đầu tiên. Dừng báo sau khi lớp MQTT kết nối được broker, trước state machine.

## 11. CHẶN gộp branch

**Không gộp `feat/mqtt-firmware` vào `main` khi còn test skip.**

| Mục chặn | Trạng thái | Gỡ chặn bằng |
|---|---|---|
| 3 test sai số thời gian trong `server/test/timing.test.js` (lineart, logo-fill, feed-ladder) | skip: chưa có số đo | Đo theo [`docs/timing/README.md`](docs/timing/README.md), điền `measuredSeconds`, sai số < 10 %. Cũng là điều kiện trước checklist máy thật ở Giai đoạn 3. |
| Giao diện Pixel2Plot sau khi đổi trần sang 350 mm và mặc định 150 mm | chưa mở trình duyệt thật | Giai đoạn 3: kiểm ô vùng vẽ, ô kích thước, trang quản trị (thêm máy). |
| `drawFeedVerifiedMax` | null | Vẽ thang feed. Nếu mọi mức đều sạch: đặt 3000, giữ `drawFeedDefault` 1800. |

## 12. Lỗi có từ trước, KHÔNG do việc ghép repo

- **E2E B5 của gcode-converter** ("mở ảnh mới → vết bút cũ KHÔNG đè") hỏng. Commit mốc `4b77a5c` (gcode-converter, trước mọi thay đổi ghép repo) cũng hỏng đúng test này, đã kiểm trong một git worktree tạm. Chưa sửa.
- ~~Web tĩnh nâng bút bằng `G0 Z1`, không phải `Z5`~~: **đã xử lý ở Bước 3.** Core 0 tính góc bằng `zValueToAngle()` như firmware, nên `G0 Z1` và `G0 Z5` đều thành `PENUP`. Không còn là việc của Giai đoạn 4.
