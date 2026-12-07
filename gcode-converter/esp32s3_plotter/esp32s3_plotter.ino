/* ================================================================
   ESP32-S3 Pen Plotter v3.0 — MỘT vi điều khiển (ESP32-S3-N16R8)
   Thay cho cặp ESP32 (Wi-Fi/web) + Pico (G-code/stepper/servo) cũ.
   ----------------------------------------------------------------
   Phân công 2 core:
     core 0 : Wi-Fi SoftAP, web server, WebSocket, đọc job, servo, USB serial
     core 1 : CHỈ motionTask — parser G-code + phát xung bước (busy-wait).
              Wi-Fi không chạy ở core này nên xung bước không bị chen ngang.
   Parser G-code, Bresenham, ramp hình thang, servo slew: giữ NGUYÊN thuật toán
   của pico_cnc.ino → mô hình thời gian và bộ kiểm tra trong js/core.js vẫn đúng.

   Job G-code nằm trong PSRAM (không dùng SPIFFS): đọc/ghi flash làm tạm dừng
   cache của CẢ HAI core → nếu đọc file từ flash trong lúc vẽ, xung bước bị khựng.

   Arduino IDE (arduino-esp32 2.x hoặc 3.x):
     Board            : ESP32S3 Dev Module
     Flash Size       : 16MB (128Mb)
     PSRAM            : OPI PSRAM          ← N16R8 = PSRAM 8 MB octal
     USB CDC On Boot  : Enabled            ← nếu cắm cổng "USB" (native) để xem log
   Thư viện: ESPAsyncWebServer + AsyncTCP (bản ESP32Async hoặc me-no-dev).
   ================================================================ */

#include <Arduino.h>
#include <esp_arduino_version.h>
#include <WiFi.h>
#include <AsyncTCP.h>
#include <ESPAsyncWebServer.h>
#include <math.h>
#include "driver/gpio.h"
#include "soc/gpio_reg.h"
#include "esp_heap_caps.h"
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>

/* ================================================================
   CẤU HÌNH WI-FI
   Mật khẩu SoftAP nằm trong secrets.h (không commit, xem secrets.example.h).
   ================================================================ */
#if __has_include("secrets.h")
#include "secrets.h"
#endif
#ifndef SOFTAP_PASSWORD
#error "Thiếu secrets.h: chép secrets.example.h thành secrets.h rồi đặt SOFTAP_PASSWORD (8-63 ký tự)."
#endif
const char* WIFI_SSID     = "MayVe_ESP32";
const char* WIFI_PASSWORD = SOFTAP_PASSWORD;
const int   WIFI_CHANNEL  = 6;            // 1, 6, hoặc 11 ít nhiễu nhất
const int   WIFI_MAX_CONN = 2;            // tối đa số client

#define FW_VERSION  "v3.0-S3"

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
   WEB UI (nhúng)
   ================================================================ */
