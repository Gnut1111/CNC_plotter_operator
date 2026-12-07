/* ================================================================
   ESP32-S3 Pen Plotter — firmware MQTT (Pixel2Plot)
   ----------------------------------------------------------------
   Nhận job từ server qua MQTT theo docs/mqtt-protocol.md, thay lớp HTTP/SoftAP
   của gcode-converter/esp32s3_plotter/esp32s3_plotter.ino.

   KHỐI CHUYỂN ĐỘNG (chân, thông số máy, servo, STOP, parser, moveTo, motionTask)
   nằm giữa hai marker "BEGIN/END MOTION CORE" và được CHÉP NGUYÊN TỪNG BYTE từ
   bản HTTP đã chạy thật. tools/check-motion-core.js (chạy trong npm test) so khối
   này với bản HTTP trong repo và với commit mốc b3c81110. Không sửa tay bên trong.

   Phân công 2 core (giống bản HTTP):
     core 0 : Wi-Fi STA, MQTT (mqttTask), servo, job, lệnh, USB serial
     core 1 : CHỈ motionTask — parser G-code + phát xung bước (busy-wait).

   Core 0 làm thêm so với bản HTTP (logic thuần nằm trong job_logic.h):
     - state machine §5: IDLE → RECEIVING → READY → DRAWING ⇄ PAUSED → IDLE, HOMING, ERROR
     - nhận gói file base64 + CRC32 vào PSRAM, kiểm cả file, quét trước FILE_OK
       (G91_NOT_ALLOWED, OUT_OF_BOUNDS theo WORK_AREA_*)
     - chuẩn hóa từng dòng job (normalizeJobLine), tiến độ theo byte của file GỐC
     - job MQTT không tự chạy G28; luôn nâng bút khi xong / hủy / tạm dừng / lỗi
     - lệnh có jobId không khớp job đang chạy → CMD_REJECTED, không thực hiện
   Lệnh tay qua USB Serial (G-code, "STOP") vẫn chạy như bản HTTP khi máy rảnh.
   "STOP" qua USB trong lúc vẽ → ERROR "STOPPED_LOCALLY" (cần HOME).

   Biên dịch: xem firmware/esp32s3_mqtt/README.md (FQBN, bảng phân vùng).
   Thư viện: "MQTT" của Joel Gaehwiler (256dpi/arduino-mqtt) 2.6.x.
   ================================================================ */

#include <Arduino.h>
#include <esp_arduino_version.h>
#include <WiFi.h>
#include <MQTT.h>
#include <math.h>
#include "driver/gpio.h"
#include "soc/gpio_reg.h"
#include "esp_heap_caps.h"
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <stdarg.h>
#include "esp_rom_crc.h"            // esp_rom_crc32_le — CRC32 IEEE như zlib (§4)
#include "esp_timer.h"
#include "job_logic.h"              // logic thuần core 0, kiểm bằng tools/check-job-logic.js
#include "sm_types.h"

/* ================================================================
   BÍ MẬT — chỉ nằm trong secrets.h (không commit, xem secrets.example.h)
   ================================================================ */
#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "Thiếu secrets.h: chép secrets.example.h thành secrets.h rồi điền Wi-Fi, broker, mã máy, token."
#endif
#if !defined(WIFI_SSID) || !defined(WIFI_PASS)
#error "secrets.h phải định nghĩa tên và mật khẩu Wi-Fi phòng lab."
#endif
#if !defined(MQTT_BROKER) || !defined(MACHINE_ID) || !defined(MACHINE_TOKEN)
#error "secrets.h phải định nghĩa địa chỉ broker, mã máy và token máy."
#endif
#ifndef MQTT_PORT
#define MQTT_PORT 1883
#endif

#define FW_VERSION  "v3.0-S3-mqtt"

/* Phần cứng hiện tại KHÔNG có công tắc hành trình X/Y và E-Stop (hardware/README.md).
   Để 0: HOME là soft-home về (0,0) tính từ vị trí lúc bật nguồn; bản tin "caps" báo
   limits:false, estop:false. Khi lắp công tắc, mã đọc công tắc sẽ được thêm sau cờ này. */
#define ENABLE_ENDSTOPS 0

/* Vùng máy cho soft limit của core 0 (quét job trước FILE_OK, jog). Khối chuyển động KHÔNG
   kiểm vùng; bản HTTP cũng không. Bản sao của machine-profile.json workArea
   (tools/check-firmware-profile.js kiểm). */
#define WORK_AREA_X_MM  350.0f
#define WORK_AREA_Y_MM  350.0f

// ==== BEGIN MOTION CORE (do not edit — chép nguyên từ esp32s3_plotter.ino, kiểm bằng tools/check-motion-core.js) ====
/* ================================================================
   CẤU HÌNH CHÂN (ESP32-S3-N16R8)
   Tránh: GPIO0/3/45/46 (strapping), 19/20 (USB), 26–32 (flash),
          33–37 (PSRAM octal), 43/44 (UART0), 48/38 (LED RGB trên DevKitC).
   Tất cả chân < 32 để ghi thanh ghi GPIO_OUT trực tiếp (nhanh, không qua HAL).
   ================================================================ */
#define X_STEP_PIN   4
#define X_DIR_PIN    5
#define Y_STEP_PIN   6
#define Y_DIR_PIN    7
#define EN_PIN       15
#define SPINDLE_PIN  16
#define Z_SERVO_PIN  17

static_assert(X_STEP_PIN < 32 && X_DIR_PIN < 32 && Y_STEP_PIN < 32 && Y_DIR_PIN < 32,
              "Chan STEP/DIR phai < 32 (dung GPIO_OUT_W1TS_REG)");

/* ================================================================
   THÔNG SỐ MÁY  (giữ nguyên như pico_cnc.ino — js/core.js FW đọc từ đây)
   ================================================================ */
#define STEPS_PER_MM_X     80.0f
#define STEPS_PER_MM_Y     79.0f
#define MAX_SPEED_MM_S     80.0f   // nguồn 12 V: trên ~80 mm/s NEMA17 mất mô-men, dễ trượt bước
#define ACCEL_MM_S2        400.0f
#define INVERT_X           true
#define INVERT_Y           true
#define ARC_TOLERANCE      0.05f
#define DEFAULT_FEED_MM_S  25.0f   // G1 khi chưa có F (1500 mm/min)
#define DEFAULT_RAPID_MM_S 50.0f   // tốc độ G0 khi chưa có F

/* Driver vi bước opto (TB6600/DM): DIR phải ổn định ≥5 µs trước xung PUL,
   độ rộng xung ≥2.5 µs → dùng 10 µs cho cả hai để có dư */
#define DIR_SETUP_US       10
#define STEP_PULSE_US      10

/* ================================================================
   THÔNG SỐ SERVO Z
   ================================================================ */
#define Z_ANGLE_MIN      50
#define Z_ANGLE_MAX      105
#define Z_ANGLE_UP       50
#define Z_ANGLE_DOWN     105
#define Z_SLEW_DELAY_MS  8      // ms mỗi độ — điều chỉnh tốc độ servo
#define Z_SETTLE_MS      120    // chờ sau khi servo đến đích (ms)

/* Map Z G-code → góc servo:
   0 = ngưỡng  : Z>0 → UP, Z≤0 → DOWN
   1 = tuyến tính trong [Z_LINEAR_MIN .. Z_LINEAR_MAX]            */
#define Z_MAP_MODE       0
#define Z_LINEAR_MIN     0.0f
#define Z_LINEAR_MAX     1.0f

#define SERVO_FREQ_HZ    50
#define SERVO_LEDC_BITS  14     // 16384 mức / 20 ms ≈ 1.22 µs mỗi mức
#define SERVO_LEDC_CH    0      // chỉ dùng cho arduino-esp32 2.x

/* ================================================================ */
#define X_DIR_LEVEL(dx)  ((INVERT_X ? (dx) <= 0 : (dx) >= 0) ? HIGH : LOW)
#define Y_DIR_LEVEL(dy)  ((INVERT_Y ? (dy) <= 0 : (dy) >= 0) ? HIGH : LOW)

#define MAX_LINE_LEN     96     // như Pico: chỉ giữ 96 ký tự đầu mỗi dòng
#define CMD_MAX_BYTES    191    // /cmd: CmdJob.line[192]
#define MOTION_QUEUE_LEN 32     // số dòng xếp sẵn cho core 1 (không chờ "ok" như UART cũ)

/* Bộ nhớ job: PSRAM 8 MB → cho phép file tới 4 MB. Không có PSRAM → 64 KB RAM trong. */
#define JOB_MAX_PSRAM    (4UL * 1024UL * 1024UL)
#define JOB_MAX_NOPSRAM  (64UL * 1024UL)

enum : uint8_t { SRC_WEB = 0, SRC_USB = 1 };

/* ================================================================
   GPIO NHANH — ghi thẳng thanh ghi set/clear (vài chục ns)
   ================================================================ */
static inline void pinHi(uint8_t p) { REG_WRITE(GPIO_OUT_W1TS_REG, 1UL << p); }
static inline void pinLo(uint8_t p) { REG_WRITE(GPIO_OUT_W1TC_REG, 1UL << p); }
static inline void pinSet(uint8_t p, int lvl) { if (lvl) pinHi(p); else pinLo(p); }

/* ================================================================
   TRẠNG THÁI CHUYỂN ĐỘNG (chỉ motionTask ghi, task khác chỉ đọc)
   ================================================================ */
volatile long posX = 0, posY = 0;
float   feedRate  = DEFAULT_FEED_MM_S;
float   rapidRate = DEFAULT_RAPID_MM_S;   // G0 dùng riêng, cập nhật bởi "G0 F..."
bool    absMode   = true;
bool    mmMode    = true;
volatile bool spindleOn = false;

/* STOP: mỗi lần STOP tăng gStopGen. Mỗi dòng mang "thế hệ" lúc được xếp hàng;
   motionTask bỏ dòng khác thế hệ và hủy ngay dòng đang chạy (kiểm tra MỖI bước,
   thay vì mỗi 256 bước + đọc UART như Pico). */
volatile uint32_t gStopGen = 0;
static uint32_t   curGen   = 0;            // thế hệ của dòng motionTask đang chạy
static inline bool aborted() { return curGen != gStopGen; }

struct MotionCmd {
  uint32_t gen;
  uint32_t endPos;                // vị trí byte cuối dòng trong job (để tính %)
  uint8_t  src;
  char     line[MAX_LINE_LEN + 1];
};
QueueHandle_t motionQueue;
volatile uint32_t gQueued = 0;    // chỉ task gửi ghi (dưới hostMutex)
volatile uint32_t gDone   = 0;    // chỉ motionTask ghi
volatile uint32_t gJobDonePos = 0;

/* ================================================================
   TRẠNG THÁI HOST (web / job)
   ================================================================ */
