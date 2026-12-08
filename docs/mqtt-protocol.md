# Giao thức MQTT giữa Server ⇄ Máy CNC

> Tài liệu "hợp đồng" giữa nhóm **Web/Server** và nhóm **Firmware**. Muốn đổi gì thì sửa file này trước, báo cả nhóm, rồi mới sửa code.
> Bản hiện thực tham chiếu: `simulator/sim.js` (máy giả lập chạy đúng giao thức này).

## 1. Kết nối

| Thuộc tính | Giá trị |
|---|---|
| Broker | `mqtt://<IP máy chạy server>:1883` (broker nhúng trong server) |
| `clientId` | **mã máy**, vd `cnc-01` (phải trùng username) |
| `username` | mã máy, vd `cnc-01` |
| `password` | token máy (Admin cấp ở trang Quản trị) |
| Keep-alive | 30 s |
| LWT (Last Will) | topic `cnc/<id>/status`, payload `{"state":"OFFLINE","event":"LWT"}`, QoS 1 |
| QoS | 1 mặc định. Riêng server gửi `PAUSE` và `RESUME` bằng QoS 0, tắt hàng đợi ngoại tuyến |
| Clean session | `true` (xem dưới) |

**Clean session = true, việc gửi lại lệnh do server làm.** Broker xóa subscription và không giữ lệnh khi máy rớt mạng, nên lệnh gửi trong lúc máy mất mạng sẽ mất. Không dùng session bền vì broker sẽ giao lại lệnh cũ một cách mù quáng. Ví dụ: máy mất mạng 10 phút, kết nối lại và nhận `CANCEL` của một phiên đã xong từ lâu. Server biết phiên nào còn sống (CSDL, watchdog nhịp tim, trạng thái máy), nên server quyết định gửi lại. Hai lớp bảo vệ:

- Máy từ chối mọi lệnh có `jobId` không khớp phiên đang chạy (sự kiện `CMD_REJECTED`, §3).
- Server gửi lại `CANCEL` khi máy báo về đúng phiên đang chờ hủy, kể cả sau khi kết nối lại.
- `PAUSE` và `RESUME` được gửi một lần. Web đợi trạng thái `PAUSED` hoặc `DRAWING` từ đúng máy và đúng phiên. Sau 10 giây nếu thiếu xác nhận, web giữ trạng thái đã biết và báo chưa xác nhận. Người dùng kiểm tra trạng thái máy trước khi gửi lệnh mới.

Máy subscribe lại `cmd` và `file` sau **mỗi** lần kết nối.

Máy chỉ được **publish** `cnc/<id>/status` và chỉ được **subscribe** `cnc/<id>/cmd`, `cnc/<id>/file` (broker chặn các topic khác). Bản tin trạng thái và LWT có giới hạn 4 KiB, cờ retain tắt.

## 2. Topic

| Topic | Chiều | Nội dung |
|---|---|---|
| `cnc/<id>/cmd` | Server → Máy | Lệnh điều khiển |
| `cnc/<id>/file` | Server → Máy | Các gói file G-code |
| `cnc/<id>/status` | Máy → Server | Trạng thái, sự kiện, nhịp tim |

Mọi payload là **JSON UTF-8**.

## 3. Lệnh (`cnc/<id>/cmd`)

```json
{ "cmd": "START_JOB", "jobId": 12, "size": 48213, "chunks": 24, "crc32": 3735928559 }
{ "cmd": "PAUSE",  "jobId": 12 }
{ "cmd": "RESUME", "jobId": 12 }
{ "cmd": "CANCEL", "jobId": 12 }
{ "cmd": "HOME" }
```

- `START_JOB`: chuẩn bị nhận file. `size` = tổng số byte, `chunks` = số gói, `crc32` = CRC32 của **toàn bộ file**. Nếu máy không ở `IDLE` → trả `FILE_ERROR` với `error: "BUSY"`.
- `PAUSE`: dừng sau dòng hiện tại, **nâng bút**, chuyển `PAUSED`.
  - Nếu máy đang `RECEIVING`: máy vẫn nhận hết file (không bỏ dở, gói đã gửi rồi), kiểm CRC, báo `FILE_OK` và `JOB_READY`, rồi vào `PAUSED` **thay vì** `DRAWING`. Người bấm PAUSE lúc đó muốn máy đừng vẽ; nếu bỏ qua lệnh, máy sẽ vẽ ngay khi nhận xong file. `RESUME` sau đó vẽ từ byte 0 với bút đang nâng.
