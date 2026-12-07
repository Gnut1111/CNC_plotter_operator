/* Kiểu dữ liệu của state machine MQTT. Để trong header (include ở đầu .ino) vì Arduino tự
   sinh prototype cho mọi hàm và đặt lên đầu file, trước chỗ khai báo kiểu trong .ino. */
#pragma once
#include <stdint.h>

/* state theo docs/mqtt-protocol.md §5 (OFFLINE chỉ có trong LWT, WAIT_PAPER chưa dùng) */
enum MState : uint8_t { ST_BOOT = 0, ST_HOMING, ST_IDLE, ST_RECEIVING, ST_READY, ST_DRAWING, ST_PAUSED, ST_ERROR };

/* Lệnh từ cnc/<id>/cmd (và thông báo nội bộ "nhận đủ file") gửi sang smTask */
enum CtlType : uint8_t { CTL_START_JOB, CTL_PAUSE, CTL_RESUME, CTL_CANCEL, CTL_HOME, CTL_RX_DONE, CTL_OTHER };
struct CtlMsg {
  uint8_t  type;
  bool     hasJobId;
  bool     startOk;          // START_JOB đủ size / chunks / crc32
  uint32_t jobId, size, chunks, crc;
  char     name[20];         // tên lệnh (để báo CMD_REJECTED)
};

/* Việc vòng vẽ phải làm sau khi xử lý lệnh / lỗi xếp dòng */
enum JobAct : uint8_t { ACT_NONE = 0, ACT_PAUSE, ACT_CANCEL, ACT_LOCAL_STOP, ACT_FAULT };
