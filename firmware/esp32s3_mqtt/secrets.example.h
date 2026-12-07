// Chép file này thành secrets.h (cùng thư mục) rồi điền giá trị thật.
// secrets.h nằm trong .gitignore — KHÔNG commit. Repo là công khai.
// tools/check-secrets.js (chạy trong npm test) báo lỗi nếu giá trị thật lọt vào file khác.
#pragma once

#define WIFI_SSID      "CHANGE_ME_LAB_SSID"       // Wi-Fi phòng lab (2.4 GHz)
#define WIFI_PASS      "CHANGE_ME_LAB_WIFI_PASS"
#define MQTT_BROKER    "CHANGE_ME_BROKER_IP"      // IP máy chạy server (broker nhúng), vd dạng 192.168.x.y
#define MQTT_PORT      1883
#define MACHINE_ID     "cnc-01"                   // mã máy, trùng mã đã tạo ở Quản trị → Máy CNC
#define MACHINE_TOKEN  "CHANGE_ME_MACHINE_TOKEN"  // token máy, lấy ở Quản trị → Máy CNC
