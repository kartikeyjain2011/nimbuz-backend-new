#!/usr/bin/env python3
"""Writes dashboard.json next to this file. Edit the panels here, not in the JSON.
Every API process reports the same sessions, so numbers are taken with max by (…), never sum."""
import json, os
DS = {"type": "prometheus", "uid": "grafanacloud-prom"}
E = 'environment="$environment"'
panels, y = [], 0

def q(expr, legend="", instant=False, ref="A", table=False):
    return {"datasource": DS, "expr": expr, "legendFormat": legend or "__auto", "refId": ref, "instant": instant, "range": not instant, "format": "table" if table else "time_series"}

def add(kind, title, targets, w, h, x, unit="none", desc="", fc=None, options=None, **extra):
    d = {"unit": unit, "color": {"mode": "palette-classic"} if kind == "timeseries" else {"mode": "fixed", "fixedColor": "text"}}
    if kind == "timeseries": d["custom"] = {"lineWidth": 2, "fillOpacity": 8, "showPoints": "never", "spanNulls": 60000}
    d.update(fc or {})
    o = {"legend": {"displayMode": "list", "placement": "bottom"}, "tooltip": {"mode": "multi"}} if kind == "timeseries" else {"reduceOptions": {"calcs": ["lastNotNull"]}, "colorMode": "value", "graphMode": "none"} if kind == "stat" else {}
    panels.append({"id": len(panels) + 1, "type": kind, "title": title, "description": desc, "datasource": DS, "targets": targets, "gridPos": {"x": x, "y": y, "w": w, "h": h}, "fieldConfig": {"defaults": d, "overrides": extra.pop("overrides", [])}, "options": {**o, **(options or {})}, **extra})

def row(title):
    global y
    panels.append({"id": len(panels) + 1, "type": "row", "title": title, "collapsed": False, "gridPos": {"x": 0, "y": y, "w": 24, "h": 1}, "panels": []}); y += 1

def today(t): return f'sum(max by (type) (nimbus_events_today{{{E},type=~"{t}"}})) or 0 * max(nimbus_numbers_read_timestamp_seconds{{{E}}})'
alarm = {"color": {"mode": "thresholds"}, "thresholds": {"mode": "absolute", "steps": [{"color": "green", "value": None}, {"color": "red", "value": 1}]}}

row("Right now")
for i, (t, e, d, f) in enumerate([
    ("Playing", f'count(max by (session_id) (nimbus_play_session_info{{{E},status=~"starting|running"}})) or 0 * max(nimbus_numbers_read_timestamp_seconds{{{E}}})', "Sessions that are starting or running", None),
    ("Waiting in line", f'count(max by (queue_id) (nimbus_queue_wait_seconds{{{E},status="waiting"}})) or 0 * max(nimbus_numbers_read_timestamp_seconds{{{E}}})', "", None),
    ("Free gaming PCs", f'sum(max by (region, status) (nimbus_rigs{{{E},status="free"}})) or 0 * max(nimbus_numbers_read_timestamp_seconds{{{E}}})', "", None),
    ("Sign-ups today", today("user.created"), "Since midnight in India", None),
    ("Logins today", today("auth.login"), "Since midnight in India. Only what Clerk's webhook reported", None),
    ("Sessions today", today("session.created"), "Since midnight in India", None),
    ("Crashes today", today("crash[.].*"), "Game, stream program, gaming PC or API", alarm),
    ("Tamper signals today", today("tamper[.].*"), "Forged signatures or stream passes, changed programs, wrong clocks", alarm)]):
    add("stat", t, [q(e, instant=True)], 3, 4, i * 3, desc=d, fc=f)
y += 4

row("Sessions")
cols = [("nimbus_play_started_timestamp_seconds", "B", "Started"), ("nimbus_play_ended_timestamp_seconds", "C", "Ended"), ("nimbus_play_duration_seconds", "D", "Played"), ("nimbus_play_queue_wait_seconds", "F", "Waited in line"), ("nimbus_play_connect_seconds", "G", "Until first picture"), ("nimbus_play_remaining_seconds", "H", "Time left"), ("nimbus_play_fps", "I", "FPS")]
last = lambda m: f'max by (session_id) (last_over_time({m}{{{E}}}[$__range]))'
unit = {"Started": "dateTimeAsIso", "Ended": "dateTimeAsIso", "Played": "dtdurations", "Waited in line": "dtdurations", "Until first picture": "s", "Time left": "dtdurations", "FPS": "none"}
add("table", "Sessions in the chosen time", [q(f'max by (session_id, game, title, plan, launcher, vm, status, end_reason) (last_over_time(nimbus_play_session_info{{{E}}}[$__range]))', instant=True, table=True)] + [q((f"{last(m)} * 1000" if "timestamp" in m else last(m)), instant=True, ref=r, table=True) for m, r, _ in cols], 24, 9, 0,
    desc="A session that changed state shows once per state; the last one counts",
    overrides=[{"matcher": {"id": "byName", "options": n}, "properties": [{"id": "unit", "value": u}]} for n, u in unit.items()],
    transformations=[{"id": "joinByField", "options": {"byField": "session_id", "mode": "outer"}}, {"id": "organize", "options": {"excludeByName": {**{f"Time {i}": True for i in range(1, 9)}, "Time": True, "Value #A": True, "session_id": False}, "renameByName": {**{f"Value #{r}": n for _, r, n in cols}, "session_id": "Session", "title": "Game", "plan": "Plan", "launcher": "Launcher", "vm": "Gaming PC", "status": "State", "end_reason": "Why it ended", "game": "Game id"}}}])