const char UI[] PROGMEM = R"HTML(<!DOCTYPE html>
<html lang="vi"><head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Máy Vẽ</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:monospace;background:#0f0f0f;color:#ccc;padding:12px;max-width:480px;margin:auto}
h1{color:#00e676;font-size:15px;letter-spacing:3px;margin-bottom:12px;text-align:center}
.card{background:#181818;border:1px solid #252525;border-radius:10px;padding:12px;margin-bottom:10px}
.card h2{font-size:10px;color:#555;text-transform:uppercase;letter-spacing:2px;margin-bottom:10px}
.coords{display:flex;gap:8px}
.coord{flex:1;background:#0f0f0f;border:1px solid #252525;border-radius:6px;padding:8px;text-align:center}
.coord .v{font-size:22px;color:#00e676;font-weight:bold}
.coord .l{font-size:10px;color:#444;margin-top:2px}
#stbadge{display:inline-block;padding:3px 14px;border-radius:20px;font-size:11px;font-weight:bold;margin-top:8px}
.idle{background:#0d2e1a;color:#00e676}.run{background:#2e1f00;color:#ffb300}.err{background:#2e0d0d;color:#ff5252}
select{background:#0f0f0f;border:1px solid #2a2a2a;border-radius:6px;color:#ccc;padding:5px 8px;font-family:monospace;font-size:12px}
.jog-wrap{display:flex;flex-direction:column;align-items:center;gap:5px}
.jog-row{display:flex;gap:5px}
.jb{width:54px;height:54px;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:8px;color:#ccc;font-size:22px;cursor:pointer;touch-action:manipulation;user-select:none;-webkit-user-select:none}
.jb:active{background:#003320;border-color:#00e676}
.opts{display:flex;gap:8px;margin-bottom:10px;align-items:center;flex-wrap:wrap}
.opts label{font-size:11px;color:#555}
.br{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.btn{padding:7px 14px;border:none;border-radius:6px;font-family:monospace;font-size:12px;font-weight:bold;cursor:pointer}
.btn:active{opacity:.7}
.g{background:#00e676;color:#000}.r{background:#ff1744;color:#fff}.b{background:#2979ff;color:#fff}.gr{background:#222;color:#888;border:1px solid #333}
textarea{width:100%;height:90px;background:#0f0f0f;border:1px solid #252525;border-radius:6px;color:#00e676;font-family:monospace;font-size:12px;padding:7px;resize:vertical}
input[type=file]{font-size:11px;color:#555;width:100%;margin-bottom:6px}
.pb-wrap{height:4px;background:#1a1a1a;border-radius:2px;margin-bottom:8px;overflow:hidden}
.pb{height:100%;width:0;background:#00e676;border-radius:2px;transition:width .4s}
#log{height:100px;overflow-y:auto;font-size:11px;background:#0a0a0a;border:1px solid #1a1a1a;border-radius:6px;padding:6px;line-height:1.6}
#log p{margin:0;color:#444}
#log .ok{color:#00e676}#log .er{color:#ff5252}#log .in{color:#ffb300}#log .db{color:#555}
.chip{font-size:10px;padding:2px 8px;border-radius:10px;margin-left:6px}
.esp{background:#1a2a3a;color:#448aff}
.ver{font-size:10px;color:#333;text-align:center;margin-top:4px}
</style></head><body>
<h1>&#9998; MÁY VẼ <span class="chip esp">ESP32-S3</span></h1>
<div id="stw" style="display:none;background:#b00020;color:#fff;font-weight:bold;text-align:center;padding:10px;border-radius:8px;margin-bottom:10px;font-size:14px"></div>
<div class="ver" id="ver">--</div>
<div class="card"><h2>Vị trí thực (bộ đếm bước)</h2><div class="coords">
<div class="coord"><div class="v" id="vx">0.00</div><div class="l">X mm</div></div>
<div class="coord"><div class="v" id="vy">0.00</div><div class="l">Y mm</div></div></div>
<div style="text-align:center"><span id="stbadge" class="idle">Idle</span></div></div>
<div class="card"><h2>Jog thủ công</h2><div class="opts">
<label>Bước</label><select id="step"><option value="0.1">0.1 mm</option><option value="1" selected>1 mm</option><option value="10">10 mm</option><option value="50">50 mm</option></select>
<label>Tốc độ</label><select id="spd"><option value="1000">1000/min</option><option value="3000" selected>3000/min</option></select></div>
<div class="jog-wrap">
<div class="jog-row"><div style="width:54px"></div><button class="jb" onmousedown="jS(0,1)" onmouseup="jE()" onmouseleave="jE()" ontouchstart="jS(0,1)" ontouchend="jE()">&uarr;</button></div>
<div class="jog-row"><button class="jb" onmousedown="jS(-1,0)" onmouseup="jE()" onmouseleave="jE()" ontouchstart="jS(-1,0)" ontouchend="jE()">&larr;</button><button class="jb" style="font-size:12px;color:#2a2a2a;cursor:default">&bull;</button><button class="jb" onmousedown="jS(1,0)" onmouseup="jE()" onmouseleave="jE()" ontouchstart="jS(1,0)" ontouchend="jE()">&rarr;</button></div>
<div class="jog-row"><div style="width:54px"></div><button class="jb" onmousedown="jS(0,-1)" onmouseup="jE()" onmouseleave="jE()" ontouchstart="jS(0,-1)" ontouchend="jE()">&darr;</button></div></div>
<div class="br"><button class="btn b" onclick="cmd('G28')">&#8962; Home</button><button class="btn gr" onclick="cmd('G92 X0 Y0')">Set Zero</button><button class="btn gr" onclick="cmd('M18')">Tắt motor</button><button class="btn r" onclick="doStop()">&#9632; STOP</button></div></div>
<div class="card"><h2>Upload file G-code</h2><input type="file" id="gf" accept=".gcode,.nc,.txt"><div class="pb-wrap"><div class="pb" id="pb"></div></div>
<div class="br"><button class="btn g" onclick="uploadFile()">&#9654; Upload &amp; Chạy</button><button class="btn gr" onclick="clearFile()">&#128465; Xóa</button><button class="btn r" onclick="doStop()">&#9632; STOP</button></div></div>
<div class="card"><h2>G-code trực tiếp</h2><textarea id="gc" placeholder="G1 X100 Y100 F3000&#10;G28"></textarea><div class="br"><button class="btn g" onclick="runGcode()">&#9654; Chạy</button><button class="btn gr" onclick="document.getElementById('gc').value=''">Xóa</button></div></div>
<div class="card"><h2>Log</h2><div id="log"></div></div>
<script>
let ws,jt=null;
function initWS(){ws=new WebSocket('ws://'+location.hostname+'/ws');ws.onopen=()=>lg('WS kết nối','ok');ws.onclose=()=>{lg('Mất kết nối...','er');setTimeout(initWS,2500)};ws.onmessage=e=>{try{const d=JSON.parse(e.data);if(d.x!==undefined)document.getElementById('vx').textContent=parseFloat(d.x).toFixed(2);if(d.y!==undefined)document.getElementById('vy').textContent=parseFloat(d.y).toFixed(2);if(d.ver)document.getElementById('ver').textContent='Firmware '+d.ver;if(d.status){const b=document.getElementById('stbadge');b.textContent=d.status;b.className=d.ready?'idle':(d.status.includes('Error')||d.status.includes('Timeout')||d.status.includes('Stop')?'err':'run');}}catch(ex){}};}initWS();
function lg(m,c=''){const el=document.getElementById('log');const p=document.createElement('p');if(c)p.className=c;p.textContent=new Date().toLocaleTimeString('vi')+' '+m;el.appendChild(p);el.scrollTop=el.scrollHeight;while(el.children.length>120)el.removeChild(el.firstChild);}
function post(url,body,cb,q409){fetch(url,{method:'POST',body}).then(r=>r.text().then(t=>{if(r.status==409){document.getElementById('pb').style.width='0%';if(!q409)lg('Máy đang bận (409): lệnh bị bỏ','er');return;}if(!r.ok){lg('Lỗi '+r.status+': '+t,'er');document.getElementById('pb').style.width='0%';return;}if(cb)cb(t);})).catch(e=>lg('POST '+url+' lỗi','er'));}
function cmd(g,q){if(!g.trim())return;lg('> '+g,'in');post('/cmd',g,null,q);}
let stT=null;function doStop(n){n=n||0;if(!n)lg('STOP','er');const c=new AbortController(),t=setTimeout(()=>c.abort(),2000);fetch('/stop',{method:'POST',signal:c.signal}).then(r=>{clearTimeout(t);if(!r.ok)throw 0;clearTimeout(stT);stT=null;document.getElementById('stw').style.display='none';lg(n?'Đã dừng (sau '+n+' lần gửi lại)':'Đã dừng','ok');}).catch(()=>{clearTimeout(t);const w=document.getElementById('stw');w.style.display='block';w.textContent='⚠ CHƯA DỪNG ĐƯỢC — đang tự gửi lại STOP (lần '+(n+1)+')';lg('STOP thất bại — gửi lại sau 1 s','er');clearTimeout(stT);stT=setTimeout(()=>doStop(n+1),1000);});}
function clearFile(){post('/clear','',t=>lg(t,'ok'));}
function runGcode(){const g=document.getElementById('gc').value.trim();if(!g)return;const n=new TextEncoder().encode(g).length;if(n>191){lg('Quá dài ('+n+' byte, tối đa 191) — chương trình dài hãy dùng Upload file','er');return;}lg('> '+g.split('\n').length+' dòng qua /cmd','in');post('/cmd',g,()=>lg('Đã gửi','ok'));}
function uploadFile(){const f=document.getElementById('gf').files[0];if(!f){alert('Chọn file!');return;}const pb=document.getElementById('pb');pb.style.width='10%';lg('Upload: '+f.name+' ('+(f.size/1024).toFixed(1)+' KB)','in');const r=new FileReader();r.onload=e=>{pb.style.width='50%';post('/gcode',e.target.result,()=>{pb.style.width='100%';lg('Đang chạy: '+f.name,'ok');setTimeout(()=>pb.style.width='0%',2000);});};r.readAsText(f);}
let jogInterval=null;function jS(dx,dy){if(jogInterval)return;doJ(dx,dy);jogInterval=setInterval(()=>doJ(dx,dy),350);}function jE(){clearInterval(jogInterval);jogInterval=null;}
function doJ(dx,dy){const s=parseFloat(document.getElementById('step').value);const f=document.getElementById('spd').value;cmd('G91 G1 X'+(dx*s).toFixed(3)+' Y'+(dy*s).toFixed(3)+' F'+f+'\nG90',true);}
</script></body></html>)HTML";

/* ================================================================
   WEBSOCKET / TRẠNG THÁI
   JSON: {"status":"Idle|Running 45%|Stopped|Error..","x":..,"y":..,"ready":bool,"ver":".."}
   x/y đọc thẳng bộ đếm bước của core 1 → vị trí bút cập nhật cả GIỮA một dòng.
   ================================================================ */
AsyncWebServer server(80);
AsyncWebSocket ws("/ws");

void setStatus(const String& s) {
  if (xSemaphoreTake(statusMutex, pdMS_TO_TICKS(200)) != pdTRUE) return;
  gStatus = s; gStatusDirty = true;
  xSemaphoreGive(statusMutex);
}

String statusJson() {   // gọi khi đang giữ statusMutex
  return "{\"status\":\"" + gStatus +
         "\",\"x\":"      + String((float)posX / STEPS_PER_MM_X, 2) +
         ",\"y\":"        + String((float)posY / STEPS_PER_MM_Y, 2) +
         ",\"ready\":"    + (gRunning ? "false" : "true") +
         ",\"ver\":\""    + FW_VERSION + "\"}";
}

void sendStatusTo(AsyncWebSocketClient* client) {
  if (xSemaphoreTake(statusMutex, pdMS_TO_TICKS(50)) != pdTRUE) return;
  String j = statusJson();
  xSemaphoreGive(statusMutex);
  client->text(j);
}

/* statusTask (core 0): phát trạng thái khi đổi, và 4 lần/giây khi máy chạy */
void statusTask(void*) {
  uint32_t lastPeriodic = 0, lastCleanup = 0;
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(50));
    uint32_t now = millis();
    String j;
    if (xSemaphoreTake(statusMutex, pdMS_TO_TICKS(50)) == pdTRUE) {
      bool periodic = gRunning && (now - lastPeriodic >= 250);
      if (periodic && gJobActive && !gStopFlag && gJobTotal) {
        String s = "Running " + String((int)((float)gJobDonePos / gJobTotal * 100)) + "%";
        if (s != gStatus) { gStatus = s; gStatusDirty = true; }
      }
      if (gStatusDirty || periodic) {
        j = statusJson();
        gStatusDirty = false;
        lastPeriodic = now;
      }
      xSemaphoreGive(statusMutex);
    }
    if (j.length()) ws.textAll(j);
    if (now - lastCleanup >= 1000) { lastCleanup = now; ws.cleanupClients(); }
  }
}

/* ================================================================
   GCODE TASK (core 0)
   Đọc job trong PSRAM, xếp từng dòng sang core 1.
   - Bỏ dòng trống và dòng bắt đầu bằng ';' hoặc '('
   - Xong (không STOP): tự gửi G28 → nhấc bút, về (0,0); status Idle
   - Bị STOP: status Stopped, không về gốc
   ================================================================ */
void gcodeTask(void*) {
  int sig;
  static char tmp[256];
  for (;;) {
    xQueueReceive(jobQueue, &sig, portMAX_DELAY);   // gRunning đã = true từ lúc nhận file

    size_t total = gJobLen;
    if (total == 0) { setStatus("Error: empty file"); gRunning = false; continue; }

    Serial.printf("[gcode] Job started, size=%u bytes\n", (unsigned)total);
    gStopFlag   = false;
    gJobDonePos = 0;
    gJobTotal   = total;
    gJobActive  = true;
    setStatus("Running 0%");

    size_t pos = 0;
    int lineNum = 0, sentNum = 0;
    while (pos < total && !gStopFlag) {
      size_t s = pos;
      while (pos < total && gJobBuf[pos] != '\n') pos++;
      size_t n = min(pos - s, sizeof(tmp) - 1);
      memcpy(tmp, gJobBuf + s, n); tmp[n] = '\0';
      if (pos < total) pos++;                       // bỏ '\n'
      lineNum++;

      String line(tmp);
      line.trim();
      if (line.length() == 0) continue;
      char first = line.charAt(0);
      if (first == ';' || first == '(') continue;

      if (!queueLine(line, (uint32_t)pos, SRC_WEB)) {
        Serial.printf("[gcode] Abort at line %d\n", lineNum);
        break;
      }
      sentNum++;
    }

    waitMotionIdle();
    bool stopped = gStopFlag;
    if (!stopped) {
      queueLine("G28", 0, SRC_WEB);
      waitMotionIdle();
      stopped = gStopFlag;
    }
    gJobActive = false;
    gRunning   = false;
    if (!stopped) {
      setStatus("Idle");
      Serial.printf("[gcode] Done. %d/%d lines sent\n", sentNum, lineNum);
    } else {
      setStatus("Stopped");
      Serial.println("[gcode] Stopped by user");
    }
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

/* ================================================================
   SERVER ROUTES
   GET  /        → Trang UI nhúng
   POST /gcode   → body text → PSRAM → gcodeTask   (200 | 409 busy | 400 empty | 507 quá lớn)
   POST /cmd     → lệnh đơn/đa dòng → cmdTask      (200 | 409 busy)
   POST /stop    → dừng ngay (không qua hàng đợi)
   POST /clear   → xóa job trong bộ nhớ
   *             → captive portal: redirect về /
   ================================================================ */
static void sendCors(AsyncWebServerRequest* req, int code, const char* body) {
  AsyncWebServerResponse* res = req->beginResponse(code, "text/plain", body);
  res->addHeader("Access-Control-Allow-Origin", "*");
  req->send(res);
}
static void sendPreflight(AsyncWebServerRequest* req) {
  AsyncWebServerResponse* res = req->beginResponse(204);
  res->addHeader("Access-Control-Allow-Origin", "*");
  res->addHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res->addHeader("Access-Control-Allow-Headers", "Content-Type");
  res->addHeader("Access-Control-Allow-Private-Network", "true");
  res->addHeader("Access-Control-Max-Age", "600");
  req->send(res);
}

/* Trạng thái upload lưu RIÊNG cho từng request trong req->_tempObject
   (ESPAsyncWebServer tự free() trong ~AsyncWebServerRequest). */
enum : int { UP_OK = 0, UP_BUSY = 409, UP_TOOBIG = 507 };

void releaseUpload(AsyncWebServerRequest* req) {
  portENTER_CRITICAL(&gBusyMux);
  if (uploadInProgress && uploadOwner == (void*)req) { uploadInProgress = false; uploadOwner = nullptr; }
  portEXIT_CRITICAL(&gBusyMux);
}

void setupServer() {
  server.on("/gcode", HTTP_OPTIONS, sendPreflight);
  server.on("/cmd",   HTTP_OPTIONS, sendPreflight);
  server.on("/stop",  HTTP_OPTIONS, sendPreflight);

  server.on("/", HTTP_GET, [](AsyncWebServerRequest* req) {
    req->send(200, "text/html", UI);
  });

  server.on("/gcode", HTTP_POST,
    [](AsyncWebServerRequest* req) {
      int* st = (int*)req->_tempObject;
      if (!st) { sendCors(req, 400, "empty file"); return; }
      if (*st == UP_BUSY) {
        sendCors(req, 409, "busy: job running");
        Serial.println("[S3] Upload rejected: busy");
        return;
      }
      if (*st == UP_TOOBIG) {
        gJobLen = 0;
        releaseUpload(req);
        sendCors(req, 507, "job too big");
        Serial.printf("[S3] Upload rejected: > %u bytes\n", (unsigned)gJobCap);
        return;
      }
      if (gJobLen == 0) { releaseUpload(req); sendCors(req, 400, "empty file"); return; }

      // Chuyển quyền: upload xong → máy bận chạy job (không để lệnh khác chen vào giữa)
      portENTER_CRITICAL(&gBusyMux);
      uploadInProgress = false; uploadOwner = nullptr;
      gRunning = true;
      portEXIT_CRITICAL(&gBusyMux);

      int sig = 1;
      if (xQueueSend(jobQueue, &sig, 0) != pdTRUE) { gRunning = false; sendCors(req, 409, "busy"); return; }
      Serial.printf("[S3] Upload complete: %u bytes — queuing job\n", (unsigned)gJobLen);
      sendCors(req, 200, "ok");
    },
    NULL,
    [](AsyncWebServerRequest* req, uint8_t* data, size_t len, size_t index, size_t total) {
      int* st = (int*)req->_tempObject;
      if (index == 0) {
        st = (int*)malloc(sizeof(int));
        req->_tempObject = st;
        if (!st) return;
        bool busy;
        portENTER_CRITICAL(&gBusyMux);
        busy = gRunning || uploadInProgress;
        if (!busy) { uploadInProgress = true; uploadOwner = req; }
        portEXIT_CRITICAL(&gBusyMux);
        if (busy) { *st = UP_BUSY; return; }
        // Client ngắt giữa chừng → onRequest không bao giờ chạy → nhả quyền upload ở đây
        req->onDisconnect([req]() { releaseUpload(req); });
        gJobLen = 0;
        *st = (total > gJobCap) ? UP_TOOBIG : UP_OK;
        if (*st == UP_OK) Serial.printf("[S3] Upload start: %u bytes total\n", (unsigned)total);
      }
      if (!st || *st != UP_OK) return;
      if (index + len > gJobCap) { *st = UP_TOOBIG; return; }
      memcpy(gJobBuf + index, data, len);
      if (index + len > gJobLen) gJobLen = index + len;
    }
  );

  server.on("/cmd", HTTP_POST,
    [](AsyncWebServerRequest* req) {
      if (req->_tempObject != nullptr) { sendCors(req, 409, "busy"); return; }
      sendCors(req, 200, "ok");
    },
    NULL,
    [](AsyncWebServerRequest* req, uint8_t* data, size_t len, size_t index, size_t total) {
      bool rejected = (gRunning || uploadInProgress);
      if (!rejected && index == 0) {
        CmdJob job; job.src = SRC_WEB;
        int cpLen = min((int)len, CMD_MAX_BYTES);
        memcpy(job.line, data, cpLen);
        job.line[cpLen] = '\0';
        rejected = (xQueueSend(cmdQueue, &job, 0) != pdTRUE);
      }
      if (rejected && req->_tempObject == nullptr) req->_tempObject = malloc(1);
    }
  );

  server.on("/stop", HTTP_POST, [](AsyncWebServerRequest* req) {
    doStop();
    sendCors(req, 200, "ok");
    Serial.println("[S3] STOP");
  });

  server.on("/clear", HTTP_POST, [](AsyncWebServerRequest* req) {
    if (gRunning || uploadInProgress) { sendCors(req, 409, "busy"); return; }
    gJobLen = 0;
    sendCors(req, 200, "Job cleared");
    Serial.println("[S3] Job cleared");
  });

  server.onNotFound([](AsyncWebServerRequest* req) { req->redirect("/"); });

  ws.onEvent([](AsyncWebSocket* srv, AsyncWebSocketClient* client,
                AwsEventType type, void* arg, uint8_t* data, size_t len) {
    if (type == WS_EVT_CONNECT) {
      sendStatusTo(client);
      Serial.printf("[WS] Client #%u connected\n", client->id());
    } else if (type == WS_EVT_DISCONNECT) {
      Serial.printf("[WS] Client #%u disconnected\n", client->id());
    }
  });

  server.addHandler(&ws);
  server.begin();
  Serial.println("[S3] WebServer started");
}

/* ================================================================
   KHỞI ĐỘNG MẠNG — chạy trong task ghim core 0 để ngắt Wi-Fi nằm ở core 0
   (setup() của Arduino chạy ở core 1, nếu khởi tạo Wi-Fi ở đó thì ngắt
   Wi-Fi có thể rơi vào core 1 và chen vào xung bước).
   ================================================================ */
void netTask(void* done) {
  WiFi.persistent(false);          // không ghi NVS (flash) lúc chạy
  WiFi.mode(WIFI_AP);
  WiFi.setSleep(false);
  if (!WiFi.softAP(WIFI_SSID, WIFI_PASSWORD, WIFI_CHANNEL, 0, WIFI_MAX_CONN)) {
    Serial.println("[S3] softAP failed!");
    for (;;) vTaskDelay(pdMS_TO_TICKS(1000));
  }
  Serial.println("[S3] AP: " + String(WIFI_SSID) + " @ " + WiFi.softAPIP().toString());
  setupServer();
  xSemaphoreGive((SemaphoreHandle_t)done);
  statusTask(nullptr);             // task này tiếp tục làm statusTask
}

static void halt(const char* msg) {
  Serial.println(msg);
  for (;;) vTaskDelay(pdMS_TO_TICKS(1000));
}

/* ================================================================
   SETUP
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

  /* --- Bộ nhớ job --- */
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
  SemaphoreHandle_t netReady = xSemaphoreCreateBinary();
  if (!hostMutex || !statusMutex || !motionQueue || !jobQueue || !cmdQueue || !netReady)
    halt("[S3] RTOS resource failed");

  /* --- Servo (core 0) --- */
  zCurrentAngle = Z_ANGLE_UP; zTargetAngle = Z_ANGLE_UP;
  servoHWInit();
  xTaskCreatePinnedToCore(servoTask, "servo", 3072, NULL, 4, &servoTaskH, 0);
  delay(350);                 // cho servo về vị trí UP ổn định

  enableMotors(); delay(100); // như Pico: khởi động là bật motor, coi vị trí hiện tại là (0,0)

  /* --- Mạng + web (core 0) --- */
  xTaskCreatePinnedToCore(netTask, "net", 6144, netReady, 1, NULL, 0);
  xSemaphoreTake(netReady, portMAX_DELAY);

  xTaskCreatePinnedToCore(gcodeTask, "gcode", 6144, NULL, 2, NULL, 0);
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
  Serial.println("[S3] Boot complete — " + String(FW_VERSION));
  Serial.println(posReply());
}

/* loop() của Arduino chạy ở core 1 — không dùng, xóa task để core 1 chỉ còn motionTask */
void loop() {
  vTaskDelete(NULL);
}
