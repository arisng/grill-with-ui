// In-process Send monitor.
//
// The old grill-monitor spawned `node server.mjs wait --session … --after N` and
// kept monitor.json because two processes could attach to one session. Here the
// extension process both serves the page and receives each Send directly from the
// HTTP handler, so there is no child process, no lock file, and no port memory —
// but the DELIVERY CONTRACT is unchanged, because SKILL.md and the evals depend on
// it, not on how it is implemented:
//
//   1. One Send wakes the agent exactly once (session.send, one turn).
//   2. Delivery is serialized: the next Send is not delivered until the agent has
//      acknowledged the previous one (agent.handled >= that seq). This is what
//      drains a burst in order and never delivers one twice.
//   3. A Send whose turn is stopped before acking gets ONE bounded re-wake (R5),
//      then silence — a loop here would nag forever when the user cancels.
//   4. A hard failure produces one wake with recovery steps and no auto re-arm.
//
// `lastDelivered` is carried across a re-attach so an in-flight unacknowledged
// Send is never re-delivered.

import { readHandled, safeReadHandled } from "./store.mjs";

const ACK_POLL_MS = 500;
const ERROR_WAKE_COOLDOWN_MS = 5 * 60_000;
// A wake turn normally acks within seconds; the grace keeps a session.idle event
// that fires between send-enqueue and turn-start from producing a premature
// "never acknowledged" re-wake for a Send that is merely still queued.
const REWAKE_GRACE_MS = 20_000;

const queueKey = (dir) => dir;

