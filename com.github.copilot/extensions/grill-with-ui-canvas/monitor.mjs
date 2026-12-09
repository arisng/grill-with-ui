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
//      then silence — a loop here would nag forever when the user cancels. A turn
//      that wrote state.json after the Send landed is not nagged at all: it is
//      working, not missing.
//   4. A hard failure produces one wake with recovery steps and no auto re-arm.
//   5. Attaching replays every Send past the watermark that is on disk: the monitor
//      lives in the extension process, so a reload used to strand a Send forever.
//      A replay is marked "recovery" in its wake text, because the agent may have
//      applied part of it before the turn was cut.
//
// `lastDelivered` is carried across a re-attach so an in-flight unacknowledged
// Send is never re-delivered by the same process; a fresh process replays it once.

import * as fs from "node:fs";
import { lastSeq, paths, readEvents, readHandled, readHandledWithRetry, safeReadHandled } from "./store.mjs";

const ACK_POLL_MS = 500;
const ERROR_WAKE_COOLDOWN_MS = 5 * 60_000;
// A wake turn normally acks within seconds; the grace keeps a session.idle event
// that fires between send-enqueue and turn-start from producing a premature
// "never acknowledged" re-wake for a Send that is merely still queued.
const REWAKE_GRACE_MS = 20_000;
// Any write to state.json at or after the Send landed proves the agent worked after
// it, so a re-wake would be nagging it about its own turn. Compared with zero slack:
// the signal is a write that comes AFTER delivery, and a tolerance would let the
// previous turn's patch look like a fresh one.

const queueKey = (dir) => dir;