- `RESUME`: hạ bút lại (nếu trước đó đang hạ) và vẽ tiếp từ dòng đã dừng.
- `CANCEL`: dừng, nâng bút, xóa file, gửi `CANCELLED`, về `IDLE`. Áp dụng khi `RECEIVING`, `DRAWING` hoặc `PAUSED`.
- `HOME`: chạy về gốc. Chỉ nhận khi `IDLE` hoặc `ERROR`; dùng để thoát `ERROR`. Máy hiện **không có công tắc hành trình**, nên đây là *soft-home*: nâng bút rồi về (0,0) logic, tức vị trí lúc bật nguồn. Xong thì về `IDLE` kèm sự kiện `READY`.
- `START_JOB`, `PAUSE`, `RESUME`, `CANCEL` **bắt buộc** có `jobId` là số nguyên ≥ 1. Thiếu, `null`, chuỗi (`"12"`), `0`, số âm hoặc số lẻ đều tính là thiếu: máy không thực hiện, và gửi `CMD_REJECTED` với `error` `"<CMD>: MISSING_JOB_ID"`.
- `PAUSE`/`RESUME`/`CANCEL` có `jobId` không khớp phiên máy đang chạy (hoặc máy không chạy phiên nào): máy **không** thực hiện, và gửi sự kiện `CMD_REJECTED` với `error` dạng `"<CMD> jobId=<n>: JOB_MISMATCH"`. Lệnh không nhận ở trạng thái hiện tại (vd `HOME` khi đang vẽ) cũng trả `CMD_REJECTED`.
- Lý do trong `error` của `CMD_REJECTED`: `MISSING_JOB_ID`, `JOB_MISMATCH`, `NOT_IDLE` (`HOME` khi không `IDLE`/`ERROR`), `NOT_ALLOWED_IN_DRAWING` (`HOME` hoặc lệnh lạ khi đang vẽ), `UNKNOWN_CMD`, `BUSY (LOCAL)` (`HOME` khi đang chạy lệnh tay qua USB). `START_JOB` của job khác khi máy đang bận không trả `CMD_REJECTED` mà trả `FILE_ERROR` `"BUSY (<state>)"` kèm `jobId` của job bị từ chối.

## 4. Gói file (`cnc/<id>/file`)

```json
{ "jobId": 12, "seq": 0, "total": 24, "crc32": 123456789, "data": "<base64 tối đa 2048 byte>" }
```

- Gửi tuần tự `seq = 0 … total-1`, QoS 1. Máy nhận đúng thứ tự: gói `seq` nhỏ hơn gói đang chờ là bản gửi lại, bỏ qua; gói lớn hơn → `FILE_ERROR` `"MISSING_CHUNK <seq đang chờ>"`.
- Máy giải base64, tính CRC32 của gói → so với `crc32`. Sai → gửi `FILE_ERROR`, hủy nhận, về `IDLE`.
- Nếu không nhận đủ gói sau 30 giây (tính từ `START_JOB`), bỏ file dở, gửi `FILE_ERROR` `"TIMEOUT"` kèm mã phiên rồi báo máy rảnh.
- Nhận đủ gói, **trước** `FILE_OK`, máy chạy khô cả file như bộ chuyển động sẽ chạy:
  - có từ `G91` (tọa độ tương đối) → `FILE_ERROR` `"G91_NOT_ALLOWED"`. Job MQTT chỉ dùng tọa độ tuyệt đối vì G91 cộng dồn sai số làm tròn (14 mm sau 2000 đoạn).
  - có điểm đích ra ngoài vùng máy (kể cả từng điểm trên cung `G2`/`G3`, tính cả `G20` và `G92`) → `FILE_ERROR` `"OUT_OF_BOUNDS"`. Đây là soft limit, vì firmware và phần cứng không có công tắc hành trình. Vùng máy nằm trong `caps.area`.
  - có tham số firmware đọc (`X Y Z I J F S P`) không phải **số thập phân thường** `[+-]?(d+.d*|.d+)`, hoặc ra số không hữu hạn khi đổi sang float → `FILE_ERROR` `"BAD_NUMBER"`. Firmware đọc số bằng `atof`, hàm này nhận cả `nan`, `inf`, `0x10`, `1e2`, khoảng trắng đầu (`X 5`, và `G1 X Y5` ra X = 0) và bỏ qua rác sau số (`5abc`). NaN lọt qua mọi phép so sánh khoảng, nên soft limit không tự bắt được; vì vậy chỉ nhận số thập phân thường. Dấu `+` được nhận. Phần trong `(...)` và sau `;` là chú thích, không kiểm.
  - Máy không dựa vào `validateGcode` của server: hậu quả của một số sai rơi vào phần cứng.
  - Đây là lỗi của **phiên**, không phải của máy: server đánh dấu phiên `FAILED` nhưng **không** đặt `needs_inspection`, vì máy chưa chạy dòng nào.
