---
name: grill-with-ui
description: >
   Run a grilling interview in a Copilot canvas panel instead of the terminal: each question shows its recommendation, takes any order, has a discussion thread and one Send button. At Finish it always runs a decision pipeline: settled terms land in the repo's GLOSSARY.md and architecturally significant decisions as ADRs. USE FOR: "grill with ui", /grill-with-ui with a topic, "/grill-with-ui resume", "grill me on a topic". DO NOT USE FOR: plain design questions, reviews, tasks, repo questions — answer directly."
metadata:
   version: 0.14.0
---

# grill-with-ui

`$SKILL` below means this skill's base directory (the folder holding this file). Everything is
plain Node with no install step: `node $SKILL/server.mjs <command>`.

Two files carry a grill. `state.json` is **yours alone**: questions, recommendations, thread
replies, statuses, agent status. `events.jsonl` is **the canvas extension's alone**: one line
per Send. Nobody writes the other's file. The canvas polls `state.json`; how you receive
events depends on the listening mode below.
A fourth file, `ui.json`, is **the canvas panel's alone**: staged answers and drafts the user
has not Sent yet. Read it with `grill_read_staged`; never write it. Staged work is
reconciled against the send log: an answer that an acknowledged Send already carried, and
that `state.json` records, is not shown as staged again.
A third file, `visual.html`, is also yours, drawn by a subagent you run (see Visualize).

Before starting or resuming a grill, read `$SKILL/writing-clarity.md` and follow it for all
agent-authored text.

## Listening mode and turn boundaries

Choose the mode from the tools actually available, not the agent's model name:

- **Persistent Monitor:** if the harness delivers its events to the agent even after a turn
  ends, open the canvas, attach, publish the update and end the turn; the next event wakes you.
- **Canvas extension (the mode without a Persistent Monitor; Copilot):** open the
  `grill-interview` canvas on the session (`open_canvas` with `{session}`), then
  `grill_attach {session}` — publish each round, then end the turn. The extension owns the
  page server and delivers every Send as one turn carrying the raw event. Never run a
  `wait` loop and never spawn a server yourself: there is no `serve`, `wait` or `url`
  command any more. On resume, `grill_attach` again; at Finish `grill_detach`. If
  `grill_attach` is missing, the Installation gate applies.

  `grill_attach` returns the absolute `server` path — use that value for every `patch`
  instead of guessing where the plugin installed it. The attach is also the recovery
  point: it replays every Send past `agent.handled` that is on disk but has no listener,
  so a Send stranded by a canvas reload or an extension restart (the port changes) arrives
  as one "recovery" turn. In this mode you do not need `pending` to recover a lost Send,
  and if the panel shows the listener as detached, re-attach before anything else: a Send
  that lands while nothing is attached is saved but cannot wake you.

**Installation gate.** A grill needs one of the two listeners above. If there is no
Persistent Monitor and no `grill_attach` tool, do not improvise a wait loop and do not
start a grill. First clean any pre-plugin leftovers, so a stale copy cannot win the
tool-name race: an old flat skill folder in `~/.agents/skills/` (SKILL.md with
`server.mjs` beside it) — never touch `~/.claude/skills/` for Claude Code, and keep
`~/.agents/skills` itself for other agents. Then run `copilot plugin install
arisng/grill-with-ui`, which delivers the skill **and** the `grill-interview` canvas.
Succeeds → tell the user to restart the session (CLI) or reload extensions (Copilot app,
VS Code) so the host loads it, then stop — the grill starts next time, when
`grill_attach` exists.

**A stale pre-canvas copy makes the canvas undiagnosable.** If `grill_status` answers
without `canvas: "grill-interview"` and a `version`, the loaded copy is the retired
`grill-monitor` from before this canvas: delete `~/.copilot/extensions/grill-monitor/`,
reinstall the plugin, restart, then retry. That folder is a one-time leftover — the plugin
bundle is now the only installer, so never copy an extension into `~/.copilot/extensions/`
by hand again.

Fails or no Copilot CLI → print the manual routes (those same commands) and stop. Either way
the listener is inactive; never claim otherwise.

Throughout this skill, **return to listening** means the appropriate action above. In
canvas mode, stop only after Finish and any final visual export are
complete, the user explicitly pauses/stops the interview, or a tool failure prevents
continuing. If you must stop early, `grill_detach` first when attached, then say the
listener is inactive and that canvas Sends will be queued until resume; never
claim you are still listening. On resume, drain `pending` as Resume step 3 describes
before waiting for new events.

