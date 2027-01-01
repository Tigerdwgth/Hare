<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lockup-dark.svg">
    <img src="docs/brand/lockup.svg" alt="Hare" width="240">
  </picture>
</p>

# Hare

English | [简体中文](README.zh-CN.md)

> *"A cunning hare has three burrows."* (狡兔三窟) — *Zhanguo Ce (Strategies of the Warring States)*
>
> The name comes from this proverb: a smart hare never keeps to a single burrow. Your agents live in many burrows — terminal sessions on many machines — and Hare is the one way into all of them.

[Website](https://tigerdwgth.github.io/Hare/en/) · [Quick start](#quick-start) · [Commands](#commands) · [Deployment](#deployment) · [Documentation](#documentation)

[![License: MIT](https://img.shields.io/badge/license-MIT-2fa35c.svg)](LICENSE)
[![Node.js >= 22.18](https://img.shields.io/badge/node-%3E%3D22.18-2fa35c.svg)](package.json)
[![GitHub: Tigerdwgth/Hare](https://img.shields.io/badge/GitHub-Tigerdwgth%2FHare-1d1b16.svg?logo=github)](https://github.com/Tigerdwgth/Hare)

Hare (Chinese name: 狡兔) is an open-source, self-hosted multi-agent dashboard: one web console for the Claude Code, Codex and OpenCode sessions running on all your dev machines (in zmx). Read how your projects stand and their documents, watch the sessions, open them as terminals. MIT licensed.

**The next-generation ADE (Agentic Development Environment).** Your Claude Code, Codex and OpenCode sessions are scattered across terminal sessions on several dev machines. Hare gathers them into one place:

- **Feishu document sync** — bind project Markdown to your own Feishu/Lark docx documents, with revision-based syncing and conflict review. [Setup and current format limits](docs/feishu-doc-sync.md).
- **One page per project**: agents keep a long context in mind, people do not, so Hare sorts it by project for people to read. Click a folder to see what waits for you, how far the project is and which documents changed last; to-dos and sessions follow below. Add a whole directory and its documents stay listed and up to date. On the desktop and on the phone. [Details](docs/project-page.md).
- Open local Markdown and HTML in a project folder, highlight text, and discuss it with people and agent sessions on desktop or mobile.
- **Web Dashboard**: a desktop page and a mobile page at `/m`. See the status of every session and open any of them as a full terminal.
- **Notifications**: a macOS menu bar status light, system notifications on your phone and a Feishu group bot tell you which session is waiting for you, without opening the page.
- **Between sessions**: an agent can send another session a message or start a new one, and a conversation can be migrated to another machine and continue there.

> The dashboard interface is available in English and Simplified Chinese: you choose one the first time you open it and can switch at any time in Settings; the choice is stored with your account. The documents under `docs/` are written in Chinese, and so is the output of the command-line setup wizard and the daemon. Command names, MCP tool names and configuration keys are in English.

## Architecture

```
 dev machine A ─┐  terminal sessions (zmx): claude / codex / opencode / shell
 dev machine B ─┼─ daemon ──WebSocket──▶ relay (central server) ◀── browser: desktop / and mobile /m
 dev machine C ─┘   ├ hooks/status.js    agent status events      ◀── macOS menu bar light
                    ├ MCP server + CLI    messages / migration ────────▶ Web Push / Feishu group bot
                    └ load reports, conversation bindings, uploads
```

| Part | Location | Responsibility |
|---|---|---|
| daemon | `lib/`, `hooks/`, `bin/` | Runs on every dev machine:<br>• scans local sessions with zmx as the source of truth, including sessions created by hand<br>• opens PTY terminals for the browser<br>• reads agent hook events and derives the session status<br>• reports CPU, memory and GPU load<br>• offers MCP tools and a CLI to agents through a local socket<br>Sessions live in zmx, not in the daemon, so restarting the daemon does not affect them |
| relay | `packages/server/` | Login, session ownership and sharing, pins, project folders (`project-folders.json`), messages between sessions (memory only), migration orchestration and notification delivery. Everything forwarded to a browser is filtered per user first |
| front end | `packages/server/frontend/` | A React front end with two entry points: desktop `/` and mobile `/m` |
| menu bar | `packages/menubar-macos/` | A small Swift app that shows the status and names of your sessions in the menu bar and around the notch, but no messages. The menu uses the same names as the session list, so a title generated from your prompt can appear there; what opens by itself around the notch never shows one |

## Features

### Sessions and terminals

| Feature | Description |
|---|---|
| Multi-machine session list | The sessions of every online dev machine in one list, including sessions created by hand. Sessions can be filed into **cross-machine project folders**: one folder holds sessions from any number of machines, and folders nest. The folder tree lives on the relay, one tree per user, so desktop and mobile show the same thing. Unfiled sessions form one flat list on desktop and mobile, ordered by recent activity, with a machine label on every row. Administrators can still group by owner. Renaming really renames the session (a zmx session keeps its socket name and carries the new name as a label) ([docs/session-folders.md](docs/session-folders.md), [docs/terminal-backends.md](docs/terminal-backends.md)). Choose a dev machine in the new-session form, which remembers your last choice. Files has its own remembered machine selection. Folders appear directly after pins and before the unfiled list, each with its own collapse control and the number of things that wait for you, and each folder can pin one of its sessions to its top. Create folders with the folder icon beside New at the top.  |
| Full terminal | The browser attaches straight to the session in zmx. A screenshot pasted into the terminal, or a file dropped on it, is uploaded to the machine the session runs on and its path is typed into the terminal. Images and documents pasted or dropped into the input box below the terminal first become attachment cards (images get a thumbnail; images and text documents can be opened for a preview), and their paths are sent together with your text when you press Enter (Enter sends nothing while a card is still uploading or has failed; a card that failed because the connection dropped has a "Retry" button). On phones and tablets, what you pick with the "Image/file" key, drop on the terminal or share from another app becomes a card first, too, and so does an image put in with the "Paste" key on an https page. The terminal stays at the newest output until you scroll up; the "⤓ Latest" button jumps back to it (the session's scrollback is replayed into the browser terminal and scrolled there). CJK input methods are supported. In the input box, Shift+Tab goes to the program (Claude Code switches modes with it) and leaves your text alone. Web addresses in the terminal open with one click, including ones broken across several rows. Copying multi-line code joins the rows that were only broken by the screen width, so it can be pasted and run. Images in Codex replies are drawn in the terminal ([docs/terminal-backends.md](docs/terminal-backends.md)). |
| Direct terminal | When the browser and the dev machine are in the same Tailscale network, terminal output and keystrokes go straight between them instead of through the relay; login, permissions and the session list still go through the relay, which issues a short-lived ticket for each terminal. If the direct connection cannot be made, or dies (a Wi-Fi change is noticed within about 10 seconds), the terminal reopens through the relay by itself, then switches back to direct on its own: at once when the dev machine reports a new address (its port changes when the daemon restarts) or the panel is shown again, otherwise after 10 seconds, backing off to every 5 minutes. While nobody watches a session through the relay, the dev machine stops sending its output to the relay at all. An https page needs a `wss://` address ([docs/direct-terminal.md](docs/direct-terminal.md)) |
| Several relays | Run a relay on several machines as one cluster (a `cluster.json` in each relay's data directory): open any of them and you get the same accounts, machines, sessions, folders and tasks. One relay is the leader and holds the data; the others forward everything to it and copy its data files every second; page assets (`/assets/*`) that a relay has in its own build are served by that relay instead. If the leader goes away, the first relay in the list that has the data takes over in about 10–15 seconds, and dev machines and browsers reconnect by themselves; daemons learn the list from the relay and try the next one when theirs is down, with no config change. Every dev machine on the tailnet is an entry too: its daemon serves the Dashboard at `http://<that machine>:7383` and forwards it to whichever relay it is connected to, holding no data itself. An admin can mark your own dev machines "can take over" in the Machines panel: such a machine then runs a relay node with a full copy of the data and becomes the leader when every fixed relay is down, with no `cluster.json` to edit by hand ([docs/multi-relay.md](docs/multi-relay.md)) With `server.httpsEntry` set on an entry, pages opened over http are redirected to that https address (docs/multi-relay.md, section 5). |
| Ownership and sharing | Every session belongs to one user. A regular user sees only their own sessions and sessions shared with them. Each machine can have a default owner, and a session can be shared with specific users. People a session is shared with can watch and type, but only the owner (or an admin) can stop it or delete its conversation history. Admins can hand a session to another user with "Transfer to…" in its context menu (on the phone, in its session actions) |
| Pins | Folders at any depth and sessions on different machines can be pinned to the top of the list. Pinned folders carry their subtrees and appear before pinned sessions; their order is adjustable. Pins are stored per user on the relay, so desktop and mobile show the same set |
| Git badges | A session row shows the repository, branch and worktree it is in ([docs/git-worktree-display.md](docs/git-worktree-display.md)) |
| Project docs | Read the Markdown / HTML documents of the session's project inside the Dashboard, refreshed automatically when a file changes. On desktop it is the "Docs" button at the top of the sidebar; on mobile it is in the session's ⋯ menu. On a phone or tablet, tap a picture or diagram in a Markdown document to enlarge it. Each session also keeps a list of session documents at the top of the panel; agents attach and detach them with `hare_docs` / `hare docs` ([docs/project-docs.md](docs/project-docs.md)). On a [project page](docs/project-page.md) one Markdown or HTML file can be made the project document: the page shows its status section, and agents look it up with `hare_project` / `hare project` before they start |
| HTML dashboards | HTML dashboards and reports that agents generate open like a real static site, in the docs panel or in a new tab: relative scripts and styles, `fetch` of data files, ES modules, CSS images and fonts, links between pages and anchors all work. Clicking a `.html` file in the file browser opens it the same way. They have a table of contents, and when any file a page loaded changes it reloads and stays where you were reading. Pages run in a sandbox with an opaque origin and cannot reach the Dashboard's login or APIs. With an older relay or daemon the panel falls back to the single-file view and says why ([docs/project-docs.md](docs/project-docs.md) section 11) |
| Mobile `/m` | A separate interface built for phones. Settings → Phone on the desktop shows its QR code; scan it with the phone's camera to open the page. The send key sits inside the input box; below it are Esc, ^C, Tab, the arrow keys (hold one to repeat), a jump to the latest output, and "More" with the other desktop shortcuts (`/clear`, `/compact`, paste, Shift+← and others). On a large tablet the session list stays at the left. A tablet, half of its screen too, has room for `/clear` and `/compact` in the row itself, and for "Model" where it is a little wider. "Model" shows the model and the thinking effort of the session and switches them without interrupting it |
| Disconnects and reconnecting | Before the page has connected, the session list says "Connecting…" instead of claiming there is no dev machine. When the connection has been gone for two seconds, the title line of the terminal counts down to the next retry and offers to reconnect at once (without a terminal, a banner at the top does); meanwhile the terminal keeps its size and its place, and the selected text until it has reconnected. After a restart of the relay the session list stays as it was until the machines are back; the sessions of a machine that has not reported them for five seconds leave the list, and the title line and the end of the list say whether it is offline or still connecting; those of a machine that an admin has removed leave at once. When you return to the page after the phone slept or changed networks, the page first checks that its connection still works and replaces it at once if it does not. Keystrokes typed into the terminal while disconnected (or while the dev machine is offline) are kept, up to 4 KB, and sent in order once the terminal has reopened, but not for a session that has ended; the input box at the bottom of the terminal can still be typed in, and Enter sends once you are back online. If the connection ends before a line you just sent was confirmed, or the dev machine had just gone, the line goes back into the box with a note, and you decide whether to send it again. When the terminal is opened again (after reconnecting, or on return from the background), its history does not run past: the picture changes once, when all of it has arrived. If you had scrolled up, the same lines stay in view, also when another device opens the session. Text you have not sent, and a line that was not confirmed yet, are still there after a reload, or after the phone's system dropped the page (an attachment that had already arrived on the dev machine comes back as its path in the text; one day on the phone, gone when you sign out). In the "Files" tab an offline dev machine is reported at once and a listing with no answer after 15 seconds says so; both offer "Retry" |
| Stop and rename | Stopping a session and signing out ask in an in-page dialog. After you confirm a stop the row shows "Stopping…" and its button is disabled, so it is not sent twice; no answer within 20 seconds is reported. A renamed session shows its new name right away (spaces, dots and colons become hyphens, as on the dev machine) and goes back to the old name if the rename fails or the connection drops |
| Session titles | A session shows the name it has inside its agent: a title that Claude Code, Codex, OpenCode or agy generated replaces automatic names like `new-claude-…`, and a `/rename` in Claude Code replaces the name in Hare. A name typed in Hare is only replaced when you type a different one in Claude Code afterwards. One entry in the session menu switches between the two names. Addresses and links stay the same, and titles never appear in notifications ([docs/session-folders.md](docs/session-folders.md#会话标题session-titles)) |
| Tabs at the top | Open sessions can sit above the terminal like browser tabs, with the sidebar folded to its narrow rail: Settings → Appearance → Session tabs ([docs/appearance.md](docs/appearance.md#会话标签位置)) |
| Split view | Two sides next to each other, each with a session or a page (project page, document, web page): two sessions at once, also from different machines, or a session beside a document. Start it with the split button above the terminal, with "Open in split view" in a session's menu, or by dragging a session from the list or its tab onto a side. The side with the accent line has the keyboard, and a session's documents open over its own side. Drag the divider to resize, or to the edge to close that side. The mobile page and the apps have it too on a tablet held sideways: two phones side by side, working like Split View on iPhone Duo. Drag a header to split or swap, tap the divider to pair two sessions so that they open together ([docs/split-view.md](docs/split-view.md)) |
| Keyboard and touch | Desktop: ⌘K (Mac) / Ctrl+K focuses the session search (Ctrl+K still goes to the terminal when the terminal has focus); in the search box Enter opens the first result and ↑↓ moves between results; Alt+Shift+↑/↓ switches sessions in sidebar order (in tab order when the tabs are at the top) and Alt+J jumps to the next session that needs you; in an AGY session Alt+M (Option+M on a Mac, the "Alt M" key in the input box on a phone) sends the text in the box without queueing it; clicking the current session's row puts focus back in its terminal. With a keyboard at a tablet these keys work too, and what you type before tapping the input box still goes into the box of the session in front of you; with a trackpad or a mouse there, a click opens links and files in the terminal, dragging selects and copies, and the right button is the "⋯" of what is under it. The sidebar's divider and the one between two sides can be focused with Tab and moved with ←/→. On touch devices without hover, session rows always show the stop button and a "⋯" menu button; rows of Needs you show only "⋯" |

### Status awareness

| Feature | Description |
|---|---|
| Status lights | The desktop, phone and menu bar share five states: Working, Needs approval, Waiting for your answer, Done and Idle. Needs you groups approvals, questions and unread completions of your own sessions and those shared with you; an admin sees other people's sessions in the list but not in Needs you. Opening a session marks that completion as read across your devices. The browser tab title starts with how many sessions are waiting for you, for example "(2) ", also on the pixel and usage views, and the tab icon gets a dot. |
| Phone / Feishu notifications | When a session needs confirmation, finishes, or an agent asks you something, the session's owner gets a system notification (Web Push) and a Feishu group-bot card. A notification contains only the session name, the state and the machine name ([docs/notifications.md](docs/notifications.md)) |
| Pixel town | Every session is a pixel character that moves around according to the session's state |
| macOS menu bar light and island | Watches only your own sessions. An island around the notch, modelled on Claude Island, shows who is working, finished or waiting, and opens by itself when a session waits for you. Pinned sessions come first in the menu, the rest are ordered by creation time. Clicking a session switches to the Dashboard tab that is already open, whichever entry address it uses, and opens the session there ([packages/menubar-macos/README.md](packages/menubar-macos/README.md)) |

### Multi-agent collaboration

| Feature | Description |
|---|---|
| Session messaging | An agent can see which sessions there are, read the output of another one, send it a message, and start a new session with something to do:<br>• MCP tools `hare_list_sessions` / `hare_read_output` / `hare_send` / `hare_reply` / `hare_spawn`<br>• the `hare msg` command<br>A message is delivered only when the target is idle; while the target is running or stopped at a confirmation prompt, it is queued. Replies are pasted back into the sender's session, so there is nothing to wait for. Messages live in the relay's memory only and are never written to disk ([docs/session-messaging.md](docs/session-messaging.md)) |
| Cross-machine migration | Move an agent conversation to another machine and continue there. Uncommitted and unpushed changes travel along and are restored in a new worktree on the target (branch `hare/migrate/<id>`). The source session is closed and the conversation archived for 30 days (MCP tool `hare_migrate`, command `hare agents migrate`, or "Migrate to…" in the Dashboard context menu) |
| Load awareness | Every dev machine reports CPU, memory and GPU memory, shown in Settings → Machine load and by `hare machines`. New sessions and migrations get a machine recommended by load; when a machine stays busy, Hare names the idle sessions that could move |

### Operations and accounts

| Feature | Description |
|---|---|
| Crash recovery | At startup the daemon recreates lost, tracked agent sessions **in zmx**. It keeps the Dashboard name, owner and working directory and resumes the recorded conversation ID. Install the daemon as a service for boot recovery. [Recovery and migration](docs/terminal-backends.md#8-开机恢复-agent-会话) |
| Usage statistics | The "Usage" view of the Dashboard (on desktop, in the view switcher at the top of the sidebar) adds up the spending of the three agents (see [Usage statistics](#usage-statistics)) |
| Account quotas | The bar at the top shows the remaining weekly allowance for Claude Code, Codex, agy, Grok Build, Grok Bot and OpenCode Go accounts, plus Codex accounts held by a self-hosted claude-relay-service. Open it for five-hour limits, other windows and reset times, and to hide single accounts or the whole bar. [Account quota](docs/usage.md#account-quota--账号额度) |
| Codex auto-continue | A Codex session created from the Dashboard gets `continue` sent automatically after a capacity error or a 429 rate limit (see [below](#codex-auto-continue-on-capacity-and-rate-limit-errors)) |
| Claude Code hooks | The setup wizard can install four hooks: a `PreToolUse` guard for dangerous commands (see [Dangerous-command rules](#dangerous-command-rules)), auto-formatting of edited `.py` files, a `pycodestyle` check of staged Python files before `git commit`, and a fix for relative paths in the Write tool |
| Accounts | An administrator creates users; users can change their password, avatar and nickname. Everything you set lives in "Settings" (the gear in the sidebar on desktop, your avatar in the top bar on mobile): account, password and sign-out, theme, quota bar, language and accent color, sounds and notifications, machine load, Feishu sync, and for administrators whose sessions to show, users and dev machines. Session tabs and the QR code of the phone page are on desktop only. New dev machines join with a one-time invite code |
| Interface language | English and Simplified Chinese. The first time you open the Dashboard (desktop or mobile) you choose one, pre-selected from your browser language; switch at any time under Settings → Appearance or with the small switch on the sign-in page. The choice is stored with your account, so it follows you to other devices ([docs/i18n.md](docs/i18n.md)) |
| Accent color | Pick one of eight presets or any custom color under Settings → Appearance and it applies at once; each theme derives a palette that meets WCAG AA contrast, and the choice is stored with your account like the language ([docs/appearance.md](docs/appearance.md)) |

## Quick start

### Let your agent install Hare

Replace the bracketed fields and send this prompt to any agent you use: Claude Code, Codex, OpenCode, or another.

```text
Please install Hare (https://github.com/Tigerdwgth/Hare) for me, following docs/install.md.
Set up the relay on [relay machine and SSH access], create administrator [admin username], and make the Dashboard available at [full URL reachable by the browser and dev machines].
Connect every machine in [dev machine list and SSH access for each]; for a single-machine setup, use the same machine for both roles. Install on remote machines over SSH.
Run hare doctor on every dev machine, then log into the Dashboard in a browser and confirm they are all online.
Stay with the installation from start to finish, fix problems as they arise, and give me the access URL and verification results.
If you find a Hare compatibility bug, file an issue on the project's GitHub with reproduction steps and redacted logs, removing passwords, tokens and private machine details.
```

### Manual installation

Hare runs on macOS and Linux (arm64 / x86_64). Three commands: start the relay, add a dev machine, upgrade. The install script brings its own Node when the one on your PATH is older than 22.18 (a private copy; your system Node is left alone) and zmx 1.0.2. It never uses sudo or edits your shell profile. Downloads of Node, zmx and Hare release bundles are verified with SHA-256; `--ref` source archives have no checksum and rely on HTTPS.

**Terminal sessions use zmx.** New agent sessions run in [zmx](https://zmx.sh) by default, so dev machines need zmx ≥ 1.0.0 (Hare is tested against and pins 1.0.2); the install script sets it up. To install it yourself, use the official binary: `curl -fsSL https://zmx.sh/a/zmx-1.0.2-<linux|macos>-<x86_64|aarch64>.tar.gz | tar -xz -C ~/.local/bin zmx`, or `brew install neurosnap/tap/zmx` followed by `brew pin zmx`. Avoid installers that auto-upgrade: upgrading zmx can end every running session. A daemon run by launchd / systemd only sees the PATH captured by `hare service install`, so re-run it from a shell that finds zmx. See [docs/terminal-backends.md](docs/terminal-backends.md).

### Start the relay

Pick one machine that every dev machine and your browser can reach:

```bash
curl -fsSL https://raw.githubusercontent.com/Tigerdwgth/Hare/main/install.sh | sh -s -- --ref main --no-zmx
hare server init --admin alice      # data directory, first administrator (asks for a password), a launchd / systemd user service, then prints the address
```

Open the printed address in a browser (mobile: `/m`) and log in as alice. HTTPS and public access are covered in [Deployment](#deployment).

### Add a dev machine

```bash
hare invite --server http://relay.example.com:3000 --user alice    # on any machine with hare: issues an invite code and prints the next line
curl -fsSL https://raw.githubusercontent.com/Tigerdwgth/Hare/main/install.sh | sh -s -- --ref main --server http://relay.example.com:3000 --code <code>   # on the new dev machine
```

After installing, the second line runs `hare join`: it checks the terminal backend → joins the relay with the invite code → hands the daemon to launchd / systemd → installs the status hooks for whichever of Claude Code / Codex / OpenCode / agy the machine has, and the MCP tools for Claude Code / Codex / OpenCode → confirms that the relay sees the machine online. Every step can be re-run and steps already done are skipped (the same invite code is never spent twice). In a container without a usable systemd user instance it starts the daemon in the background instead and says why. `--no-service`, `--no-hooks` and `--no-messaging` skip a step.

An administrator can also issue invite codes from the "开发机" (Dev machines) panel, opened from Settings → Admin → Manage machines ("＋ 添加开发机", Add dev machine). It shows two commands: the line above for a machine without Hare or zmx, and another line for a machine that has both. The panel also rotates the token of an existing machine (run the line it shows on that machine, and the old token stops working at once; if the machine was installed with `--no-…` options, add the same ones after `hare setup`) and revokes machines. Agent sessions that are already open must be restarted before they see the newly registered MCP tools. A container without a Tailscale interface can reach the relay through a SOCKS5 proxy: see `centralServer.socks5Proxy` in [Configuration file](#configuration-file).

### Open your existing Dashboard without a Tailscale login

Install Hare on the new computer. On a dev machine already connected to the relay, run `hare pair host` and press Enter. Within five minutes, run `hare pair connect` on the new computer and paste the Key privately. Open <http://127.0.0.1:7383> and sign in with your existing Hare account. Your existing machines and permissions stay in place. Use `hare pair open` to reconnect.

Either computer can generate a Key offline with `hare pair key`. Enter it at both prompts. To register the new computer as a dev machine too, use `hare pair join` with an administrator’s invite. See [Tailcat pairing](docs/tailcat.md) for installation, first use, and revocation.

### Send files over Tailcat

Run `hare pair send "report.pdf" data.bin` on the sender. On the other computer, run `hare pair recv ~/Downloads` and paste the one-time code within five minutes. Both machines need Hare. No account, daemon or previous pairing is required. Existing files are preserved. See [Tailcat file transfers](docs/tailcat.md#一次性收发文件).

On a paired desktop, run `hare pair share laptop-a --always --codex codex` once in your project. Sharing reconnects at desktop login. The host can use `hare pair send --to laptop-a test.txt` or `hare pair task laptop-a "Run the tests"`. Approve each request on the desktop. Omit `--codex codex` for files only. Stop with `hare pair unshare`. To automatically accept files and run tasks from a trusted host, replace `--always` with `--trust`. You can also opt in during pairing with `hare pair connect laptop-a --trust --codex codex`.

Add `--ssh` when sharing and use `hare pair ssh-on laptop-a` on the host to allow the reverse connection. After [configuring OpenSSH](docs/tailcat.md#双向-ssh), use `ssh laptop-a.hare` and `ssh host.hare` in the two directions.

### Check and upgrade

```bash
hare doctor                 # checks Node, node-pty, zmx, the service, relay reachability and the token, hooks / MCP and disk space, with a fix for each (--json for machines)
hare upgrade --ref main     # switches to the new version and restarts the daemon (sessions keep running); rolls back if it does not reconnect in time
```

Upgrade the relay machine first (there `upgrade` restarts the relay before the daemon), then the dev machines.

**Behaviour change: the daemon now verifies the relay's TLS certificate.** It used to accept any certificate on `wss://`. A dev machine whose relay uses a self-signed or internal-CA certificate stops connecting after the upgrade; the daemon log and `hare doctor` name the reason. Fix it with one of `centralServer.caFile` (trust that CA) or `centralServer.insecureSkipTlsVerify` (turn verification off, not recommended) in [Configuration file](#configuration-file), then restart the daemon. Relays on plain `ws://` are not affected ([docs/install.md](docs/install.md) section 13).

- `--ref main` installs the source of the main branch and runs `npm ci` on the machine (it needs access to an npm registry). No release bundle has been published yet; once one is, leaving out `--ref` installs the latest release, which carries every dependency so the machine does not need npm.
- Slow or blocked networks: put mirror variables in front of `sh`, e.g. `curl -fsSL … | HARE_NODE_MIRROR=https://npmmirror.com/mirrors/node HARE_NPM_REGISTRY=https://registry.npmmirror.com sh -s -- …`; add `HARE_GITHUB_PROXY=<prefix>` when GitHub is slow, or use the standard `https_proxy`. When a download fails the script lists these variables.
- Hare is installed in `~/.local/share/hare` (`HARE_PREFIX` changes it) and the `hare` command is linked into `~/.local/bin`; configuration and state stay in `~/.hare`. The layout, every option and the mirror variables are in [docs/install.md](docs/install.md).
- Running from a git checkout (to work on Hare itself): after `git clone`, run `npm install` in the repository root and in `packages/server`, and replace `hare …` below with `node <repo>/bin/cli.js …`. `hare join`, `doctor` and `server init` work the same way; `upgrade` only manages the directory the install script created.

### Local hooks for Claude Code (optional)

```bash
hare        # interactive wizard
```

The wizard registers Hare's hook scripts in `~/.claude/settings.json`: session status and events, the dangerous-command guard, Python formatting, the pre-commit check and the Write path fix. The commands point at the installed Hare directory, so an upgrade updates the hooks too. A machine set up with `join` can use the Dashboard without ever running the wizard.

Note: the wizard rewrites `config.json` as a whole. If you run it on a machine that has already joined, enter the relay address and token again at the "Web Dashboard 配置" (Web Dashboard configuration) step, or the existing connection settings are wiped.

## Commands

```bash
hare                          # setup wizard (Claude Code hooks + manual relay address)
hare --help                   # list the commands
hare --remove                 # remove this project's hooks and delete ~/.hare
hare --daemon start|stop|status      # start / stop the daemon by hand (start detaches; add --foreground to stay attached)
hare service install|uninstall|status   # manage the daemon with launchd (macOS) / a systemd user service (Linux)

# agent integration
hare --install-status-hooks  # status for Claude Code / Codex / OpenCode / agy; an agent started by another agent does not change its session
hare --install-messaging      # --remove-messaging to uninstall

# collaboration (inside an agent session or a terminal; add --json for machine-readable output)
hare msg whoami|ls|send|read|reply|spawn           # session messaging; spawn starts a session with something to do
hare project                              # the project this session is in: project document, to-dos, sessions
hare docs [ls] | attach <target> [--title <title>] | detach <target>   # documents attached to this session: list, attach (no popup), detach
hare machines                                  # machine load
hare agents restore [--dry-run] [--session <session name>]   # manually resume in an existing idle pane
hare agents migrate …                           # cross-machine migration (see --help)

# onboarding, checks, upgrades
hare invite --server <relay> --user <admin> [--machine-id <machine>] [--label <note>] [--ttl <minutes>]   # prints the commands to run on that machine
hare join --server <relay> --code <code> [--machine-id <name>] [--label <note>]   # join + service + hooks + MCP + online check
          [--no-service] [--no-hooks] [--no-messaging] [--wait <seconds>] [--join-only]
          [--ca-file <CA certificate>] [--insecure-skip-tls-verify]                    # wss:// relay with a self-signed / internal-CA certificate
hare setup [--no-service] [--no-hooks] [--no-messaging]   # re-run every join step except joining, on a machine that already joined
hare doctor [--json]                                   # step-by-step self check with fixes; exit code 1 when something is wrong
hare upgrade [--version <vX.Y.Z> | --ref <branch|tag|commit> | --bundle-url <url>] [--timeout <seconds>] [--force]

# relay
hare server init --admin <user> [--port 3000] [--host 0.0.0.0] [--data-dir <dir>] [--no-service]
hare --server start|stop|status          # run the relay in the foreground; port and bind address come from the server section of config.json
sudo hare --deploy dashboard             # write the relay as the systemd service claude-dashboard

# usage reports (the data behind the "Usage" view; the daemon already reports hourly)
hare --usage-report               # collect and report once, right now
hare --usage-schedule install     # macOS: hourly report through launchd, for a machine that runs no daemon; status / remove to inspect or uninstall
hare --crontab install            # Linux: hourly report, plus daemon autostart and a 5-minute watchdog; status / remove to inspect or uninstall
```

`hare --deploy client` no longer installs anything: use `hare service install` without `sudo`. If the machine still has the old system-level service, stop it with `sudo systemctl disable --now claude-hooks-daemon`.

## Usage statistics

The "Usage" view of the Dashboard adds up what Claude Code, Codex and OpenCode cost on each dev machine, broken down by machine, user, harness or model, with daily stacked trends. Desktop and `/m` share machine multiselect, today / 7-day / 30-day / custom ranges, and expandable machine details. Totals use USD and billion tokens. See [Usage views and API](docs/usage.md). The daemon on each dev machine reports the data: two minutes after it starts and then every hour, it runs [ccusage](https://ccusage.com) at low priority to read the local session logs, normalises the result and POSTs it to `/api/usage/report` through the relay it is connected to. ccusage is one of Hare's own dependencies, so nothing else needs to be installed. The first report after joining sends the machine's whole history. Later reports look back `lookbackDays` days. A machine reports its full history again after it is renamed or moves to another relay.

The collector reads the `usage` section of `~/.hare/config.json` (every key is optional):

| Key | Default | Description |
|---|---|---|
| `autoReport` | `true` | `false` stops the daemon's hourly report |
| `username` | the machine ID | The Dashboard user the usage is attributed to. **Must be an existing user on the platform** |
| `ccusageCmd` | the ccusage bundled with Hare | Path of another ccusage executable (20.x or later) |
| `lookbackDays` | `7` | How many days each report looks back, to fill in missed reports |
| `codexHome` | `~/.codex` | Codex log directory; separate several with commas |
| `proxy` | none | HTTP proxy ccusage uses to download its price table, e.g. `http://127.0.0.1:7890`. Without the table, new Claude / Codex models price at zero and those rows are held back |

The report endpoint authenticates with `centralServer.machineToken` (the same list as the WebSocket handshake), so no extra credential is needed. Records are stored idempotently by `(user, machine, agent, date, model)`: reporting the same data again overwrites it and never adds it up twice.

A regular user sees only their own usage on the page. An administrator sees everyone by default and can switch to "仅我" (only me).

## Codex auto-continue on capacity and rate-limit errors

When a Codex session prints a model capacity error (`model at capacity`) or a 429 rate-limit error (`exceeded retry limit, last status: 429 Too Many Requests`) in its terminal, Hare sends `continue` (plus Enter) to the pane that failed. It has the same effect as typing "continue" yourself to push a stuck Codex along.

- **Scope**: only Codex sessions created from the Dashboard. A Codex started by hand in your own terminal (zmx) is left alone; Claude and other sessions never trigger it.
- **Cooldown**: after each automatic send, the same session is not triggered again for 30 seconds by default. Errors already on screen at the moment monitoring attaches do not count.
- **Matching**: case-insensitive, against the last 2048 characters of output, so an error message that the output stream splits into chunks still matches.
- **Turning it off / tuning**: edit the `codexWhip` section of `~/.hare/config.json` and restart the daemon:

```json
{
  "codexWhip": {
    "enabled": false,
    "cooldownMs": 30000
  }
}
```

## Deployment

### Relay (central server)

Use the two commands in [Start the relay](#start-the-relay). `hare server init` does three things, and re-running it never creates a second user:

- **Data directory** `~/.hare/relay/` (`--data-dir` changes it): `users.db`, `jwt-secret`, `migrations.jsonl`, `project-folders.json` and `traffic.jsonl` (hourly traffic totals, [docs/traffic-stats.md](docs/traffic-stats.md)) live here, outside the code directory, so replacing the code during an upgrade cannot lose the accounts;
- **First administrator**: created only while the database has no users; the password is typed twice in the terminal, or comes from `HARE_ADMIN_PASSWORD`;
- **Service** (user level, no root) with `HARE_HOME` / `DB_PATH` / `PORT` / `HOST` in its environment. If you use a custom `HARE_HOME` and the relay was installed before this variable was written, run `hare server init` again; `hare upgrade` does not add it. Without a usable systemd user instance it prints the command to run the relay in the foreground under your own supervisor (`--no-service` does the same). It stops before installing anything when another program holds the port, and reports success only after the relay has answered.

| Platform | Service file | Restart the relay | Log |
|---|---|---|---|
| macOS | `~/Library/LaunchAgents/com.hare.relay.plist` | `launchctl kickstart -k gui/$(id -u)/com.hare.relay` | `<data directory>/relay.log` |
| Linux | `~/.config/systemd/user/hare-relay.service` | `systemctl --user restart hare-relay` | `journalctl --user -u hare-relay -f` |

On a Linux server also run `sudo loginctl enable-linger <user>` once, so the relay keeps running when nobody is logged in.

The relay reads these environment variables:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Listening port |
| `HOST` | `0.0.0.0` | Bind address. To serve only inside a Tailscale network, set it to this machine's Tailscale IP (`tailscale ip -4`) |
| `DB_PATH` | `packages/server/users.db` | Location of the account database (`server init` sets `~/.hare/relay/users.db`). `jwt-secret`, `migrations.jsonl`, `project-folders.json` and `traffic.jsonl` live in the same directory |
| `JWT_SECRET` | generated on first start | When unset, a random secret is generated and stored in `jwt-secret` next to the account database |
| `SSL_CERT` / `SSL_KEY` | `certs/cert.pem` / `certs/key.pem` | When both files exist the relay listens on HTTPS |
| `HARE_PUBLIC_HTTPS_ORIGIN` | unset | Public HTTPS origin for this dashboard, e.g. `https://relay.example.com`. On an insecure HTTP page, the Feishu document panel uses this address to link to the same document over HTTPS. The QR code in Settings → Phone uses it too. Overrides `server.publicHttpsOrigin` in the relay's `~/.hare/config.json`. Restart the relay after changing it. |
| `MACHINE_TOKENS` | empty | The legacy list of dev machine credentials (comma separated, not bound to a machine). Machines installed with an invite code do not need it |
| `HARE_PUSH_EXTRA_HOSTS` | empty | Extra push-service hosts accepted for Web Push subscriptions, comma separated: `push.example.com`, `*.push.example.com` (subdomains), `push.example.com:8443` (only that port). By default only the known push services are accepted ([docs/notifications.md](docs/notifications.md) section 6) |
| `HARE_FEISHU_EXTRA_HOSTS` | empty | Extra hosts accepted for Feishu bot webhooks, same syntax. By default only `open.feishu.cn` and `open.larksuite.com` |
| `HARE_OUTBOUND_ALLOW_PRIVATE` | off | `1` lets notifications reach loopback, private, CGNAT and IPv6 ULA addresses (a self-hosted push service on the LAN). Link-local and cloud metadata addresses stay blocked |
| `HARE_OUTBOUND_CA_FILE` | none | An extra CA certificate (PEM) trusted for those requests, for a self-hosted push service with an internal CA |

**From a git checkout** (without the install script):

```bash
git clone https://github.com/Tigerdwgth/Hare.git /opt/hare && cd /opt/hare
npm install && npm install --prefix packages/server
node bin/cli.js server init --admin alice     # as above; or node packages/server/index.js --create-user alice and write the service yourself
```

Without `DB_PATH` the account database sits inside the code directory, so do not overwrite `packages/server/` with `rsync --delete` when you update the code. The repository ships a prebuilt front end in `packages/server/frontend/dist/`; rebuild only if you change the front end (`cd packages/server/frontend && npm install && npm run build`).
`sudo hare --deploy dashboard` still works: it writes the system-level systemd service `claude-dashboard` and requires `server.machineTokens` in `config.json`. The tokens go into `/etc/claude-dashboard.env`, which only root can read. Older versions wrote them into the unit file, where every local user could read them: run the command again to move them, and replace the tokens if other people have accounts on the machine. The command restarts the relay, so the new token list takes effect at once.

**(Optional) Reverse proxy.** Forward the WebSocket upgrade headers:
```nginx
location / {
    proxy_pass http://localhost:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
}
```

### Dev machines

Install with the commands in [Add a dev machine](#add-a-dev-machine). Once the service is installed:

| Platform | Service file | Restart the daemon |
|---|---|---|
| macOS | `~/Library/LaunchAgents/com.hare.daemon.plist` | `launchctl kickstart -k gui/$(id -u)/com.hare.daemon` |
| Linux | `~/.config/systemd/user/hare-daemon.service` | `systemctl --user restart hare-daemon` |

On a Linux server also run `sudo loginctl enable-linger <user>` once, so the daemon keeps running when nobody is logged in. The log is `~/.hare/daemon.log`. The Linux unit carries `KillMode=process`: restarting the daemon does not end the sessions in zmx. The macOS LaunchAgent declares `ProcessType=Interactive`: launchd throttles jobs that leave it out, and on a busy machine the daemon would then miss the relay's heartbeat and drop its terminals. An agent installed by an older version gets the key added on the next `hare upgrade`, or when you rerun `hare service install`.

Upgrade with `hare upgrade` (see [Check and upgrade](#check-and-upgrade)): sessions are not affected, and it rolls back when the new version does not reach the relay. On a git checkout, `git pull` and restart the daemon.

### Access

Open `http://<relay-host>:3000` in a browser (mobile: `/m`) and log in with the administrator account.

- **Private network**: the recommended setup puts the relay and the dev machines in one Tailscale network, binds `HOST` to the Tailscale IP and opens no port to the public internet.
- **HTTPS**: system notifications (Web Push) and clipboard reading require an https page. Give the relay a certificate (`SSL_CERT` / `SSL_KEY`) or put a TLS reverse proxy such as `tailscale serve` in front of it.
- **Sign-in limits**: after 5 failed sign-ins in a row for one username (existing or not), that username is locked for 30 seconds, doubling with each further failure up to 15 minutes; the sign-in page says how long to wait, and a successful sign-in resets the count. Anyone can therefore lock an account for a while by mistyping its password on purpose.
- **Embedding**: Dashboard pages and `/api` only allow being framed by pages of the same origin (`X-Frame-Options: SAMEORIGIN`, CSP `frame-ancestors 'self'`).

## Configuration file

A dev machine's configuration is `~/.hare/config.json` (`HARE_HOME` moves the directory), mode 0600, outside the repository. The file is merged level by level over the built-in defaults, so it only needs the keys you changed; `join` writes just `machineId` and `centralServer`.

| Key | Default | Description |
|---|---|---|
| `machineId` | hostname | The machine's name on the Dashboard |
| `defaultWorkDir` | home directory | Where the file browser starts |
| `launchOptions` | `[]` | Extra launch choices for this machine in the new-session form and the file browser, each `{ "label": "…", "command": ["claude", "--settings", "/abs/path/settings.json"] }`. The command is an argv list run without a shell, so use absolute paths. A typical use is Claude Code with another model: put that model's `env` (endpoint, key, model names) in its own settings file, which stays on the machine. Read each time the daemon connects to the relay |
| `centralServer.enabled` / `url` / `machineToken` | off | Which relay the daemon connects to. `url` looks like `ws://<relay-host>:3000/ws` |
| `centralServer.socks5Proxy` | none | Connect to the relay through a SOCKS5 proxy (for containers without a Tailscale interface) |
| `centralServer.caFile` | none | An extra CA certificate (PEM) to trust for a `wss://` relay with a self-signed or internal-CA certificate (for a self-signed certificate, the certificate itself). The system CAs stay trusted; a relative path is relative to `~/.hare`. `hare join --ca-file <file>` writes it |
| `centralServer.insecureSkipTlsVerify` | `false` | **Do not verify** the relay's certificate. Anyone who can tamper with the network can then impersonate the relay, take the machine token and run commands on this machine; `hare doctor` marks it red. `hare join --insecure-skip-tls-verify` writes it |
| `directTerminal` / `.host` / `.port` / `.advertise` / `.tls` | on / the machine's Tailscale IPv4 / `0` (any free port) / derived / none | Direct terminal connections. `false` turns them off; without a Tailscale address they stay off and terminals use the relay. `tls` (`cert`, `key`, `hostname`) serves `wss://`, which a Dashboard opened over https requires ([docs/direct-terminal.md](docs/direct-terminal.md)) |
| `hooks.*` | all on | Which Claude Code hooks the wizard installs |
| `pythonFormatter` | `black` | Command name of the Python formatter |
| `dangerousPatterns` | see the next section | Substrings that mark a command as dangerous |
| `codexWhip.enabled` / `cooldownMs` | `true` / `30000` | Codex auto-continue |
| `stats.diskPaths` | `[]` | Extra partitions whose free space is included in the load report |
| `fileAccess.blockedDirs` / `blockedSystemPaths` | `.ssh`, `.gnupg`, `.aws` and others | Paths the file browser and the docs panel cannot read |
| `fileAccess.maxFileSizeKB` | `100` | Size limit for a single file read in the file browser |
| `fileAccess.maxDocSizeKB` / `maxHtmlSizeKB` / `maxAssetSizeKB` | `2048` / `8192` / `5120` | Size limits in the project docs panel for Markdown, HTML and a single referenced asset |
| `fileAccess.maxSiteFileMB` | `512` | Size limit (MB) for a single file served to an HTML dashboard |
| `fileAccess.maxUploadMB` | `20` | Size limit for a single pasted / dropped file |
| `fileAccess.uploadDir` | `<HARE_HOME>/uploads` | Where uploads are written |
| `usage.*` | see [Usage statistics](#usage-statistics) | Usage collection |
| `migration.workspaceRoots` | `defaultWorkDir` | When this machine is a migration target, the directories a new worktree may be created under |
| `agentRestore.commands.<agent>` | the official resume command | Use your own launcher when reattaching a conversation, e.g. `"codex": "mycodex resume {id}"` |
| `server.port` / `host` / `machineTokens` | `3000` / `0.0.0.0` / `[]` | Read only by `--server start` and `--deploy dashboard`; running `packages/server/index.js` directly uses the environment variables above |
| `server.preview.tokenTtlMinutes` / `maxStreamsPerMachine` / `maxQueuedPerMachine` / `openTimeoutMs` / `chunkTimeoutMs` | `60` / `16` / `64` / `15000` / `30000` | HTML dashboards: lifetime of a preview link, files in flight per dev machine, queue length, timeouts |

## Dangerous-command rules

`hooks/guard.js` checks every Bash command before Claude Code runs it. A match blocks the command and tells Claude why. Two kinds of rules:

- The command contains any string in `dangerousPatterns`. Defaults: `rm -r /`, `git push --force`, `git push -f`, `git reset --hard`, `DROP TABLE`, `DROP DATABASE`, `mkfs`, `dd if=`, `> /dev/sda`
- The target of `rm -rf` is a system directory (`/`, `/etc`, `/usr`, `/var` and so on) or the user's home directory. Deleting an ordinary directory is not blocked

## Documentation

The documents below are written in Chinese.

| Document | Contents |
|---|---|
| [docs/session-folders.md](docs/session-folders.md) | Renaming sessions, session titles, cross-machine project folders, pins |
| [docs/project-page.md](docs/project-page.md) | The page of a project: what waits for you, how it stands, documents, to-dos and sessions |
| [docs/git-worktree-display.md](docs/git-worktree-display.md) | Git repository / branch / worktree badges on session rows |
| [docs/project-docs.md](docs/project-docs.md) | The project docs panel |
| [docs/notifications.md](docs/notifications.md) | Phone system notifications (Web Push) and the Feishu group bot |
| [docs/session-messaging.md](docs/session-messaging.md) | Messaging between sessions, delivery rules, starting sessions |
| [docs/machine-load-and-migration.md](docs/machine-load-and-migration.md) | Load awareness, cross-machine migration |
| [docs/traffic-stats.md](docs/traffic-stats.md) | Relay traffic statistics: what is counted (metadata only), the hourly `traffic.jsonl`, the admin endpoint `GET /api/admin/traffic` |
| [docs/rename-to-hare.md](docs/rename-to-hare.md) | Name mapping and migration steps when upgrading from the old name, VibeAnything |
| [packages/menubar-macos/README.md](packages/menubar-macos/README.md) | Installing and using the macOS menu bar light |
| [packages/server/frontend/src/mobile/README.md](packages/server/frontend/src/mobile/README.md) | What the mobile page `/m` does and the design trade-offs behind it |
| [docs/direct-terminal.md](docs/direct-terminal.md) | Direct terminal connections between browser and dev machine: tickets, fallback to the relay, network changes, configuration |
| [docs/terminal-backends.md](docs/terminal-backends.md) | Terminal hosting in zmx, reboot recovery and upgrade instructions |
| [docs/appearance.md](docs/appearance.md) | Appearance: theme and accent presets, how one color becomes the whole palette, where the choice is stored |
| [docs/i18n.md](docs/i18n.md) | Interface languages (English / Simplified Chinese): how the language is chosen and stored, adding messages or a language, error codes from the relay, the coverage check |
| [docs/typescript.md](docs/typescript.md) | TypeScript conventions: new code is written in TypeScript and run by Node directly (no build step), how to type-check, and how new TS and existing JS modules import each other |
| [docs/roadmap.md](docs/roadmap.md) | Roadmap: everything that is not implemented yet is listed there; this file only describes what already works |

## Project history

Development started in February 2026; the GitHub repository was created on 2026-02-26. The project was called VibeAnything until it was renamed Hare on 2026-11-29 ([docs/rename-to-hare.md](docs/rename-to-hare.md)). The public git history was restarted at the rename, so commit dates do not show how old the project is.

## License

MIT
