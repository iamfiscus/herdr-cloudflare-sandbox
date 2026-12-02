#!/usr/bin/env bash
# Record a herdr-cf-sandbox swarm dry run, end to end, with no human at the keyboard.
#
#   1. asciinema records a headless terminal running `herdr --session cfswarm`
#   2. this script drives herdr from outside through its CLI (same socket the TUI uses):
#      shows the plan, then invokes the plugin's `swarm` action exactly as a keybinding would
#   3. an observer snapshots `herdr agent list` + `herdr pane list` every 2s, which records
#      what herdr itself believed about the remote agents, not just what we told it
#   4. when the run ends: show RESULTS.md, stop the session, render .cast -> .gif -> .mp4
#
# Isolation: herdr runs under a throwaway HOME (/tmp/cfsw) so your saved machines,
# sessions and keybindings never appear on screen. The path is short on purpose: herdr's
# session socket lives under $HOME and macOS caps socket paths at 103 bytes.
#
# Usage: demo/record.sh [spec-in-textkit]   (default: .herdr-swarm.json)
# Needs: herdr, asciinema 3, agg, ffmpeg, and the control Worker running (npm run dev).
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
SPEC="${1:-.herdr-swarm.json}"
SESSION=cfswarm
DEMO_HOME=/tmp/cfsw
OUT="$REPO/demo/out"
STAMP="$(date +%Y%m%d-%H%M%S)"
CAST="$OUT/swarm-$STAMP.cast"
export HERDR_CF_RUNS_DIR="$REPO/runs/dryrun"
export PATH="$REPO/bin:$PATH"   # herdr server + plugin actions inherit this: panes show plain `cf-box`
export HERDR_CF_SWARM_SPEC="$SPEC"   # the swarm action reads it, so the recorded run uses $SPEC too
mkdir -p "$OUT" "$HERDR_CF_RUNS_DIR" "$DEMO_HOME"

h() { HOME="$DEMO_HOME" herdr --session "$SESSION" "$@"; }
log() { printf '[record %s] %s\n' "$(date +%H:%M:%S)" "$*" | tee -a "$OUT/record-$STAMP.log" >&2; }

# Isolated home: plugin linked, first-run welcome off, minimal prompt, cf-box on PATH.
mkdir -p "$DEMO_HOME/.config/herdr"
echo 'onboarding = false' > "$DEMO_HOME/.config/herdr/config.toml"
HOME="$DEMO_HOME" herdr plugin link "$REPO" >/dev/null
cat > "$DEMO_HOME/.zshrc" <<EOF
PROMPT='%F{cyan}%1~%f %F{green}❯%f '
export PATH="$REPO/bin:\$PATH"
export HERDR_CF_RUNS_DIR="$HERDR_CF_RUNS_DIR"
EOF

curl -fsS -m 3 "${CF_BOX_URL:-http://127.0.0.1:8799}/health" >/dev/null || { log "control Worker is not running (npm run dev)"; exit 1; }
HOME="$DEMO_HOME" herdr session stop "$SESSION" >/dev/null 2>&1 || true
HOME="$DEMO_HOME" herdr session delete "$SESSION" >/dev/null 2>&1 || true

log "recording -> $CAST"
(
  cd "$REPO/examples/textkit"
  HOME="$DEMO_HOME" SHELL=/bin/zsh asciinema rec --headless --window-size 200x52 --overwrite -q \
    -t "herdr-cf-sandbox: swarm dry run" -c "herdr --session $SESSION" "$CAST"
) &
REC_PID=$!

for _ in $(seq 1 50); do h pane list >/dev/null 2>&1 && break; sleep 0.2; done
PANE="$(h pane list | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result.panes[0].pane_id))')"
log "herdr up, first pane $PANE"
sleep 1.5

# --- act 1: what is about to happen -------------------------------------------------
h pane run "$PANE" "clear; cf-box health && cf-box swarm $SPEC --plan" >/dev/null
sleep 6

# --- observer: what herdr itself sees -----------------------------------------------
OBS="$HERDR_CF_RUNS_DIR/herdr-observer-$STAMP.jsonl"
(
  while :; do
    printf '{"ts":"%s","agents":%s,"panes":%s}\n' "$(date -u +%FT%TZ)" \
      "$(h agent list 2>/dev/null | tr -d '\n' || echo null)" \
      "$(h pane list 2>/dev/null | tr -d '\n' || echo null)" >> "$OBS"
    sleep 2
  done
) &
OBS_PID=$!

# --- act 2: the plugin action, exactly as a keybinding would invoke it ---------------
before="$(ls "$HERDR_CF_RUNS_DIR" | grep -v observer || true)"
h plugin action invoke swarm --plugin oss.herdr-cf-sandbox >/dev/null
log "swarm action invoked"

RUN_DIR=""
for _ in $(seq 1 600); do
  now="$(ls "$HERDR_CF_RUNS_DIR" | grep -v observer || true)"
  RUN_DIR="$(comm -13 <(echo "$before" | sort) <(echo "$now" | sort) | head -1)"
  [[ -n "$RUN_DIR" && -f "$HERDR_CF_RUNS_DIR/$RUN_DIR/run.jsonl" ]] && grep -q '"run.end"' "$HERDR_CF_RUNS_DIR/$RUN_DIR/run.jsonl" && break
  sleep 1
done
log "run finished: $RUN_DIR"
sleep 6   # let the last pane updates and the herdr notification land on screen
kill "$OBS_PID" 2>/dev/null || true
mv "$OBS" "$HERDR_CF_RUNS_DIR/$RUN_DIR/herdr-observer.jsonl"

# --- act 3: the results, back in the first tab --------------------------------------
TAB1="$(h tab list | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result.tabs[0].tab_id))')"
h tab focus "$TAB1" >/dev/null
h pane run "$PANE" "clear; sed -n '1,40p' $HERDR_CF_RUNS_DIR/$RUN_DIR/RESULTS.md" >/dev/null
sleep 10

HOME="$DEMO_HOME" herdr session stop "$SESSION" >/dev/null 2>&1 || true
wait "$REC_PID" 2>/dev/null || true
cp "$CAST" "$HERDR_CF_RUNS_DIR/$RUN_DIR/screen.cast"

# --- render --------------------------------------------------------------------------
log "rendering"
agg --font-size 13 --idle-time-limit 3 --speed 1.5 --theme monokai "$CAST" "$OUT/swarm-$STAMP.gif" >/dev/null 2>&1
ffmpeg -loglevel error -y -i "$OUT/swarm-$STAMP.gif" -movflags faststart -pix_fmt yuv420p \
  -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" "$OUT/swarm-$STAMP.mp4"
log "video: $OUT/swarm-$STAMP.mp4"
log "run:   $HERDR_CF_RUNS_DIR/$RUN_DIR"
echo "$HERDR_CF_RUNS_DIR/$RUN_DIR"
