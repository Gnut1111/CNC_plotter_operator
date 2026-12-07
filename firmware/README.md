# Firmware ESP32-S3

Máy dùng **một vi điều khiển ESP32-S3-N16R8**, thay cho cặp ESP32 + Pico cũ.

Bản đã chạy thật trên máy là `esp32s3_plotter.ino` (repo gcode-converter, commit `b3c811101463e83c7d1d800a2740df39a05971a2`). Bản này nhận job qua HTTP/SoftAP. Firmware MQTT cho Pixel2Plot (`esp32s3_mqtt/`, đang làm) giữ **nguyên khối chuyển động** của bản này và chỉ thay lớp truyền thông.

Phân công hai lõi (FreeRTOS):

- **Core 1 – chuyển động:** chỉ chạy `motionTask`. Task này gồm parser G-code (`processGCode`: `G0/G1/G2/G3/G4/G21/G90/G91/G92/G28/M2`, dòng Z điều khiển bút) và phát xung STEP/DIR bằng **busy-wait** (`delayMicroseconds`, không dùng timer hay ISR), Bresenham + ramp hình thang. STOP được kiểm tra ở mỗi bước. Wi-Fi không chạy ở lõi này nên xung bước không bị chen ngang.
- **Core 0 – mọi thứ còn lại:** Wi-Fi, MQTT client (LWT, nhịp tim 5 s), nhận gói file + kiểm CRC32, ghi job vào **PSRAM** (tối đa 4 MB, không đọc flash/SD trong lúc vẽ), đẩy từng dòng sang core 1 qua hàng đợi `motionQueue`, **servo bút** (`servoTask`, LEDC 50 Hz), báo trạng thái.
- Hai lõi chỉ trao đổi qua hàng đợi FreeRTOS và biến `volatile`.

**Phần cứng hiện tại chưa có công tắc hành trình X/Y và E-Stop.** Gốc (0,0) là vị trí bút lúc bật nguồn, và HOME là soft-home. Xem [thông số máy](../docs/machine-profile.md).

**Giao thức với server:** xem [`docs/mqtt-protocol.md`](../docs/mqtt-protocol.md). Có thể đọc `simulator/sim.js` làm mẫu hành vi.

Hằng số máy trong firmware phải khớp [`machine-profile.json`](../machine-profile.json). Chạy `node tools/check-firmware-profile.js` để kiểm.

Code tham khảo cũ (ESP32 + Pico, repo CNC_Ploter) nằm trong `legacy/`.

Đặt thông tin Wi-Fi / token vào `secrets.h` (không commit):

```cpp
#define WIFI_SSID   "..."
#define WIFI_PASS   "..."
#define MQTT_BROKER "..."   // IP máy chạy server (broker nhúng)
#define MQTT_PORT   1883
#define MACHINE_ID  "cnc-01"
#define MACHINE_TOKEN "..."   // lấy ở Quản trị → Máy CNC
```

`node tools/check-secrets.js` (chạy trong `npm test` của server) báo lỗi nếu file nào ngoài `secrets.h` chứa `WIFI_PASSWORD`, `WIFI_PASS`, `SOFTAP_PASSWORD`, `MQTT_TOKEN`, `MQTT_PASSWORD`, `MQTT_PASS`, `MACHINE_TOKEN`, `WIFI_SSID`, `MQTT_BROKER` hoặc `MQTT_HOST` với giá trị khác placeholder (ngoại lệ: SSID SoftAP `MayVe_ESP32` của firmware HTTP, địa chỉ loopback) (`"..."`, `"CHANGE_ME…"`, `"<…>"`).
