# Phần cứng

Để vào đây: sơ đồ nguyên lý, PCB, BOM (danh sách linh kiện + giá), bản vẽ/ảnh khung cơ khí, số liệu hiệu chỉnh (bước/mm, độ rơ).

## Tình trạng thực tế

| Khối | Tình trạng | Ghi chú |
|---|---|---|
| Vi điều khiển | **Đã lắp** | ESP32-S3-N16R8, một vi điều khiển (thay cặp ESP32 + Pico cũ) |
| Driver + động cơ bước X/Y | **Đã lắp** | 80 bước/mm (X), 79 bước/mm (Y), xem [thông số máy](../docs/machine-profile.md) |
| Servo Z (nâng/hạ bút) | **Đã lắp** | nâng 50°, hạ 105° |
| Công tắc hành trình X/Y | **CHƯA LẮP** | Không có điểm gốc cơ khí: gốc (0,0) là vị trí bút lúc bật nguồn, HOME là soft-home. Firmware MQTT (đang viết) chừa sẵn chỗ, tắt bằng `ENABLE_ENDSTOPS 0`, xem [firmware/README](../firmware/README.md). |
| E-Stop | **CHƯA LẮP** | Dừng bằng lệnh STOP (phần mềm). Firmware MQTT (đang viết) chừa sẵn chỗ cho tiếp điểm phụ về GPIO, tắt bằng `ENABLE_ENDSTOPS 0`, xem [firmware/README](../firmware/README.md). |
| SD/Flash lưu job | Không dùng | Job nằm trong PSRAM 8 MB của ESP32-S3 (tối đa 4 MB). Không đọc flash/SD trong lúc vẽ vì làm khựng xung bước. |
| Nguồn 12 V + cầu chì, hạ áp 5 V/3,3 V, nguồn servo riêng | Chưa có tài liệu | |
| Đèn báo + còi | Chưa có tài liệu | |

## Thiết kế theo đề cương

Các khối dự kiến (theo đề cương), **không phải mô tả phần cứng đang có**: nguồn 12 V + cầu chì, hạ áp 5 V/3,3 V, nguồn servo 5 V ≥ 2 A riêng, E-Stop (ngắt nguồn công suất + tiếp điểm phụ về GPIO), công tắc hành trình X/Y, SD/Flash, driver + động cơ bước X/Y, servo Z, đèn báo + còi.
