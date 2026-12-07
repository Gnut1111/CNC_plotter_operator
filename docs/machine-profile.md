# Thông số máy

**Nguồn duy nhất: [`machine-profile.json`](../machine-profile.json)** ở gốc repo. Server đọc trực tiếp file này. Firmware (C++) và web tĩnh (`core.js`) không đọc được JSON lúc chạy, nên giữ bản sao hằng số. Bảng `mirrors` trong JSON liệt kê từng hằng số phải khớp, và [`tools/check-firmware-profile.js`](../tools/check-firmware-profile.js) kiểm tra việc khớp này (chạy trong `npm test` của server).

Thông số lấy từ firmware `esp32s3_plotter.ino` đã chạy thật trên máy (repo gcode-converter, commit `b3c811101463e83c7d1d800a2740df39a05971a2`).

| Hạng mục | Giá trị | Nguồn / ghi chú |
|---|---|---|
| Vùng vẽ | 350 × 350 mm | Đo hành trình trên máy thật: jog 7 × 50 mm mỗi trục, Y còn dư khoảng 30 mm. Quản trị viên có thể khai báo vùng nhỏ hơn cho từng máy. |
| Gốc tọa độ | Vị trí bút lúc bật nguồn | **Chưa có công tắc hành trình và E-Stop.** HOME là soft-home (nâng bút, về 0,0 theo tọa độ nội bộ). Soft limit 350 × 350 chỉ đúng khi máy được bật nguồn với bút đặt đúng góc gốc. |
| Bước/mm | X 80, Y 79 | `STEPS_PER_MM_X/Y` |
| Tốc độ tối đa | 80 mm/s (F4800) | `MAX_SPEED_MM_S`. Firmware kẹp mọi F vượt mức này. |
| Gia tốc | 400 mm/s² | `ACCEL_MM_S2`. Cần v²/2a mm để đạt tốc độ v, ví dụ 3,1 mm để đạt 50 mm/s. |
| G0 không có F | 50 mm/s (F3000) | `DEFAULT_RAPID_MM_S` → `rapidFeed: 3000` |
| G1 không có F | 25 mm/s | `DEFAULT_FEED_MM_S` |
| Feed vẽ | trần `drawFeedMax` 3000, mặc định `drawFeedDefault` 1800, đã kiểm chứng `drawFeedVerifiedMax` chưa đo | Mặc định là tạm thời. Vẽ [thang feed](../tools/feed-ladder.js), chọn mức cao nhất còn nét sạch, điền `drawFeedVerifiedMax` rồi nâng `drawFeedDefault`. |
| Chạy không bằng G1 | tối đa 3000 mm/phút | `controlledTravelMax`, không vượt rapid |
| Bút (servo) | nâng 50°, hạ 105°, 8 ms/độ, chờ thêm 120 ms | Một lần đổi trạng thái: (105 − 50 − 1) · 8 + 120 = **552 ms**. Lệnh `G0 Z5` / `G1 Z0 F300`. F trên dòng hạ bút không đổi tốc độ servo. |
| Dòng lệnh | tối đa 96 byte | `MAX_LINE_LEN` |
| Bộ nhớ job | 4 MB (PSRAM) | `JOB_MAX_PSRAM`. Server từ chối G-code vượt mức này. |

## Phân công hai lõi của firmware ESP32-S3

| Lõi | Chạy gì |
|---|---|
| Core 1 | Chỉ `motionTask`: **parser G-code** (`processGCode`) và **phát xung bước bằng busy-wait** (`delayMicroseconds`, không dùng timer hay ISR). Bresenham + ramp hình thang. Kiểm tra STOP ở mỗi bước. |
| Core 0 | Mạng (Wi-Fi, HTTP hoặc MQTT), đọc job từ PSRAM và đẩy từng dòng vào `motionQueue` (32 dòng), **servo bút** (`servoTask`, LEDC 50 Hz), USB serial. |

Core 1 chỉ đặt góc đích cho servo rồi chờ servo xong. Biến modal `feedRate`, `rapidRate`, `absMode`, `mmMode` là biến toàn cục của parser, **còn giữ giữa các job**.

## Ước lượng thời gian

Thời gian vẽ được tính **từ chính file G-code** bằng mô hình firmware dùng chung `gcode-converter/js/firmware-model.js`. Mô hình này chạy "khô" từng dòng giống `processGCode` + `moveTo`, đọc F thật trong file. Web tĩnh và server cùng dùng module này.

Sai số của mô hình so với thời gian vẽ thật được kiểm bằng [`docs/timing/measurements.json`](timing/measurements.json) (3 bản vẽ, yêu cầu < 10 %). Xem `server/test/timing.test.js`.

## Lịch sử

Trước khi ghép với firmware ESP32-S3, server dùng cấu hình của repo HTrang (`CNC_Ploter` commit `22c58c2`, cặp ESP32 + Pico): vùng 120 × 80 mm, vẽ F900, rapid 150 mm/s. Khi server khởi động, máy còn giữ vùng mặc định 120 × 80 được nâng lên vùng đo thật một lần (migration trong `server/src/db.js`). Số liệu trong [tuning-validation.md](tuning-validation.md) đo với cấu hình cũ đó.
