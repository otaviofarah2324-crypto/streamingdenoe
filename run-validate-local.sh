#!/bin/bash
cd "$(dirname "$0")/.."
node test/mock-upstream.mjs > /tmp/mock.log 2>&1 &
npx wrangler dev worker.js --port 8787 --var NOE_ALLOW_PRIVATE:1 --compatibility-date 2025-09-01 --persist-to /tmp/p1 --inspector-port 9229 > /tmp/wr1.log 2>&1 &
npx wrangler dev worker.js --port 8788 --compatibility-date 2025-09-01 --persist-to /tmp/p2 --inspector-port 9230 > /tmp/wr2.log 2>&1 &
for i in $(seq 1 90); do curl -s -o /dev/null http://127.0.0.1:8787/ && curl -s -o /dev/null http://127.0.0.1:8788/ && break; sleep 1; done
node validate-streamingdenoe.mjs --worker=http://127.0.0.1:8787 --ssrf-worker=http://127.0.0.1:8788 --html-url=http://127.0.0.1:9100/frame.html "$@"
code=$?
kill %1 %2 %3 2>/dev/null; pkill -f workerd 2>/dev/null; exit $code
