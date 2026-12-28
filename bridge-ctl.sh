#!/usr/bin/env bash
# Control Proton Mail Bridge (headless core binary) for the proton-mail-mcp connector.
# Uses /usr/lib/protonmail/bridge/bridge directly, not the protonmail-bridge GUI wrapper.
# Never prints credentials. Sign-in is done once, interactively, with: bridge-ctl.sh cli
set -u

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DIR="$SCRIPT_DIR"
BRIDGE="/usr/lib/protonmail/bridge/bridge"
LOG="$DIR/bridge.log"
PIDFILE="$DIR/bridge.pid"
IMAP_PORT=1143
SMTP_PORT=1025
WAIT_SECS=15

# True if something is listening on 127.0.0.1:<port> (or on all interfaces).
port_listening() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq "^(127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\*|\\[::\\]):${port}\$"
  else
    timeout 2 bash -c "exec 3<>/dev/tcp/127.0.0.1/${port}" 2>/dev/null
  fi
}

port_state() { if port_listening "$1"; then echo "listening"; else echo "not listening"; fi; }

# Echoes the running Bridge PID (from pidfile, else any bridge --noninteractive process), or nothing.
running_pid() {
  local pid=""
  if [[ -f "$PIDFILE" ]]; then
    pid="$(tr -dc '0-9' < "$PIDFILE")"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "protonmail/bridge/bridge"; then
      echo "$pid"; return 0
    fi
  fi
  pid="$(pgrep -u "$(id -u)" -f "^/usr/lib/protonmail/bridge/bridge .*--noninteractive" | head -n1)"
  [[ -n "$pid" ]] && echo "$pid"
  return 0
}

report_ports() {
  echo "IMAP 127.0.0.1:$IMAP_PORT: $(port_state "$IMAP_PORT")"
  echo "SMTP 127.0.0.1:$SMTP_PORT: $(port_state "$SMTP_PORT")"
}

cmd_start() {
  local pid
  pid="$(running_pid)"
  if [[ -n "$pid" ]]; then
    echo "Bridge already running (PID $pid)."
    echo "$pid" > "$PIDFILE"
    report_ports
    port_listening "$IMAP_PORT" && port_listening "$SMTP_PORT"
    return $?
  fi
  if [[ ! -x "$BRIDGE" ]]; then
    echo "Bridge binary not found or not executable: $BRIDGE" >&2
    return 1
  fi
  if port_listening "$IMAP_PORT" || port_listening "$SMTP_PORT"; then
    echo "Port $IMAP_PORT or $SMTP_PORT is already in use by another process; not starting Bridge." >&2
    report_ports
    return 1
  fi
  rm -f "$PIDFILE"
  echo "----- $(date '+%Y-%m-%d %H:%M:%S %Z') starting bridge --noninteractive -----" >> "$LOG"
  setsid nohup "$BRIDGE" --noninteractive >> "$LOG" 2>&1 < /dev/null &
  pid=$!
  echo "$pid" > "$PIDFILE"
  local i
  for ((i = 0; i < WAIT_SECS; i++)); do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    if port_listening "$IMAP_PORT" && port_listening "$SMTP_PORT"; then break; fi
    sleep 1
  done
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "Bridge (PID $pid) exited during startup. Last log lines:" >&2
    tail -n 15 "$LOG" >&2
    rm -f "$PIDFILE"
    report_ports
    return 1
  fi
  echo "Bridge started (PID $pid), log: $LOG"
  report_ports
  if port_listening "$IMAP_PORT" && port_listening "$SMTP_PORT"; then
    return 0
  fi
  echo "Bridge is running but IMAP/SMTP are not both listening yet (an account may not be signed in; run: $0 cli)." >&2
  return 1
}

cmd_stop() {
  local pid
  pid="$(running_pid)"
  if [[ -z "$pid" ]]; then
    echo "Bridge is not running."
    rm -f "$PIDFILE"
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null
  local i
  for ((i = 0; i < 15; i++)); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "Bridge (PID $pid) did not exit after SIGTERM; sending SIGKILL." >&2
    kill -KILL "$pid" 2>/dev/null
    sleep 1
  fi
  rm -f "$PIDFILE"
  if kill -0 "$pid" 2>/dev/null; then
    echo "Failed to stop Bridge (PID $pid)." >&2
    return 1
  fi
  echo "Bridge (PID $pid) stopped."
  return 0
}

cmd_status() {
  local pid rc=0
  pid="$(running_pid)"
  if [[ -n "$pid" ]]; then
    echo "Bridge process: running (PID $pid)"
  else
    echo "Bridge process: not running"
    rc=1
  fi
  report_ports
  if ! port_listening "$IMAP_PORT" || ! port_listening "$SMTP_PORT"; then rc=1; fi
  return $rc
}

cmd_cli() {
  if [[ -n "$(running_pid)" ]]; then
    echo "Note: the background Bridge is running; stop it first ($0 stop) if the CLI reports the app is already running." >&2
  fi
  exec "$BRIDGE" --cli
}

case "${1:-}" in
  start)  cmd_start ;;
  stop)   cmd_stop ;;
  status) cmd_status ;;
  cli)    cmd_cli ;;
  *) echo "Usage: $0 {start|stop|status|cli}" >&2; exit 2 ;;
esac