export function createMonitorRegistry({ sendPrompt, log, rewakeGraceMs = REWAKE_GRACE_MS, ackPollMs = ACK_POLL_MS }) {
  /** @type {Map<string, any>} session dir -> state (one per attached session) */
  const monitors = new Map();
  /** @type {Map<string, {line: string, recovered: boolean}[]>} session dir -> undelivered Sends, in seq order */
  const queues = new Map();

  const emit = (level, msg) => {
    try { log?.(msg, { level }); } catch { /* logging is best-effort */ }
  };

  // A Send that sat on disk while nothing was listening (the extension reloaded, or
  // the chat attached late) is delivered as a recovery, not as a fresh press: the
  // agent may have applied part of it before the turn was cut.
  function wakeText(dir, ev, line, recovered) {
    if (recovered) {
      return (
        `[grill-canvas] Send #${ev.seq} arrived for grill session ${dir} while no listener was attached ` +
        `(the canvas restarted, so this is a recovery, not a new press).\n` +
        `Raw event: ${line}\n` +
        `Handle it per SKILL.md "Handling a send" if it was not applied. If it was already applied, ` +
        `patch agent.handled=${ev.seq} and end your turn. Handle this Send only — do NOT run \`pending\`, ` +
        `do NOT run \`server.mjs wait\`, then end your turn.`
      );
    }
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
    const entry = q[0];
    const line = entry.line;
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
    m.stateSeed = stateSeed(dir);
    void sendPrompt(wakeText(dir, ev, line, Boolean(entry.recovered)));
    watchAck(dir);
  }

  // Every Send past the watermark that is on disk but not in the queue: the ones a
  // previous process received (or never got to) before it died.
  function drain(dir) {
    const m = monitors.get(dir);
    if (!m || m.stopped) return 0;
    const q = queues.get(dir) || [];
    const queued = new Set(q.map((e) => { try { return Number(JSON.parse(e.line).seq) || 0; } catch { return 0; } }));
    let added = 0;
    for (const { line, ev } of readEvents(paths(dir).events)) {
      const seq = Number(ev.seq) || 0;
      if (seq <= m.lastDelivered || queued.has(seq)) continue;
      q.push({ line, recovered: true });
      queued.add(seq);
      added++;
    }
    if (added) {
      q.sort((a, b) => {
        try { return (Number(JSON.parse(a.line).seq) || 0) - (Number(JSON.parse(b.line).seq) || 0); }
        catch { return 0; }
      });
      queues.set(queueKey(dir), q);
      emit("info", `grill-canvas: ${added} undelivered Send(s) recovered for ${dir}`);
    }
    return added;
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
    // Attaching is also the recovery point: a watermark that is readable (the usual
    // case) is replayed from events.jsonl, so a Send stranded by a restart is
    // delivered once instead of sitting on disk forever. When `handled` is unknown
    // (a state.json caught mid-swap, or corrupt) the watermark starts at the last
    // Send on disk: attaching still succeeds, and nothing already on disk is replayed.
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
        drained: 0,
      };
      // Carry the watermark across a re-attach (Resume) so an in-flight unacked
      // Send is not delivered twice by the fresh cycle.
      if (!existing) {
        const known = typeof handled === "number" && Number.isInteger(handled) && handled >= 0;
        m.lastDelivered = known ? handled : lastSeq(paths(dir).events);
        monitors.set(dir, m);
        if (known) m.drained = drain(dir);
      }
      m.stopped = false;
      m.failed = null;
      pump(dir);
      return m;
    },

    // Called by the HTTP handler for every appended Send.
    offer(dir, seq, line) {
      if (!monitors.has(dir)) return false; // no listener: the Send stays on disk
      const q = queues.get(queueKey(dir)) || [];
      // Never queue a Send we have already delivered, and keep the queue in seq order.
      if (seq > (monitors.get(dir)?.lastDelivered || 0) && !q.some((e) => (JSON.parse(e.line).seq || 0) === seq)) {
        q.push({ line, recovered: false });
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
    // A turn that patched state.json after the Send landed proves it received the
    // Send, so a long turn (read, grep, verify) is not nagged about its own work.
    maybeRewake(dir) {
      const m = monitors.get(dir);
      if (!m || m.stopped || m.lastDelivered <= 0 || m.reWoken.has(m.lastDelivered)) return;
      const fire = () => {
        m.rewakeTimer = null;
        if (m.stopped || m.reWoken.has(m.lastDelivered)) return;
        const h = safeReadHandled(dir);
        if (h >= 0 && h < m.lastDelivered) {
          if (m.stateSeed !== null && stateSeed(dir) !== m.stateSeed) { m.reWoken.add(m.lastDelivered); return; }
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
      // A Send past the watermark that is neither delivered nor queued is stranded:
      // the chat is attached but cannot be woken by it until the next attach.
      let stranded = 0;
      try { stranded = Math.max(0, lastSeq(paths(dir).events) - m.lastDelivered); } catch { /* unreadable log */ }
      return {
        monitorAlive: !m.stopped && Boolean(m.pollTimer || queues.get(dir)?.length || m.lastDelivered),
        attached: !m.stopped,
        lastDelivered: m.lastDelivered,
        queued: queues.get(dir)?.length || 0,
        recovered: m.drained || 0,
        stranded,
        failed: m.failed,
      };
    },

    dirs: () => [...monitors.keys()],
  };
}

// A state.json write after the Send landed means the agent's turn is doing its job
// (it may patch several times before it acks). The signal is a CHANGE in the file's
// identity since delivery, never a timestamp order: Windows file timestamps are
// coarse enough that "mtime >= wakeAt" is true for a write made before the Send.
function stateSeed(dir) {
  try {
    const s = fs.statSync(paths(dir).state);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return null;
  }
}// The one attach path. A transient unreadable state.json (Windows swaps the file
// under a reader) must never cost the attachment: the retry is the first attempt and
// an unknown watermark the fallback, which starts delivery at the last Send on disk.
// `stateError` is reported instead of thrown so the caller can warn without failing.
export function attachSession(registry, dir, { handled, stateError = null } = {}) {
  let mark = handled;
  let error = stateError;
  if (mark === undefined) {
    try {
      mark = readHandledWithRetry(dir);
    } catch (e) {
      mark = null;
      error = e && (e.code || e.message) ? e.code || e.message : String(e);
    }
  }
  const m = registry.attach(dir, { handled: mark });
  return { attached: true, handled: m.lastDelivered, recovered: m.drained || 0, stateError: error };
}

function stopMonitor(m) {
  m.stopped = true;
  if (m.pollTimer) { clearInterval(m.pollTimer); m.pollTimer = null; }
  if (m.rewakeTimer) { clearTimeout(m.rewakeTimer); m.rewakeTimer = null; }
}