volatile bool gRunning  = false;  // đang chạy job hoặc lệnh /cmd
volatile bool gStopFlag = false;  // task gửi dừng xếp hàng
volatile bool gJobActive = false;
volatile uint32_t gJobTotal = 0;
String        gStatus   = "Idle";
volatile bool gStatusDirty = true;

SemaphoreHandle_t hostMutex;      // chỉ 1 task xếp dòng vào motionQueue tại một thời điểm
SemaphoreHandle_t statusMutex;    // bảo vệ gStatus
QueueHandle_t     jobQueue;
QueueHandle_t     cmdQueue;
portMUX_TYPE      gBusyMux = portMUX_INITIALIZER_UNLOCKED;

struct CmdJob { uint8_t src; char line[CMD_MAX_BYTES + 1]; };

/* Job trong RAM (PSRAM) */
char*    gJobBuf = nullptr;
size_t   gJobCap = 0;
volatile size_t gJobLen = 0;
volatile bool   uploadInProgress = false;
volatile void*  uploadOwner = nullptr;   // request đang giữ quyền upload

TaskHandle_t servoTaskH = nullptr;

/* ================================================================
   SERVO — LEDC hardware PWM 50 Hz
   ================================================================ */
volatile int  zCurrentAngle  = Z_ANGLE_UP;
volatile int  zTargetAngle   = Z_ANGLE_UP;
volatile bool zMoving        = false;
volatile bool zSettling      = false;

/* Chuyển góc (độ) → pulse width (µs): 500µs=0°, 2500µs=180° */
static inline uint32_t angleToPulseUs(int angle) {
  return 500UL + (uint32_t)angle * 2000UL / 180UL;
}

void servoWriteUs(uint32_t pulseUs) {
  uint32_t duty = (uint32_t)((uint64_t)pulseUs * (1UL << SERVO_LEDC_BITS) * SERVO_FREQ_HZ / 1000000ULL);
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(Z_SERVO_PIN, duty);
#else
  ledcWrite(SERVO_LEDC_CH, duty);
#endif
}

void servoWriteAngle(int angle) { servoWriteUs(angleToPulseUs(angle)); }

void servoHWInit() {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(Z_SERVO_PIN, SERVO_FREQ_HZ, SERVO_LEDC_BITS);
#else
  ledcSetup(SERVO_LEDC_CH, SERVO_FREQ_HZ, SERVO_LEDC_BITS);
  ledcAttachPin(Z_SERVO_PIN, SERVO_LEDC_CH);
#endif
  servoWriteAngle(Z_ANGLE_UP);
}

/* servoTask (core 0) — thay loop1() của Pico, cùng mô hình thời gian:
   bước đầu tiên chạy NGAY, mỗi bước sau cách Z_SLEW_DELAY_MS, đến đích thì
   settle Z_SETTLE_MS → 50°→105°: 54·8 + 120 = 552 ms (PEN_MOVE_MS trong core.js). */
void servoTask(void*) {
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    bool again;
    do {
      TickType_t last = xTaskGetTickCount();
      int cur = zCurrentAngle;
      while (cur != zTargetAngle) {
        cur += (zTargetAngle > cur) ? 1 : -1;
        servoWriteAngle(cur);
        zCurrentAngle = cur;
        if (cur != zTargetAngle) vTaskDelayUntil(&last, pdMS_TO_TICKS(Z_SLEW_DELAY_MS));
      }
      zSettling = true;            // set trước khi xóa zMoving → zServoWaitDone không lọt khe
      zMoving   = false;
      vTaskDelay(pdMS_TO_TICKS(Z_SETTLE_MS));
      // Lệnh mới tới trong lúc slew/settle → chạy tiếp (Pico cũng settle lại)
      again = (zTargetAngle != zCurrentAngle) || ulTaskNotifyTake(pdTRUE, 0) > 0;
      if (again) zMoving = true;
      zSettling = false;
    } while (again);
  }
}

/* Đặt target và return ngay — gọi được từ mọi task */
void zServoMoveTo(int targetAngle) {
  if (targetAngle < Z_ANGLE_MIN) targetAngle = Z_ANGLE_MIN;
  if (targetAngle > Z_ANGLE_MAX) targetAngle = Z_ANGLE_MAX;
  if (targetAngle == (int)zCurrentAngle && !zMoving && !zSettling) return;
  zTargetAngle = targetAngle;
  zMoving      = true;
  xTaskNotifyGive(servoTaskH);
}

/* Chờ servo xong (slew + settle). Chỉ gọi từ motionTask, lúc không phát xung. */
void zServoWaitDone() {
  while (zMoving || zSettling) vTaskDelay(1);
}

/* Map giá trị Z trong G-code → góc servo */
int zValueToAngle(float zVal) {
#if Z_MAP_MODE == 0
  return (zVal > 0.0f) ? Z_ANGLE_UP : Z_ANGLE_DOWN;
#else
  float t = (zVal - Z_LINEAR_MIN) / (Z_LINEAR_MAX - Z_LINEAR_MIN);
  t = constrain(t, 0.0f, 1.0f);
  return (int)(Z_ANGLE_MIN + t * (Z_ANGLE_MAX - Z_ANGLE_MIN) + 0.5f);
#endif
}

/* ================================================================
   STOP — gọi được từ mọi task (web /stop, USB, dòng "STOP")
   Hủy dòng đang chạy + mọi dòng đang xếp hàng, tắt spindle, nhấc bút.
   Không về gốc.
   ================================================================ */
void doStop() {
  gStopFlag = true;
  __atomic_add_fetch(&gStopGen, 1, __ATOMIC_SEQ_CST);
  spindleOn = false; analogWrite(SPINDLE_PIN, 0);
  zServoMoveTo(Z_ANGLE_UP);
}

inline void enableMotors()  { digitalWrite(EN_PIN, LOW);  }
inline void disableMotors() { digitalWrite(EN_PIN, HIGH); }

String posReply() {
  return "ok X:" + String((float)posX / STEPS_PER_MM_X, 3) +
         " Y:"   + String((float)posY / STEPS_PER_MM_Y, 3) +
         " Z:"   + String((int)zCurrentAngle);
}

/* ================================================================
   PARSE — key ở đầu chuỗi (i==0) hoặc sau space/tab  (như Pico)
   ================================================================ */
float parseParm(const String& line, char key) {
  int len = line.length();
  for (int i = 0; i < len; i++) {
    if (line.charAt(i) == key) {
      bool atStart  = (i == 0);
      bool afterSep = (i > 0 && (line.charAt(i-1) == ' ' || line.charAt(i-1) == '\t'));
      if (atStart || afterSep) return line.substring(i + 1).toFloat();
    }
  }
  return NAN;
}

bool hasParm(const String& line, char key) {
  int len = line.length();
  for (int i = 0; i < len; i++) {
    if (line.charAt(i) == key) {
      bool atStart  = (i == 0);
      bool afterSep = (i > 0 && (line.charAt(i-1) == ' ' || line.charAt(i-1) == '\t'));
      if (atStart || afterSep) return true;
    }
  }
  return false;
}

/* ================================================================
   moveTo — Bresenham + hình thang gia tốc (y hệt Pico)
   accelSteps = (v² / 2a) * stepsPerMM
   [0..accelSteps] accel → cruise → [total-accelSteps..total] decel
   ================================================================ */
void moveTo(float tx_mm, float ty_mm, float spd_mm_s) {
  if (aborted()) return;
  long tx = (long)(tx_mm * STEPS_PER_MM_X), ty = (long)(ty_mm * STEPS_PER_MM_Y);
  long dx = tx - posX, dy = ty - posY;
  if (dx == 0 && dy == 0) return;

  pinSet(X_DIR_PIN, X_DIR_LEVEL(dx));
  pinSet(Y_DIR_PIN, Y_DIR_LEVEL(dy));
  delayMicroseconds(DIR_SETUP_US);

  long adx = labs(dx), ady = labs(dy), total = max(adx, ady);
  float spd     = constrain(spd_mm_s, 1.0f, MAX_SPEED_MM_S);
  float maxSPMM = max(STEPS_PER_MM_X, STEPS_PER_MM_Y);
  float dMin    = 1000000.0f / (spd * maxSPMM);   // us/step tốc độ cao nhất
  float dMax    = dMin * 4.0f;                      // us/step tốc độ thấp nhất

  long accelSteps = (long)((spd * spd) / (2.0f * ACCEL_MM_S2) * maxSPMM);
  accelSteps = constrain(accelSteps, 1L, total / 2);

  long err = adx - ady;
  const long sxDir = (dx > 0 ? 1 : -1), syDir = (dy > 0 ? 1 : -1);

  for (long i = 0; i < total; i++) {
    if (aborted()) return;

    float ratio;
    if      (i < accelSteps)             ratio = (float)(i + 1) / accelSteps;
    else if (i > total - accelSteps - 1) ratio = (float)(total - i) / accelSteps;
    else                                 ratio = 1.0f;
    ratio = constrain(ratio, 0.15f, 1.0f);

    unsigned long d = (unsigned long)(dMax - (dMax - dMin) * ratio);

    long e2 = 2L * err;
    bool sX = (e2 > -ady), sY = (e2 < adx);
    if (e2 > -ady) err -= ady;
    if (e2 <  adx) err += adx;
    if (sX) pinHi(X_STEP_PIN);
    if (sY) pinHi(Y_STEP_PIN);
    delayMicroseconds(STEP_PULSE_US);
    if (sX) { pinLo(X_STEP_PIN); posX += sxDir; }
    if (sY) { pinLo(Y_STEP_PIN); posY += syDir; }
    delayMicroseconds(d);
  }
}

/* ================================================================
   arcInterpolate — một vòng Bresenham liên tục xuyên suốt cung (y hệt Pico)
   v_arc giới hạn thêm bởi sqrt(a*r)*0.75 để không trượt vòng cung.
   ================================================================ */
