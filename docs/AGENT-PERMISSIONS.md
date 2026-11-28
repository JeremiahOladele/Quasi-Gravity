# Agent permissions, approvals, and storage

This page describes what the Quasi-Gravity agent can do in Phase 2, when it asks
for approval, and what is stored on disk or sent to your model provider. The
short version: **the model can request actions, but code decides approvals.**
Nothing the model reads (files, command output, project notes) can grant
permissions or change these rules.

## What the agent can read

- Workspace files, through `list_dir`, `read_file`, and `search`.
- `read_file` accepts a 1-based line range. Reads are capped (256 KB, 1000 lines).
- `search` runs over workspace text files, skips `.git`, `node_modules`, binary
  files, and sensitive files, and returns only match counts and short
  `path:line: text` snippets.
- A path that escapes the workspace with `..` is refused.
- A path outside the workspace always asks for approval.
- Files matching the sensitive-file patterns (`.env*`, `*.pem`, `*.key`,
  `id_rsa*`, `.npmrc`, `.netrc`, cloud credential files, `.git/config`, and
  similar) ask for approval **every time**, because their contents would be sent
  to the model provider.
- **Untrusted workspace:** tools are unavailable, so the agent reads nothing and
  runs nothing. It can still chat. Project instruction files are never read.

Attachments are different: they are explicit user actions, covered below.

## What the agent can write

- `edit_file` applies exact search-and-replace edits and is preferred.
- `write_file` creates a file or replaces it entirely.
- `delete_file` always asks for approval.
- Edits go through VS Code's workspace editing APIs, so open unsaved buffers and
  editor undo work. Existing line endings are preserved.
- Writes outside the workspace ask when
  `quasi.defaults.permissions.askBeforeWriteOutsideWorkspace` is enabled.
- These protected paths always ask before a write or delete, even inside the
  workspace:
  - `.git`, `.vscode`, `.github`, `.devcontainer`, `.husky`, `.quasi`
  - `AGENTS.md` (any folder), `package.json`, lockfile-adjacent build files,
    `pyproject.toml`, `setup.py`, `Cargo.toml`, `build.rs`, `pom.xml`,
    `Gemfile`, `go.mod`, `composer.json`, `Makefile`, `Dockerfile`,
    `docker-compose*.yml`, CI files, `.npmrc`, `.yarnrc*`, and similar
  - Shell and executable files: `.sh`, `.ps1`, `.bat`, `.cmd`, `.service`,
    `.desktop`, `.code-workspace`, `.csproj`
  - Sensitive-file patterns
- A large replacement (more than half the file removed, or more than 100 lines
  removed) asks as a destructive write.
- After many automatic changes in one message, a bulk-change approval asks once.
- Changes can be reverted from the chat **during the same session**. Undo is kept
  in memory only.

## What the agent can run

- `run_command` runs one non-interactive command at a time, always in the
  workspace root, with no stdin. Background and long-running servers are not
  supported.
- The default timeout is 60 seconds (maximum 300). Output is capped, ANSI
  terminal escapes are removed, and output is sent to the model provider.
- The terminal behavior depends on the safety profile:
  - **Safe:** ask before every command.
  - **Balanced:** exact allowlisted commands run without asking; everything else
    asks.
  - **Autonomous:** commands run without asking.
  - **Custom:** whatever permission set you configured.
- The allowlist is `quasi.agent.allowedCommands` (application-scoped). Entries
  must match the command exactly; there are no wildcards. A command containing
  shell metacharacters (`; & | > < $ ( ) \``, newlines), control characters,
  non-ASCII look-alikes, tabs, or double spaces is never treated as allowlisted.
  The default list is a small set of read-only git commands.
- Under Windows the command runs through the detected shell (`cmd.exe` or
  PowerShell); on macOS and Linux it uses the detected shell. The model is told
  which OS and shell are in use.
- Terminal changes cannot be undone by Revert all. Commit important work first.

## Every approval, and when it appears

Approvals are single-use and decided in code. The approval card shows the exact
path, diff, or command.

| Approval | When it appears |
| --- | --- |
| Sensitive file read | Reading `.env`, keys, credentials, and similar |
| Outside workspace | Reading outside the workspace; writing outside it when the setting says to ask |
| Protected path | Writing or deleting a protected path such as `.git/config`, `AGENTS.md`, or a shell script |
| Delete | Every `delete_file` call |
| Destructive write | A write that removes most of a file or more than 100 lines |
| Bulk change | After many automatic file changes in one message |
| Command | Per the safety profile and the allowlist |

Attaching a **sensitive** file also shows a confirmation dialog. Cancel is the
default; the dialog states that the contents will be sent to the provider.
Files outside the workspace are refused.

## Safety profiles and device-local settings

These live under `quasi.defaults` and are device-local. They are never exported,
and import ignores them.

- **Safe:** ask before terminal commands and before writing outside the workspace.
- **Balanced:** allowlisted commands run without asking; other commands and
  outside-workspace writes still ask.
- **Autonomous:** run commands and write outside the workspace without asking.
- **Custom:** permissions no longer match a preset.

These agent settings are also application-scoped, never exported, and ignored on
import:

- `quasi.agent.allowedCommands` — exact commands allowed under Balanced.
- `quasi.agent.maxIterations` — tool iterations per user message, clamped 1–100,
  default 25. At the cap the chat says so and offers **Continue**.
- `quasi.agent.useProjectInstructions` — load project notes, default true.
- `quasi.agent.saveHistory` — save chat history locally, default true.

## Project instructions