y += 9
by = lambda m, extra="": f'max by (session_id) ({m}{{{E}}}) * on (session_id) group_left (title) max by (session_id, title) (nimbus_play_session_info{{{E}}}){extra}'

row("Picture that reaches the player (measured in the player's browser)")
add("timeseries", "FPS", [q(by("nimbus_play_fps"), "{{title}}"), q(by("nimbus_play_target_fps"), "{{title}} (target)", ref="B")], 8, 8, 0, desc="Frames that arrived per second, over about 10 s")
add("timeseries", "Ping", [q(by("nimbus_play_ping_ms"), "{{title}}")], 8, 8, 8, "ms")
add("timeseries", "Packets lost", [q(by("nimbus_play_loss_percent"), "{{title}}")], 8, 8, 16, "percent")
y += 8
add("timeseries", "Bitrate", [q(by("nimbus_play_bitrate_kbps"), "{{title}}")], 12, 7, 0, "Kbits")
add("timeseries", "What the stream program is set to", [q('max by (vm) (nimbus_video_framerate_fps{job="rig-stream",environment="$environment"})', "{{vm}}: target FPS"), q('max by (vm) (nimbus_sessions_active{job="rig-stream",environment="$environment"})', "{{vm}}: viewers connected", ref="B")], 12, 7, 12, desc="Targets of the encoder, not what the player gets")
y += 7

row("Gaming PC")
add("timeseries", "Processor", [q(f'max by (vm) (nimbus_rig_cpu_percent{{{E}}})', "{{vm}}"), q('sum by (vm) (rate(kubevirt_vmi_cpu_usage_seconds_total{environment="$environment"}[5m]))', "{{vm}}: cores in use (KubeVirt)", ref="B")], 8, 8, 0, desc="Percent of all cores. The second line is measured by the cluster and counts whole cores", overrides=[{"matcher": {"id": "byRegexp", "options": "/cores/"}, "properties": [{"id": "unit", "value": "none"}, {"id": "custom.axisPlacement", "value": "right"}]}], unit="percent")
add("timeseries", "Graphics card", [q(f'max by (vm) (nimbus_rig_gpu_percent{{{E}}}) or max by (vm) (nimbus_card_pc_use_percent{{{E}}})', "{{vm}}: GPU"), q(f'max by (vm) (nimbus_rig_encoder_percent{{{E}}}) or max by (vm) (nimbus_card_pc_encoder_percent{{{E}}})', "{{vm}}: video encoder", ref="B")], 8, 8, 8, "percent")
add("timeseries", "Graphics memory", [q(f'max by (vm) (nimbus_rig_gpu_memory_mib{{{E}}}) or max by (vm) (nimbus_card_pc_memory_mib{{{E}}})', "{{vm}}: used"), q(f'max by (vm) (nimbus_rig_gpu_memory_total_mib{{{E}}})', "{{vm}}: there is", ref="B")], 8, 8, 16, "mbytes")
y += 8

row("Queue and activity")
add("timeseries", "Waiting time of everyone in line", [q(f'max by (queue_id, game) (nimbus_queue_wait_seconds{{{E}}})', "{{game}}")], 12, 8, 0, "dtdurations")
add("bargauge", "Everything that happened today", [q(f'sort_desc(max by (type) (nimbus_events_today{{{E}}}))', "{{type}}", instant=True)], 12, 8, 12, desc="The activity log since midnight in India", options={"displayMode": "basic", "orientation": "horizontal", "reduceOptions": {"calcs": ["lastNotNull"]}})

# One for the live system and one for a developer's Mac, each fixed to its site: with a switch on one dashboard somebody
# sooner or later takes the numbers of a Mac for those of the players
HERE = os.path.dirname(os.path.abspath(__file__))
for uid, title, site, file, about, tags in (
    ("nimbus-play", "Nimbuz live: every session", "production", "dashboard.json", 'Each session of the live system on its own, for support. Whether everything works is on "Nimbuz live: is everything working?"', ["live"]),
    ("nimbus-play-local", "Localhost only: every session", "local", "dashboard-local.json", "NOT the live system: what a developer's Mac measures", ["localhost"])):
    out = {"uid": uid, "title": title, "description": about, "tags": tags, "timezone": "Asia/Kolkata", "schemaVersion": 39, "refresh": "1m", "time": {"from": "now-6h", "to": "now"}, "panels": json.loads(json.dumps(panels).replace("$environment", site)), "templating": {"list": []}}
    json.dump(out, open(os.path.join(HERE, file), "w"), indent=2, ensure_ascii=False)
    print(file, len(panels), "panels")
