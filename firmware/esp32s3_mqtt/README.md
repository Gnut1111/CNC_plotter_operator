# Firmware MQTT — `esp32s3_mqtt.ino`

Firmware cho ESP32-S3-N16R8. Nhận job từ server Pixel2Plot qua MQTT theo [`docs/mqtt-protocol.md`](../../docs/mqtt-protocol.md).

**Khối chuyển động** gồm chân, thông số máy, servo, STOP, parser, `moveTo` và `motionTask`. Khối này được chép nguyên từng byte từ bản HTTP đã chạy thật ([`gcode-converter/esp32s3_plotter/esp32s3_plotter.ino`](../../gcode-converter/esp32s3_plotter/esp32s3_plotter.ino), commit `b3c81110`).

Khối nằm giữa hai marker `BEGIN/END MOTION CORE`. Không sửa tay bên trong hai marker. Lệnh `node tools/check-motion-core.js` (chạy trong `npm test` của server) kiểm tra khối này.

## Tình trạng

Giai đoạn 2, bước 1: đã có **lớp MQTT**. Lớp này gồm:

- Wi-Fi STA;
- kết nối broker có LWT;
- subscribe `cmd` và `file`;
- nhịp tim mỗi 5 s;
- hàng đợi sự kiện gửi bù khi mất mạng;
- log khoảng hở nhịp tim.

Máy luôn báo `state: "BOOT"`, nên server **không giao job**.

Chưa có:

- state machine;
- nhận file và kiểm CRC;
- PAUSE / RESUME / CANCEL / HOME;
- jog.

Lệnh tay qua USB Serial (G-code, `STOP`) vẫn chạy như bản HTTP.

## Bí mật

Chép `secrets.example.h` thành `secrets.h` rồi điền các macro sau:

- `WIFI_SSID`, `WIFI_PASS`
- `MQTT_BROKER` (IP máy chạy server), `MQTT_PORT` (mặc định 1883)
- `MACHINE_ID`
- `MACHINE_TOKEN`

`secrets.h` nằm trong `.gitignore`. Thiếu file này thì biên dịch dừng bằng `#error`.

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

Lần biên dịch đầu (lớp MQTT, chưa có state machine) cho kết quả sau:

- chương trình: **934 982 B = 29 %** của 3 145 728 B;
- RAM tĩnh: 46 776 B (14 %).

Bảng `huge_app` không có OTA. Firmware không dùng phân vùng SPIFFS vì job nằm trong PSRAM. Bản HTTP vẫn dùng `PartitionScheme=default` như ghi trong README của nó.

## Kiểm tra kết nối trên máy thật

1. Chạy server. Tạo máy `cnc-01` ở Quản trị → Máy CNC và lấy token.
2. Điền `secrets.h`, nạp firmware, mở Serial Monitor ở 115200 baud.
3. Serial phải in lần lượt:
   - `[wifi] da ket noi, IP …`
   - `[mqtt] da ket noi (lan 1)`
4. Trang Quản trị phải thấy máy online với state `BOOT`.
5. Đo khoảng hở nhịp tim khi máy đang chạy:
   - gõ một lệnh dài qua Serial, ví dụ `G1 X300 Y0 F600` (khoảng 30 s), rồi `G1 X0 Y0 F600`;
   - xem các dòng `khoang ho nhip tim lon nhat KHI MAY CHAY`;
   - mỗi 60 s firmware in dòng `[mqtt] thong ke: …`.

   Khoảng hở phải ở quanh 5 000 ms. **Trên 10 000 ms là lỗi**: firmware in `LOI: …`, và cần báo lại trước khi làm tiếp.
6. Tắt router hoặc broker vài chục giây rồi bật lại. Kiểm tra hai điều:
   - server thấy máy `OFFLINE` (do LWT hoặc quá 15 s không có nhịp tim);
   - sau đó máy kết nối lại với event `RECONNECTED`.