- Ghi gói vào SD/Flash. Nhận đủ gói → kiểm tra `size` và CRC32 toàn file.
  - Đúng → gửi `FILE_OK`, rồi `JOB_READY` (state `READY`), rồi **tự bắt đầu vẽ** (state `DRAWING`).
  - Sai → `FILE_ERROR`.
- Mã `error` của `FILE_ERROR`: `BUSY (<state>)`, `BUSY (LOCAL)` (đang chạy lệnh tay qua USB), `BAD_START_JOB`, `TOO_LARGE` (vượt bộ nhớ job 4 MB), `MISSING_CHUNK <n>`, `BAD_CHUNK <n>` (base64 hỏng), `CRC_MISMATCH <n>`, `SIZE_MISMATCH`, `FILE_CRC_MISMATCH`, `TIMEOUT`, `G91_NOT_ALLOWED`, `OUT_OF_BOUNDS`, `BAD_NUMBER`.
- CRC32 chuẩn IEEE 802.3 (giống `zlib.crc32`, ESP32: `esp_rom_crc32_le(0, buf, len)`), số nguyên **không dấu**.

## 5. Trạng thái (`cnc/<id>/status`)

```json
{ "state": "DRAWING", "jobId": 12, "progress": 42.5, "event": null, "up": 734512 }
{ "state": "IDLE", "jobId": null, "event": "READY", "caps": { "homing": "soft", "limits": false, "estop": false, "area": [350, 350], "fw": "v3.0-S3-mqtt" }, "up": 1204 }
```

Trường tùy chọn (server bỏ qua trường nó không biết):

| Trường | Ý nghĩa |
|---|---|
| `ts` | **Tùy chọn, firmware không gửi.** Máy không có đồng hồ thực; server đã ghi thời điểm nhận. Không dùng NTP, vì như vậy thêm một điểm hỏng lúc khởi động mà không đổi lấy gì. |
| `up` | Số mili giây từ lúc máy khởi động. Khi `up` giảm, server biết máy đã khởi động lại giữa chừng, kể cả khi lỡ mất LWT ("mất điện thì mất job"). |
| `caps` | Chỉ có trong bản tin `READY`. `homing`: `"soft"` (không công tắc hành trình) · `limits`, `estop`: phần cứng có hay không · `area`: vùng máy (mm) dùng cho soft limit · `fw`: phiên bản firmware. |
| `error` | Chuỗi, kèm sự kiện `FILE_ERROR`, `ERROR`, `CMD_REJECTED`. |

`state` ∈ `BOOT | HOMING | IDLE | RECEIVING | READY | DRAWING | PAUSED | ERROR | OFFLINE`. Nếu firmware có xác nhận giấy tại máy, có thể báo `WAIT_PAPER` trong lúc chờ.

`event` (tùy chọn):

