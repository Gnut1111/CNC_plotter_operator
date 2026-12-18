# Dùng: source ~/CNC_plotter_operator/cnc.sh
# Lệnh: cnc-start | cnc-stop | cnc-tunnel | cnc-up | cnc-sim | cnc-status | cnc-log

CNC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CNC_RUN="${TMPDIR:-/tmp}/cnc-plotter"
mkdir -p "$CNC_RUN"

_cnc_alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }

cnc-start() {
  if _cnc_alive "$CNC_RUN/server.pid"; then echo "Server đang chạy (pid $(cat "$CNC_RUN/server.pid"))"; return; fi
  # Chỉ đưa riêng lệnh node ra nền để $! là PID của node, không phải của shell bọc ngoài.
  (cd "$CNC_DIR/server" || exit; nohup node src/index.js >"$CNC_RUN/server.log" 2>&1 & echo $! >"$CNC_RUN/server.pid")
  sleep 3
  if _cnc_alive "$CNC_RUN/server.pid"; then echo "Server: http://127.0.0.1:3000"
  else echo "Server không lên được:"; grep -v Warning "$CNC_RUN/server.log" | tail -5; fi
}

cnc-tunnel() {
  if _cnc_alive "$CNC_RUN/tunnel.pid"; then echo "Tunnel đang chạy:"; grep -o 'https://[a-z0-9-]*\.trycloudflare.com' "$CNC_RUN/tunnel.log" | head -1; return; fi
  : >"$CNC_RUN/tunnel.log"
  nohup cloudflared tunnel --protocol http2 --url http://127.0.0.1:3000 >"$CNC_RUN/tunnel.log" 2>&1 &
  echo $! >"$CNC_RUN/tunnel.pid"
  local url
  for _ in $(seq 20); do
    url=$(grep -o 'https://[a-z0-9-]*\.trycloudflare.com' "$CNC_RUN/tunnel.log" | head -1)
    [ -n "$url" ] && break; sleep 1
  done
  echo "Link: ${url:-chưa có, xem cnc-log}"
  echo "(Đợi khoảng 30 giây rồi mới mở, để DNS kịp cập nhật)"
}

# Token MQTT của sim-01 cố định (sim-01-token, hoặc SIM_TOKEN); đọc từ CSDL để khớp nếu đã đặt riêng.
_cnc_sim_token() {
  [ -n "$SIM_TOKEN" ] && { echo "$SIM_TOKEN"; return; }
  (cd "$CNC_DIR/server" && node -e '
    const { DatabaseSync } = require("node:sqlite");
    const row = new DatabaseSync("data/cnc.db", { readOnly: true }).prepare("SELECT token FROM machines WHERE id = ?").get("sim-01");
    process.stdout.write(row ? row.token : "sim-01-token");
  ' 2>/dev/null)
}

# Máy giả lập sim-01.
cnc-sim() {
  if _cnc_alive "$CNC_RUN/sim.pid"; then echo "Giả lập đang chạy (pid $(cat "$CNC_RUN/sim.pid"))"; return; fi
  local token; token="$(_cnc_sim_token)"
  (cd "$CNC_DIR/simulator" || exit; nohup node sim.js --id sim-01 --token "$token" >"$CNC_RUN/sim.log" 2>&1 & echo $! >"$CNC_RUN/sim.pid")
  sleep 2
  if _cnc_alive "$CNC_RUN/sim.pid"; then echo "Giả lập sim-01 đang chạy"; else echo "Giả lập không lên được:"; tail -5 "$CNC_RUN/sim.log"; fi
}

cnc-up() { cnc-start && cnc-tunnel; }

# Tắt server, giả lập, tunnel. Cũng dọn tiến trình chạy tay (không có file pid), nhưng chỉ
# tiến trình có đúng dòng lệnh của dự án này, không đụng tiến trình khác.
_cnc_kill_match() { # $1 = tên hiển thị, $2 = chuỗi cần có trong dòng lệnh
  local d pid
  for d in /proc/[0-9]*; do
    pid=${d#/proc/}
    [ "$pid" = "$$" ] && continue
    if tr '\0' ' ' <"$d/cmdline" 2>/dev/null | grep -q -- "^$2"; then
      kill "$pid" && echo "Đã tắt $1 (pid $pid)"
    fi
  done
}

cnc-stop() {
  local n
  for n in sim tunnel server; do
    if _cnc_alive "$CNC_RUN/$n.pid"; then kill "$(cat "$CNC_RUN/$n.pid")"; echo "Đã tắt $n"; fi
    rm -f "$CNC_RUN/$n.pid"
  done
  _cnc_kill_match server "node src/index.js"
  _cnc_kill_match sim "node sim.js --id"
  _cnc_kill_match tunnel "cloudflared tunnel .*--url http://127.0.0.1:3000"
}
alias cnc-down=cnc-stop

cnc-status() {
  _cnc_alive "$CNC_RUN/server.pid" && echo "server: chạy (pid $(cat "$CNC_RUN/server.pid"))" || echo "server: tắt"
  _cnc_alive "$CNC_RUN/sim.pid" && echo "sim: chạy (pid $(cat "$CNC_RUN/sim.pid"))" || echo "sim: tắt"
  if _cnc_alive "$CNC_RUN/tunnel.pid"; then
    echo "tunnel: chạy  $(grep -o 'https://[a-z0-9-]*\.trycloudflare.com' "$CNC_RUN/tunnel.log" | head -1)"
  else echo "tunnel: tắt"; fi
}

cnc-log() { tail -n "${1:-30}" "$CNC_RUN/server.log"; }
