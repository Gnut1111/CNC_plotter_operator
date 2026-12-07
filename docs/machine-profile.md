# Thông số máy

**Nguồn duy nhất: [`machine-profile.json`](../machine-profile.json)** ở gốc repo. Server đọc trực tiếp file này. Firmware (C++) và web tĩnh (`core.js`) không đọc được JSON lúc chạy, nên giữ bản sao hằng số. Bảng `mirrors` trong JSON liệt kê từng hằng số phải khớp, và [`tools/check-firmware-profile.js`](../tools/check-firmware-profile.js) kiểm tra việc khớp này (chạy trong `npm test` của server).

Thông số lấy từ firmware `esp32s3_plotter.ino` đã chạy thật trên máy (repo gcode-converter, commit `b3c811101463e83c7d1d800a2740df39a05971a2`).

| Hạng mục | Giá trị | Nguồn / ghi chú |
|---|---|---|
| Vùng vẽ | 350 × 350 mm | Đo hành trình trên máy thật: jog 7 × 50 mm mỗi trục, Y còn dư khoảng 30 mm. Quản trị viên có thể khai báo vùng nhỏ hơn cho từng máy. **Vùng vẽ là giới hạn của máy, không phải khổ giấy**: giấy A4 (210 × 297) nhỏ hơn vùng vẽ. |
| Kích thước bản vẽ mặc định | 150 mm | `defaultDrawingMm`. Cạnh lớn nhất mặc định khi tạo bản vẽ (giữ tỉ lệ ảnh), để bản thử vừa giấy và vẽ nhanh. Người dùng vẫn chọn được tới hết vùng vẽ. Bản vẽ được đặt giữa vùng máy. |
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

## Độ chính xác vị trí

Firmware lưu vị trí `posX/posY` bằng **số bước** (`long`). Đích của mỗi lệnh tính từ **tọa độ tuyệt đối**: `(long)(mm × bước/mm)`, cắt phần lẻ chứ không làm tròn. Có ba chỗ firmware suy lại vị trí bằng float32 (`posY / 79.0f`):

- trục không có trên dòng lệnh;
- G91 (tọa độ tương đối);
- tâm cung G2/G3 (vị trí hiện tại + I, J).

`posY / 79 × 79` tính bằng float32 không về đúng số cũ ở khoảng 6,5 % vị trí Y, và bị cắt xuống 1 bước. Trục X (80 bước/mm) không bị.

Đo bằng [`tools/position-drift.js`](../tools/position-drift.js), mô phỏng float32 đúng phép tính firmware. `firmware-model.js` dùng số double nên không tái hiện được hiện tượng này. Mỗi kịch bản có 2000 đoạn:

| Kịch bản | Lệch cuối | Lệch lớn nhất | Kết luận |
|---|---|---|---|
| A. `G1 X Y` tuyệt đối + dòng Z (dạng server/web sinh ra) | 0,006 mm | 0,023 mm (X < 1 bước, Y < 2 bước) | Bị chặn |
| B. Dòng `G1 X..` thiếu Y, dò mọi vị trí Y | 1 bước | 0,013 mm | Bị chặn ở 1 bước |
| B2. Dòng chỉ có Z liên tiếp | 1 bước | 0,013 mm | Bị chặn ở 1 bước |
| C. **G91** tương đối, đoạn X0.1 Y0.07 | **14 mm** | **14 mm** | **Tích lũy**: 0,07 × 79 = 5,53 bước bị cắt còn 5 ở mỗi đoạn |
| D. Chuỗi cung G3 I J nối nhau (thử tới 20 000 cung) | 0,025 mm | 0,025 mm | Bị chặn |

Hệ quả:

- Với G90 và đủ X Y trên mỗi dòng, sai số bị chặn dưới 2 bước mỗi trục. Không cần sửa khối chuyển động.
- **G91 bị cấm trong job.** Server (`validateGcode`), web tĩnh và firmware MQTT (quét file trước `FILE_OK`, lỗi `G91_NOT_ALLOWED`) đều từ chối.
- Jog qua MQTT: core 0 tính đích bằng số bước nguyên, `target = posSteps + round(delta_mm × bước/mm)`, rồi gửi `G90 G1` tuyệt đối với số mm mà firmware cắt ra đúng `target`. Không dùng G91.
- Firmware MQTT đổi dòng bút (chỉ gồm `G0/G1 Z… [F…]`) thành `PENUP` / `PENDOWN` ở core 0. Góc được tính bằng chính `zValueToAngle()` của firmware: ra `Z_ANGLE_UP` thì thành `PENUP`, ra `Z_ANGLE_DOWN` thì thành `PENDOWN`. Vì vậy `G0 Z5` của server và `G0 Z1` của web tĩnh đều được hiểu đúng như firmware vốn hiểu. Hai lệnh này chạy cùng `zServoMoveTo` + `zServoWaitDone` (vẫn 552 ms) nhưng không gọi `moveTo`, nên hết lệch 1 bước. Dòng ra góc khác (`Z_MAP_MODE 1`) hoặc có thêm từ khác thì gửi nguyên (bỏ F) kèm cảnh báo.
- `feedRate` / `rapidRate` của firmware giữ qua các job. Core 0 thêm F mặc định (`G0` F3000, `G1/G2/G3` F1500) cho tới khi chính job tự đặt F, để mỗi job chạy như trên máy vừa khởi động.

`server/test/position-drift.test.js` kiểm các giới hạn trên. Mọi thay đổi đụng tới phép tính vị trí phải chạy qua công cụ này.

## Lịch sử

Trước khi ghép với firmware ESP32-S3, server dùng cấu hình của repo HTrang (`CNC_Ploter` commit `22c58c2`, cặp ESP32 + Pico): vùng 120 × 80 mm, vẽ F900, rapid 150 mm/s. Khi server khởi động, máy còn giữ vùng mặc định 120 × 80 được nâng lên vùng đo thật một lần (migration trong `server/src/db.js`). Số liệu trong [tuning-validation.md](tuning-validation.md) đo với cấu hình cũ đó.