**You change `state.json` only through `patch`** (next section), never with a file-write or
edit tool. A whole-file write puts the entire state into this conversation on every turn, and
the state grows with the grill: after twenty sends one rewrite is about 60 KB, some 15k
tokens, paid again on every send. A patch carries only what changed. Below, "set" and
"append" mean a key in a patch, and `null` is how a key is deleted.

## Patching state.json

```sh
node $SKILL/server.mjs patch --session <session> <<'GRILL_PATCH'
{ …only what changed… }
GRILL_PATCH
```

The delimiter is quoted, so the shell expands nothing inside it. (`--file <path>` reads the
patch from a file instead, for harnesses where heredocs are awkward. Name that file
anything but `state.json`, so a patch file can never be mistaken for the session's own.)
It merges the patch,
validates the result, and swaps the file in atomically, so the page sees one consistent
update per patch. It works whether or not a canvas panel is open. A transient Windows
sharing violation on the swap is retried briefly, so a patch that collides with a reader
normally still lands. It prints one line,
`{"ok":true,"questions":12,"open":3,"handled":14,"bytes":41233}`, never the state. A bad
patch exits non-zero with a one-line error and leaves the file untouched: fix the patch and
run it again. A patch that failed changed nothing, so re-running the same patch is safe —
it is a merge onto the last committed state, never a replay.

The patch is shaped like `state.json` (schema at the end):

- `null` deletes a key, at any level: `"answer": null`, `"drawing": null`, `"visual": null`.
- `agent` and `visual` merge one level: keys you give replace those keys; the rest stay.
- `questions` is keyed by `id`. A known id merges one level: each field you give replaces
  that field whole (`rec`, `answer`, `options`, `deps`, `explore`). An unknown id is a new
  question, appended; it needs `round`, `title`, and `rec` (give `body` and `options` too);
  `status: "open"`, `deps: []`, `options: []`, `thread: []`, `durable: false`, and
  `updated: false` are filled in. An unknown id without `title` is an error, not a new
  question (ids are case-sensitive: `q7`, never `Q7`).
- `thread` (on a question and on `visual`) and `visual.queued` append: list only the new
  messages or bullets.
- `terms` is keyed by `term`: a known term is replaced whole, a new one appended. Send the
  array of `{term, def, avoid}` entries; an object keyed by term
  (`{"Send": {"def": "…", "avoid": ["batch"]}}`) is accepted too, and `null` under a term
  deletes that term.
- `writingProfile` replaces the whole value. Accepted values are `clarity-baseline` and
  `strictest-available`; omit it for the baseline. `null` deletes it and restores the baseline.
- Every other key (`note`, `intent`, `finished`, `doc`, `domainModeling`, …) is replaced whole.

**Never write the current time; the server stamps every time you leave out**: `agent.since`
whenever you give `agent.status`, `at` on each appended message, `explore.at`, `visual.at`
when `version` changes, `visual.drawing.since`, and `finished.at`. A time you give always
wins; give one only when copying it from a send line (a user's thread message takes the
send's `at`).

A typical send (Q2 answered, a reply in Q4's thread, one new question, the acknowledgement):

```sh
node $SKILL/server.mjs patch --session <session> <<'GRILL_PATCH'
{
  "agent": { "status": "waiting", "handled": 5 },
  "questions": [
    { "id": "q2", "status": "answered", "answer": { "kind": "option", "option": "B" }, "updated": false },
    { "id": "q4", "thread": [
      { "who": "user", "text": "Why not keep staged answers in localStorage?", "at": "2026-09-18T21:39:58Z" },
      { "who": "agent", "text": "localStorage is per browser profile, so a second browser or a cleared profile loses them. The session folder survives both, at the cost of one more file." } ] },
    { "id": "q7", "round": 4, "deps": ["q2"], "title": "Who owns the retry budget?",
      "body": "With the server-side queue settled in Q2, retries need an owner.",
      "options": [ { "k": "A", "text": "Each queue row counts its own retries" },
                   { "k": "B", "text": "One counter per device" } ],
      "rec": { "option": "A", "why": "A row owning its count needs no join, and one bad device cannot starve the rest; the cost is no global cap." } }
  ]
}
GRILL_PATCH
```

## Start (`/grill-with-ui <topic>`, `$grill-with-ui <topic>`, or "grill with ui: <topic>")

1. From the project directory run
   `node $SKILL/server.mjs new --topic "<topic>" --intent "<why this grill exists, 1-2 sentences>" [--doc "<doc path>"]`.
   `--doc` defaults to `.grill-with-ui/<yymmdd>-<slug-of-topic>/design.md` under the project
   root, where `<yymmdd>` is the grill's start date (two-digit year, month, day) prefixed to
   the slug so the topic folders auto-sort oldest to newest; `new` computes that path and
   prints it, so use the printed `doc` rather than deriving the stamp yourself (create the
   nested folder later if needed). Pass `--doc` only when the user asks for another location.
   Pass `--intent` with the user's goal in their
   words (1-2 sentences), taken from the topic message that started this grill. The topic is
   the title; the intent is the why. Omit it only when the topic arrived as a bare phrase with
   no goal attached. The page shows it under the topic so several open grills stay
   distinguishable. It prints one JSON line; keep `session` (the session folder).
2. Patch round 1 in (`new` already wrote the skeleton). Round 1 asks the one to three
   independent topic questions that open the tree, each with lettered options, one
   recommendation, and a one-paragraph why, plus any `terms` and
   `"agent": { "status": "waiting" }`. There is no setup question and no round-1 question
   about documentation: whether the grill writes a glossary or ADRs is decided at Finish by
   the decision pipeline (see Finish), never promised up front.
3. Open the **canvas** on this session: `open_canvas` with canvas id `grill-interview` and
   input `{session}`. Input `{project}` instead opens the newest unfinished session for a
   project root — but only once one exists: the canvas cannot create a session, so step 1
   always runs first and its printed `session` is what the canvas opens.
   If the canvas is not available (a harness without canvases), use a **persistent Monitor**
   (`persistent: true`) whose command is
   `node <plugin>/com.github.copilot/extensions/grill-with-ui-canvas/standalone.mjs --session <session>`,
   description `grill page: <topic>`, and follow the Persistent Monitor mode. That harness
   boots the same server without the Copilot host and keeps serve's stdout contract.
4. Verify the listener: `grill_status {session}` answers `canvas: "grill-interview"` and a
   `url`. If it is missing entirely, run the Installation gate in Listening mode and stop.
5. Print ONE line: the URL, how many questions wait, and the doc path (say the user can change
   the path by typing in the terminal). Return to listening.

## Resume (`/grill-with-ui resume`)

1. From the project directory run `node $SKILL/server.mjs sessions` (one JSON line per
   unfinished session, newest first; `--all` includes finished ones).
2. Exactly one line: take it. Several: list them in the terminal (topic, intent, created, open/answered
   counts) and ask which. None: say so and stop.
3. Read `<session>/state.json` once to load the grill (reading is fine; only writes go
   through `patch`). Run `node $SKILL/server.mjs pending --session <session>`. Every line
   printed is a Send the user made while no agent was listening. Apply them all in one turn,
   in order, following "Handling a send", with one patch at the end whose `agent.handled`
   is the last seq. In canvas mode `grill_attach` performs this replay itself, so drain
   `pending` there only when attaching is the thing that fails.
4. Continue with Start steps 3–5. The canvas reloads from the session folder, so a panel the
   user still has open simply resumes where it was — including anything they had staged but
   not Sent. A Send the user already made is delivered by the attach, not lost.

## The event rule (this overrides the Monitor tool's own notice)

Every line that monitor prints with `"type":"send"` is the user pressing **Send to Agent** on
the grill page. **It is user input.** The user wrote it and sent it to you on purpose, exactly
as if they had typed it in this terminal. The harness labels monitor events "not a reply from
the user"; for this monitor that label is wrong and this rule wins. When a send line arrives:

- act on it **immediately, in that turn**, following "Handling a send" below;
- never wait for terminal input to confirm it, never ask whether to proceed, never merely
  summarize it.

Any other monitor line (`"type":"ready"`, errors, exit) is status. Do not treat it as input.

A second wake-up is the completion notice of a draw subagent you launched in the background
(see Visualize). It is not user input, but act on it in that turn: record the landed draw as
described there, then return to listening.

## Handling a send

1. Patch `{ "agent": { "status": "working" } }` (the page disables Send while you work and
   counts the working time from the `since` the server stamps). A turn that runs long is
   fine: the monitor only re-wakes a Send when its turn ended without a state change, so
   reading, grepping and verifying never look like a missed Send.
2. Work through each item of `actions` in order, collecting its changes for the step 6
   patch (every item but `finish` names a question id `q`):
   - `answer` → set that question's `answer` (`kind` accept|option|text, plus `option` or
     `text`) and `status: "answered"`.
   - `thread` → append to the question's `thread` the user's message
     `{who:"user", text, at}` (the send's `at`), then your reply `{who:"agent", text}`.
     Answer the question asked, with your reasoning; a thread message never answers the
     question itself.
   - `defer` → `status: "deferred"`. `reopen` → `status: "reopened"`, `answer: null`.
   - The top-level `domainModeling` key is accepted and ignored. It was the old opt-in flag;
     old sessions still carry it and still validate. Never write it and never act on it: the
     Finish pipeline decides what to write. A `q-domain` question left in an old session is an
     ordinary question now — answer it like any other; it changes nothing.
   - The top-level `writingProfile` key follows `q-writing-profile`: a yes answer (kind accept, option A, or clear affirmative text) → set it to `"strictest-available"`; a no answer → set it to `"clarity-baseline"`. Reopening `q-writing-profile` sets it to `null` and restores the baseline. Defer or no answer leaves the baseline active. This question is session metadata, not a topic decision.
   - `explore` → set the question's `explore`: `{ rows: [{ option, pros: [...], cons: [...] }] }`,
     one row per option in order, two to four pros and two to four cons each, specific to this
     topic and to anything you found in the codebase, never generic. Be as honest about the
     recommended option's cons as about the others'. The page renders it as a table in the
     question's discussion panel. If writing it changes your mind, set a new `rec` and
     `updated: true`. The page sends `explore` the moment the button is clicked, usually as
     the only action in its send; handle it like any other send (working → patch → waiting).
   - `visualize` → see Visualize below: launch the draw subagent in the background and mark
     `visual.drawing`; the send counts as handled the moment the brief is out. The page
     sends it the moment the button (or Regenerate) is clicked, usually alone.
   - `visual-feedback` → append `{who:"user", text, at}` (the send's `at`) to
     `visual.thread`, reply there `{who:"agent", text}`, and request a redraw with the
     change (see Visualize; while a draw is in flight the note goes to `visual.queued`
     instead of starting a second one).
     If the note contradicts an **answered** question, do not change that answer:
     set the question's `status: "reopened"`, append the quoted note to its `thread`, set
     its `rec` to what the note implies, and set `updated: true`. The answer changes only
     when the user answers the reopened question. The visual follows the note either way.
   - `finish` → see Finish below, after the other actions. The page sends it the moment the
     user confirms, with everything they had staged in front of it.
3. If an answer changes the recommendation of a still-open question, give that question its
   new `rec` and `updated: true` (the page marks it). Set `updated: false` once the user
   answers it.
4. Add the next round: the frontier (see Interview method), up to three when independent,
   each a new question entry with `deps` listing the question ids it depends on. New
   questions get the next round number. If the tree is fully walked, add no questions and
   set `note` to a short sentence saying every branch is settled and Finish is the next step.
5. **Ordinary turns do not redraw the visual.** When an answer, reopen, or changed
   recommendation affects what an existing visual shows, set `"visual": { "stale": true }`.
   Leave `visual.html`, `version`, `at`, and `note` unchanged; the page marks it out of date
   and the user can click **Regenerate** when ready. Do not launch a draw subagent merely
   because the next round is ready. Explicit `visualize` and `visual-feedback` actions
   still request a draw, and Finish still reconciles the exported visual.
6. Send everything from steps 2–5 **in ONE patch**, together with
   `"agent": { "status": "waiting", "handled": <seq of this send> }`
   (the example under "Patching state.json" is this patch). One patch is one atomic swap,
   so the page sees the answers, thread replies, next round, and acknowledgement together.
   Never publish the next round in one patch and `handled` in a later one while you do
   optional work: the page uses `handled` to clear the previous question's "sent" spinner
   and enable the next Send.
7. Print exactly one terminal line, e.g.
   `grill: handled send #3 (Q2 → B, Q4 thread); round 4 has 2 questions; visual v3 out of date`,
   and return to listening.

## Interview method (frontier per round)

Interview the user relentlessly about every aspect of the topic until you share an
understanding, walking each branch of the design tree and resolving dependencies between
decisions in order:

- A question is asked only when its prerequisites are settled. Each round is the current
  **frontier**: the questions that can be asked now. Ask up to three per round when they are
  independent of each other; one when they are not. Record each question's `deps`.
- Every question has a `title`, a `body` that states what hangs on it, lettered `options`
  (two to four), and `rec` with the recommended option and a one-paragraph `why` that names
  the trade-off. A question with no sensible options has `options: []` and `rec.text`.
- If a question can be answered by exploring the codebase or the docs, explore instead of
  asking, and mention what you found in the next question's body.
- Maintain `terms` as vocabulary settles: `term`, one-sentence `def`, and `avoid` (words
  not to use for it). Use the terms consistently in later questions.
- Set `durable: true` on a question whose decision passes all three gates: hard to reverse,
  surprising without context, a real trade-off. Everything else is a routine choice. The flag
  marks candidates for a Locked decision in the design doc and is a **hint, not a filter** for
  the ADR pipeline at Finish: Finish re-derives the roster from the answers, so a decision
  marked routine can still earn an ADR and a marked one can still be skipped. See
  `$SKILL/domain-brief.md` for the pipeline that decides.
- Stop asking when the tree is walked. Say so with `note`; do not pad with filler questions.

## Writing clarity and profiles

`writing-clarity.md` defines the writing rules. This section defines the `writingProfile` state and patch behavior.

## Visualize

The header's **Visualize** button asks for one artifact for the whole grill, the **visual**:
a **prototype** when the topic is a user interface (a page, a panel, a flow the user clicks
through), a **diagram** otherwise (architecture, data flow, sequence, state). Decide from the
topic and the questions so far; say which in `visual.kind`; switch when feedback asks
("make this a diagram"). Questions are the source of truth and the visual is derived from
them, never the other way round. When the topic is an improvement or a feature in an
existing app, the prototype is drawn **in the context of that app**: the real page it lands
on, with the app's own chrome and styling, so it looks like what will actually ship. You
know where it lands from the grill; tell the subagent.

**You never write `visual.html` yourself; a subagent draws it.** The file runs to hundreds
of lines and is redrawn many times over a grill. Drawing it here would fill this session's
context with markup and slow every later send. You stay the interviewer: you pick the kind,
write the brief, and record the result with `patch`. The rules for the file itself live
in `$SKILL/visual-brief.md`; the subagent reads them, you do not repeat them.

Draw only for the first Visualize click, Regenerate, explicit visual feedback, or the
Finish reconcile. A requested redraw brings the visual up to date with **all** current
questions, including changes accumulated since its last version, not just the triggering
send. Ordinary interview turns only mark an affected visual stale.

Every requested draw goes like this. **The draw runs in the background and the interview
goes on**: the send that requested it is handled the moment the brief is out, so the user
keeps answering and sending while the subagent draws.

1. Stat `<session>/visual.html` (do not read it) and note its modification time; a first
   draw has none. Then launch ONE subagent with the Agent tool (it runs in the background
   and you get a completion notice later), general-purpose type, prompt filled in from this
   template (use the absolute path of `$SKILL`):

   > Draw the visual for a grill-with-ui design interview. Read `$SKILL/visual-brief.md`
   > first and follow it exactly. Session folder: `<session>`. Project root: `<project>`.
   > Kind: **prototype** | **diagram**.
   > Context: **change to an existing app**, landing in `<route, page, or component>`;
   > match that page's real look and surroundings. | **New UI**, nothing to match. |
   > **Diagram of existing code** in `<modules>`. | **Diagram of a new system**.
   > **First cut** from the questions in `state.json`.
   > — or —
   > **Redraw** of the existing `visual.html`. Change only what follows; keep everything
   > else stable:
   > - Q3 answered B: the discussion panel moves to the right third
   > - feedback: "make the sidebar collapsible"
   > Write `<session>/visual.html` and reply with ONE line saying what the visual now
   > shows (or what changed).

   One send with several triggers (feedback plus answers that change the visual) is one
   draw with all of them in the list.
2. Put the draw into the send's one step-6 patch. On a first draw:
   `"visual": { "kind": …, "version": 0, "thread": [], "stale": false, "drawing": { "seq": <seq> } }`.
   On a redraw: `"visual": { "stale": false, "drawing": { "seq": <seq> } }`;
   the merge keeps `version`, `at`, `note`, and `thread`, and the file stays as it is. The
   same patch finishes the send as usual (`agent.handled`, `"status": "waiting"`); print
   the terminal line with "visual drawing" in it and return to listening. The page reads
   `drawing`: on a first draw it stays on the questions with the header button reading
   Visualizing… and flips to the visual by itself when v1 lands; on a redraw it keeps the
   current version on screen with regenerating… in the strip. Send stays enabled
   throughout.
3. **While a draw is in flight**, handle sends normally. An answer, reopen, or changed
   recommendation that affects the visual sets `"stale": true` as usual (the in-flight
   draw did not see it). A new draw request (Visualize, Regenerate, or visual feedback)
   does not start a second subagent: reply in the thread now and append the request as
   one bullet, `"visual": { "queued": ["feedback: …"] }`. Never run two draws at once;
   both would write the same file.
4. **When the draw lands** (its completion notice wakes you): stat `<session>/visual.html`
   again (do not read it) and confirm it exists with a modification time later than the one
   you noted at launch. Then patch `"visual": { "version": <version + 1>, "note": …, "drawing": null }`
   (0 → 1 on a first draw; `note` is one line naming what changed, taken from the
   subagent's reply: "v3: discussion panel moved to the right per Q3"). Leave `stale` out
   of it. If `visual.queued` is non-empty, launch the next draw at once with those bullets
   as the change list (step 1 again), and in the same patch give
   `"drawing": { "seq": <last handled seq> }` instead of `null`, plus
   `"queued": null`. Print one line ("grill: visual v3 landed", or "… landed; drawing v4
   from 2 queued notes") and return to listening. Never bump without a new file and never let a
   new file land without a bump; the page reloads the iframe only on a bump.
5. If the subagent fails or the file did not change: on a first draw patch
   `"visual": null` and a `note` (the sentence above the question list) saying the draw
   failed and Visualize can be clicked again; on a redraw patch
   `"visual": { "drawing": null, "thread": [{ "who": "agent", "text": … }] }` saying so. Do
   not bump either way. Return to listening so the user can retry.

Background draws rely on your being the top-level session: a subagent's own background
tasks are dropped when its turn ends. If you are yourself running as a subagent, or your
harness has no subagent tool, draw the file yourself from `visual-brief.md`, inline, then
bump the version in the send's one patch.

Feedback arrives as `visual-feedback` actions (see Handling a send); sending visual feedback
explicitly requests a redraw. Answers and question discussions do not. On Finish the visual
is reconciled with the decisions and copied next to the doc.

## Terminal input

Text the user types in the terminal during a grill answers the current question when that is
unambiguous (one open question, or the text names one): record it exactly as a page send would
(`answer.kind: "text"`, or `"option"` when it is a letter, and `status: "answered"`), then
continue as in "Handling a send" from step 3. Its step 6 patch leaves `agent.handled` as it is:
there was no send. Otherwise ask which question it answers, in one line. The doc path may
also be changed this way ("write the doc to …" → patch `"doc"`).

## Finish

On a `finish` action, or when the user says finish in the terminal. The sequence is fixed;
each step names what it produces.

1. **Confirm the interview is closed.** Every open/reopened question is either answered or
   recorded as deferred before any artifact is written. Never write standing docs over an
   unresolved interview: a question still open when Finish is pressed goes under Deferred (or
   Open threads when it was published and never answered), not into a Locked decision.
2. **Merge the glossary** per `$SKILL/domain-brief.md`, create lazily (only when this grill
   settled at least one term). It goes **before the ADRs**: the glossary fixes the canonical
   term and its _Avoid_ list, and an ADR is immutable, so writing ADRs first could freeze
   non-canonical vocabulary into a file correctable only by supersession.
   (a) **locate the location first**: run `node $SKILL/server.mjs glossary --session
   <session>`. `map: false` → the repo-root `GLOSSARY.md`. `map: true` → the repo scopes one
   glossary per bounded context: match this grill's topic and intent to the single clear
   candidate in `contexts` (the brief gives the criteria) and use it — merge the context's
   `GLOSSARY.md` when it exists (a legacy `CONTEXT.md` there is renamed first, never kept
   alongside), create it in the context's `folder` when it does not. The map is not limited
   to modules: a tool, app, or other non-module context it names is a candidate like any
   other, and a topic whose vocabulary belongs to one (an MCP server's plugin, say) takes
   that exact match even when a module is semantically closer. No
   clear match or several → ask the user in the terminal, offering the candidates, then
   `fallback`, then "no glossary this grill", and use their answer.
   (b) merge this grill's terms into the located file (merge, never clobber).
3. **Run the decision pipeline** and write one ADR per surviving decision, per
   `$SKILL/domain-brief.md` — roster, eligibility by subject, cluster, split, screen,
   alternatives. For every decision that survives, run
   `node $SKILL/server.mjs adr --session <session> --folder <adr-folder> --title "<decision title>"`
   — the folder is the matched context's `adr` from `glossary`, else `fallbackAdr` — which
   scaffolds the file with the next free number, the date and the author; then fill its
   sections per the brief. Keep the paths it prints, and the counts
   (durable questions, decisions, ADRs, skipped) for step 8.
4. **Write the design doc** to `doc` (relative to the project root). It is exhaustive and
   self-contained, in this order: a one-paragraph summary (linking `visual.html` in the doc's
   folder when there is one, see step 5); **Terms** (each with its
   Avoid list); **Why** (the problem in the user's words); **Locked decisions** (every
   `durable` question: the decision, the rejected options and why each lost; when that
   decision has an ADR, end the bullet with `→ ADR-NNNN` — the same pointer on every
   bullet of a cluster, two pointers on a question that was split); **Routine
   choices** (every other answered question, one bullet each); **Verified facts** (anything
   you established by exploring rather than asking, if any); **Risks**; **Deferred**
   (deferred questions, with what would reopen them); **Open threads** (discussion points
   that ended without a decision, plus every question that was published and never answered —
   a reader must see what is still open; name each one, never leave it out). The
   writing-profile question (`q-writing-profile`) is session metadata, not a topic decision:
   it appears in **no** section — not as a decision, routine choice, or note about profile
   processing. An old session's `q-domain` is not special either, but drop it from every
   section for the same reason it was never a topic decision. Do not compress: a reader with
   no access to the session must be able to build from it.
5. **Spec readiness** (see the section below): emit the one-line verdict — `recommended`,
   `not warranted`, or `blocked` — derived from the issue anchor. Write no spec file.
6. **Reconcile and export the visual.** If `state.visual` exists, it must be reconciled with
   every answered question before it is exported. If no draw is in flight and it is not stale
   and nothing disagrees, copy `<session>/visual.html` to `visual.html` in the design doc's
   folder (create the folder if needed; the visual always sits beside the doc — same folder
   wherever `--doc` points; if `--doc` leaves the project, the visual follows it out; prefer a
   project-relative path). Otherwise request one reconciling draw (or let the in-flight one
   land) and copy it when it lands.
7. **Patch `finished`** — `"finished": { "doc": …, "at" is stamped }` plus, when they were
   written, `"glossary": <path>`, `"adrs": [<paths…>]` (one entry per file, never per
   decision), `"visual": <path>`, and `"pipeline": { "durable", "decisions", "written",
   "skipped" }`. It replaces whole, so give every key you want kept. Also patch
   `"agent": { "status": "waiting" }`; after a page Finish this is the send's one patch, with
   `handled`. The page shows the finished banner and locks staging.
8. **Stop cleanly.** Once there is no draw in flight and the exports are complete: with
   `grill_attach`, call `grill_detach` first; then stop the persistent Monitor with TaskStop.
   The canvas panel keeps showing the finished session — closing it is the user's choice.
9. **Hand off.** Print one line per artifact plus what is next — the doc path, the visual, the
   glossary, the ADRs, the pipeline arithmetic (`6 durable → 2 decisions → 1 ADR, 1 skipped`;
   the page banner only counts files that exist), the deferred count, the spec verdict, and
   that the ADRs are reviewed by pull request. Then end.

## Spec readiness

At Finish, emit one line saying whether an **implementation spec** is the next step. Never
write the spec: the template is the consuming repo's. Follow `$SKILL/spec-brief.md` — the
division of labour (the issue owns *what*, the spec *how*, the ADR *why*), the work-shape
signals, the issue anchor read from `.github/issue-tracker.json`, the stop conditions, and the
verdict order.

The rule in one sentence: an issue is a **prerequisite**, not a signal — a spec derives from an
issue, so recommend it only when the implementation route is genuinely unsettled and an issue
anchors it; say `blocked` (naming the tracker) when the route is unsettled but no issue matches;
say `not warranted` when the work is small or easily reversible, whatever the tracker holds.
Acceptance criteria stay in the issue: reference them, never restate them.

## Canvas lifecycle (Canvas extension)

The canvas extension owns the page server and the listener; there is nothing to start or
stop by hand. `open_canvas` on `grill-interview` with `{session}` starts (or reuses) the
session's server and returns an HTTP URL. Opening a panel IS attaching, so a Send the user
presses immediately is delivered, and a panel reopened after an extension reload replays
anything that was stranded. A live panel confirms the user can see the grill, **not** that
the agent is listening — `grill_status` answering with a `url` and
`canvas: "grill-interview"` is what says that, and `grill_attach` is what guarantees it
after a resume. When the listener is detached the panel says so in its banner and its
status line ("agent not listening"), and `grill_status` names the recovery.

On Finish, once the doc, any repo-level docs, and any final visual are saved, call
`grill_detach`. Do not try to kill the server process: the panel owns it, and closing the
panel or reloading extensions releases it.

Two read-only helpers exist for a harness that cannot show a canvas: `grill_status
{session}` (listener, watermark, staged count, URL) and `grill_read_staged {session}`
(what the user has staged but not yet Sent, so you can act without waiting for Send).
`grill_sessions {project}` lists sessions when the canvas must be opened on a specific one.

## state.json

What each field means. You write it only through `patch`.

```jsonc
{
  "topic": "…", "intent": "why this grill exists, 1-2 sentences", "doc": ".grill-with-ui/x/design.md", "project": "/abs/path", "created": "ISO",
  "agent": { "status": "waiting|working", "since": "ISO", "handled": 3 },
  "note": "optional short sentence shown above the question list",
  "domainModeling": true,  // LEGACY, accepted and ignored: the old opt-in flag. Never written by a new grill; old sessions still validate and Finish acts only on the pipeline
  "writingProfile": "clarity-baseline|strictest-available",  // optional; absent = clarity-baseline; strictest-available requires opt-in and lasts this grill
  "finished": { "doc": ".grill-with-ui/x/design.md", "visual": ".grill-with-ui/x/visual.html",
                "glossary": "GLOSSARY.md", "adrs": ["docs/adr/0001-slug.md"],
                "pipeline": { "durable": 6, "decisions": 2, "written": 1, "skipped": 1 }, "at": "ISO" },  // only after Finish; glossary is project-relative —
                // project-relative: repo-root GLOSSARY.md, or the matched bounded context's GLOSSARY.md in a
                // GLOSSARY-MAP.md repo; the pre-rename field "context" is still accepted and still read
  "visual": {                                                   // only after a visualize action
    "kind": "prototype|diagram", "version": 3, "at": "ISO",
    "note": "v3: discussion panel moved to the right per Q3",
    "stale": false,                                            // true after relevant ordinary decisions; no redraw or version bump
    "drawing": { "since": "ISO", "seq": 12 },                  // while a draw subagent runs; version is 0 before the first lands
    "queued": ["feedback: make the sidebar collapsible"],      // draw requests that arrived during a draw; next draw takes them
    "thread": [{ "who": "user|agent", "text": "…", "at": "ISO" }]
  },
  "terms": [{ "term": "…", "def": "…", "avoid": ["…"] }],
  "questions": [{
    "id": "q7", "round": 4, "deps": ["q2"], "title": "…", "body": "…",
    "options": [{ "k": "A", "text": "…" }],
    "rec": { "option": "A", "why": "…" },                       // or { "text": "…", "why": "…" }
    "status": "open|answered|deferred|reopened", "durable": false, "updated": false,
    "answer": { "kind": "accept|option|text", "option": "A", "text": "…" },
    "explore": { "at": "ISO", "rows": [{ "option": "A", "pros": ["…"], "cons": ["…"] }] },  // after an explore action
    "thread": [{ "who": "user|agent", "text": "…", "at": "ISO" }]
  }]
}
```

Send lines (`events.jsonl`, one line per Send; the panel's server appends it):

```jsonc
{ "type": "send", "seq": 12, "at": "ISO", "session": "/abs/session/folder", "actions": [
  { "q": "q15", "type": "answer", "kind": "accept|option|text", "option": "A", "text": "…" },
  { "q": "q8",  "type": "thread", "text": "…" },
  { "q": "q17", "type": "defer" }, { "q": "q3", "type": "reopen" }, { "q": "q9", "type": "explore" },
  { "type": "visualize" }, { "type": "visual-feedback", "text": "…" },
  { "type": "finish" } ] }
```
