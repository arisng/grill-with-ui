# Copilot extensions vs. canvas extensions

Two different things share the word *extension*. Most of the confusion this repo hit came
from that collision, not from either concept being hard.

- An **SDK extension** is a Node module that adds tools, slash commands and background
  logic to a session. It has no UI.
- A **canvas** is a panel the agent and the user both act on. The Copilot SDK models it as
  a *canvas contribution* of an extension: `createCanvas({ id, actions, open, onClose })`.
  A canvas is therefore an extension that also declares a surface, not a separate artifact.

This repo shipped the first and now ships the second, in one process.

## Comparison

| Feature | SDK extension | Canvas extension (a canvas) |
| :--- | :--- | :--- |
| **Mental model** | Headless engine: tools, commands, watchers | Shared workspace: a panel over artifact state |
| **Where it runs** | Copilot app, Copilot CLI (experimental) | A host with panels (Copilot app, VS Code Agents window); not a terminal |
| **Interaction** | Agent tool calls, user `/slash` commands | Both sides act on the same visible state |
| **Entry point** | `extension.mjs` that calls `joinSession({ tools })` | The same file calling `joinSession({ canvases })` |
| **`open()` returns** | nothing | an HTTP URL the host loads in the panel |
| **HTTP server** | optional | required — a canvas renders an HTTP page |
| **Packaging** | user, workspace, or plugin | the same three scopes |

## Corrections to the first version of this note

The first draft described `package.json` in the extension folder and `.github/extensions/`
as the shared path. Both were wrong for this repo, and both cost debugging time:

- **There is no `package.json`.** The runtime resolves `@github/copilot-sdk/extension`
  itself. This repo has no `package.json` anywhere, by design.
- **The bundled path is the namespace directory.** A plugin's canvas lives at
  `com.github.copilot/extensions/<name>/`, per Agent Plugins 1.0.0 §8.2. A bare
  `extensions/<name>/` at the plugin root is not the construct.

## The trap that cost the most

`extensions` in Agent Plugins 1.0.0 is **not** the Copilot canvas concept. §7 says a plugin
defines exactly two portable component types, skills and MCP servers. §8 defines
`extensions` as a reverse-domain namespace object:

```json
"extensions": { "com.github.copilot": { ... } }
```

It must be an object. A string there is reported and ignored. And §8 states plainly that
the spec assigns "no portable discovery, validation, loading, or failure semantics" to what a
client puts there — so only Copilot's own docs and a real load decide what it reads.

## Where to look next

- `.github/copilot-instructions.md` — this repo's architecture, including the one-writer rule.
- `docs/design.md` — the locked decisions behind the canvas.
- [`design-history.md`](../design-history.md) — why the browser tab was replaced.