void arcInterpolate(float cx, float cy, float r,
                    float a_start, float a_end,
                    bool cw, float reqSpd) {
  if (r <= 0 || aborted()) return;

  float v_arc   = min(reqSpd, sqrtf(ACCEL_MM_S2 * r) * 0.75f);
  v_arc         = constrain(v_arc, 1.0f, MAX_SPEED_MM_S);
  float maxSPMM = max(STEPS_PER_MM_X, STEPS_PER_MM_Y);
  float dMin = 1000000.0f / (v_arc * maxSPMM);
  float dMax = dMin * 4.0f;

  float delta = a_end - a_start;
  if (fabsf(delta) < 0.0001f) {
    delta = cw ? -2.0f * PI : 2.0f * PI;
  } else {
    if ( cw && delta > 0) delta -= 2.0f * PI;
    if (!cw && delta < 0) delta += 2.0f * PI;
  }

  float tol  = min(ARC_TOLERANCE, r * 0.5f);
  float dAng = 2.0f * acosf(1.0f - tol / r);
  int   nSeg = constrain((int)ceilf(fabsf(delta) / dAng), 4, 512);

  long totalEst   = max((long)(r * fabsf(delta) * maxSPMM), 1L);
  long accelSteps = (long)((v_arc * v_arc) / (2.0f * ACCEL_MM_S2) * maxSPMM);
  accelSteps      = constrain(accelSteps, 1L, totalEst / 2);

  long globalStep = 0;
  int  lastDirX   = -1, lastDirY = -1;

  for (int seg = 1; seg <= nSeg && !aborted(); seg++) {
    float a  = a_start + delta * ((float)seg / nSeg);
    long  tx = (long)((cx + r * cosf(a)) * STEPS_PER_MM_X);
    long  ty = (long)((cy + r * sinf(a)) * STEPS_PER_MM_Y);
    long dx = tx - posX, dy = ty - posY;
    if (dx == 0 && dy == 0) continue;

    int dirX = X_DIR_LEVEL(dx), dirY = Y_DIR_LEVEL(dy);
    bool dirChanged = false;
    if (dirX != lastDirX) { pinSet(X_DIR_PIN, dirX); lastDirX = dirX; dirChanged = true; }
    if (dirY != lastDirY) { pinSet(Y_DIR_PIN, dirY); lastDirY = dirY; dirChanged = true; }
    if (dirChanged) delayMicroseconds(DIR_SETUP_US);

    long adx = labs(dx), ady = labs(dy), total = max(adx, ady), err = adx - ady;
    const long sxDir = (dx > 0 ? 1 : -1), syDir = (dy > 0 ? 1 : -1);

    for (long i = 0; i < total && !aborted(); i++) {
      float ratio;
      if      (globalStep < accelSteps)            ratio = (float)(globalStep + 1) / accelSteps;
      else if (globalStep > totalEst - accelSteps) ratio = (float)(totalEst - globalStep) / accelSteps;
      else                                         ratio = 1.0f;
      ratio = constrain(ratio, 0.15f, 1.0f);

      unsigned long d = (unsigned long)(dMax - (dMax - dMin) * ratio);

      long e2 = 2L * err;
      bool sX = (e2 > -ady), sY = (e2 < adx);
      if (e2 > -ady) err -= ady;
      if (e2 <  adx) err += adx;
      if (sX) pinHi(X_STEP_PIN);
      if (sY) pinHi(Y_STEP_PIN);
      delayMicroseconds(STEP_PULSE_US);
      if (sX) { pinLo(X_STEP_PIN); posX += sxDir; }
      if (sY) { pinLo(Y_STEP_PIN); posY += syDir; }
      delayMicroseconds(d);

      globalStep++;
    }
  }
}

/* ================================================================
   applyModalWords — G90/G91/G20/G21/G94 rồi bỏ khỏi dòng (như Pico)
   ================================================================ */
String applyModalWords(const String& line) {
  String out = "";
  int i = 0, n = line.length();
  while (i < n) {
    while (i < n && (line.charAt(i) == ' ' || line.charAt(i) == '\t')) i++;
    int s = i;
    while (i < n && line.charAt(i) != ' ' && line.charAt(i) != '\t') i++;
    if (s == i) break;
    String w = line.substring(s, i);
    if      (w == "G90") absMode = true;
    else if (w == "G91") absMode = false;
    else if (w == "G21") mmMode  = true;
    else if (w == "G20") mmMode  = false;
    else if (w == "G94") { }
    else { if (out.length()) out += ' '; out += w; }
  }
  return out;
}

/* ================================================================
   processGCode — y hệt Pico (chỉ đổi STOP/serial sang aborted())
   ================================================================ */
void processGCode(String line, uint8_t src) {
  line.trim(); line.toUpperCase();
  int sc = line.indexOf(';'); if (sc >= 0) line = line.substring(0, sc);
  int p1 = line.indexOf('('), p2 = line.indexOf(')');
  if (p1 >= 0 && p2 > p1) line.remove(p1, p2 - p1 + 1);
  line.trim();
  line = applyModalWords(line);
  if (line.length() == 0) { if (src == SRC_USB) Serial.println(posReply()); return; }

  bool isRapid = line.startsWith("G00") || line.startsWith("G0 ") || line.equals("G0");

  float px = hasParm(line,'X') ? parseParm(line,'X') : NAN;
  float py = hasParm(line,'Y') ? parseParm(line,'Y') : NAN;
  float pz = hasParm(line,'Z') ? parseParm(line,'Z') : NAN;
  float pi = hasParm(line,'I') ? parseParm(line,'I') : 0.0f;
  float pj = hasParm(line,'J') ? parseParm(line,'J') : 0.0f;
  float pf = hasParm(line,'F') ? parseParm(line,'F') : NAN;
  float ps = hasParm(line,'S') ? parseParm(line,'S') : NAN;

  if (!isnan(pf)) {
    float v = constrain(pf / 60.0f * (mmMode ? 1.0f : 25.4f), 0.1f, MAX_SPEED_MM_S);
    if (isRapid) rapidRate = v; else feedRate = v;
  }

  float curX = (float)posX / STEPS_PER_MM_X;
  float curY = (float)posY / STEPS_PER_MM_Y;
  float uf   = mmMode ? 1.0f : 25.4f;
  float tx = isnan(px) ? curX : (absMode ? px * uf : curX + px * uf);
  float ty = isnan(py) ? curY : (absMode ? py * uf : curY + py * uf);

  /* Z: phát lệnh servo NGAY, chờ settle trước khi XY */
  if (!isnan(pz)) { zServoMoveTo(zValueToAngle(pz)); zServoWaitDone(); }

  if      (line.startsWith("G02") || line.startsWith("G2 ") || line.startsWith("G2\t")) {
    float cx = curX + pi, cy = curY + pj, r = sqrtf(pi*pi + pj*pj);
    arcInterpolate(cx, cy, r, atan2f(curY-cy, curX-cx), atan2f(ty-cy, tx-cx), true,  feedRate);
  }
  else if (line.startsWith("G03") || line.startsWith("G3 ") || line.startsWith("G3\t")) {
    float cx = curX + pi, cy = curY + pj, r = sqrtf(pi*pi + pj*pj);
    arcInterpolate(cx, cy, r, atan2f(curY-cy, curX-cx), atan2f(ty-cy, tx-cx), false, feedRate);
  }
  else if (line.startsWith("G01") || line.startsWith("G1 ") || line.startsWith("G1\t") || line.equals("G1"))
    moveTo(tx, ty, feedRate);
  else if (isRapid)
    moveTo(tx, ty, rapidRate);
  else if (line.startsWith("G28")) {
    zServoMoveTo(Z_ANGLE_UP); zServoWaitDone();
    moveTo(0, 0, rapidRate);
  }
  else if (line.startsWith("G92")) {
    if (!isnan(px)) posX = (long)(px * uf * STEPS_PER_MM_X);
    if (!isnan(py)) posY = (long)(py * uf * STEPS_PER_MM_Y);
  }
  else if (line.startsWith("G04") || line.startsWith("G4 ")) {
    float dms = hasParm(line,'P') ? parseParm(line,'P') : 0.0f;
    unsigned long t0 = millis();
    while (millis() - t0 < (unsigned long)dms) {
      if (aborted()) break;
      vTaskDelay(1);
    }
  }
  else if (line.startsWith("M03") || line.startsWith("M3 ") || line.equals("M3")) {
    spindleOn = true;
    analogWrite(SPINDLE_PIN, isnan(ps) ? 128 : (int)constrain(ps / 1000.0f * 255, 0, 255));
    zServoMoveTo(Z_ANGLE_DOWN); zServoWaitDone();
  }
  else if (line.startsWith("M05") || line.startsWith("M5 ") || line.equals("M5")) {
    spindleOn = false; analogWrite(SPINDLE_PIN, 0);
    zServoMoveTo(Z_ANGLE_UP); zServoWaitDone();
  }
  else if (line.startsWith("M114")) { /* vị trí đã có trong posReply() */ }
  else if (line.startsWith("M17")) enableMotors();
  else if (line.startsWith("M18") || line.startsWith("M84")) disableMotors();
  else if (line.startsWith("M30") || line.startsWith("M2 ") || line.equals("M2")) {
    analogWrite(SPINDLE_PIN, 0); spindleOn = false;
    zServoMoveTo(Z_ANGLE_UP); zServoWaitDone();
  }
  /* Lệnh trực tiếp: "Z<angle>", ví dụ "Z30" → servo về 30° */
  else if (line.startsWith("Z") && line.length() > 1 &&
           (isDigit(line.charAt(1)) || line.charAt(1) == '-' || line.charAt(1) == '.')) {
    int a = constrain((int)line.substring(1).toFloat(), Z_ANGLE_MIN, Z_ANGLE_MAX);
    zServoMoveTo(a); zServoWaitDone();
  }
  else { Serial.print(">> skip: "); Serial.println(line); }

  if (src == SRC_USB) Serial.println(posReply());
}

/* executeLine — tương đương loop() của Pico sau khi lấy 1 lệnh khỏi buffer */
void executeLine(const char* raw, uint8_t src) {
  String cmd(raw);
  cmd.trim();
  if (!cmd.length()) return;

  if (cmd.equalsIgnoreCase("STOP")) {
    doStop();
    if (src == SRC_USB) Serial.println("ok STOPPED");
    return;
  }

  // Sau STOP servo có thể vẫn đang nâng bút — chờ xong để không kéo bút trên giấy
  zServoWaitDone();
  if (aborted()) return;

  if      (cmd.equalsIgnoreCase("PENUP"))   { zServoMoveTo(Z_ANGLE_UP);   zServoWaitDone(); if (src == SRC_USB) Serial.println(posReply()); }
  else if (cmd.equalsIgnoreCase("PENDOWN")) { zServoMoveTo(Z_ANGLE_DOWN); zServoWaitDone(); if (src == SRC_USB) Serial.println(posReply()); }
  else if (cmd.equalsIgnoreCase("STATUS")) {
    Serial.println("ok X:" + String((float)posX / STEPS_PER_MM_X, 3) +
                   " Y:"   + String((float)posY / STEPS_PER_MM_Y, 3) +
                   " Z:"   + String((int)zCurrentAngle) +
                   " F:"   + String(feedRate * 60, 0) +
                   " "     + String(absMode ? "ABS" : "REL") +
                   " SP:"  + String(spindleOn ? "ON" : "OFF") +
                   " SERVO:" + String(zMoving ? "MOVING" : zSettling ? "SETTLE" : "IDLE"));
  }
  else if (cmd.equalsIgnoreCase("HOLD"))    { enableMotors();  if (src == SRC_USB) Serial.println("ok X:- Y:-"); }
  else if (cmd.equalsIgnoreCase("RELEASE")) { disableMotors(); if (src == SRC_USB) Serial.println("ok X:- Y:-"); }
  else processGCode(cmd, src);
}

