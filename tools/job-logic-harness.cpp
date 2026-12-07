// Harness chạy trên máy tính cho firmware/esp32s3_mqtt/job_logic.h — do tools/check-job-logic.js
// biên dịch (g++) cùng gen_fw.h: #define + zValueToAngle() TRÍCH THẲNG từ esp32s3_plotter.ino.
//   harness lines            stdin: mỗi dòng một dòng G-code ("#RESET" = job mới) → "<ra>\t<số cảnh báo>"
//   harness file <path>      đọc job như gcodeTask, chuẩn hóa từng dòng       → "<ra>\t<số cảnh báo>"
//   harness scan <path> <sx> <sy>                                                → "<lỗi> <dòng> <x> <y>"
//   harness zang             stdin: Z mỗi dòng                                   → góc servo
//   harness parm             stdin: "K\t<dòng>"                                  → "<có khóa> <giá trị %.9g>"
//   harness b64              stdin: base64 mỗi dòng                             → hex hoặc ERR
//   harness json             stdin: "<khóa>\t<json>"                              → "<kiểu>\t<giá trị>"
//   harness jog                                                                  → dò mọi vị trí X/Y
#include "gen_fw.h"
#include "job_logic.h"
#include <string>
#include <vector>
#include <time.h>

static JobLogicCfg makeCfg() {
  JobLogicCfg c;
  c.stepsPerMmX = STEPS_PER_MM_X; c.stepsPerMmY = STEPS_PER_MM_Y;
  c.defaultFeedMmS = DEFAULT_FEED_MM_S; c.defaultRapidMmS = DEFAULT_RAPID_MM_S;
  c.zAngleUp = Z_ANGLE_UP; c.zAngleDown = Z_ANGLE_DOWN;
  c.maxLineLen = MAX_LINE_LEN;
  c.areaXmm = WORK_AREA_X_MM; c.areaYmm = WORK_AREA_Y_MM;
  c.arcTolerance = ARC_TOLERANCE;
  c.zToAngle = zValueToAngle;
  c.tick = nullptr;
  return c;
}

static long tickCount = 0;
static void countTick() { tickCount++; }

static int warnCount = 0;
static void countWarn(void*, const char*) { warnCount++; }

static bool readLine(std::string& s) {
  char buf[8192];
  if (!fgets(buf, sizeof(buf), stdin)) return false;
  s = buf;
  while (!s.empty() && (s.back() == '\n' || s.back() == '\r')) s.pop_back();
  return true;
}

static std::vector<char> readFile(const char* path) {
  std::vector<char> v;
  FILE* f = fopen(path, "rb");
  if (!f) { fprintf(stderr, "khong mo duoc %s\n", path); exit(2); }
  char buf[65536]; size_t n;
  while ((n = fread(buf, 1, sizeof(buf), f)) > 0) v.insert(v.end(), buf, buf + n);
  fclose(f);
  return v;
}

static void printFloat(float v) {
  if (isnan(v)) printf("nan");
  else if (isinf(v)) printf(v > 0 ? "inf" : "-inf");
  else printf("%.9g", (double)v);
}

