/* ================================================================
   job_logic.h — logic thuần của core 0 cho job MQTT (không Arduino, không FreeRTOS)
   ----------------------------------------------------------------
   Firmware gọi các hàm này với hằng số #define và chính zValueToAngle() của
   khối chuyển động. tools/check-job-logic.js biên dịch file này bằng g++ trên máy
   tính, với zValueToAngle và #define TRÍCH THẲNG từ esp32s3_plotter.ino, rồi so
   từng dòng với gcode-converter/js/firmware-model.js (normalizeJobLine) và kiểm
   bộ quét file, base64, JSON, jog.

   Quy ước đọc G-code giống firmware:
     - khóa tham số ở đầu dòng hoặc ngay sau dấu cách/tab (hasParm/parseParm),
     - giá trị = (float)atof(phần còn lại)  (String::toFloat của arduino-esp32).
   ================================================================ */
#pragma once
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <stdio.h>

#define JL_LINE_MAX   256   // gcodeTask của bản HTTP chép mỗi dòng vào tmp[256]
#define JL_MAX_WORDS  64

struct JobLogicCfg {
  float stepsPerMmX, stepsPerMmY;
  float defaultFeedMmS, defaultRapidMmS;
  int   zAngleUp, zAngleDown;
  int   maxLineLen;               // MAX_LINE_LEN: queueLine chỉ giữ chừng này ký tự
  float areaXmm, areaYmm;         // vùng máy (soft limit)
  float arcTolerance;             // ARC_TOLERANCE
  int (*zToAngle)(float);         // zValueToAngle() của khối chuyển động
  void (*tick)(void);             // gọi mỗi JL_TICK_LINES dòng khi duyệt cả file (firmware: nhường CPU); có thể null
};
#define JL_TICK_LINES 64

/* Trạng thái chuẩn hóa theo job (newJobState() trong firmware-model.js). */
struct JobNormState { bool rapidSet; bool feedSet; };
static inline void jl_newJobState(JobNormState* s) { s->rapidSet = false; s->feedSet = false; }

typedef void (*JlWarnFn)(void* ctx, const char* msg);

/* ---------------- đọc tham số như hasParm/parseParm ---------------- */
static inline const char* jl_findKey(const char* s, char key) {
  for (size_t i = 0; s[i]; i++)
    if (s[i] == key && (i == 0 || s[i - 1] == ' ' || s[i - 1] == '\t')) return s + i;
  return nullptr;
}
static inline bool  jl_has(const char* s, char k)  { return jl_findKey(s, k) != nullptr; }
static inline float jl_parm(const char* s, char k) { const char* p = jl_findKey(s, k); return p ? (float)atof(p + 1) : NAN; }

