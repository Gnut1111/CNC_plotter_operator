# Đo thời gian vẽ thật

1. Chép `gcode-converter/esp32s3_plotter/secrets.example.h` thành `gcode-converter/esp32s3_plotter/secrets.h` (file này không được commit).
2. Trong `secrets.h`, điền mật khẩu SoftAP vào `SOFTAP_PASSWORD` (8–63 ký tự). SSID giữ là `MayVe_ESP32`, khai báo trong `esp32s3_plotter.ino`.
3. Nạp `gcode-converter/esp32s3_plotter/esp32s3_plotter.ino` như cũ: ESP32S3 Dev Module, Flash 16MB, PSRAM **OPI PSRAM**. FQBN cho arduino-cli: `esp32:esp32:esp32s3:PSRAM=opi,FlashSize=16M,FlashMode=qio,CDCOnBoot=cdc,PartitionScheme=default`.

Mục đích: kiểm mô hình thời gian (`gcode-converter/js/firmware-model.js`) sai số < 10 % so với đồng hồ. Kết quả điền vào [`measurements.json`](measurements.json); `server/test/timing.test.js` đọc file này.

Đo bằng **firmware HTTP đã kiểm chứng** (`gcode-converter/esp32s3_plotter`, mốc `b3c81110`). Test `bộ đo dùng được cho firmware MQTT` bảo đảm trên các file này hai firmware chạy cùng thời gian (chênh < 0,1 %).

| File | Ước lượng | Nội dung | Vùng nét vẽ (mm, tính từ gốc) | Dán giấy A4 nằm ngang (297 × 210) |
|---|---|---|---|---|
| `lineart.gcode` | ~75 s | đường tâm, nhiều đoạn ngắn | X 63→294, Y 100→250 (231 × 149) | **giữa bàn**: tâm tờ giấy ở (175, 175), tức mép trái cách gốc ~27 mm, mép dưới cách gốc ~70 mm |
| `logo-fill.gcode` | ~8 phút | tô kín | X 129→223, Y 127→220 (94 × 93) | **giữa bàn**, như trên |
| `feed-ladder.gcode` | ~6 phút | thang feed F900–F3000 (cũng dùng để chọn `drawFeedVerifiedMax`) | X 15→304, Y 15→74 (289 × 59) | **sát góc gốc**: mép trái cách gốc ~10 mm, mép dưới cách gốc ≤ 15 mm |

**Vì sao giấy không đặt ở góc như thói quen:** máy không có công tắc hành trình, nên gốc (0,0) là vị trí bút lúc bật nguồn (hoặc lúc RST). Bản vẽ sinh từ ảnh được **căn giữa vùng máy 350 × 350**, tức tâm ở (175, 175), không nằm sát gốc. Giấy dán ở góc thì nét vẽ tràn ra ngoài. Riêng thang feed do `tools/feed-ladder.js` sinh thì đặt từ (15, 15).

## Mỗi lần đo

1. Đặt bút ở **góc gốc** (X nhỏ nhất, Y nhỏ nhất). Sau lần vẽ trước, bút đã tự về gốc. Lần đầu, hoặc khi không chắc bút đang ở gốc, hãy đẩy tay về góc **trước** khi bật nguồn hoặc nhấn RST.
   **Cảnh báo:** firmware không có soft limit, và máy không có công tắc hành trình. Các file đo chạy tới X 304, Y 250. Nếu gốc nằm sai chỗ, xe trượt sẽ đâm vào khung.
2. Bấm nút **RST** trên ESP32-S3 và chờ khoảng 3 s. Việc này xóa F modal còn sót, nhấc bút và lấy vị trí hiện tại làm (0,0).
3. Laptop bắt Wi-Fi `MayVe_ESP32` (mật khẩu là `SOFTAP_PASSWORD` trong `secrets.h`).
4. Đứng ở **gốc repo**, chạy lệnh gửi bên dưới. Khi lệnh in `ok` thì **bắt đầu bấm giờ**.
5. **Dừng đồng hồ** khi bút nâng lên và đã về (0,0) xong, tức trạng thái trên trang `http://192.168.4.1` trở về `Idle`.
6. Ghi số giây vào `measurements.json`: `measuredSeconds`, `measuredBy`, `measuredOn` (YYYY-MM-DD). Đo nhiều lần thì ghi số trung bình.

Lệnh gửi, PowerShell (dùng `curl.exe`, không dùng `curl`):

```powershell
curl.exe -sS --max-time 180 -H "Content-Type: text/plain" --data-binary "@docs/timing/lineart.gcode" http://192.168.4.1/gcode
curl.exe -sS --max-time 180 -H "Content-Type: text/plain" --data-binary "@docs/timing/logo-fill.gcode" http://192.168.4.1/gcode
curl.exe -sS --max-time 180 -H "Content-Type: text/plain" --data-binary "@docs/timing/feed-ladder.gcode" http://192.168.4.1/gcode
```

Lệnh gửi, Git Bash / Linux / macOS:

```bash
curl -sS --max-time 180 -H "Content-Type: text/plain" --data-binary @docs/timing/lineart.gcode http://192.168.4.1/gcode
```

Phản hồi:

| Phản hồi | Ý nghĩa | Việc cần làm |
|---|---|---|
| `ok` | đã nhận | bắt đầu bấm giờ |
| `busy: job running` | máy đang chạy job | chờ job xong |
| `job too big` | file vượt bộ nhớ job | |
| `empty file` | file rỗng hoặc gửi sai | kiểm đường dẫn sau `@` |

**Phải có `-H "Content-Type: text/plain"`**, giống web gcode-converter. Thiếu header này thì curl gửi dạng form (`application/x-www-form-urlencoded`), và thư viện web server có thể đọc body như tham số form thay vì chuyển nguyên văn cho firmware.

Dừng khẩn cấp:

```powershell
curl.exe -sS -X POST http://192.168.4.1/stop
```

Sau khi điền số đo, chạy `npm test` trong `server/`. Ba test thời gian chuyển từ "skip" sang chạy thật, kèm số ước lượng, số đo và sai số. **Không gộp branch khi ba test này còn skip.**

## Lưu ý

- Không sửa các file `.gcode` ở đây. Mỗi file có `gcodeSha256` trong `measurements.json`; file đổi thì test báo phải đo lại. Muốn sinh lại thì dùng `node tools/make-timing-set.js` rồi đo lại.
- Ghi rõ `firmware` trong `measurements.json` nếu đo bằng bản firmware khác.
