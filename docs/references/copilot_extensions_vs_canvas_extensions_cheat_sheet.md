# GitHub Copilot: Extensions vs. Canvas Extensions Cheat Sheet

> **Core Relationship:** A **Canvas** is a specialized, visual type of **Extension** built specifically for the GitHub Copilot app.

---

### At-a-Glance Comparison

| Feature | Standard Extensions | Canvas Extensions (Canvases) |
| :--- | :--- | :--- |
| **Mental Model** | **Headless Engine:** Code-backed tools, slash commands, and background session logic. | **Shared Workspace:** Interactive visual UI for human-agent collaboration on an artifact. |
| **Where It Runs** | GitHub Copilot app & Copilot CLI *(experimental in CLI)*. | GitHub Copilot app only *(opens in the right side panel)*. |
| **Interaction** | **Conversational / CLI:** Triggered via agent tool calls or user `/slash` commands. | **Bidirectional UI:** Humans click/drag/edit in UI; agents read/write via exposed actions. |
| **How to Build** | Written manually in JavaScript (Node.js process via Copilot Extension SDK). | Generated & iterated via the `/create-canvas` skill inside a Copilot app session. |
| **File Structure** | JavaScript module running alongside the interactive session. | Folder with `package.json`, entry script (`extension.mjs`), and JSON `artifacts/`. |
| **Storage Scopes** | Repository, Personal/User, or bundled in a Plugin. | Repo (`.github/extensions`), User (`~/.copilot/extensions`), or bundled in a Plugin. |

---

### Quick Decision Guide

* **Use a Standard Extension when you need:**
  * Support in **GitHub Copilot CLI** (terminal workflows).
  * Custom **`/slash` commands** backed by custom code.
  * **Background session state** or event tracking (e.g., logging tool-call execution times).

* **Use a Canvas Extension when you need:**
  * A **visual, persistent artifact** in the **Copilot app** (e.g., Kanban board, issue triage dashboard, markdown planner, security alert fixer).
  * **Direct human manipulation** (clicking buttons, moving cards) that the agent immediately sees and builds upon.
  * **Rapid UI prototyping** via `/create-canvas` without writing boilerplate frontend code.

---

### Key Commands & Locations

* **Create a Canvas:** Type `/create-canvas <description>` in a GitHub Copilot app session.
* **Discover Canvases:** Copilot app sidebar $\rightarrow$ **Customize** $\rightarrow$ **Canvas** (or **Installed**).
* **Team-Shared Path:** `.github/extensions/<extension-name>/`
* **Personal Path:** `~/.copilot/extensions/<extension-name>/`
* **Distribution:** Both can be packaged and shared with teams via **Plugins**.