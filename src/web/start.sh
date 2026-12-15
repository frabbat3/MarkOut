#!/usr/bin/env bash
set -e

cd "$(dirname "$0")"

# Se node_modules non esiste, installa le dipendenze
if [ ! -d "node_modules" ]; then
  echo "📦 Installing dependencies..."
  npm install
fi

MODE="${1:-build}"
DEBUG_FLAG="${2:-}"

if [ "$DEBUG_FLAG" = "--debug" ] || [ "$DEBUG_FLAG" = "debug" ]; then
  export VITE_DEBUG=true
  echo "🐞 DEBUG mode ON"
fi

case "$MODE" in
  dev)
    echo "🚀 Starting MarkOut dev server..."
    npm run dev -- --port 8080 --host
    ;;
  preview)
    echo "🚀 Starting preview server (production)..."
    npm run preview -- --port 8080 --host
    ;;
  build)
    echo "🏗️  Production build..."
    npm run build
    echo "🚀 Starting preview server..."
    npm run preview -- --port 8080 --host
    ;;
  *)
    echo "❌ Unknown mode: $MODE"
    echo "Usage: start.sh [dev|preview|build] [debug|--debug]"
    exit 1
    ;;
esac