/* ================================================================
   MOTION TASK — core 1, ưu tiên cao, KHÔNG có gì khác chạy cùng core
   Nhận từng dòng từ motionQueue. Dòng khác thế hệ STOP → bỏ.
   ================================================================ */
void motionTask(void*) {
  MotionCmd c;
  for (;;) {
    if (xQueueReceive(motionQueue, &c, portMAX_DELAY) != pdTRUE) continue;
    if (c.gen == gStopGen) {
      curGen = c.gen;
      executeLine(c.line, c.src);
      if (c.endPos) gJobDonePos = c.endPos;
    }
    gDone = gDone + 1;
  }
}
// ==== END MOTION CORE ====

/* ================================================================
   HOST → MOTION
   queueLine: cắt comment ';', trim, giữ tối đa 96 ký tự (như ESP gửi → Pico
   nhận), rồi xếp vào hàng đợi. Không chờ "ok": core 1 chạy liền mạch từng dòng.
   Trả false nếu bị STOP.
   ================================================================ */
bool queueLine(const String& rawLine, uint32_t endPos, uint8_t src) {
  if (gStopFlag) return false;
  String line = rawLine;
  line.trim();
  int sc = line.indexOf(';');
  if (sc >= 0) line = line.substring(0, sc);
  line.trim();
  if (line.length() == 0) return true;

  MotionCmd c;
  c.gen = gStopGen;
  c.endPos = endPos;
  c.src = src;
  size_t n = min((size_t)line.length(), (size_t)MAX_LINE_LEN);
  memcpy(c.line, line.c_str(), n);
  c.line[n] = '\0';

  if (xSemaphoreTake(hostMutex, pdMS_TO_TICKS(1500)) != pdTRUE) {
    Serial.println("[S3] hostMutex timeout!");
    return false;
  }
  gQueued = gQueued + 1;
  while (xQueueSend(motionQueue, &c, pdMS_TO_TICKS(50)) != pdTRUE) {
    if (gStopFlag || c.gen != gStopGen) {
      gQueued = gQueued - 1;
      xSemaphoreGive(hostMutex);
      return false;
    }
  }
  xSemaphoreGive(hostMutex);
  return true;
}

/* Chờ core 1 chạy hết mọi dòng đã xếp (kể cả dòng bị bỏ do STOP) */
void waitMotionIdle() {
  while (gDone != gQueued) vTaskDelay(pdMS_TO_TICKS(2));
}

bool claimBusy() {
  bool ok;
  portENTER_CRITICAL(&gBusyMux);
  ok = !gRunning && !uploadInProgress;
  if (ok) gRunning = true;
  portEXIT_CRITICAL(&gBusyMux);
  return ok;
}

/* ================================================================
   LỚP MQTT + STATE MACHINE (core 0) — docs/mqtt-protocol.md
   - mqttTask: Wi-Fi, kết nối broker, nhịp tim, gửi hàng sự kiện. Chỉ task này gọi vào
     MQTTClient (thư viện không an toàn đa luồng). Gói file được giải mã + kiểm CRC ngay
     trong callback (vài trăm µs) và ghi thẳng vào gJobBuf (PSRAM).
   - smTask: mọi chuyển trạng thái có chuyển động (vẽ, tạm dừng, hủy, về gốc). Nhận lệnh
     qua ctlQueue, đẩy dòng sang core 1 qua queueLine như gcodeTask của bản HTTP.
   - postEvent(): task nào cũng gọi được, chỉ chép JSON vào evtQueue rồi return. Mất kết
     nối: bản tin nằm lại trong hàng và được gửi bù theo thứ tự (xóa khỏi hàng chỉ sau khi
     publish thành công). Bản tin chỉ báo tiến độ thì bỏ khi đang mất kết nối.
   - Trạng thái chung (smState, smJobId, rx…) chỉ đổi khi giữ smMutex, giữ rất ngắn.
   ================================================================ */
#define MQTT_KEEPALIVE_S      30       // §1
#define MQTT_CMD_TIMEOUT_MS   2000     // chờ CONNACK/PUBACK/SUBACK
#define MQTT_TCP_TIMEOUT_MS   3000     // TCP connect + ghi socket
#define MQTT_READ_BUF         8192     // gói file: base64(2048 B) ≈ 2.8 KB + JSON
#define MQTT_WRITE_BUF        1024     // bản tin trạng thái của máy < 512 B
#define HEARTBEAT_MS          5000     // §5: HEARTBEAT mỗi 5 s, server coi OFFLINE sau 15 s
#define HB_GAP_WARN_MS        10000    // khoảng hở nhịp tim quá mức này là lỗi cần báo
#define EVT_QUEUE_LEN         32
#define EVT_JSON_MAX          384
#define CTL_QUEUE_LEN         8
#define RECONNECT_MIN_MS      1000
#define RECONNECT_MAX_MS      30000
#define MQTT_STATS_MS         60000    // in thống kê ra Serial
#define RX_TIMEOUT_MS         30000    // §4: không nhận đủ gói sau 30 s (tính từ START_JOB)
#define PROGRESS_STEP         2.0f     // §5: gửi progress mỗi khi tăng ≥ 2 %

static const char LWT_PAYLOAD[] = "{\"state\":\"OFFLINE\",\"event\":\"LWT\"}";
static const char* const STATE_NAMES[] = { "BOOT", "HOMING", "IDLE", "RECEIVING", "READY", "DRAWING", "PAUSED", "ERROR" };

WiFiClient netClient;
MQTTClient mqtt(MQTT_READ_BUF, MQTT_WRITE_BUF);
static char tStatus[64], tCmd[64], tFile[64];

struct EvtMsg { bool droppable; char json[EVT_JSON_MAX]; };
QueueHandle_t evtQueue;
QueueHandle_t ctlQueue;
SemaphoreHandle_t smMutex;
TaskHandle_t smTaskH = nullptr;
static volatile bool gMqttUp = false;

/* ---- trạng thái giao thức (đổi khi giữ smMutex) ---- */
static volatile uint8_t  smState    = ST_BOOT;
static volatile uint32_t smJobId    = 0;        // 0 = null
static volatile float    smProgress = -1.0f;    // < 0: không gửi
static volatile bool     smPauseReq = false;    // PAUSE tới khi đang RECEIVING (§3, quyết định C3)
struct RxState { uint32_t size, chunks, crc, nextSeq, len, crcAcc, startMs; };
static RxState rx;

/* ---- điểm tiếp tục sau PAUSE (chỉ smTask dùng) ---- */
static size_t resumePos   = 0;
static int    pausedAngle = Z_ANGLE_UP;

static JobLogicCfg gJl;

/* Duyệt cả file (quét trước FILE_OK, chạy lại bộ chuẩn hóa khi RESUME) là vòng lặp chặt trên core 0.
   smTask ưu tiên 2 > mqttTask ưu tiên 1: không nhường thì mqttTask không chạy → không nhịp tim,
   không trả lời keep-alive, và IDLE core 0 không chạy (task watchdog). jl_scanJob gọi hàm này mỗi
   JL_TICK_LINES dòng; cứ 10 ms bận thì nhường 1 tick. */
#define SCAN_YIELD_EVERY_MS 10
static uint32_t gTickLast = 0;
static volatile uint32_t gTickYields = 0;
static volatile uint32_t hbCount = 0;          // số nhịp tim đã gửi (đo mục B)
static void jlTick() {
  uint32_t now = millis();
  if (now - gTickLast >= SCAN_YIELD_EVERY_MS) {
    vTaskDelay(1);
    gTickLast = millis();
    gTickYields = gTickYields + 1;
  }
}

/* Đo nhịp tim (đọc từ Serial) */
static uint32_t hbLastOk = 0, hbMaxGap = 0, hbMaxGapRunning = 0;
static uint32_t mqttConnects = 0, evtDropped = 0;

static inline void smLock()   { xSemaphoreTake(smMutex, portMAX_DELAY); }
static inline void smUnlock() { xSemaphoreGive(smMutex); }
static inline unsigned long long uptimeMs() { return (unsigned long long)(esp_timer_get_time() / 1000); }

/* setStatus: bản HTTP đẩy chuỗi này lên WebSocket (cmdTask vẫn gọi). Ở đây chỉ in Serial. */
void setStatus(const String& s) {
  if (xSemaphoreTake(statusMutex, pdMS_TO_TICKS(200)) != pdTRUE) return;
  bool changed = (s != gStatus);
  gStatus = s; gStatusDirty = true;
  xSemaphoreGive(statusMutex);
  if (changed) Serial.println("[status] " + s);
}

static void jsonAppend(char* buf, size_t n, size_t* k, const char* fmt, ...) {
  if (*k >= n) return;
  va_list ap; va_start(ap, fmt);
  int w = vsnprintf(buf + *k, n - *k, fmt, ap);
  va_end(ap);
  if (w > 0) *k = (*k + (size_t)w < n) ? *k + (size_t)w : n;
}

/* Dựng bản tin §5. jobId 0 → null; progress < 0 → không gửi. Không có "ts" (máy không có
   đồng hồ thực, quyết định C1); có "up" = mili giây từ lúc khởi động để server nhận ra máy
   đã khởi động lại. caps chỉ có trong bản tin READY. */
static int buildStatus(char* buf, size_t n, uint8_t state, uint32_t jobId, float progress,
                       const char* event, const char* error, bool caps) {
  size_t k = 0;
  jsonAppend(buf, n, &k, "{\"state\":\"%s\",\"jobId\":", STATE_NAMES[state]);
  if (jobId) jsonAppend(buf, n, &k, "%lu", (unsigned long)jobId); else jsonAppend(buf, n, &k, "null");
  if (progress >= 0) jsonAppend(buf, n, &k, ",\"progress\":%.1f", (double)progress);
  if (event) jsonAppend(buf, n, &k, ",\"event\":\"%s\"", event); else jsonAppend(buf, n, &k, ",\"event\":null");
  if (error) {
    jsonAppend(buf, n, &k, ",\"error\":\"");
    for (const char* p = error; *p && k + 3 < n; p++) {
      if (*p == '"' || *p == '\\') buf[k++] = '\\';
      buf[k++] = ((unsigned char)*p < 0x20) ? ' ' : *p;
    }
    buf[k < n ? k : n - 1] = '\0';
    jsonAppend(buf, n, &k, "\"");
  }
  if (caps) jsonAppend(buf, n, &k, ",\"caps\":{\"homing\":\"soft\",\"limits\":%s,\"estop\":%s,\"area\":[%d,%d],\"fw\":\"%s\"}",
                       ENABLE_ENDSTOPS ? "true" : "false", ENABLE_ENDSTOPS ? "true" : "false",
                       (int)WORK_AREA_X_MM, (int)WORK_AREA_Y_MM, FW_VERSION);
  jsonAppend(buf, n, &k, ",\"up\":%llu}", uptimeMs());
  return (int)k;
}