static inline bool jl_isWs(char c) { return c == ' ' || c == '\t'; }
/* String::trim() của Arduino: bỏ isspace() hai đầu */
static inline bool jl_isTrim(char c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v'; }

static inline size_t jl_trimCopy(const char* s, size_t n, char* out, size_t cap) {
  size_t a = 0, b = n;
  while (a < b && jl_isTrim(s[a])) a++;
  while (b > a && jl_isTrim(s[b - 1])) b--;
  size_t m = b - a; if (m > cap - 1) m = cap - 1;
  memcpy(out, s + a, m); out[m] = '\0';
  return m;
}

/* Tách từ theo dấu cách/tab; sửa buf tại chỗ. */
static inline int jl_split(char* buf, char** words, int maxWords) {
  int n = 0; char* p = buf;
  while (*p && n < maxWords) {
    while (jl_isWs(*p)) *p++ = '\0';
    if (!*p) break;
    words[n++] = p;
    while (*p && !jl_isWs(*p)) p++;
  }
  return n;
}

static inline bool jl_isModal(const char* w) {
  return !strcmp(w, "G20") || !strcmp(w, "G21") || !strcmp(w, "G90") || !strcmp(w, "G91") || !strcmp(w, "G94");
}

/* Ghép các từ được giữ (+ từ thêm) bằng một dấu cách. Trả độ dài, hoặc -1 nếu không vừa cap. */
static inline int jl_join(char** words, const bool* keep, int n, const char* extra, char* out, size_t cap) {
  size_t len = 0; out[0] = '\0';
  for (int i = 0; i <= n; i++) {
    const char* w = (i < n) ? (keep && !keep[i] ? nullptr : words[i]) : extra;
    if (!w) continue;
    size_t wl = strlen(w);
    if (len + (len ? 1 : 0) + wl + 1 > cap) return -1;
    if (len) out[len++] = ' ';
    memcpy(out + len, w, wl); len += wl; out[len] = '\0';
  }
  return (int)len;
}

/* ================================================================
   jl_normalize — normalizeJobLine() của firmware-model.js, từng bước một.
   line: đã trim + cắt comment ';' (như queueLine). Trả về line (không đổi) hoặc out.
   ================================================================ */
static inline const char* jl_normalize(const char* line, char* out, size_t cap, JobNormState* st,
                                       const JobLogicCfg* c, JlWarnFn warn, void* ctx) {
  char U[JL_LINE_MAX], W[JL_LINE_MAX], msg[JL_LINE_MAX + 96];
  size_t n = strlen(line); if (n > JL_LINE_MAX - 1) n = JL_LINE_MAX - 1;
  for (size_t i = 0; i < n; i++) { char ch = line[i]; U[i] = (ch >= 'a' && ch <= 'z') ? (char)(ch - 32) : ch; }
  U[n] = '\0';
  memcpy(W, U, n + 1);
  char* words[JL_MAX_WORDS];
  int nw = jl_split(W, words, JL_MAX_WORDS);

  const char* cmd = nullptr;
  for (int i = 0; i < nw; i++) if (!jl_isModal(words[i])) { cmd = words[i]; break; }
  if (!cmd) return line;
  bool isG0  = !strcmp(cmd, "G0") || !strcmp(cmd, "G00");
  bool isG1  = !strcmp(cmd, "G1") || !strcmp(cmd, "G01");
  bool isArc = !strcmp(cmd, "G2") || !strcmp(cmd, "G02") || !strcmp(cmd, "G3") || !strcmp(cmd, "G03");
  char fbuf[24];

  if (!isG0 && !isG1) {
    // processGCode: F trên mọi dòng không phải G0 ghi vào feedRate
    if (jl_has(U, 'F')) st->feedSet = true;
    else if (isArc && !st->feedSet) {
      snprintf(fbuf, sizeof(fbuf), "F%ld", lroundf(c->defaultFeedMmS * 60.0f));
      int len = jl_join(words, nullptr, nw, fbuf, out, cap);
      if (len >= 0 && len <= c->maxLineLen) return out;
    }
    return line;
  }

  bool keep[JL_MAX_WORDS];
  for (int i = 0; i < nw; i++) keep[i] = true;
  bool changed = false;
  if (jl_has(U, 'Z') && !jl_has(U, 'X') && !jl_has(U, 'Y') && !jl_has(U, 'I') && !jl_has(U, 'J')) {
    int angle = c->zToAngle(jl_parm(U, 'Z'));
    bool onlyPen = true;
    for (int i = 0; i < nw; i++)
      if (strcmp(words[i], cmd) && words[i][0] != 'Z' && words[i][0] != 'F') { onlyPen = false; break; }
    if (onlyPen && angle == c->zAngleUp)   { snprintf(out, cap, "PENUP");   return out; }
    if (onlyPen && angle == c->zAngleDown) { snprintf(out, cap, "PENDOWN"); return out; }
    if (warn) {
      if (onlyPen) snprintf(msg, sizeof(msg), "dong Z ra goc servo %d, khong phai nang (%d) hay ha (%d): giu nguyen dong: %s",
                            angle, c->zAngleUp, c->zAngleDown, line);
      else         snprintf(msg, sizeof(msg), "dong Z co them tu khac, khong doi thanh lenh but: %s", line);
      warn(ctx, msg);
    }
    for (int i = 0; i < nw; i++) if (words[i][0] == 'F') keep[i] = false;
    changed = true;                         // JS: out = out.filter(...) luôn là mảng mới
  }
  bool hasF = false;
  for (int i = 0; i < nw; i++) if (keep[i] && words[i][0] == 'F') { hasF = true; break; }
  const char* extra = nullptr;
  if (hasF) {
    if (isG0) st->rapidSet = true; else st->feedSet = true;
  } else {
    bool moves = jl_has(U, 'X') || jl_has(U, 'Y');
    float def = isG0 ? (st->rapidSet ? NAN : c->defaultRapidMmS)
                     : ((st->feedSet || !moves) ? NAN : c->defaultFeedMmS);
    if (!isnan(def)) {
      snprintf(fbuf, sizeof(fbuf), "F%ld", lroundf(def * 60.0f));
      int len = jl_join(words, keep, nw, fbuf, out, cap);
      if (len >= 0 && len <= c->maxLineLen) { extra = fbuf; changed = true; }
      else if (warn) {
        snprintf(msg, sizeof(msg), "khong them duoc F mac dinh (vuot %d ky tu): %s", c->maxLineLen, line);
        warn(ctx, msg);
      }
    }
  }
  if (!changed) return line;
  if (jl_join(words, keep, nw, extra, out, cap) < 0) return line;
  return out;
}

/* ================================================================
   Đọc job theo dòng giống gcodeTask + queueLine của bản HTTP:
     dòng = tới '\n' (chép tối đa JL_LINE_MAX-1 byte), trim, bỏ dòng trống / ';' / '(',
     cắt comment ';', trim.  next = vị trí byte sau '\n' (dùng tính tiến độ theo file GỐC).
   ================================================================ */
static inline bool jl_nextLine(const char* buf, size_t total, size_t* pos, char* line, size_t cap, size_t* endPos) {
  while (*pos < total) {
    size_t s = *pos, p = s;
    while (p < total && buf[p] != '\n') p++;
    size_t n = p - s; if (n > JL_LINE_MAX - 1) n = JL_LINE_MAX - 1;
    if (p < total) p++;
    *pos = p;
    char tmp[JL_LINE_MAX];
    size_t m = jl_trimCopy(buf + s, n, tmp, sizeof(tmp));
    if (m == 0 || tmp[0] == ';' || tmp[0] == '(') continue;
    char* sc = strchr(tmp, ';'); if (sc) *sc = '\0';
    m = jl_trimCopy(tmp, strlen(tmp), line, cap);
    if (m == 0) continue;
    *endPos = p;
    return true;
  }
  return false;
}

/* ================================================================
   jl_scanJob — chạy khô job như core 1 sẽ chạy (chuẩn hóa → cắt MAX_LINE_LEN →
   processGCode: in hoa, bỏ "(...)" đầu tiên, từ modal) để từ chối TRƯỚC FILE_OK:
     G91_NOT_ALLOWED : có từ G91 (job MQTT chỉ dùng tọa độ tuyệt đối; G91 cộng dồn sai số)
     OUT_OF_BOUNDS   : điểm đích (kể cả từng điểm trên cung G2/G3) ra ngoài [0, vùng máy]
   Vị trí tính bằng số bước như moveTo/arcInterpolate, bắt đầu từ vị trí hiện tại.
   G92 đổi gốc logic: giữ độ lệch để soft limit vẫn tính theo vị trí vật lý.
     BAD_NUMBER      : tham số firmware đọc (X Y Z I J F S P) không phải số thập phân thường
                       [+-]?(d+.d*|.d+), hoặc đọc ra float không hữu hạn (xem jl_wordNumberOk).
   ================================================================ */

/* Firmware đọc tham số bằng (float)atof(phần sau khóa). atof nhận cả "nan", "inf", hex "0x10",
   số mũ "1e2", khoảng trắng đầu ("X 5" → 5, "G1 X Y5" → X = 0) và bỏ rác sau số ("5abc" → 5).
   NaN lọt qua MỌI phép so sánh khoảng (x > 350 và x < 0 đều false) rồi (long)(NaN × bước/mm)
   là hành vi không xác định → có thể đâm vào khung (máy không có công tắc hành trình).
   Nên bộ quét KHÔNG dựa vào so sánh khoảng: chỉ nhận số thập phân thường, và kiểm isfinite
   (số thập phân quá dài như "1" + 40 số 0 vẫn ra inf khi ép về float). Dấu "+" được nhận. */
static inline bool jl_plainNumber(const char* s) {
  size_t i = 0, d1 = 0, d2 = 0;
  if (s[i] == '+' || s[i] == '-') i++;
  while (s[i] >= '0' && s[i] <= '9') { i++; d1++; }
  if (s[i] == '.') { i++; while (s[i] >= '0' && s[i] <= '9') { i++; d2++; } }
  return s[i] == '\0' && (d1 > 0 || d2 > 0);
}
static inline bool jl_isParamKey(char k) {
  return k == 'X' || k == 'Y' || k == 'Z' || k == 'I' || k == 'J' || k == 'F' || k == 'S' || k == 'P';
}
/* Một từ (đã in hoa) mà firmware có thể đọc như tham số: hợp lệ nếu không phải từ tham số,
   hoặc là khóa + số thập phân thường hữu hạn. */
static inline bool jl_wordNumberOk(const char* w) {
  if (!jl_isParamKey(w[0])) return true;
  return jl_plainNumber(w + 1) && isfinite((float)atof(w + 1));
}
/* Dòng nguyên khối mà executeLine xử lý trước processGCode (không đọc tham số) */
static inline bool jl_isExecWord(const char* s) {
  return !strcmp(s, "PENUP") || !strcmp(s, "PENDOWN") || !strcmp(s, "STATUS") || !strcmp(s, "STOP")
      || !strcmp(s, "HOLD") || !strcmp(s, "RELEASE");
}
/* Kiểm mọi từ tham số của một dòng như processGCode sẽ thấy (in hoa, bỏ cặp "(...)" đầu tiên). */
static inline bool jl_lineNumbersOk(const char* line) {
  char tmp[JL_LINE_MAX];
  size_t n = strlen(line); if (n > JL_LINE_MAX - 1) n = JL_LINE_MAX - 1;
  for (size_t i = 0; i < n; i++) { char ch = line[i]; tmp[i] = (ch >= 'a' && ch <= 'z') ? (char)(ch - 32) : ch; }
  tmp[n] = '\0';
  char* p1 = strchr(tmp, '('); char* p2 = strchr(tmp, ')');
  if (p1 && p2 && p2 > p1) memmove(p1, p2 + 1, strlen(p2 + 1) + 1);
  char W[JL_LINE_MAX]; jl_trimCopy(tmp, strlen(tmp), W, sizeof(W));
  if (jl_isExecWord(W)) return true;
  char* words[JL_MAX_WORDS];
  int nw = jl_split(W, words, JL_MAX_WORDS);
  for (int i = 0; i < nw; i++) if (!jl_wordNumberOk(words[i])) return false;
  return true;
}
enum JlScanErr { JL_SCAN_OK = 0, JL_SCAN_G91 = 1, JL_SCAN_OOB = 2, JL_SCAN_BAD_NUMBER = 3 };
struct JlScanResult { int err; int lineNo; float x, y; };

static inline bool jl_inArea(long sx, long sy, const JobLogicCfg* c) {
  return sx >= 0 && sy >= 0 && sx <= (long)(c->areaXmm * c->stepsPerMmX) && sy <= (long)(c->areaYmm * c->stepsPerMmY);
}

static inline JlScanResult jl_scanJob(const char* buf, size_t total, long startX, long startY, const JobLogicCfg* c) {
  JlScanResult r = { JL_SCAN_OK, 0, 0, 0 };
  JobNormState st; jl_newJobState(&st);
  bool mm = true;
  long px = startX, py = startY;      // vị trí logic (posX/posY của firmware)
  long ox = 0, oy = 0;                // vật lý - logic (đổi khi gặp G92)
  size_t pos = 0, endPos = 0;
  char line[JL_LINE_MAX], norm[JL_LINE_MAX], L[JL_LINE_MAX];
  int lineNo = 0;
  const float PI_F = 3.14159265358979323846f;
  auto oob = [&](long sx, long sy) -> bool {
    if (jl_inArea(sx + ox, sy + oy, c)) return false;
    r.err = JL_SCAN_OOB; r.lineNo = lineNo;
    r.x = (float)(sx + ox) / c->stepsPerMmX; r.y = (float)(sy + oy) / c->stepsPerMmY;
    return true;
  };
  while (jl_nextLine(buf, total, &pos, line, sizeof(line), &endPos)) {
    lineNo++;
    if (c->tick && (lineNo % JL_TICK_LINES) == 0) c->tick();
    if (!jl_lineNumbersOk(line)) { r.err = JL_SCAN_BAD_NUMBER; r.lineNo = lineNo; return r; }
    const char* q = jl_normalize(line, norm, sizeof(norm), &st, c, nullptr, nullptr);
    size_t n = strlen(q); if (n > (size_t)c->maxLineLen) n = (size_t)c->maxLineLen;   // queueLine
    if (!strcmp(q, "PENUP") || !strcmp(q, "PENDOWN")) continue;
    if (!jl_lineNumbersOk(q)) { r.err = JL_SCAN_BAD_NUMBER; r.lineNo = lineNo; return r; }   // dòng đã chuẩn hóa
    // processGCode: trim, in hoa, cắt ';', bỏ cặp "(...)" đầu tiên, trim, từ modal
    char tmp[JL_LINE_MAX];
    jl_trimCopy(q, n, tmp, sizeof(tmp));
    for (char* p = tmp; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
    char* sc = strchr(tmp, ';'); if (sc) *sc = '\0';
    char* p1 = strchr(tmp, '('); char* p2 = strchr(tmp, ')');
    if (p1 && p2 && p2 > p1) memmove(p1, p2 + 1, strlen(p2 + 1) + 1);
    char* words[JL_MAX_WORDS];
    char W[JL_LINE_MAX]; jl_trimCopy(tmp, strlen(tmp), W, sizeof(W));
    int nw = jl_split(W, words, JL_MAX_WORDS);
    bool keep[JL_MAX_WORDS];
    for (int i = 0; i < nw; i++) {
      keep[i] = !jl_isModal(words[i]);
      if (!strcmp(words[i], "G91")) { r.err = JL_SCAN_G91; r.lineNo = lineNo; return r; }
      if (!strcmp(words[i], "G21")) mm = true;
      if (!strcmp(words[i], "G20")) mm = false;
    }
    if (jl_join(words, keep, nw, nullptr, L, sizeof(L)) <= 0) continue;

    bool isRapid = !strncmp(L, "G00", 3) || !strncmp(L, "G0 ", 3) || !strcmp(L, "G0");
    float fx = jl_has(L, 'X') ? jl_parm(L, 'X') : NAN;
    float fy = jl_has(L, 'Y') ? jl_parm(L, 'Y') : NAN;
    float fi = jl_has(L, 'I') ? jl_parm(L, 'I') : 0.0f;
    float fj = jl_has(L, 'J') ? jl_parm(L, 'J') : 0.0f;
    // phòng thủ thêm: giá trị sẽ dùng phải hữu hạn (đã kiểm ở trên, kiểm lại không tốn gì)
    if ((!isnan(fx) && !isfinite(fx)) || (!isnan(fy) && !isfinite(fy)) || !isfinite(fi) || !isfinite(fj)
        || (jl_has(L, 'X') && isnan(fx)) || (jl_has(L, 'Y') && isnan(fy))) {
      r.err = JL_SCAN_BAD_NUMBER; r.lineNo = lineNo; return r;
    }
    float uf = mm ? 1.0f : 25.4f;
    float curX = (float)px / c->stepsPerMmX, curY = (float)py / c->stepsPerMmY;
    float tx = isnan(fx) ? curX : fx * uf;
    float ty = isnan(fy) ? curY : fy * uf;
    bool g2 = !strncmp(L, "G02", 3) || !strncmp(L, "G2 ", 3) || !strncmp(L, "G2\t", 3);
    bool g3 = !strncmp(L, "G03", 3) || !strncmp(L, "G3 ", 3) || !strncmp(L, "G3\t", 3);
    bool g1 = !strncmp(L, "G01", 3) || !strncmp(L, "G1 ", 3) || !strncmp(L, "G1\t", 3) || !strcmp(L, "G1");
    if (g2 || g3) {
      // arcInterpolate: từng điểm đoạn cung, như firmware
      float cx = curX + fi, cy = curY + fj, rr = sqrtf(fi * fi + fj * fj);
      if (rr <= 0) continue;
      float a0 = atan2f(curY - cy, curX - cx), a1 = atan2f(ty - cy, tx - cx);
      float delta = a1 - a0;
      if (fabsf(delta) < 0.0001f) delta = g2 ? -2.0f * PI_F : 2.0f * PI_F;
      else { if (g2 && delta > 0) delta -= 2.0f * PI_F; if (g3 && delta < 0) delta += 2.0f * PI_F; }
      float tol = fminf(c->arcTolerance, rr * 0.5f);
      float dAng = 2.0f * acosf(1.0f - tol / rr);
      int nSeg = (int)ceilf(fabsf(delta) / dAng); if (nSeg < 4) nSeg = 4; if (nSeg > 512) nSeg = 512;
      for (int s = 1; s <= nSeg; s++) {
        float a = a0 + delta * ((float)s / nSeg);
        long sx = (long)((cx + rr * cosf(a)) * c->stepsPerMmX), sy = (long)((cy + rr * sinf(a)) * c->stepsPerMmY);
        if (oob(sx, sy)) return r;
        px = sx; py = sy;
      }
    } else if (g1 || isRapid) {
      long sx = (long)(tx * c->stepsPerMmX), sy = (long)(ty * c->stepsPerMmY);
      if (oob(sx, sy)) return r;
      px = sx; py = sy;
    } else if (!strncmp(L, "G28", 3)) {
      if (oob(0, 0)) return r;
      px = 0; py = 0;
    } else if (!strncmp(L, "G92", 3)) {
      if (!isnan(fx)) { long nx = (long)(fx * uf * c->stepsPerMmX); ox += px - nx; px = nx; }
      if (!isnan(fy)) { long ny = (long)(fy * uf * c->stepsPerMmY); oy += py - ny; py = ny; }
    }
  }
  return r;
}

/* ================================================================
   Jog tuyệt đối (Quyết định 9): đích theo số bước nguyên
     target = pos + round(delta_mm × bước/mm)
   rồi chọn số mm (float) sao cho moveTo tính lại đúng (long)(mm × bước/mm) == target.
   Trả false nếu không tìm được (không xảy ra trong vùng máy — có test dò mọi vị trí).
   ================================================================ */
static inline bool jl_jogTarget(long pos, float deltaMm, float spm, long* target) {
  if (!isfinite(deltaMm) || !isfinite(spm) || spm <= 0) return false;      // NaN/Inf: không so sánh khoảng được
  float steps = deltaMm * spm;
  if (!isfinite(steps) || fabsf(steps) > 1.0e7f) return false;             // lroundf ngoài miền long là không xác định
  *target = pos + lroundf(steps);
  return true;
}

static inline bool jl_stepsToMm(long target, float spm, float* mmOut) {
  float mm = (float)target / spm;
  for (int i = 0; i < 64; i++) {
    long got = (long)(mm * spm);
    if (got == target) { *mmOut = mm; return true; }
    mm = nextafterf(mm, got < target ? INFINITY : -INFINITY);
  }
  return false;
}

/* Số mm dạng chữ đọc lại bằng atof ra ĐÚNG float đó (%.9g đủ cho float32). */
static inline void jl_fmtMm(float mm, char* out, size_t cap) { snprintf(out, cap, "%.9g", (double)mm); }

/* ================================================================
   Base64 (RFC 4648, có '=' đệm). Trả số byte, -1 nếu sai định dạng hoặc vượt cap.
   ================================================================ */
static inline int jl_b64val(char ch) {
  if (ch >= 'A' && ch <= 'Z') return ch - 'A';
  if (ch >= 'a' && ch <= 'z') return ch - 'a' + 26;
  if (ch >= '0' && ch <= '9') return ch - '0' + 52;
  if (ch == '+') return 62;
  if (ch == '/') return 63;
  return -1;
}
static inline long jl_b64decode(const char* s, size_t n, uint8_t* out, size_t cap) {
  if (n % 4) return -1;
  size_t o = 0;
  for (size_t i = 0; i < n; i += 4) {
    int v[4], pad = 0;
    for (int k = 0; k < 4; k++) {
      char ch = s[i + k];
      if (ch == '=') { if (i + 4 != n || k < 2) return -1; v[k] = 0; pad++; }
      else { if (pad) return -1; v[k] = jl_b64val(ch); if (v[k] < 0) return -1; }
    }
    uint32_t w = ((uint32_t)v[0] << 18) | ((uint32_t)v[1] << 12) | ((uint32_t)v[2] << 6) | (uint32_t)v[3];
    size_t take = 3 - pad;
    if (o + take > cap) return -1;
    out[o++] = (uint8_t)(w >> 16);
    if (take > 1) out[o++] = (uint8_t)(w >> 8);
    if (take > 2) out[o++] = (uint8_t)w;
  }
  return (long)o;
}

/* ================================================================
   JSON tối giản cho bản tin server: một object phẳng, lấy giá trị theo khóa ở cấp 1.
   Không cấp phát; trả con trỏ + độ dài trong chính payload.
   ================================================================ */
struct JlJsonVal { const char* p; size_t n; char type; };   // type: 's' chuỗi (không gồm ngoặc kép), 'n' số/literal, 0 không có

static inline size_t jl_jsonSkipStr(const char* s, size_t n, size_t i) {   // i trỏ vào '"' mở; trả vị trí sau '"' đóng
  for (i++; i < n; i++) { if (s[i] == '\\') { i++; continue; } if (s[i] == '"') return i + 1; }
  return n + 1;
}
static inline size_t jl_jsonSkipWs(const char* s, size_t n, size_t i) {
  while (i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++;
  return i;
}
static inline size_t jl_jsonSkipVal(const char* s, size_t n, size_t i) {
  if (i >= n) return n + 1;
  if (s[i] == '"') return jl_jsonSkipStr(s, n, i);
  if (s[i] == '{' || s[i] == '[') {
    int depth = 0;
    for (; i < n; i++) {
      if (s[i] == '"') { i = jl_jsonSkipStr(s, n, i) - 1; if (i >= n) return n + 1; continue; }
      if (s[i] == '{' || s[i] == '[') depth++;
      else if (s[i] == '}' || s[i] == ']') { if (--depth == 0) return i + 1; }
    }
    return n + 1;
  }
  while (i < n && s[i] != ',' && s[i] != '}' && s[i] != ' ' && s[i] != '\t' && s[i] != '\r' && s[i] != '\n') i++;
  return i;
}
static inline JlJsonVal jl_jsonGet(const char* s, size_t n, const char* key) {
  JlJsonVal v = { nullptr, 0, 0 };
  size_t kl = strlen(key), i = jl_jsonSkipWs(s, n, 0);
  if (i >= n || s[i] != '{') return v;
  i++;
  for (;;) {
    i = jl_jsonSkipWs(s, n, i);
    if (i >= n || s[i] != '"') return v;
    size_t ks = i + 1, ke = jl_jsonSkipStr(s, n, i);
    if (ke > n) return v;
    bool match = (ke - 1 - ks == kl) && !memcmp(s + ks, key, kl);
    i = jl_jsonSkipWs(s, n, ke);
    if (i >= n || s[i] != ':') return v;
    i = jl_jsonSkipWs(s, n, i + 1);
    size_t vs = i, ve = jl_jsonSkipVal(s, n, i);
    if (ve > n) return v;
    if (match) {
      if (s[vs] == '"') { v.p = s + vs + 1; v.n = ve - vs - 2; v.type = 's'; }
      else              { v.p = s + vs;     v.n = ve - vs;     v.type = 'n'; }
      return v;
    }
    i = jl_jsonSkipWs(s, n, ve);
    if (i < n && s[i] == ',') { i++; continue; }
    return v;
  }
}
/* Số nguyên không dấu (jobId, seq, size, crc32 tới 4294967295). false nếu thiếu/không phải số nguyên ≥ 0. */
static inline bool jl_jsonU32(const char* s, size_t n, const char* key, uint32_t* out) {
  JlJsonVal v = jl_jsonGet(s, n, key);
  if (v.type != 'n' || v.n == 0 || v.n > 10) return false;
  uint64_t x = 0;
  for (size_t i = 0; i < v.n; i++) { if (v.p[i] < '0' || v.p[i] > '9') return false; x = x * 10 + (uint64_t)(v.p[i] - '0'); }
  if (x > 0xFFFFFFFFull) return false;
  *out = (uint32_t)x;
  return true;
}
/* jobId của lệnh: số nguyên ≥ 1 vừa uint32. null, chuỗi ("12"), 0, số âm, số lẻ, thiếu → coi như KHÔNG có. */
static inline bool jl_cmdJobId(const char* s, size_t n, uint32_t* out) {
  return jl_jsonU32(s, n, "jobId", out) && *out > 0;
}
/* Quy tắc §3: lệnh gắn với phiên (START_JOB, PAUSE, RESUME, CANCEL) phải có jobId; PAUSE/RESUME/CANCEL
   còn phải khớp phiên máy đang chạy (cur = 0: không có phiên). nullptr = hợp lệ, còn lại = lý do từ chối. */
static inline const char* jl_jobIdProblem(bool has, uint32_t id, uint32_t cur, bool mustMatch) {
  if (!has) return "MISSING_JOB_ID";
  if (mustMatch && (cur == 0 || id != cur)) return "JOB_MISMATCH";
  return nullptr;
}
static inline bool jl_jsonStrEq(const char* s, size_t n, const char* key, const char* want) {
  JlJsonVal v = jl_jsonGet(s, n, key);
  return v.type == 's' && v.n == strlen(want) && !memcmp(v.p, want, v.n);
}
static inline bool jl_jsonNumF(const char* s, size_t n, const char* key, float* out) {
  JlJsonVal v = jl_jsonGet(s, n, key);
  if (v.type != 'n' || v.n == 0 || v.n > 31) return false;
  char tmp[32]; memcpy(tmp, v.p, v.n); tmp[v.n] = '\0';
  char* end; double d = strtod(tmp, &end);
  if (end == tmp || *end || !isfinite(d)) return false;
  *out = (float)d;
  return true;
}
