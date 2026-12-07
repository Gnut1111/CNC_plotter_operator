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

## So với giả lập (`tools/mqtt-trace.js`)

Làm sau khi máy thật đã qua các bước ở mục trên. Công cụ tự dựng broker MQTT và đóng vai server: gửi `START_JOB` và các gói file giống dispatcher, gửi lệnh theo kịch bản, rồi ghi lại mọi bản tin `cnc/<id>/status`. Chạy cùng một job và cùng một kịch bản trên máy thật và trên `simulator/sim.js`, rồi so hai bản ghi. Lệnh `compare` so trình tự state, event và error; nó bỏ qua `up`, nhịp tim và các bản tin chỉ có tiến độ.

> **Máy sẽ vẽ thật.** Kẹp giấy, đưa bút về góc gốc bằng tay trước khi bật nguồn (xem cảnh báo ở trên).

Chuẩn bị:

- Cần `npm ci` trong `server/`, vì công cụ dùng `aedes` và `mqtt` của server.
- Công cụ nghe cổng 1883 trên mọi địa chỉ, nên phải **tắt server Pixel2Plot** trước. Muốn dùng cổng khác thì thêm `--port` và đổi `MQTT_PORT` trong `secrets.h`.
- `--token` là token trong `secrets.h`. Token không được ghi vào file kết quả.

```
# 1. Máy thật (cnc-01), PAUSE ở 30 % rồi RESUME
node tools/mqtt-trace.js run --id cnc-01 --token <token> --gcode gcode-converter/test/fixtures/gcode/1_mandala_net_manh.gcode \
  --step "progress:30=PAUSE" --step "state:PAUSED+3000=RESUME" --out fw.jsonl

# 2. Giả lập, cùng job + kịch bản (hai terminal)
node tools/mqtt-trace.js run --id sim-01 --token t --gcode gcode-converter/test/fixtures/gcode/1_mandala_net_manh.gcode \
  --step "progress:30=PAUSE" --step "state:PAUSED+3000=RESUME" --out sim.jsonl
node simulator/sim.js --id sim-01 --token t --url mqtt://127.0.0.1:1883

# 3. So
node tools/mqtt-trace.js compare fw.jsonl sim.jsonl
```

Firmware đã chạy sẵn thì công cụ chờ nhịp tim kế tiếp (≤ 5 s) rồi mới gửi job. Hết giờ (`--timeout`, mặc định 600 s) thì phần đã ghi vẫn được lưu và có đánh dấu `incomplete`.

Các kịch bản nên chạy, giống các ca trong `server/test/sim-protocol.test.js`:

| Kịch bản | Tham số |
|---|---|
| Job trọn vẹn | (không có `--step`) |
| PAUSE / RESUME | `--step "progress:30=PAUSE" --step "state:PAUSED+3000=RESUME"` |
| PAUSE lúc đang nhận file (C3) | `--step "start=PAUSE" --step "state:PAUSED+3000=RESUME"` |
| CANCEL khi đang vẽ | `--step "progress:20=CANCEL"` |
| Lệnh bị từ chối | `--step "progress:10=PAUSE#99" --step "progress:10=PAUSE#-" --step "progress:10=HOME"` |
| Thiếu gói | `--drop-chunk 1` (máy không chạy dòng nào) |
| Về gốc khi rảnh | `--step "state:IDLE=HOME"` (không có `--gcode`) |

Sai khác thì `compare` in `≠` ở từng dòng khác và trả mã thoát 1. Sai khác nghĩa là sim **hoặc** firmware lệch giao thức: đối chiếu với `docs/mqtt-protocol.md` để biết bên nào sai.