/* Gọi được từ mọi task core 0. Không chờ: hàng đầy → bỏ và đếm. */
static bool postEvent(const char* json, bool droppable) {
  if (droppable && !gMqttUp) return false;
  EvtMsg m;
  size_t n = strlen(json);
  if (n >= EVT_JSON_MAX) { Serial.println("[mqtt] ban tin qua dai, bo"); return false; }
  m.droppable = droppable;
  memcpy(m.json, json, n + 1);
  if (xQueueSend(evtQueue, &m, 0) != pdTRUE) {
    evtDropped++;
    Serial.println("[mqtt] CANH BAO: hang su kien day, bo 1 ban tin");
    return false;
  }
  return true;
}

/* Bản tin với giá trị cho sẵn (dùng khi đang giữ smMutex hoặc cần jobId khác job hiện tại) */
static void emitRaw(uint8_t state, uint32_t jobId, float progress, const char* event, const char* error, bool caps, bool droppable) {
  char buf[EVT_JSON_MAX];
  buildStatus(buf, sizeof(buf), state, jobId, progress, event, error, caps);
  Serial.printf("[sm] -> %s\n", buf);
  postEvent(buf, droppable);
}

/* Bản tin theo trạng thái hiện tại */
static void emitNow(const char* event, const char* error, bool droppable) {
  smLock();
  uint8_t s = smState; uint32_t j = smJobId; float p = smProgress;
  smUnlock();
  emitRaw(s, j, p, event, error, false, droppable);
}

static void setState(uint8_t s, uint32_t jobId, float progress) {
  smLock(); smState = s; smJobId = jobId; smProgress = progress; smUnlock();
}

/* Về IDLE sau một phiên: §5 "Khi máy rảnh, gửi rõ jobId: null" */
static void toIdle() {
  setState(ST_IDLE, 0, -1.0f);
  smLock(); smPauseReq = false; smUnlock();
  gJobLen = 0;
  gRunning = false;
  emitNow(nullptr, nullptr, false);
}

/* Lệnh không thực hiện (sai jobId, sai trạng thái…): phát sự kiện nói rõ, không làm gì (quyết định C2) */
static void rejectCmd(const CtlMsg& m, const char* reason) {
  char err[96];
  if (m.hasJobId) snprintf(err, sizeof(err), "%s jobId=%lu: %s", m.name, (unsigned long)m.jobId, reason);
  else            snprintf(err, sizeof(err), "%s: %s", m.name, reason);
  emitNow("CMD_REJECTED", err, false);
}

/* ================================================================
   NHẬN FILE (gọi trong callback MQTT, tức mqttTask)
   ================================================================ */
/* Đang giữ smMutex. Hủy nhận file: FILE_ERROR kèm jobId rồi IDLE. */
static void failRxLocked(uint32_t jobId, const char* err) {
  smState = ST_IDLE; smJobId = 0; smProgress = -1.0f; smPauseReq = false;
  gJobLen = 0;
  gRunning = false;
  emitRaw(ST_IDLE, jobId, -1.0f, "FILE_ERROR", err, false, false);
  emitRaw(ST_IDLE, 0, -1.0f, nullptr, nullptr, false, false);
}

static void onChunk(const char* s, int n) {
  uint32_t jobId, seq, crc;
  JlJsonVal d = jl_jsonGet(s, n, "data");
  if (!jl_jsonU32(s, n, "jobId", &jobId) || !jl_jsonU32(s, n, "seq", &seq) || !jl_jsonU32(s, n, "crc32", &crc) || d.type != 's') {
    Serial.println("[rx] goi file thieu truong, bo");
    return;
  }
  bool done = false;
  char err[48];
  smLock();
  if (smState != ST_RECEIVING || jobId != smJobId) { smUnlock(); return; }   // gói cũ / của job khác
  if (seq < rx.nextSeq) { smUnlock(); return; }                                // gửi lại (QoS 1): bỏ
  if (seq > rx.nextSeq) {
    snprintf(err, sizeof(err), "MISSING_CHUNK %lu", (unsigned long)rx.nextSeq);
    failRxLocked(jobId, err);
    smUnlock();
    return;
  }
  size_t room = rx.size - rx.len;
  if (room > gJobCap - rx.len) room = gJobCap - rx.len;
  uint8_t* dst = (uint8_t*)gJobBuf + rx.len;
  long got = jl_b64decode(d.p, d.n, dst, room);
  if (got < 0) {
    snprintf(err, sizeof(err), "BAD_CHUNK %lu", (unsigned long)seq);
    failRxLocked(jobId, err);
  } else if (esp_rom_crc32_le(0, dst, (uint32_t)got) != crc) {
    snprintf(err, sizeof(err), "CRC_MISMATCH %lu", (unsigned long)seq);
    failRxLocked(jobId, err);
  } else {
    rx.crcAcc = esp_rom_crc32_le(rx.crcAcc, dst, (uint32_t)got);
    rx.len += (uint32_t)got;
    rx.nextSeq++;
    done = (rx.nextSeq == rx.chunks);
  }
  smUnlock();
  if (done) {
    CtlMsg m; memset(&m, 0, sizeof(m));
    m.type = CTL_RX_DONE; m.hasJobId = true; m.jobId = jobId;
    strcpy(m.name, "RX_DONE");
    if (xQueueSend(ctlQueue, &m, pdMS_TO_TICKS(100)) != pdTRUE) Serial.println("[rx] ctlQueue day!");
  }
}

/* Bản tin tới từ server. Chạy trong mqttTask (bên trong mqtt.loop()) → không publish ở đây. */
void onMqttMessage(MQTTClient*, char topic[], char bytes[], int length) {
  if (strcmp(topic, tFile) == 0) { onChunk(bytes, length); return; }
  if (strcmp(topic, tCmd) != 0) return;
  Serial.printf("[mqtt] cmd (%d B): %.*s\n", length, length > 160 ? 160 : length, bytes);
  CtlMsg m; memset(&m, 0, sizeof(m));
  JlJsonVal c = jl_jsonGet(bytes, length, "cmd");
  if (c.type != 's') { Serial.println("[mqtt] cmd khong co truong \"cmd\", bo"); return; }
  size_t nl = c.n < sizeof(m.name) - 1 ? c.n : sizeof(m.name) - 1;
  memcpy(m.name, c.p, nl); m.name[nl] = '\0';
  m.hasJobId = jl_cmdJobId(bytes, length, &m.jobId);
  if      (!strcmp(m.name, "START_JOB")) m.type = CTL_START_JOB;
  else if (!strcmp(m.name, "PAUSE"))     m.type = CTL_PAUSE;
  else if (!strcmp(m.name, "RESUME"))    m.type = CTL_RESUME;
  else if (!strcmp(m.name, "CANCEL"))    m.type = CTL_CANCEL;
  else if (!strcmp(m.name, "HOME"))      m.type = CTL_HOME;
  else                                   m.type = CTL_OTHER;
  if (m.type == CTL_START_JOB)
    m.startOk = jl_jsonU32(bytes, length, "size", &m.size) && jl_jsonU32(bytes, length, "chunks", &m.chunks)
             && jl_jsonU32(bytes, length, "crc32", &m.crc);
  // CANCEL đúng job đang vẽ: dừng NGAY (doStop gọi được từ mọi task). smTask có thể đang kẹt
  // trong queueLine chờ một dòng dài; phần còn lại (nâng bút, CANCELLED, IDLE) do smTask làm.
  if (m.type == CTL_CANCEL && m.hasJobId) {
    smLock();
    bool hit = (smState == ST_DRAWING && smJobId == m.jobId);
    smUnlock();
    if (hit) doStop();
  }
  if (xQueueSend(ctlQueue, &m, pdMS_TO_TICKS(100)) != pdTRUE) Serial.println("[mqtt] ctlQueue day, bo lenh!");
}

/* ================================================================
   VẼ (smTask)
   ================================================================ */
static void normWarn(void*, const char* msg) { Serial.printf("[job] canh bao: %s\n", msg); }

/* Lệnh tới trong lúc vẽ. Trả việc vòng vẽ phải làm; lệnh khác xử lý ngay. */
static JobAct pollCtl(uint32_t jobId) {
  CtlMsg m;
  while (xQueueReceive(ctlQueue, &m, 0) == pdTRUE) {
    switch (m.type) {
      case CTL_PAUSE:
      case CTL_CANCEL:
      case CTL_RESUME: {
        const char* why = jl_jobIdProblem(m.hasJobId, m.jobId, jobId, true);
        if (why) { rejectCmd(m, why); break; }
        if (m.type == CTL_PAUSE)  return ACT_PAUSE;
        if (m.type == CTL_CANCEL) return ACT_CANCEL;
        break;                                    // RESUME khi đang vẽ: bỏ qua
      }
      case CTL_START_JOB:
        if (!m.hasJobId) rejectCmd(m, "MISSING_JOB_ID");
        else if (m.jobId != jobId) emitRaw(ST_DRAWING, m.jobId, -1.0f, "FILE_ERROR", "BUSY (DRAWING)", false, false);
        break;                                    // trùng job đang vẽ: bản gửi lại, bỏ qua
      case CTL_RX_DONE: break;                    // cũ
      default: rejectCmd(m, "NOT_ALLOWED_IN_DRAWING"); break;
    }
  }
  return ACT_NONE;
}

/* Xếp một dòng sang core 1, xử lý lệnh trước. ACT_NONE = đã xếp. */
static JobAct feedLine(const char* l, uint32_t endPos, uint32_t jobId) {
  JobAct a = pollCtl(jobId);
  if (a) return a;
  if (queueLine(String(l), endPos, SRC_WEB)) return ACT_NONE;
  // queueLine thất bại: STOP (CANCEL từ server gọi doStop trước rồi mới gửi lệnh) hoặc hết giờ chờ hostMutex
  for (int i = 0; i < 6; i++) {
    a = pollCtl(jobId);
    if (a) return a;
    vTaskDelay(pdMS_TO_TICKS(50));
  }
  return gStopFlag ? ACT_LOCAL_STOP : ACT_FAULT;
}

static void updateProgress(size_t total, float* lastSent) {
  float p = total ? (float)gJobDonePos * 100.0f / (float)total : 0.0f;
  if (p > 100.0f) p = 100.0f;
  p = floorf(p * 10.0f) / 10.0f;
  smLock(); smProgress = p; smUnlock();
  if (p >= *lastSent + PROGRESS_STEP) { *lastSent = p; emitNow(nullptr, nullptr, true); }
}

/* Chờ core 1 chạy xong mọi dòng đã xếp. Trả ACT khác 0 nếu có lệnh/STOP xen vào. */
static JobAct waitIdleOrAct(uint32_t jobId, size_t total, float* lastSent) {
  while (gDone != gQueued) {
    JobAct a = pollCtl(jobId);
    if (a) return a;
    if (total) updateProgress(total, lastSent);
    vTaskDelay(pdMS_TO_TICKS(20));
  }
  if (gStopFlag) {
    for (int i = 0; i < 6; i++) { JobAct a = pollCtl(jobId); if (a) return a; vTaskDelay(pdMS_TO_TICKS(50)); }
    return ACT_LOCAL_STOP;
  }
  return ACT_NONE;
}

