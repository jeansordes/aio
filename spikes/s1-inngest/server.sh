#!/usr/bin/env bash
# Démarre le serveur Inngest auto-hébergé (SQLite + Redis en mémoire avec snapshots).
cd "$(dirname "$0")"
exec ./node_modules/.bin/inngest start --host 127.0.0.1 --sqlite-dir ./data ${INNGEST_REDIS:+--redis-uri $INNGEST_REDIS} \
  --event-key spike-event-key --signing-key "$(cat .signing-key)"
