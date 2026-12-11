#!/bin/bash
# Quick API smoke test: starts the server on a temp DB, exercises the main routes, stops it.
cd "$(dirname "$0")"
rm -f /tmp/cs_test.db*
DB_FILE=/tmp/cs_test.db PORT=3111 JWT_SECRET=x node server.js > /tmp/cs_srv.log 2>&1 &
SP=$!
sleep 2
B=http://localhost:3111/api
J='content-type: application/json'
jget(){ python3 -c "import sys,json;print(json.load(sys.stdin)$1)"; }

T=$(curl -s -XPOST $B/auth/register -H "$J" -d '{"username":"tester","password":"secret1","locality":"HSR Layout"}' | jget '["token"]')
H="Authorization: Bearer $T"
echo "--- duplicate username (expect 409 msg)"; curl -s -XPOST $B/auth/register -H "$J" -d '{"username":"TESTER","password":"secret1"}'; echo
echo "--- wrong password (expect error)"; curl -s -XPOST $B/auth/login -H "$J" -d '{"username":"tester","password":"nope"}'; echo
echo "--- no token (expect error)"; curl -s $B/bootstrap; echo
echo "--- mark going"; curl -s -XPOST $B/events/2/status -H "$H" -H "$J" -d '{"status":"go"}' | head -c 400; echo
echo "--- invalid status (expect error)"; curl -s -XPOST $B/events/2/status -H "$H" -H "$J" -d '{"status":"x"}'; echo
echo "--- save place 3 / missing event 99"; curl -s -XPUT $B/saves/place/3 -H "$H"; curl -s -XPUT $B/saves/event/99 -H "$H"; echo
echo "--- follow user 1 / nonexistent 600"; curl -s -XPUT $B/follows/1 -H "$H"; curl -s -XPUT $B/follows/600 -H "$H"; echo
echo "--- interests"; curl -s -XPUT $B/me/interests -H "$H" -H "$J" -d '{"interests":["Tech","Music"]}'; echo
echo "--- patch me"; curl -s -XPATCH $B/me -H "$H" -H "$J" -d '{"mode":"away","atEvent":2,"shareStats":true}'; echo
echo "--- heartbeat x2 then activity"; curl -s -XPOST $B/heartbeat -H "$H"; sleep 2; curl -s -XPOST $B/heartbeat -H "$H"; curl -s $B/activity -H "$H"; echo
echo "--- create event"; curl -s -XPOST $B/events -H "$H" -H "$J" -d '{"title":"Test Jam","category":"Music","venue":"Hive Cafe","locality":"HSR Layout","startsAt":"2026-12-13T18:00","fee":50,"description":"hi"}' | head -c 300; echo
echo "--- bootstrap"; curl -s $B/bootstrap -H "$H" | python3 -c 'import sys,json;d=json.load(sys.stdin);print({k:(len(v) if isinstance(v,list) else "obj") for k,v in d.items()});print(d["me"]);print([(p["n"],p["presence"],p["seen"],p["following"]) for p in d["people"]]);print(d["feed"][:2])'
AT=$(curl -s -XPOST $B/auth/login -H "$J" -d '{"username":"tinydino","password":"TinyDino@123"}' | jget '["token"]')
echo "--- aarav social"; curl -s $B/social -H "Authorization: Bearer $AT" | head -c 300; echo
echo "--- aarav notifications"; curl -s $B/notifications -H "Authorization: Bearer $AT"; echo
echo "--- tester as seen by aarav (expect away + at event + stats)"; curl -s $B/people -H "Authorization: Bearer $AT" | python3 -c 'import sys,json;print([(p["n"],p["presence"],p["atTitle"],p["stats"]) for p in json.load(sys.stdin) if p["n"]=="tester"])'
curl -s -XPOST $B/auth/logout -H "$H" > /dev/null
echo "--- after logout (expect offline)"; curl -s $B/people -H "Authorization: Bearer $AT" | python3 -c 'import sys,json;print([(p["n"],p["presence"],p["seen"]) for p in json.load(sys.stdin) if p["n"]=="tester"])'
echo "--- delete seed event (expect 403)"; curl -s -XDELETE $B/events/1 -H "$H"; echo
kill $SP