/* Dừng mọi chuyển động, nâng bút, chờ servo xong. */
static void stopAndLift() {
  doStop();
  waitMotionIdle();
  gStopFlag = false;
  queueLine("PENUP", 0, SRC_WEB);
  waitMotionIdle();
}

static void doCancel() {
  uint32_t jobId = smJobId;
  stopAndLift();
  // §5: ESP chỉ phát CANCELLED sau khi đã dừng và nâng bút
  emitNow("CANCELLED", nullptr, false);
  Serial.printf("[job] %lu da huy\n", (unsigned long)jobId);
  toIdle();
}

/* Lỗi trong lúc vẽ (không có E-Stop/công tắc: STOP tại máy qua USB, lỗi xếp dòng). */
static void doError(const char* err) {
  stopAndLift();
  smLock(); smState = ST_ERROR; uint32_t j = smJobId; float p = smProgress; smUnlock();
  emitRaw(ST_ERROR, j, p, "ERROR", err, false, false);      // kèm jobId → server đánh dấu phiên FAILED
  setState(ST_ERROR, 0, -1.0f);
  gJobLen = 0;
  gRunning = false;                                         // cho phép lệnh tay qua USB để xử lý tại máy
  emitNow(nullptr, nullptr, false);
  Serial.printf("[job] LOI: %s — gui HOME de ve IDLE\n", err);
}

/* PAUSE: bỏ các dòng đã xếp mà chưa chạy, để dòng đang chạy chạy xong, nhớ chỗ, nâng bút. */
static void doPause(uint32_t jobId) {
  if (xSemaphoreTake(hostMutex, pdMS_TO_TICKS(1500)) == pdTRUE) {
    MotionCmd c;
    uint32_t dropped = 0;
    while (xQueueReceive(motionQueue, &c, 0) == pdTRUE) { gQueued = gQueued - 1; dropped++; }
    xSemaphoreGive(hostMutex);
    Serial.printf("[job] PAUSE: bo %lu dong da xep, cho dong dang chay\n", (unsigned long)dropped);
  }
  float dummy = 1e9f;
  JobAct a;
  do { a = waitIdleOrAct(jobId, 0, &dummy); } while (a == ACT_PAUSE);   // PAUSE gửi trùng: bỏ qua
  if (a == ACT_CANCEL) { doCancel(); return; }
  if (a == ACT_LOCAL_STOP || a == ACT_FAULT) { doError(a == ACT_LOCAL_STOP ? "STOPPED_LOCALLY" : "QUEUE_TIMEOUT"); return; }
  resumePos   = gJobDonePos;            // byte sau dòng cuối cùng ĐÃ chạy
  pausedAngle = zTargetAngle;
  queueLine("PENUP", 0, SRC_WEB);
  waitMotionIdle();
  smLock(); smState = ST_PAUSED; smUnlock();
  emitNow(nullptr, nullptr, false);
  Serial.printf("[job] PAUSED tai byte %u, goc but %d\n", (unsigned)resumePos, pausedAngle);
}

/* Vẽ từ startPos (byte trong file gốc). restoreAngle: góc bút trước khi tạm dừng. */
static void runJob(size_t startPos, int restoreAngle) {
  const size_t total = gJobLen;
  const uint32_t jobId = smJobId;
  gStopFlag = false;
  if (startPos == 0) gJobDonePos = 0;
  float lastSent = -PROGRESS_STEP;
  smLock(); smState = ST_DRAWING; smProgress = total ? (float)gJobDonePos * 100.0f / total : 0.0f; smUnlock();
  emitNow(nullptr, nullptr, false);

  // Trạng thái chuẩn hóa tại startPos: chạy lại bộ chuẩn hóa trên các dòng đã chạy
  JobNormState st; jl_newJobState(&st);
  char line[JL_LINE_MAX], norm[JL_LINE_MAX];
  size_t pos = 0, endPos = 0;
  uint32_t replayed = 0;
  while (pos < startPos && jl_nextLine(gJobBuf, total, &pos, line, sizeof(line), &endPos)) {
    jl_normalize(line, norm, sizeof(norm), &st, &gJl, nullptr, nullptr);
    if (++replayed % JL_TICK_LINES == 0) jlTick();          // duyệt tới 4 MB: nhường CPU cho mqttTask
  }
  pos = startPos;

  JobAct a = ACT_NONE;
  // feedRate/rapidRate do bộ chuẩn hóa lo; absMode/mmMode của core 1 giữ qua các job → đặt lại.
  if (startPos == 0) a = feedLine("G21 G90", 0, jobId);
  if (!a && restoreAngle != Z_ANGLE_UP) {
    char pen[16];
    if (restoreAngle == Z_ANGLE_DOWN) strcpy(pen, "PENDOWN"); else snprintf(pen, sizeof(pen), "Z%d", restoreAngle);
    a = feedLine(pen, 0, jobId);
  }
  while (!a && jl_nextLine(gJobBuf, total, &pos, line, sizeof(line), &endPos)) {
    const char* q = jl_normalize(line, norm, sizeof(norm), &st, &gJl, normWarn, nullptr);
    a = feedLine(q, (uint32_t)endPos, jobId);
    if (!a) updateProgress(total, &lastSent);
  }
  if (!a) a = waitIdleOrAct(jobId, total, &lastSent);
  if (!a) a = feedLine("PENUP", 0, jobId);        // quyết định 8: luôn nâng bút ở cuối job, không G28
  if (!a) a = waitIdleOrAct(jobId, 0, &lastSent);

  switch (a) {
    case ACT_PAUSE:      doPause(jobId); return;
    case ACT_CANCEL:     doCancel(); return;
    case ACT_LOCAL_STOP: doError("STOPPED_LOCALLY"); return;
    case ACT_FAULT:      doError("QUEUE_TIMEOUT"); return;
    default: break;
  }
  smLock(); smProgress = 100.0f; smUnlock();
  emitNow("JOB_DONE", nullptr, false);            // §5: sự kiện kết thúc kèm mã phiên TRƯỚC bản tin IDLE
  Serial.printf("[job] %lu xong\n", (unsigned long)jobId);
  toIdle();
}

/* ================================================================
   SM TASK — ghim core 0
   ================================================================ */
static void startJob(const CtlMsg& m) {
  if (!m.hasJobId) { rejectCmd(m, "MISSING_JOB_ID"); return; }   // không gán được FILE_ERROR cho phiên nào
  smLock(); uint8_t s = smState; uint32_t cur = smJobId; smUnlock();
  if (cur == m.jobId && s != ST_IDLE) return;     // bản gửi lại của job đang nhận/vẽ
  if (s != ST_IDLE) {
    char err[32]; snprintf(err, sizeof(err), "BUSY (%s)", STATE_NAMES[s]);
    emitRaw(s, m.jobId, -1.0f, "FILE_ERROR", err, false, false);
    return;
  }
  const char* bad = nullptr;
  if (!m.startOk || m.size == 0 || m.chunks == 0 || m.chunks > m.size) bad = "BAD_START_JOB";
  else if (m.size > gJobCap) bad = "TOO_LARGE";
  if (bad) { emitRaw(ST_IDLE, m.jobId, -1.0f, "FILE_ERROR", bad, false, false); return; }
  if (!claimBusy()) { emitRaw(ST_IDLE, m.jobId, -1.0f, "FILE_ERROR", "BUSY (LOCAL)", false, false); return; }
  gJobLen = 0;
  smLock();
  rx.size = m.size; rx.chunks = m.chunks; rx.crc = m.crc;
  rx.nextSeq = 0; rx.len = 0; rx.crcAcc = 0; rx.startMs = millis();
  smState = ST_RECEIVING; smJobId = m.jobId; smProgress = 0.0f; smPauseReq = false;
  smUnlock();
  Serial.printf("[rx] job %lu: %lu byte, %lu goi\n", (unsigned long)m.jobId, (unsigned long)m.size, (unsigned long)m.chunks);
  emitNow(nullptr, nullptr, false);
}

/* Nhận đủ gói: kiểm cả file, quét, FILE_OK → READY/JOB_READY → DRAWING (hoặc PAUSED) */
static void rxDone(const CtlMsg& m) {
  smLock();
  bool ok = (smState == ST_RECEIVING && smJobId == m.jobId);
  uint32_t len = rx.len, size = rx.size, crc = rx.crcAcc, want = rx.crc;
  smUnlock();
  if (!ok) return;
  const char* err = nullptr;
  if (len != size) err = "SIZE_MISMATCH";
  else if (crc != want) err = "FILE_CRC_MISMATCH";
  if (!err) {
    uint32_t t0 = millis(), y0 = gTickYields, hb0 = hbCount;
    JlScanResult r = jl_scanJob(gJobBuf, len, posX, posY, &gJl);
    // Mục đo B: thời gian chạy khô, số lần nhường CPU, số nhịp tim đã gửi TRONG lúc quét
    Serial.printf("[rx] quet %lu byte trong %lu ms, nhuong CPU %lu lan, nhip tim trong luc quet %lu\n",
                  (unsigned long)len, (unsigned long)(millis() - t0), (unsigned long)(gTickYields - y0),
                  (unsigned long)(hbCount - hb0));
    if (r.err == JL_SCAN_G91) { err = "G91_NOT_ALLOWED"; Serial.printf("[rx] G91 o dong job %d\n", r.lineNo); }
    if (r.err == JL_SCAN_BAD_NUMBER) { err = "BAD_NUMBER"; Serial.printf("[rx] so khong hop le o dong job %d\n", r.lineNo); }
    if (r.err == JL_SCAN_OOB) {
      err = "OUT_OF_BOUNDS";
      Serial.printf("[rx] ngoai vung %dx%d mm o dong job %d: X%.3f Y%.3f\n",
                    (int)WORK_AREA_X_MM, (int)WORK_AREA_Y_MM, r.lineNo, (double)r.x, (double)r.y);
    }
  }
  smLock();
  if (smState != ST_RECEIVING || smJobId != m.jobId) { smUnlock(); return; }   // đã bị hủy trong lúc kiểm
  if (err) { failRxLocked(m.jobId, err); smUnlock(); return; }
  gJobLen = len;
  smUnlock();
  emitNow("FILE_OK", nullptr, false);
  setState(ST_READY, m.jobId, 0.0f);
  emitNow("JOB_READY", nullptr, false);
  smLock(); bool pauseReq = smPauseReq; smPauseReq = false; smUnlock();
  if (pauseReq) {
    // Quyết định C3: PAUSE tới lúc đang nhận → nhận hết, FILE_OK, rồi PAUSED thay vì DRAWING.
    // RESUME vẽ từ byte 0; chưa có dòng nào chạy nên bút đang nâng.
    resumePos = 0; pausedAngle = Z_ANGLE_UP;
    setState(ST_PAUSED, m.jobId, 0.0f);
    emitNow(nullptr, nullptr, false);
    return;
  }
  runJob(0, Z_ANGLE_UP);
}

