# Đo thời gian vẽ thật

Mục đích: kiểm mô hình thời gian (`gcode-converter/js/firmware-model.js`) sai số < 10 % so với đồng hồ. Kết quả điền vào [`measurements.json`](measurements.json); `server/test/timing.test.js` đọc file này.

Đo bằng **firmware HTTP đã kiểm chứng** (`gcode-converter/esp32s3_plotter`, mốc `b3c81110`). Test `bộ đo dùng được cho firmware MQTT` bảo đảm trên các file này hai firmware chạy cùng thời gian (chênh < 0,1 %).

| File | Ước lượng | Nội dung |
|---|---|---|
| `lineart.gcode` | ~75 s | đường tâm, nhiều đoạn ngắn |
| `logo-fill.gcode` | ~8 phút | tô kín |
| `feed-ladder.gcode` | ~6 phút | thang feed F900–F3000 (cũng dùng để chọn `drawFeedVerifiedMax`) |

## Mỗi lần đo

1. Đặt bút ở **góc gốc** (X nhỏ nhất, Y nhỏ nhất). Sau lần vẽ trước, bút đã tự về gốc.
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
