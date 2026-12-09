#!/bin/sh
# Stop hook for Pi-spawned agy subagents. This plugin is shared by every agy
# surface (CLI, IDE, Antigravity), so it must stay inert outside Pi launches.
if [ -z "${PI_AGY_SENTINEL:-}" ]; then
  printf '{}\n'
  exit 0
fi
exec python3 "$(dirname "$0")/on-stop.py"
