# Firmware MQTT — `esp32s3_mqtt.ino`

Firmware cho ESP32-S3-N16R8. Nhận job từ server Pixel2Plot qua MQTT theo [`docs/mqtt-protocol.md`](../../docs/mqtt-protocol.md).

**Khối chuyển động** gồm chân, thông số máy, servo, STOP, parser, `moveTo` và `motionTask`. Khối này được chép nguyên từng byte từ bản HTTP đã chạy thật ([`gcode-converter/esp32s3_plotter/esp32s3_plotter.ino`](../../gcode-converter/esp32s3_plotter/esp32s3_plotter.ino), commit `b3c81110`).

Khối nằm giữa hai marker `BEGIN/END MOTION CORE`. Không sửa tay bên trong hai marker. Lệnh `node tools/check-motion-core.js` (chạy trong `npm test` của server) kiểm tra khối này.

## Tình trạng

Giai đoạn 2: đã có **lớp MQTT** và **state machine** theo [`docs/mqtt-protocol.md`](../../docs/mqtt-protocol.md). **Chưa thử trên máy thật.**

- **Kết nối:** Wi-Fi STA, LWT, subscribe lại `cmd`/`file` sau mỗi lần kết nối, nhịp tim 5 s, hàng bản tin gửi bù khi mất mạng.
- **Trạng thái:** `IDLE → RECEIVING → READY → DRAWING ⇄ PAUSED → IDLE`, `HOMING` (soft-home), `ERROR`. Khởi động xong báo `IDLE` + `READY` kèm `caps`.
- **Nhận file:** gói base64 + CRC32 vào PSRAM, kiểm cả file. Trước `FILE_OK`, máy quét cả file: có `G91` → `G91_NOT_ALLOWED`; ra ngoài vùng 350 × 350 → `OUT_OF_BOUNDS`.
- **Vẽ:** chuẩn hóa từng dòng như `normalizeJobLine` (job MQTT chạy như trên máy vừa khởi động), tiến độ theo byte của file gốc, không tự `G28`, luôn nâng bút ở cuối.
- **Lệnh:** PAUSE (cả khi đang nhận file), RESUME, CANCEL, HOME. Lệnh sai `jobId` → `CMD_REJECTED`.

Chưa có: jog qua MQTT (cần lệnh mới trong giao thức và nút trên web).

Logic thuần của core 0 (chuẩn hóa dòng, quét file, base64, JSON, jog) nằm trong `job_logic.h`. Lệnh `node tools/check-job-logic.js` biên dịch file này bằng `g++` trên máy tính và so với mô hình JS. Phần chạy trên FreeRTOS (task, hàng đợi, MQTT) chỉ kiểm được trên máy thật.

Lệnh tay qua USB Serial (G-code, `STOP`) vẫn chạy như bản HTTP khi máy rảnh. Gõ `STOP` qua USB trong lúc vẽ là dừng khẩn tại máy: phiên bị `ERROR` `"STOPPED_LOCALLY"`, và cần HOME để về `IDLE`.

## Bí mật

Chép `secrets.example.h` thành `secrets.h` rồi điền các macro sau:

- `WIFI_SSID`, `WIFI_PASS`
- `MQTT_BROKER` (IP máy chạy server), `MQTT_PORT` (mặc định 1883)
- `MACHINE_ID`
- `MACHINE_TOKEN`

`secrets.h` nằm trong `.gitignore`. Thiếu file này, hoặc file thiếu macro nào, thì biên dịch dừng bằng `#error`.

## Biên dịch

Thư viện: **MQTT** của Joel Gaehwiler (arduino-mqtt) **2.6.0**. Cài bằng Library Manager hoặc `arduino-cli lib install "MQTT@2.6.0"`. Core: **esp32 3.3.8**.

FQBN:

```
esp32:esp32:esp32s3:PSRAM=opi,FlashSize=16M,FlashMode=qio,CDCOnBoot=cdc,PartitionScheme=huge_app
```

| Tùy chọn (Arduino IDE) | Giá trị |
|---|---|
| Board | ESP32S3 Dev Module |
| Flash Size | 16MB (128Mb) |
| PSRAM | OPI PSRAM |
| Flash Mode | QIO 80MHz |
| USB CDC On Boot | Enabled |
| Partition Scheme | **Huge APP (3MB No OTA/1MB SPIFFS)** |

```
arduino-cli compile --fqbn "esp32:esp32:esp32s3:PSRAM=opi,FlashSize=16M,FlashMode=qio,CDCOnBoot=cdc,PartitionScheme=huge_app" firmware/esp32s3_mqtt
```

Kết quả biên dịch:

| Bản | Chương trình (trần 3 145 728 B) | RAM tĩnh |
|---|---|---|
| Lớp MQTT, chưa có state machine | 934 982 B = 29 % | 46 776 B (14 %) |
| Có state machine | 947 330 B = 30 % | 46 880 B (14 %) |

Bảng `huge_app` không có OTA. Firmware không dùng phân vùng SPIFFS vì job nằm trong PSRAM. Bản HTTP vẫn dùng `PartitionScheme=default` như ghi trong README của nó.

## Kiểm tra kết nối trên máy thật

> **Cảnh báo trước khi bật nguồn:** đưa đầu bút về sát góc gốc (X nhỏ nhất, Y nhỏ nhất) **bằng tay**, rồi mới bật nguồn hoặc nhấn RST.
>
> Firmware lấy vị trí lúc khởi động làm (0,0). Nó không có soft limit, và máy không có công tắc hành trình. Nếu gốc nằm giữa bàn, các lệnh di chuyển bên dưới có thể làm xe trượt đâm vào khung.

1. Chạy server. Tạo máy `cnc-01` ở Quản trị → Máy CNC và lấy token.
2. Điền `secrets.h`, nạp firmware, mở Serial Monitor ở 115200 baud.
3. Serial phải in lần lượt:
   - `[wifi] da ket noi, IP …`
   - `[mqtt] da ket noi (lan 1)`
4. Trang Quản trị phải thấy máy online với state `IDLE`.
5. Đo khoảng hở nhịp tim khi máy đang chạy:
   - nâng bút trước: gõ `PENUP` qua Serial;
   - gõ `G1 X150 Y0 F300` (5 mm/s, khoảng 30 s, chỉ đi nửa trục X), rồi `G1 X0 Y0 F300` để về;
   - xem các dòng `khoang ho nhip tim lon nhat KHI MAY CHAY`;
   - mỗi 60 s firmware in dòng `[mqtt] thong ke: …`.

   Khoảng hở phải ở quanh 5 000 ms. **Trên 10 000 ms là lỗi**: firmware in `LOI: …`, và cần báo lại trước khi làm tiếp.
6. Tắt router hoặc broker vài chục giây rồi bật lại. Kiểm tra hai điều:
   - server thấy máy `OFFLINE` (do LWT hoặc quá 15 s không có nhịp tim);
   - sau đó máy kết nối lại với event `RECONNECTED`, và Serial in `da ket noi + subscribe cnc/<id>/cmd, cnc/<id>/file OK (lan 2)`.
7. **Bước cuối của bài thử ngắt mạng (bắt buộc):** sau khi máy kết nối lại, gửi một lệnh từ server xuống. Serial phải in `[mqtt] cmd (…): {"cmd":"HOME"}`.

   Bước này cần thiết vì `cleanSession = true` khiến broker xóa subscription mỗi lần máy rớt. Nếu máy không subscribe lại, nó vẫn gửi nhịp tim bình thường nhưng không nhận được lệnh nào. Dòng log `subscribe … OK` chỉ cho biết broker đã chấp nhận; bước này kiểm cả đường đi của lệnh.

   Cách gửi: trang Quản trị → Máy CNC → **Về gốc** (`POST /api/admin/machines/:id/home`). Server chỉ gửi HOME khi máy báo `IDLE` hoặc `ERROR`. Serial in thêm `[sm] -> {"state":"HOMING"…` rồi `{"state":"IDLE",…,"event":"READY"…`. Bút về (0,0) logic, nên hãy đưa bút ra khỏi gốc một đoạn ngắn trước (vd `G1 X20 Y20 F600` qua Serial) để thấy nó chạy về.
8. **Đo chạy khô file 4 MB (mục đo B).** Thêm dòng `#define SELFTEST_SCAN_BYTES 4190000` vào `secrets.h`, nạp lại firmware. Khoảng 6 s sau khi nối MQTT, firmware tự dựng một job giả 4 MB trong PSRAM rồi chạy khô như trước `FILE_OK`. Serial in:

   ```
   [selftest] QUET 4189xxx byte: ket qua 0 dong 0, <ms> ms, nhuong CPU <n> lan, nhip tim trong luc quet <h>, hb_max <a> -> <b> ms
   ```

   Cần ghi lại ba số:
   - `<ms>`: thời gian chạy khô;
   - `<h>`: số nhịp tim gửi được **trong** lúc quét, phải xấp xỉ `<ms>` / 5000;
   - `hb_max`: không được vượt 10 000 ms.

   **Xóa dòng `SELFTEST_SCAN_BYTES` rồi nạp lại** trước khi chạy thật.

   Mỗi lần nhận job thật, Serial cũng in `[rx] quet <byte> byte trong <ms> ms, nhuong CPU …, nhip tim trong luc quet …`.
