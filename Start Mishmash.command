#!/bin/bash
# Double-click me on a Mac to start Mishmash.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Mishmash needs Node.js (version 18 or newer). Get it from https://nodejs.org and try again."
  read -r -p "Press Return to close."
  exit 1
fi
node server.js