static void doHome(const CtlMsg& m) {
  if (!claimBusy()) { rejectCmd(m, "BUSY (LOCAL)"); return; }
  gStopFlag = false;
  setState(ST_HOMING, 0, -1.0f);
  emitNow(nullptr, nullptr, false);
  // Soft-home (không có công tắc hành trình): G28 của khối chuyển động = nâng bút, về (0,0) logic.
  queueLine("G28", 0, SRC_WEB);
  waitMotionIdle();
  gStopFlag = false;
  setState(ST_IDLE, 0, -1.0f);
  gRunning = false;
  emitRaw(ST_IDLE, 0, -1.0f, "READY", nullptr, true, false);
}

static void handleCtl(const CtlMsg& m) {
  smLock(); uint8_t s = smState; uint32_t cur = smJobId; smUnlock();
  const char* why = jl_jobIdProblem(m.hasJobId, m.jobId, cur, true);   // dùng cho PAUSE/RESUME/CANCEL
  switch (m.type) {
    case CTL_START_JOB: startJob(m); break;
    case CTL_RX_DONE:   rxDone(m); break;
    case CTL_HOME:
      if (s == ST_IDLE || s == ST_ERROR) doHome(m);
      else rejectCmd(m, "NOT_IDLE");
      break;
    case CTL_PAUSE:
      if (why) rejectCmd(m, why);
      else if (s == ST_RECEIVING || s == ST_READY) { smLock(); smPauseReq = true; smUnlock(); Serial.println("[sm] PAUSE khi dang nhan: se dung o PAUSED"); }
      break;                                        // PAUSED rồi: bỏ qua
    case CTL_RESUME:
      if (why) rejectCmd(m, why);
      else if (s == ST_RECEIVING || s == ST_READY) { smLock(); smPauseReq = false; smUnlock(); }
      else if (s == ST_PAUSED) runJob(resumePos, pausedAngle);
      break;
    case CTL_CANCEL:
      if (why) rejectCmd(m, why);
      else if (s == ST_RECEIVING || s == ST_READY) { emitNow("CANCELLED", nullptr, false); toIdle(); }
      else if (s == ST_PAUSED) doCancel();
      break;
    default: rejectCmd(m, "UNKNOWN_CMD"); break;
  }
}

#ifdef SELFTEST_SCAN_BYTES
/* Bài tự kiểm (mục đo B), chỉ bật khi thêm "#define SELFTEST_SCAN_BYTES 4190000" vào secrets.h:
   chờ kết nối MQTT, dựng job giả hợp lệ cỡ đó trong PSRAM (cùng dạng file của server), chạy khô
   như trước FILE_OK, in thời gian + số lần nhường CPU + số nhịp tim gửi được TRONG lúc quét.
   Máy giữ BUSY trong lúc tự kiểm; xong thì xóa bộ đệm. KHÔNG để cờ này khi chạy thật. */
static void selftestScan() {
  while (!gMqttUp) vTaskDelay(pdMS_TO_TICKS(200));
  vTaskDelay(pdMS_TO_TICKS(6000));            // để có vài nhịp tim trước khi đo
  if (!claimBusy()) { Serial.println("[selftest] may ban, bo qua"); return; }
  size_t cap = (size_t)SELFTEST_SCAN_BYTES < gJobCap ? (size_t)SELFTEST_SCAN_BYTES : gJobCap;
  size_t len = 0; uint32_t n = 0;
  len += snprintf(gJobBuf + len, cap - len, "G21\nG90\nG0 Z5\n");
  for (;;) {
    char blk[1024]; size_t b = 0;
    float x0 = (float)((n * 37) % 330 + 5), y0 = (float)((n * 53) % 330 + 5);
    b += snprintf(blk + b, sizeof(blk) - b, "G0 X%.3f Y%.3f\nG1 Z0 F300\n", (double)x0, (double)y0);
    for (int k = 1; k <= 20; k++)
      b += snprintf(blk + b, sizeof(blk) - b, "G1 X%.3f Y%.3f F1800\n", (double)(x0 + k * 0.5f), (double)(y0 + (k % 7) * 0.7f));
    b += snprintf(blk + b, sizeof(blk) - b, "G0 Z5\n");
    if (len + b + 32 > cap) break;
    memcpy(gJobBuf + len, blk, b); len += b; n++;
    if ((n & 255) == 0) vTaskDelay(1);
  }
  len += snprintf(gJobBuf + len, cap - len, "G0 X0 Y0\nM2\n");
  Serial.printf("[selftest] job gia %u byte, quet...\n", (unsigned)len);
  uint32_t t0 = millis(), y0 = gTickYields, hb0 = hbCount, gap0 = hbMaxGap;
  JlScanResult r = jl_scanJob(gJobBuf, len, posX, posY, &gJl);
  uint32_t ms = millis() - t0;
  vTaskDelay(pdMS_TO_TICKS(HEARTBEAT_MS + 500));   // để nhịp tim kế tiếp ghi khoảng hở
  Serial.printf("[selftest] QUET %u byte: ket qua %d dong %d, %lu ms, nhuong CPU %lu lan, nhip tim trong luc quet %lu, hb_max %lu -> %lu ms\n",
                (unsigned)len, r.err, r.lineNo, (unsigned long)ms, (unsigned long)(gTickYields - y0),
                (unsigned long)(hbCount - hb0), (unsigned long)gap0, (unsigned long)hbMaxGap);
  gJobLen = 0;
  gRunning = false;
}
#endif

void smTask(void*) {
  CtlMsg m;
#ifdef SELFTEST_SCAN_BYTES
  selftestScan();
#endif
  for (;;) {
    if (xQueueReceive(ctlQueue, &m, pdMS_TO_TICKS(200)) == pdTRUE) handleCtl(m);
    smLock();
    if (smState == ST_RECEIVING && millis() - rx.startMs > RX_TIMEOUT_MS) {
      Serial.printf("[rx] het %d s, moi nhan %lu/%lu goi\n", RX_TIMEOUT_MS / 1000, (unsigned long)rx.nextSeq, (unsigned long)rx.chunks);
      failRxLocked(smJobId, "TIMEOUT");
    }
    smUnlock();
  }
}

/* ================================================================
   KẾT NỐI MQTT
   ================================================================ */
static bool publishStatus(const char* json) {
  return mqtt.publish(tStatus, json, (int)strlen(json), false, 1);
}

static bool mqttConnect() {
  Serial.printf("[mqtt] ket noi %s:%d id=%s ...\n", MQTT_BROKER, MQTT_PORT, MACHINE_ID);
  if (!mqtt.connect(MACHINE_ID, MACHINE_ID, MACHINE_TOKEN)) {
    Serial.printf("[mqtt] that bai: lastError=%d returnCode=%d\n", (int)mqtt.lastError(), (int)mqtt.returnCode());
    return false;
  }
  if (!mqtt.subscribe(tCmd, 1) || !mqtt.subscribe(tFile, 1)) {
    Serial.printf("[mqtt] subscribe that bai: lastError=%d\n", (int)mqtt.lastError());
    mqtt.disconnect();
    return false;
  }
  // cleanSession = true: broker xóa subscription mỗi lần máy rớt, nên subscribe nằm ở đây và
  // chạy lại sau MỖI lần kết nối. subscribe() chỉ trả true khi SUBACK chấp nhận (không phải 0x80).
  mqttConnects++;
  Serial.printf("[mqtt] da ket noi + subscribe %s, %s OK (lan %lu)\n", tCmd, tFile, (unsigned long)mqttConnects);
  return true;
}

/* Gửi bù bản tin đang chờ, theo thứ tự. Peek → publish → chỉ xóa khi thành công. */
static void drainEvents() {
  EvtMsg m;
  while (mqtt.connected() && xQueuePeek(evtQueue, &m, 0) == pdTRUE) {
    if (!publishStatus(m.json)) {
      Serial.printf("[mqtt] gui ban tin that bai (lastError=%d), giu lai\n", (int)mqtt.lastError());
      return;
    }
    xQueueReceive(evtQueue, &m, 0);
  }
}

static void sendHeartbeat(uint32_t now) {
  char buf[EVT_JSON_MAX];
  smLock(); uint8_t s = smState; uint32_t j = smJobId; float p = smProgress; smUnlock();
  buildStatus(buf, sizeof(buf), s, j, p, "HEARTBEAT", nullptr, false);
  if (!publishStatus(buf)) {
    Serial.printf("[mqtt] heartbeat that bai (lastError=%d)\n", (int)mqtt.lastError());
    return;
  }
  if (hbLastOk) {
    uint32_t gap = now - hbLastOk;
    if (gap > hbMaxGap) {
      hbMaxGap = gap;
      Serial.printf("[mqtt] khoang ho nhip tim lon nhat: %lu ms\n", (unsigned long)gap);
    }
    if (gRunning && gap > hbMaxGapRunning) {
      hbMaxGapRunning = gap;
      Serial.printf("[mqtt] khoang ho nhip tim lon nhat KHI MAY CHAY: %lu ms\n", (unsigned long)gap);
    }
    if (gap > HB_GAP_WARN_MS)
      Serial.printf("[mqtt] LOI: khoang ho nhip tim %lu ms > %d ms (server se coi la OFFLINE)\n",
                    (unsigned long)gap, HB_GAP_WARN_MS);
  }
  hbLastOk = now;
  hbCount = hbCount + 1;
}

/* ================================================================
   MQTT TASK — ghim core 0. Wi-Fi STA + giữ kết nối broker + nhịp tim.
   ================================================================ */