If the workspace is trusted and `quasi.agent.useProjectInstructions` is true,
the agent reads `AGENTS.md` and/or `.quasi/instructions.md` at the workspace
root. Each file is capped at 16 KB, with 32 KB total. Symlinks are resolved; an
instruction file whose real path leaves the workspace is refused.

The notes are sent in a **separate user-role context message**, inside a
delimited block with a random per-request boundary, labeled as untrusted project
notes. The system prompt stays fixed. The notes can never change permissions,
approvals, the allowlist, or the safety profile. A chip shows which files and
sizes were loaded, and opens a read-only preview of exactly what was sent.

## Attachments

Commands, composer buttons, and the Explorer context menu can attach the current
file or a selection. The snapshot is taken when you attach it, not when you send.

- Caps: 64 KB per file, 256 KB total, 10 attachments. Binary files are refused.
  Truncation is shown on the chip.
- Symlinks and path sandbox rules are the same as the read tools. Files outside
  the workspace are refused; a file whose real path leaves the workspace is
  refused.
- Sensitive files ask for confirmation (Cancel default).
- Attachment text goes into the prompt inside the same delimited, untrusted-data
  boundary used for tool results. Paths are workspace-relative.
- Unpinned attachments are cleared after sending. Pinned attachments stay, show
  their snapshot time, and have a **Refresh** action.
- History stores only chip metadata (path and size) for ordinary attachments,
  never content. Sensitive attachment metadata and content are not stored. On
  resume, attachments are not restored and the chat says so.

## Chat history: what is stored

History is **local to this workspace**. It is never synced, never exported, and
never included in Copy Diagnostics. One versioned JSON file is written per
conversation with an atomic temp-file rename. Files are validated and
size-capped on load; a corrupt file is skipped, not deleted.

Stored:

- Your typed user text and assistant text.
- Notices.
- Tool-call entries: tool name, scrubbed/bounded arguments, and a summary only.
  **No tool-result bodies and no command output are stored.** Read and search
  summaries are ranges/counts, not file content. Edit and write tool arguments
  keep only the path and edit/content size, never the old/new file text.
- Change cards: path and summary only. **No diff bodies are stored.** On resume,
  the card says undo is unavailable because undo is in memory only.
- Attachment chip metadata (path and size) for ordinary attachments.
- Token counts reported by the provider, when available.

Special rules:

- If a turn included an approved sensitive-file read or a sensitive attachment,
  the assistant text for that turn is stored as
  `[turn contained sensitive content, not stored]`. Your own typed text is kept.
- Approval ids and pending approvals are never stored.
- Before every write, the provider's exact-value redaction (including
  session-only keys) runs, then a best-effort pattern scrubber replaces common
  token shapes (`sk-...`, `ghp_...`, `github_pat_...`, `AKIA...`, JWTs, PEM
  private-key blocks, and `KEY/SECRET/TOKEN/PASSWORD=...` lines). **The scrubber
  is best-effort**: unknown credential formats can still slip through, so do not
  paste secrets into chat.
- Provider kind/host are stored with the conversation. If you resume and the
  active provider differs, the existing warning says earlier messages will be
  sent to the new provider before the next send.
- In an untrusted workspace, plain chat still persists, but restored tool
  entries are display-only and nothing is re-executed or re-requested.
- Retention is by oldest first: at most 50 conversations and about 2 MB total
  per workspace. Corrupt files are skipped and are not counted.

### Where history lives

History lives in the editor's application data directory, in the same
workspace-storage area used by extensions, under:

```
<User Data>/User/workspaceStorage/<workspace-hash>/quasi-gravity.quasi-agent/chat-history/<conversation-id>.json
```

The authoritative way to find it is **Quasi: Reveal Chat History Folder**.
Typical parent locations for a packaged build are:

- Windows: `%APPDATA%\Quasi-Gravity\User\workspaceStorage\...`
- macOS: `~/Library/Application Support/Quasi-Gravity/User/workspaceStorage/...`
- Linux: `~/.config/Quasi-Gravity/User/workspaceStorage/...` (or under
  `$XDG_CONFIG_HOME`)

Development builds launched from sources use `code-oss-dev` instead of
`Quasi-Gravity` (for example `~/.config/code-oss-dev/User/workspaceStorage/...`).
Portable mode and `VSCODE_APPDATA` / `--user-data-dir` change the parent.

Your app data directory may be included in system backups or a synced profile.
History persists after uninstall unless you delete it. Use **Quasi: Delete All
Chat History** (confirmation modal, Cancel default) or delete the files
manually. Turning off `quasi.agent.saveHistory` stops new writes but does not
delete existing history.

To scan one conversation file for a value, use your normal search tool on the
folder, for example:

```bash
grep -R -n --fixed-strings "YOUR-FAKE-SECRET" "<chat-history-folder>"
```

On Windows PowerShell:

```powershell
Get-ChildItem -Path "<chat-history-folder>" -Filter *.json |
  Select-String -SimpleMatch "YOUR-FAKE-SECRET"
```

## What is sent to the model provider

For each request the provider receives:

- A fixed system prompt: date, OS, shell, workspace name, available tools, and
  the safety/untrusted-data rules.
- The conversation text (user and assistant messages).
- Tool names, arguments, and tool results, each wrapped in the delimited
  untrusted-data boundary. This includes file contents the agent read and
  command output.
- Attachment snapshots you added, inside the same boundary.
- Project notes, when loaded (trusted workspace only), in a separate user-role
  context message.
- Token usage metadata, when the provider reports it.

API keys are **not** part of prompts, logs, stored history, or error text. A key
is only used by the provider adapter for the request's authorization header.
Quasi-Gravity sends no telemetry or crash data. Token usage is shown only when
the provider reports it; there are no hardcoded prices or cost estimates.