int main(int argc, char** argv) {
  if (argc < 2) return 2;
  std::string mode = argv[1];
  JobLogicCfg c = makeCfg();
  std::string s;
  char out[JL_LINE_MAX];

  if (mode == "lines") {
    JobNormState st; jl_newJobState(&st);
    while (readLine(s)) {
      if (s == "#RESET") { jl_newJobState(&st); continue; }
      warnCount = 0;
      const char* r = jl_normalize(s.c_str(), out, sizeof(out), &st, &c, countWarn, nullptr);
      printf("%s\t%d\n", r, warnCount);
    }
  } else if (mode == "file" && argc >= 3) {
    std::vector<char> b = readFile(argv[2]);
    JobNormState st; jl_newJobState(&st);
    size_t pos = 0, endPos = 0; char line[JL_LINE_MAX];
    while (jl_nextLine(b.data(), b.size(), &pos, line, sizeof(line), &endPos)) {
      warnCount = 0;
      const char* r = jl_normalize(line, out, sizeof(out), &st, &c, countWarn, nullptr);
      printf("%s\t%d\n", r, warnCount);
    }
  } else if (mode == "scan" && argc >= 5) {
    std::vector<char> b = readFile(argv[2]);
    JlScanResult r = jl_scanJob(b.data(), b.size(), atol(argv[3]), atol(argv[4]), &c);
    printf("%d %d %.3f %.3f\n", r.err, r.lineNo, (double)r.x, (double)r.y);
  } else if (mode == "scanbench" && argc >= 3) {
    // Thời gian chạy khô trên máy tính + số lần gọi tick (điểm nhường CPU của firmware)
    std::vector<char> b = readFile(argv[2]);
    c.tick = countTick;
    clock_t t0 = clock();
    JlScanResult r = jl_scanJob(b.data(), b.size(), 0, 0, &c);
    double ms = 1000.0 * (double)(clock() - t0) / CLOCKS_PER_SEC;
    printf("%d %d bytes=%zu ms=%.1f ticks=%ld\n", r.err, r.lineNo, b.size(), ms, tickCount);
  } else if (mode == "jobid") {
    // stdin: json lệnh → "<có jobId> <lý do từ chối khi máy đang chạy phiên 12 | OK>"
    while (readLine(s)) {
      uint32_t id = 0;
      bool has = jl_cmdJobId(s.c_str(), s.size(), &id);
      const char* why = jl_jobIdProblem(has, id, 12, true);
      printf("%d %s\n", has ? 1 : 0, why ? why : "OK");
    }
  } else if (mode == "zang") {
    while (readLine(s)) printf("%d\n", zValueToAngle((float)atof(s.c_str())));
  } else if (mode == "parm") {
    while (readLine(s)) {
      if (s.size() < 2) continue;
      const char* line = s.c_str() + 2;
      printf("%d ", jl_has(line, s[0]) ? 1 : 0);
      printFloat(jl_parm(line, s[0]));
      printf("\n");
    }
  } else if (mode == "b64") {
    while (readLine(s)) {
      uint8_t buf[8192];
      long n = jl_b64decode(s.c_str(), s.size(), buf, sizeof(buf));
      if (n < 0) { printf("ERR\n"); continue; }
      for (long i = 0; i < n; i++) printf("%02x", buf[i]);
      printf("\n");
    }
  } else if (mode == "json") {
    while (readLine(s)) {
      size_t tab = s.find('\t');
      if (tab == std::string::npos) continue;
      std::string key = s.substr(0, tab), js = s.substr(tab + 1);
      JlJsonVal v = jl_jsonGet(js.c_str(), js.size(), key.c_str());
      uint32_t u = 0;
      bool isU = jl_jsonU32(js.c_str(), js.size(), key.c_str(), &u);
      printf("%c\t%.*s\t%s\n", v.type ? v.type : '-', (int)v.n, v.p ? v.p : "", isU ? std::to_string(u).c_str() : "-");
    }
  } else if (mode == "jog") {
    // Quyết định 9: với MỌI vị trí trong vùng máy và các bước jog thường dùng, số mm gửi đi phải
    // cho moveTo() tính lại đúng số bước đích: (long)(mm × bước/mm) == pos + round(delta × bước/mm).
    // delta 0: trục không jog vẫn ghi tọa độ hiện tại (bỏ trống thì firmware lấy posX/bước·bước, lệch 1 bước).
    const float deltas[] = { 0, 0.1f, -0.1f, 0.5f, -0.5f, 1, -1, 5, -5, 10, -10, 50, -50, 0.0125f, -0.0127f };
    long checked = 0, bad = 0;
    for (int axis = 0; axis < 2; axis++) {
      float spm = axis ? STEPS_PER_MM_Y : STEPS_PER_MM_X;
      long maxSteps = (long)((axis ? WORK_AREA_Y_MM : WORK_AREA_X_MM) * spm);
      for (long pos = 0; pos <= maxSteps; pos++) {
        for (float d : deltas) {
          long target;
          if (!jl_jogTarget(pos, d, spm, &target)) { bad++; continue; }
          if (target < 0 || target > maxSteps) continue;
          float mm = NAN;
          bool ok = jl_stepsToMm(target, spm, &mm);
          // Đi qua dạng chữ như dòng G-code thật: jl_fmtMm → parseParm ((float)atof) → moveTo (long)(mm × bước/mm)
          char txt[32]; jl_fmtMm(mm, txt, sizeof(txt));
          float back = (float)atof(txt);
          if (!ok || (long)(back * spm) != target) {
            if (bad < 5) printf("FAIL axis=%c pos=%ld delta=%g target=%ld mm=%.9g\n", axis ? 'Y' : 'X', pos, (double)d, target, (double)mm);
            bad++;
          }
          checked++;
        }
      }
    }
    // delta không hữu hạn / quá lớn phải bị từ chối (NaN lọt qua mọi so sánh khoảng)
    const float badDeltas[] = { NAN, -NAN, INFINITY, -INFINITY, 1e30f, -1e30f };
    long rejected = 0;
    for (float d : badDeltas) {
      long tg;
      if (!jl_jogTarget(0, d, STEPS_PER_MM_X, &tg)) rejected++;
      else { printf("FAIL jog nhan delta %g\n", (double)d); bad++; }
    }
    printf("jog checked=%ld bad=%ld rejected_nonfinite=%ld\n", checked, bad, rejected);
    return bad ? 1 : 0;
  } else return 2;
  return 0;
}