| event | Khi nào | Server xử lý |
|---|---|---|
| `HEARTBEAT` | mỗi **5 s** | cập nhật `last_seen`. Quá 15 s không nhận → máy OFFLINE |
| `READY` | khởi động xong, đã về gốc | máy sẵn sàng nhận phiên |
| `FILE_OK` | file nhận đủ và đúng CRC | ghi log |
| `FILE_ERROR` | gói sai CRC / thiếu gói / máy bận | phiên → `FAILED`, báo web |
| `JOB_READY` | sẵn sàng vẽ | phiên → `READY` |
| `JOB_DONE` | vẽ xong | phiên → `COMPLETED`, web nhận `job.completed` |
| `CANCELLED` | đã hủy theo lệnh | phiên → `CANCELLED` |
| `ERROR` | E-Stop, chạm Limit… (kèm `error`). Máy hiện chưa có hai thứ này; firmware báo `"STOPPED_LOCALLY"` (gõ `STOP` qua USB lúc đang vẽ) và `"QUEUE_TIMEOUT"` | phiên → `FAILED`, máy → `ERROR`. Thoát bằng `HOME` |
| `RECONNECTED` | có mạng lại sau khi rớt | cập nhật trạng thái; gửi lại lệnh hủy còn hiệu lực (§1) |
| `CMD_REJECTED` | lệnh sai `jobId` hoặc không nhận ở trạng thái hiện tại (kèm `error`) | nếu khớp lệnh đang chờ thì ghi log và báo từ chối trên web, giữ trạng thái phiên |

- Khi `DRAWING`, gửi `progress` (0–100) mỗi khi tăng ≥ 2 %.
- Mỗi khi `state` đổi phải gửi một bản tin.
- Khi máy rảnh, gửi rõ `"jobId": null` trong bản tin `IDLE`. Sau một phiên, phát sự kiện kết thúc kèm mã phiên trước khi báo `IDLE`.
- Khi có mạng lại, gửi bù sự kiện kết thúc trước bản tin trạng thái đồng bộ. Nếu khởi động lại và mất file đang chạy, báo `IDLE` với `jobId: null` và sự kiện `READY`. Server đánh dấu phiên bị gián đoạn và tạm giữ hàng đợi. Quản trị viên mở lại hàng đợi khi người tại máy đã kiểm tra bản vẽ dở, giấy và gốc X/Y.
- Khi mất mạng giữa một lượt, lệnh Hủy đợi máy kết nối lại. ESP chỉ phát `CANCELLED` sau khi đã dừng và nâng bút. Server chỉ xác nhận hủy khi nhận được sự kiện này kèm đúng mã phiên.
- Mất Wi-Fi khi đang vẽ: **vẽ tiếp từ file cục bộ**; các sự kiện phát sinh (vd `JOB_DONE`) được **lưu lại và gửi bù** khi kết nối lại.

## 6. Luồng chuẩn

```
Server                                   Máy
  │ cmd  START_JOB {jobId,size,chunks,crc}│
  │──────────────────────────────────────▶│ state RECEIVING
  │ file seq 0..N-1                       │
  │──────────────────────────────────────▶│ kiểm CRC từng gói, ghi SD
  │            status event FILE_OK       │
  │◀──────────────────────────────────────│
  │   status state READY, event JOB_READY │
  │◀──────────────────────────────────────│
  │   status state DRAWING, progress …    │
  │◀──────────────────────────────────────│
  │            status event JOB_DONE      │
  │◀──────────────────────────────────────│
  │            status state IDLE          │ → server gửi phiên kế tiếp
  │◀──────────────────────────────────────│
```

## 7. G-code máy cần hiểu

`G21` chọn mm, `G90` chọn tọa độ tuyệt đối. `G0 Z…` với Z dương nâng bút, mặc định Z5. `G1 Z0 F…` hạ bút, mặc định F300. `G0 X… Y…` chạy không theo rapid của firmware. `G1 X… Y… F…` di chuyển theo feed chỉ định. G1 có thể chạy khi bút đang nâng để giới hạn tốc độ chạy không. Phiên kết thúc bằng nâng bút, trở về X0 Y0 rồi `M2`. Dòng bắt đầu bằng `;` là chú thích. Firmware **không** tự chạy `G28` sau job MQTT (khác bản HTTP), nhưng luôn nâng bút khi xong, khi tạm dừng, khi hủy và khi lỗi. Không dùng `G91` (§4). Xem [thông số máy](machine-profile.md).