void mqttTask(void*) {
  snprintf(tStatus, sizeof(tStatus), "cnc/%s/status", MACHINE_ID);
  snprintf(tCmd,    sizeof(tCmd),    "cnc/%s/cmd",    MACHINE_ID);
  snprintf(tFile,   sizeof(tFile),   "cnc/%s/file",   MACHINE_ID);

  WiFi.persistent(false);          // không ghi NVS (flash) lúc chạy
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);            // modem sleep làm trễ gói, rớt nhịp tim
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  netClient.setConnectionTimeout(MQTT_TCP_TIMEOUT_MS);
  mqtt.begin(MQTT_BROKER, MQTT_PORT, netClient);
  mqtt.setKeepAlive(MQTT_KEEPALIVE_S);
  mqtt.setCleanSession(true);      // quyết định C2: không để broker giao lại lệnh cũ
  mqtt.setTimeout(MQTT_CMD_TIMEOUT_MS);
  mqtt.setWill(tStatus, LWT_PAYLOAD, false, 1);
  mqtt.dropOverflow(true);         // gói quá bộ đệm → bỏ gói, không ngắt kết nối
  mqtt.onMessageAdvanced(onMqttMessage);

  bool wifiUp = false, wasConnected = false;
  uint32_t lastTry = 0, backoff = RECONNECT_MIN_MS, lastHb = 0, lastStats = 0;

  for (;;) {
    uint32_t now = millis();
    bool w = (WiFi.status() == WL_CONNECTED);
    if (w != wifiUp) {
      wifiUp = w;
      if (w) Serial.println("[wifi] da ket noi, IP " + WiFi.localIP().toString() + " RSSI " + String(WiFi.RSSI()));
      else   Serial.println("[wifi] mat ket noi");
    }

    if (wasConnected && !mqtt.connected()) {
      wasConnected = false;
      gMqttUp = false;
      hbLastOk = 0;                // khoảng hở qua lúc mất mạng không tính
      Serial.printf("[mqtt] mat ket noi broker (lastError=%d)\n", (int)mqtt.lastError());
    }

    if (wifiUp && !mqtt.connected() && now - lastTry >= backoff) {
      lastTry = now;
      if (mqttConnect()) {
        backoff = RECONNECT_MIN_MS;
        wasConnected = true;
        gMqttUp = true;
        // §5: gửi bù sự kiện tồn đọng TRƯỚC bản tin trạng thái đồng bộ.
        // Bản tin đồng bộ: lần đầu không kèm event, các lần sau kèm RECONNECTED.
        drainEvents();
        char buf[EVT_JSON_MAX];
        smLock(); uint8_t s = smState; uint32_t j = smJobId; float p = smProgress; smUnlock();
        buildStatus(buf, sizeof(buf), s, j, p, mqttConnects > 1 ? "RECONNECTED" : nullptr, nullptr, false);
        publishStatus(buf);
        lastHb = now; hbLastOk = now;
      } else {
        backoff = min((uint32_t)(backoff * 2), (uint32_t)RECONNECT_MAX_MS);
      }
    }

    if (mqtt.connected()) {
      mqtt.loop();
      drainEvents();
      now = millis();
      if (now - lastHb >= HEARTBEAT_MS) { lastHb = now; sendHeartbeat(now); }
    }

    if (now - lastStats >= MQTT_STATS_MS) {
      lastStats = now;
      Serial.printf("[mqtt] thong ke: ket_noi=%lu hb_max=%lu ms hb_max_khi_chay=%lu ms ban_tin_cho=%u bo=%lu goi_qua_lon=%lu heap=%u\n",
                    (unsigned long)mqttConnects, (unsigned long)hbMaxGap, (unsigned long)hbMaxGapRunning,
                    (unsigned)uxQueueMessagesWaiting(evtQueue), (unsigned long)evtDropped,
                    (unsigned long)mqtt.droppedMessages(), (unsigned)ESP.getFreeHeap());
    }
    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

/* ================================================================
   CMD TASK (core 0) — lệnh /cmd hoặc USB: tách theo '\n', chạy, chờ xong
   ================================================================ */
void cmdTask(void*) {
  CmdJob job;
  for (;;) {
    if (xQueueReceive(cmdQueue, &job, portMAX_DELAY) != pdTRUE) continue;
    if (!claimBusy()) {
      if (job.src == SRC_USB) Serial.println("error: busy");
      continue;
    }
    gStopFlag = false;   // lệnh mới sau STOP (Home, Jog...) phải chạy được
    String block = String(job.line);
    int start = 0;
    while (start < (int)block.length()) {
      int nl = block.indexOf('\n', start);
      String ln = (nl < 0) ? block.substring(start) : block.substring(start, nl);
      ln.trim();
      if (ln.length() > 0) queueLine(ln, 0, job.src);
      start = (nl < 0) ? block.length() : nl + 1;
    }
    waitMotionIdle();
    gRunning = false;
    setStatus("Idle");
  }
}

/* ================================================================
   USB SERIAL (core 0) — gửi G-code tay qua Serial Monitor để debug.
   "STOP" chạy ngay; dòng khác xếp vào cmdQueue (in "ok X:.. Y:.. Z:..").
   ================================================================ */
void usbTask(void*) {
  String line;
  for (;;) {
    while (Serial.available()) {
      char c = Serial.read();
      if (c == '\n' || c == '\r') {
        line.trim();
        if (line.length()) {
          if (line.equalsIgnoreCase("STOP")) { doStop(); Serial.println("ok STOPPED"); }
          else {
            CmdJob j; j.src = SRC_USB;
            size_t n = min((size_t)line.length(), (size_t)CMD_MAX_BYTES);
            memcpy(j.line, line.c_str(), n); j.line[n] = '\0';
            if (xQueueSend(cmdQueue, &j, 0) != pdTRUE) Serial.println("error: buffer full");
          }
        }
        line = "";
      } else if (line.length() < MAX_LINE_LEN) line += c;
    }
    vTaskDelay(pdMS_TO_TICKS(5));
  }
}

static void halt(const char* msg) {
  Serial.println(msg);
  for (;;) vTaskDelay(pdMS_TO_TICKS(1000));
}

/* ================================================================
   SETUP — giống bản HTTP, bỏ phần web, thêm hàng sự kiện + mqttTask.
   ================================================================ */
void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("\nESP32-S3 Pen Plotter " + String(FW_VERSION) + " booting...");

  /* --- Chân driver: OUTPUT, dòng ra mạnh nhất (~40 mA) vì mỗi chân kéo trực tiếp
         LED opto của driver (X_STEP/X_DIR kéo 2 driver, EN kéo 3) --- */
  const uint8_t drvPins[] = { X_STEP_PIN, X_DIR_PIN, Y_STEP_PIN, Y_DIR_PIN, EN_PIN, SPINDLE_PIN };
  for (uint8_t p : drvPins) { pinMode(p, OUTPUT); digitalWrite(p, LOW); }
  const uint8_t strongPins[] = { X_STEP_PIN, X_DIR_PIN, Y_STEP_PIN, Y_DIR_PIN, EN_PIN };
  for (uint8_t p : strongPins) gpio_set_drive_capability((gpio_num_t)p, GPIO_DRIVE_CAP_3);

  /* --- Bộ nhớ job (PSRAM, không dùng flash/SD lúc vẽ) --- */
  if (psramFound()) {
    gJobCap = JOB_MAX_PSRAM;
    gJobBuf = (char*)heap_caps_malloc(gJobCap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  }
  if (!gJobBuf) {
    Serial.println("[S3] CANH BAO: khong co PSRAM (chon PSRAM = OPI PSRAM) — job toi da 64 KB");
    gJobCap = JOB_MAX_NOPSRAM;
    gJobBuf = (char*)malloc(gJobCap);
  }
  if (!gJobBuf) halt("[S3] Khong cap phat duoc bo nho job");
  Serial.printf("[S3] Job buffer: %u KB (%s)\n", (unsigned)(gJobCap / 1024), psramFound() ? "PSRAM" : "RAM");

  /* --- RTOS --- */
  hostMutex   = xSemaphoreCreateMutex();
  statusMutex = xSemaphoreCreateMutex();
  motionQueue = xQueueCreate(MOTION_QUEUE_LEN, sizeof(MotionCmd));
  jobQueue    = xQueueCreate(1, sizeof(int));
  cmdQueue    = xQueueCreate(4, sizeof(CmdJob));
  evtQueue    = xQueueCreate(EVT_QUEUE_LEN, sizeof(EvtMsg));
  ctlQueue    = xQueueCreate(CTL_QUEUE_LEN, sizeof(CtlMsg));
  smMutex     = xSemaphoreCreateMutex();
  if (!hostMutex || !statusMutex || !motionQueue || !jobQueue || !cmdQueue || !evtQueue || !ctlQueue || !smMutex)
    halt("[S3] RTOS resource failed");

  /* --- Servo (core 0) --- */
  zCurrentAngle = Z_ANGLE_UP; zTargetAngle = Z_ANGLE_UP;
  servoHWInit();
  xTaskCreatePinnedToCore(servoTask, "servo", 3072, NULL, 4, &servoTaskH, 0);
  delay(350);                 // cho servo về vị trí UP ổn định

  enableMotors(); delay(100); // như Pico: khởi động là bật motor, coi vị trí hiện tại là (0,0)

  /* --- Logic core 0: hằng số và zValueToAngle() của khối chuyển động --- */
  gJl.stepsPerMmX = STEPS_PER_MM_X;      gJl.stepsPerMmY = STEPS_PER_MM_Y;
  gJl.defaultFeedMmS = DEFAULT_FEED_MM_S; gJl.defaultRapidMmS = DEFAULT_RAPID_MM_S;
  gJl.zAngleUp = Z_ANGLE_UP;             gJl.zAngleDown = Z_ANGLE_DOWN;
  gJl.maxLineLen = MAX_LINE_LEN;
  gJl.areaXmm = WORK_AREA_X_MM;          gJl.areaYmm = WORK_AREA_Y_MM;
  gJl.arcTolerance = ARC_TOLERANCE;
  gJl.zToAngle = zValueToAngle;
  gJl.tick = jlTick;

  /* --- Soft-home lúc khởi động (không có công tắc hành trình): vị trí bật nguồn là (0,0),
         bút đã nâng → IDLE + READY kèm caps. Bản tin nằm trong hàng, gửi khi có kết nối. --- */
  setState(ST_IDLE, 0, -1.0f);
  emitRaw(ST_IDLE, 0, -1.0f, "READY", nullptr, true, false);

  /* --- Wi-Fi + MQTT + state machine (core 0). Không chờ kết nối: máy vẫn nhận lệnh USB khi chưa có mạng. --- */
  xTaskCreatePinnedToCore(mqttTask, "mqtt", 8192, NULL, 1, NULL, 0);
  xTaskCreatePinnedToCore(smTask,   "sm",   8192, NULL, 2, &smTaskH, 0);

  xTaskCreatePinnedToCore(cmdTask,   "cmd",   4096, NULL, 2, NULL, 0);
  xTaskCreatePinnedToCore(usbTask,   "usb",   4096, NULL, 1, NULL, 0);

  /* --- Chuyển động (core 1, một mình) --- */
#if CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU1
  disableCore1WDT();          // motionTask có thể chiếm core 1 liên tục cả phút
#endif
  xTaskCreatePinnedToCore(motionTask, "motion", 6144, NULL, configMAX_PRIORITIES - 2, NULL, 1);

  Serial.println("Z servo: GPIO" + String(Z_SERVO_PIN) +
                 " UP=" + String(Z_ANGLE_UP) + "deg" +
                 " DOWN=" + String(Z_ANGLE_DOWN) + "deg" +
                 " slew=" + String(Z_SLEW_DELAY_MS) + "ms/deg [LEDC]");
  Serial.println("[S3] Boot complete — " + String(FW_VERSION) + " may " + String(MACHINE_ID));
  Serial.println(posReply());
}

/* loop() của Arduino chạy ở core 1 — không dùng, xóa task để core 1 chỉ còn motionTask */
void loop() {
  vTaskDelete(NULL);
}