export function createMonitorRegistry({ sendPrompt, log, rewakeGraceMs = REWAKE_GRACE_MS, ackPollMs = ACK_POLL_MS }) {
  /** @type {Map<string, any>} session dir -> state (one per attached session) */
  const monitors = new Map();
  /** @type {Map<string, string[]>} session dir -> undelivered Send lines, in seq order */
  const queues = new Map();

  const emit = (level, msg) => {
    try { log?.(msg, { level }); } catch { /* logging is best-effort */ }
  };

  function wakeText(dir, ev, line) {
    return (
      `[grill-canvas] Send #${ev.seq} arrived for grill session ${dir} — the user pressed Send in the grill canvas.\n` +
      `Raw event: ${line}\n` +
      `Handle it per SKILL.md "Handling a send". This was delivered by the canvas monitor — it is NOT a resume: ` +
      `do NOT run \`pending\`. Handle this Send only, patch agent.handled=${ev.seq}, then end your turn. ` +
      `Do NOT run \`server.mjs wait\` — the canvas is listening.`
    );
  }

  function reWakeText(dir, m) {
    let handled = null;
    try { handled = readHandled(dir); } catch { /* keep null */ }
    return (
      `[grill-canvas] Send #${m.lastDelivered} for grill session ${dir} was delivered but never acknowledged ` +
      `(agent.handled is ${handled}). Re-handle that Send if it was not applied, or patch agent.handled=${m.lastDelivered} ` +
      `if it was. Do NOT run \`pending\`, do NOT run \`wait\`, then end your turn.`
    );
  }

  function errorText(dir, reason) {
    return (
      `[grill-canvas] The grill monitor for session ${dir} stopped: ${reason}\n` +
      `The listener is inactive; canvas Sends stay queued on disk until re-attached. ` +
      `Reopen the grill canvas or call grill_attach again to restore it. ` +
      `Do NOT switch to a wait loop unless re-attaching keeps failing.`
    );
  }

  // Serialized delivery: one Send in flight at a time. next() takes the head of the
  // queue only when nothing is unacknowledged, so a burst drains in order.
  function pump(dir) {
    const m = monitors.get(dir);
    if (!m || m.stopped || m.pollTimer) return;
    const q = queues.get(dir);
    if (!q || q.length === 0) return;
    const line = q[0];
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      q.shift();
      fail(dir, "an event line on disk was unparseable");
      return;
    }
    const seq = Number(ev.seq) || 0;
    if (seq <= m.lastDelivered) {
      q.shift();
      pump(dir); // defensive: never deliver an already-delivered Send
      return;
    }
    q.shift();
    m.lastDelivered = seq;
    m.wakeAt = Date.now();
    void sendPrompt(wakeText(dir, ev, line));
    watchAck(dir);
  }

  function watchAck(dir) {
    const m = monitors.get(dir);
    if (!m || m.pollTimer) return;
    m.pollTimer = setInterval(() => {
      if (m.stopped) {
        clearInterval(m.pollTimer);
        m.pollTimer = null;
        return;
      }
      const h = safeReadHandled(dir);
      if (h >= 0 && h >= m.lastDelivered) {
        clearInterval(m.pollTimer);
        m.pollTimer = null;
        pump(dir); // acked: the next Send may go now
      }
    }, ackPollMs);
  }

  function fail(dir, reason) {
    const m = monitors.get(dir);
    if (!m) return;
    m.failed = reason;
    emit("error", `grill-canvas: monitor for ${dir} stopped: ${reason}`);
    const now = Date.now();
    if (now - m.lastErrorWakeAt < ERROR_WAKE_COOLDOWN_MS) return;
    m.lastErrorWakeAt = now;
    void sendPrompt(errorText(dir, reason));
    // No auto re-arm: a hard failure means the session itself is broken, so the
    // agent recovers (re-attach) rather than the monitor spinning.
  }

  return {
    attach(dir, { handled = null } = {}) {
      const existing = monitors.get(dir);
      const m = existing || {
        dir,
        stopped: false,
        pollTimer: null,
        rewakeTimer: null,
        lastDelivered: 0,
        wakeAt: 0,
        reWoken: new Set(),
        lastErrorWakeAt: 0,
        failed: null,
      };
      // Carry the watermark across a re-attach (Resume) so an in-flight unacked
      // Send is not delivered twice by the fresh cycle.
      if (!existing) {
        m.lastDelivered = typeof handled === "number" && handled > 0 ? handled : 0;
        monitors.set(dir, m);
      }
      m.stopped = false;
      m.failed = null;
      return m;
    },

    // Called by the HTTP handler for every appended Send.
    offer(dir, seq, line) {
      if (!monitors.has(dir)) return false; // no listener: the Send stays on disk
      const q = queues.get(queueKey(dir)) || [];
      // Never queue a Send we have already delivered, and keep the queue in seq order.
      if (seq > (monitors.get(dir)?.lastDelivered || 0) && !q.some((l) => (JSON.parse(l).seq || 0) === seq)) {
        q.push(line);
      }
      queues.set(queueKey(dir), q);
      pump(dir);
      return true;
    },

    detach(dir) {
      const m = monitors.get(dir);
      if (!m) return false;
      stopMonitor(m);
      monitors.delete(dir);
      queues.delete(queueKey(dir));
      return true;
    },

    detachAll() {
      for (const [dir, m] of [...monitors]) {
        stopMonitor(m);
        monitors.delete(dir);
        queues.delete(queueKey(dir));
      }
    },

    // R5: one bounded re-wake per seq when the turn ended unacknowledged.
    maybeRewake(dir) {
      const m = monitors.get(dir);
      if (!m || m.stopped || m.lastDelivered <= 0 || m.reWoken.has(m.lastDelivered)) return;
      const fire = () => {
        m.rewakeTimer = null;
        if (m.stopped || m.reWoken.has(m.lastDelivered)) return;
        const h = safeReadHandled(dir);
        if (h >= 0 && h < m.lastDelivered) {
          m.reWoken.add(m.lastDelivered);
          void sendPrompt(reWakeText(dir, m));
        }
      };
      const wait = m.wakeAt + rewakeGraceMs - Date.now();
      if (wait <= 0) { fire(); return; }
      if (m.rewakeTimer) clearTimeout(m.rewakeTimer);
      m.rewakeTimer = setTimeout(fire, wait);
    },

    onIdle() {
      for (const dir of monitors.keys()) this.maybeRewake(dir);
    },

    status(dir) {
      const m = monitors.get(dir);
      if (!m) return null;
      return {
        monitorAlive: !m.stopped && Boolean(m.pollTimer || queues.get(dir)?.length || m.lastDelivered),
        attached: true,
        lastDelivered: m.lastDelivered,
        queued: queues.get(dir)?.length || 0,
        failed: m.failed,
      };
    },

    dirs: () => [...monitors.keys()],
  };
}

function stopMonitor(m) {
  m.stopped = true;
  if (m.pollTimer) { clearInterval(m.pollTimer); m.pollTimer = null; }
  if (m.rewakeTimer) { clearTimeout(m.rewakeTimer); m.rewakeTimer = null; }
}
