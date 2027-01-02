#!/usr/bin/env python3
"""Writes traffic-dashboard.json next to this file. Edit the panels here, not in the JSON.
Now = Prometheus (every API process says the same: max by, then sum). History = "TrafficPeriod" in Postgres, where the peaks are exact."""
import json, os
PROM, PG, ML = {"type": "prometheus", "uid": "grafanacloud-prom"}, {"type": "grafana-postgresql-datasource", "uid": "nimbus-traffic"}, {"type": "prometheus", "uid": "grafanacloud-ml-metrics"}
E, ENV = 'environment="$environment"', "\"environment\" = '$environment' and \"dimension\" = 'all'"
IST = "\"start\" at time zone 'Asia/Kolkata'"
panels, y = [], 0
def prom(expr, legend="", ref="A", instant=False, ds=PROM): return {"datasource": ds, "expr": expr, "legendFormat": legend or "__auto", "refId": ref, "instant": instant, "range": not instant}
def sql(text, ref="A", fmt="table"): return {"datasource": PG, "rawSql": text, "rawQuery": True, "editorMode": "code", "format": fmt, "refId": ref}
def add(kind, title, targets, w, h, x, unit="none", desc="", options=None, defaults=None, overrides=None, ds=None):
    d = {"unit": unit}
    if kind == "timeseries": d |= {"color": {"mode": "palette-classic"}, "custom": {"lineWidth": 2, "fillOpacity": 10, "showPoints": "auto"}}
    if kind == "barchart": d |= {"color": {"mode": "palette-classic"}, "custom": {"fillOpacity": 80}}
    d |= defaults or {}
    o = {"timeseries": {"legend": {"displayMode": "list", "placement": "bottom"}, "tooltip": {"mode": "multi"}}, "stat": {"reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False}, "colorMode": "value", "graphMode": "none"}, "barchart": {"legend": {"displayMode": "list", "placement": "bottom"}, "xTickLabelSpacing": 0}}.get(kind, {})
    panels.append({"id": len(panels) + 1, "type": kind, "title": title, "description": desc, "datasource": ds or targets[0]["datasource"], "targets": targets, "gridPos": {"x": x, "y": y, "w": w, "h": h}, "fieldConfig": {"defaults": d, "overrides": overrides or []}, "options": {**o, **(options or {})}})
def row(t):
    global y
    panels.append({"id": len(panels) + 1, "type": "row", "title": t, "collapsed": False, "gridPos": {"x": 0, "y": y, "w": 24, "h": 1}, "panels": []}); y += 1
def people(s): return f'sum(max by (state, region) (nimbus_traffic_people{{{E},state=~"{s}"}}))'
def machines(s): return f'sum(max by (state, region) (nimbus_traffic_machines{{{E},state="{s}"}}))'

row("Right now")
for i, (t, e, d) in enumerate([("People online", people(".+"), "Waiting, called, starting or playing. Test players are left out"), ("Playing", people("playing"), ""), ("Waiting for a machine", people("waiting"), ""), ("Machines in use", machines("in_use"), ""), ("Machines there", machines("there"), "")]):
    add("stat", t, [prom(e, instant=True)], 4, 4, i * 4, desc=d)
add("stat", "Days of history", [sql(f'select floor(extract(epoch from now() - "firstHour") / 86400)::int as days from "TrafficState" where "environment" = \'$environment\'')], 4, 4, 20, desc="14 days for peak hours you can trust, 42 for weekdays", defaults={"color": {"mode": "thresholds"}, "thresholds": {"mode": "absolute", "steps": [{"color": "red", "value": None}, {"color": "orange", "value": 14}, {"color": "green", "value": 42}]}}); y += 4
add("timeseries", "People, live", [prom(people("playing"), "playing"), prom(people("waiting"), "waiting", "B"), prom(people("called|starting"), "called or starting", "C"), prom(machines("there"), "machines there", "D")], 24, 8, 0); y += 8

row("Peaks (exact, from the sessions themselves)")
add("timeseries", "Most people at once, per hour", [sql(f'select "start" as time, "peakOnline" as online, "peakPlaying" as playing, "peakWaiting" as waiting, "machinesMost" as "machines there" from "TrafficPeriod" where {ENV} and "unit" = \'hour\' and $__timeFilter("start") order by 1', fmt="time_series")], 16, 9, 0)
add("table", "Highest moments", [sql(f'select what, n as people, to_char(at at time zone \'Asia/Kolkata\', \'Dy DD Mon YYYY, HH12:MI:SS am\') as "when (India)" from (select distinct on (v.what) v.o, v.what, v.n, v.at from "TrafficPeriod" t, lateral (values (1, \'online\', "peakOnline", "peakOnlineAt"), (2, \'playing\', "peakPlaying", "peakPlayingAt"), (3, \'waiting\', "peakWaiting", "peakWaitingAt"), (4, \'machines in use\', "peakMachines", "peakMachinesAt")) v(o, what, n, at) where {ENV} and "unit" = \'hour\' and $__timeFilter("start") and v.n > 0 order by v.what, v.n desc, v.at) x order by o')], 8, 9, 16); y += 9
add("barchart", "Peak hours (India): average of each hour's peak", [sql(f'select to_char({IST}, \'HH24:00\') as hour, round(avg("peakOnline"), 2)::float8 as "average peak", max("peakOnline") as highest from "TrafficPeriod" where {ENV} and "unit" = \'hour\' and "complete" and $__timeFilter("start") group by 1 order by 1')], 12, 9, 0, options={"xField": "hour"})
add("table", "Peak hours by weekday (average peak, India)", [sql('select to_char(' + IST + ", 'HH24:00') as hour, " + ", ".join(f'round(avg("peakOnline") filter (where extract(isodow from {IST}) = {i + 1}), 1)::float8 as "{d}"' for i, d in enumerate(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"])) + f' from "TrafficPeriod" where {ENV} and "unit" = \'hour\' and "complete" and $__timeFilter("start") group by 1 order by 1')], 12, 9, 12, defaults={"custom": {"cellOptions": {"type": "color-background", "mode": "gradient"}}, "color": {"mode": "continuous-GrYlRd"}, "min": 0}, overrides=[{"matcher": {"id": "byName", "options": "hour"}, "properties": [{"id": "custom.cellOptions", "value": {"type": "auto"}}]}]); y += 9

row("People and time")
for i, (u, t) in enumerate([("day", "Different people per day"), ("month", "Different people per month")]):
    add("barchart", t, [sql(f'select to_char({IST}, \'{"DD Mon" if u == "day" else "Mon YYYY"}\') as "{u}", "newPlayers" as "new players", "players" - "newPlayers" as "returning players", "users" - "players" as "came, didn\'t play" from "TrafficPeriod" where {ENV} and "unit" = \'{u}\' and "end" >= $__timeFrom() and "start" <= $__timeTo() order by "start"')], 12, 8, i * 12, options={"xField": u, "stacking": "normal"}, desc="Counted once each. They can't be added up across days")
y += 8
add("timeseries", "Hours played per day", [sql(f'select "start" as time, "playedSeconds" as "played" from "TrafficPeriod" where {ENV} and "unit" = \'day\' and $__timeFilter("start") order by 1', fmt="time_series")], 8, 8, 0, "s")
add("timeseries", "Wait for a machine per day", [sql(f'select "start" as time, "waitMedian" as "half waited less than", "waitP90" as "9 of 10 waited less than", "waitLongest" as longest from "TrafficPeriod" where {ENV} and "unit" = \'day\' and $__timeFilter("start") order by 1', fmt="time_series")], 8, 8, 8, "s")
add("timeseries", "Demand that wasn't served, per day", [sql(f'select "start" as time, "refused" as "no machine", "leftWaiting" as "gave up waiting", "missedTurn" as "missed their turn", "failed" as "machine failed" from "TrafficPeriod" where {ENV} and "unit" = \'day\' and $__timeFilter("start") order by 1', fmt="time_series")], 8, 8, 16); y += 8

row("Capacity and what comes next")
add("timeseries", "Machines used against machines there", [sql(f'select "start" as time, "machineSeconds" / nullif("machineSecondsAvailable", 0) as "share of machine time in use" from "TrafficPeriod" where {ENV} and "unit" = \'hour\' and $__timeFilter("start") order by 1', fmt="time_series")], 12, 8, 0, "percentunit", defaults={"min": 0, "max": 1})
add("timeseries", "Forecast of people online (Grafana Machine Learning)", [prom(people(".+"), "real"), prom('nimbus_people_online:predicted{ml_forecast="yhat"}', "expected", "B", ds=ML), prom('nimbus_people_online:predicted{ml_forecast="yhat_upper"}', "upper edge", "C", ds=ML), prom('nimbus_people_online:predicted{ml_forecast="yhat_lower"}', "lower edge", "D", ds=ML)], 12, 8, 12, desc="Empty until the forecast exists. Needs production traffic: two days for a first daily pattern, two weeks for weekdays, and longer before it is good", ds={"type": "datasource", "uid": "-- Mixed --"}); y += 8

out = {"uid": "nimbus-traffic", "title": "Localhost only: traffic, peak times and capacity", "description": "NOT the live system. Its history comes from the database of a developer's Mac (Neon); the live database can't be read from Grafana", "tags": ["localhost"], "timezone": "Asia/Kolkata", "schemaVersion": 39, "refresh": "1m", "time": {"from": "now-7d", "to": "now"}, "panels": panels,
       "templating": {"list": [{"name": "environment", "label": "Site", "type": "custom", "query": "local", "current": {"text": "local", "value": "local"}, "options": [{"text": "local", "value": "local", "selected": True}]}]}}
json.dump(out, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "traffic-dashboard.json"), "w"), indent=2, ensure_ascii=False)
print(len(panels), "panels")
