const status = {
  starting: "Connecting",
  running: "Working",
  waiting_for_input: "Input",
  waiting_for_approval: "Approval",
};
const hash = /^[a-f0-9]{64}$/;
export function validWatch(event, validId) {
  const { eventId, deviceId, environmentId, token, mode, platform, time, body } = event;
  if (
    Object.keys(event).length !== 9 ||
    !hash.test(eventId) ||
    !hash.test(deviceId) ||
    !validId(environmentId) ||
    !/^\d{13}$/.test(time) ||
    Math.abs(Date.now() - Number(time)) > 300000
  )
    return false;
  if (
    platform === "ios"
      ? !["start", "update", "report"].includes(mode) || !/^[a-fA-F0-9]{64,512}$/.test(token)
      : platform !== "android" || mode !== "update" || !/^[!-~]{16,4096}$/.test(token)
  )
    return false;
  const { active, attention, done, rows } = JSON.parse(body);
  return (
    [active, attention, done].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    attention <= active &&
    Array.isArray(rows) &&
    rows.length === Math.min(active, 4) &&
    rows.every(
      (row) =>
        validId(row.threadId) &&
        Object.hasOwn(status, row.phase) &&
        [row.tag, row.title].every(
          (v) =>
            v === undefined || (typeof v === "string" && v.length <= 64 && !/[\p{Cc}]/u.test(v)),
        ),
    )
  );
}

export function watchState(hosts, now) {
  let active = 0,
    attention = 0,
    done = 0;
  const activities = [];
  for (const [environmentId, entry] of hosts) {
    if (entry.time + 300000 <= now) {
      hosts.delete(environmentId);
      continue;
    }
    const state = entry.state;
    if (!state.active) continue;
    active += state.active;
    attention += state.attention;
    done += state.done;
    for (const row of state.rows) {
      activities.push({
        environmentId,
        threadId: row.threadId,
        phase: row.phase,
        threadTitle: row.title || "Agent thread",
        projectTitle: row.tag ? "#" + row.tag : "Ultra",
        status: status[row.phase],
        modelTitle: "",
        updatedAt: new Date(entry.time).toISOString(),
        deepLink:
          "/threads/" + encodeURIComponent(environmentId) + "/" + encodeURIComponent(row.threadId),
      });
    }
  }
  activities.sort(
    (a, b) => Number(b.phase.startsWith("waiting_")) - Number(a.phase.startsWith("waiting_")),
  );
  const summary = [
    attention ? attention + " need" + (attention === 1 ? "s" : "") + " you" : null,
    active - attention + " running",
    done ? done + " done" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    urlScheme: "ultra",
    activeCount: active,
    watchAttention: attention,
    watchSummary: summary,
    title: "Ultra",
    subtitle: summary,
    updatedAt: new Date(now).toISOString(),
    activities: activities.slice(0, 4),
  };
}

export function watchMessage(state, platform, mode, now) {
  const timestamp = Math.floor(now / 1000);
  const end = !state.activeCount;
  if (platform === "android") {
    const data = {
      t3_kind: "ultra_tag_watch",
      time: String(now),
      activity_title: state.watchSummary,
      activity_active_count: String(state.activeCount),
      activity_attention_count: String(state.watchAttention),
      activity_path: state.activities[0]?.deepLink ?? "/",
    };
    state.activities.forEach((row, i) => {
      data["activity_line_" + i] = [row.status, row.threadTitle, row.projectTitle].join("\t");
    });
    return data;
  }
  const start = mode === "start" && !end;
  const aps = {
    timestamp,
    event: end ? "end" : start ? "start" : "update",
    ...(end ? { "dismissal-date": timestamp } : { "stale-date": timestamp + 300 }),
    ...(start
      ? {
          // ActivityKit requires an alert for remote starts. Never repeat a thread question.
          alert: { title: "Ultra", body: "Watching tagged threads" },
          "interruption-level": "passive",
          "attributes-type": "LiveActivityAttributes",
          attributes: {},
          "input-push-token": 1,
        }
      : {}),
    "content-state": { name: "AgentActivity", props: JSON.stringify(state) },
  };
  return { aps };
}
