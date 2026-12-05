#!/bin/sh
# Record one scenario on the wire, through the Go bridge:
#   browser -> agui-tap (:port+1000) -> harness-ui (:port) -> acp-tap -> agent
# usage: [CWD=dir] [MCP="name command args..."] [SERVE="name command args..."] [SERVE2="..."] [LOCAL=1] [AUTH=method] record.sh <scenario> <port> <agent command...>
# Point the app at http://localhost:<port+1000>. Output: <scenario>/{agui,acp}.jsonl
T=$(cd "$(dirname "$0")" && pwd)  # this kit
G=$T/..                           # the Go module
NAME=$1; PORT=$2; shift 2
D=$T/$NAME; TAP=$((PORT + 1000))
P="harness-ui -addr :$PORT |agui-tap.mjs $TAP "
(cd $G && go build -o $T/.harness-ui ./cmd/harness-ui) || exit 1
pkill -f "$P"; while pgrep -f "$P" >/dev/null; do sleep 0.1; done  # old bridge and tap gone
for p in $PORT $TAP; do  # another session's bridge on the port would get this recording's traffic
  if lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null 2>&1; then echo "port $p is in use: pick another" >&2; exit 1; fi
done
rm -rf "$D" && mkdir -p "$D"
nohup $T/.harness-ui -addr :$PORT -cwd "${CWD:-$PWD}" ${MCP:+-mcp "$MCP"} ${SERVE:+-mcp-serve "$SERVE"} ${SERVE2:+-mcp-serve "$SERVE2"} ${LOCAL:+-local} ${AUTH:+-auth "$AUTH"} -- node $T/acp-tap.mjs $D/acp.jsonl "$@" >/dev/null 2>&1 &
nohup node $T/agui-tap.mjs $TAP http://127.0.0.1:$PORT $D/agui.jsonl >/dev/null 2>&1 &
until curl -s localhost:$TAP/agent/health >/dev/null; do sleep 0.1; done  # bridge and tap up
: > $D/agui.jsonl  # drop the health checks above
echo "recording $NAME on :$TAP"
