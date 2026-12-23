#!/bin/bash
# Keeps tonight's crew running without anyone watching, and does real plug-pulls on its own:
# a kill -9 while the Gatekeeper waits for SonarQube (wait_for_gate), then a restart. The crew
# resumes from its last saved step. If the crew dies for any other reason it is restarted too,
# up to MAX_RESTARTS times. Everything the supervisor does is written to SUPERVISOR_LOG.
#
#   caffeinate -dimsu scripts/night-supervisor.sh
#
# It adopts a crew that is already running, or starts one.
set -u
cd "$(dirname "$0")/.."

NIGHT=${NIGHT:-2026-12-22}
LOG="runs/night-shift-$NIGHT.log"
SUPERVISOR_LOG="runs/supervisor-$NIGHT.txt"
CREW_OUTPUT="runs/crew-output-$NIGHT.txt"
KILLS_WANTED=${KILLS_WANTED:-1}
MAX_RESTARTS=${MAX_RESTARTS:-5}
export NIGHT_BUDGET_USD=${NIGHT_BUDGET_USD:-50}

kills=0
restarts=0
CREW=""

note() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" | tee -a "$SUPERVISOR_LOG"; }
count() { grep -c "$1" "$LOG" 2>/dev/null || true; }
finished() { tail -n 3 "$LOG" 2>/dev/null | grep -q 'event=finish'; }

start_crew() {
  node src/index.js >>"$CREW_OUTPUT" 2>&1 &
  CREW=$!
  note "started the crew, pid=$CREW, NIGHT_BUDGET_USD=$NIGHT_BUDGET_USD"
}

CREW=$(pgrep -f "node src/index.js" | head -n 1)
if [ -n "$CREW" ]; then note "watching the crew that is already running, pid=$CREW"; else start_crew; fi
seen=$(count 'step=open_pr .*status=ok')

while true; do
  sleep 3

  if [ "$kills" -lt "$KILLS_WANTED" ]; then
    now=$(count 'step=open_pr .*status=ok')
    if [ "$now" -gt "$seen" ]; then
      seen=$now
      sleep 5
      # Still waiting for the gate: nothing has been logged since the PR was opened.
      if tail -n 1 "$LOG" | grep -q 'step=open_pr .*status=ok' && kill -0 "$CREW" 2>/dev/null; then
        pr=$(tail -n 1 "$LOG" | grep -o 'pr=[0-9]*')
        note "plug-pull: kill -9 pid=$CREW during wait_for_gate ($pr)"
        kill -9 "$CREW"
        kills=$((kills + 1))
        sleep 3
        start_crew
        continue
      fi
    fi
  fi

  if ! kill -0 "$CREW" 2>/dev/null; then
    if finished; then
      note "the crew finished the night: $(tail -n 3 "$LOG" | grep 'event=finish' | cut -c1-160)"
      exit 0
    fi
    restarts=$((restarts + 1))
    if [ "$restarts" -gt "$MAX_RESTARTS" ]; then
      note "the crew stopped $restarts times without finishing; giving up. Last log line: $(tail -n 1 "$LOG" | cut -c1-200)"
      exit 1
    fi
    note "the crew stopped without finishing (restart $restarts of $MAX_RESTARTS); restarting"
    sleep 10
    start_crew
  fi
done
