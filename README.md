# pi-remote

[English](./README.md) | [简体中文](./README.zh-CN.md)

Use [Pi](https://github.com/earendil-works/pi) on your own machine from a phone browser over Tailscale: pick a directory, browse its sessions, resume or start one, and chat.

- **Low footprint.** Each open session is a plain `pi --mode rpc` child process started in the session's working directory, so extensions, models and project settings behave exactly as in the terminal. No Pi fork, no SDK linkage, no writes to Pi's configuration, no credentials read.
- **Survives disconnects.** Pi keeps running when the phone locks or drops off the network. Every reconnect starts from a full snapshot, including the message being generated, running tools and unanswered dialogs.
- **Terminal and phone share a session (optional).** With the bridge extension installed, the `pi` running in your terminal and the phone work on the same session live: both see each other's input and the streamed output, and sessions are handed over between terminal and phone without forking.
- **Extension dialogs work.** `select` / `confirm` / `input` / `editor` requests (for example `ask_user_question`) are answered from the phone.
- **No dependencies, no build.** The server is TypeScript run directly by Node.js using built-in modules only. The frontend is native ES modules with vendored Preact.

Single user, single machine. There is no in-app login: access control is whatever your tailnet allows. Anyone who can reach the service can run commands as your user through Pi.

## Requirements

- Node.js 26 or newer
- `pi` on `PATH`, already configured (tested with 1.7.0)
- Tailscale, for access from other devices
- macOS is what it is developed on

## Quick start

```sh
git clone https://github.com/specode/pi-remote.git
cd pi-remote
./bin/pi-remote        # or: node src/server.ts
```

Open `http://127.0.0.1:8787` locally, or `http://<machine-name>:8787` from a phone on the same tailnet. There is nothing to install.

```sh
node --test            # offline; every child process is a fake Pi
```

## Run as a background service (optional, macOS)

```sh
./bin/pi-remote service install      # register and start; run again to update
./bin/pi-remote service status
./bin/pi-remote service uninstall    # stop and remove
```

`install` writes `~/Library/LaunchAgents/com.specode.pi-remote.plist` and loads it into launchd: the server starts at login, is restarted after a crash (at most every 10 seconds), and logs to `~/Library/Logs/pi-remote.log`. It is a per-user agent, so it runs only while you are logged in. Nothing is registered unless you run `install`.

- The service is started through your login shell (`$SHELL -lic`; zsh or bash, otherwise `/bin/zsh`), so `node`, `pi` and `tailscale` are found and Pi gets the same environment as in a new terminal. Run `install` again after changing your shell configuration.
- The plist stores the repository's absolute path, so run `install` again after moving it. `PI_REMOTE_CONFIG`, if set during `install`, is stored too.
- Stopping or restarting the service ends any Pi process it is running. If a manually started instance holds the port, the service fails to start and keeps retrying.
- The Mac is unreachable while asleep; that is a system setting.

## Share sessions with the terminal (optional)

```sh
./bin/pi-remote extension install    # symlinks extension/ into ~/.pi/agent/extensions/
./bin/pi-remote extension status
./bin/pi-remote extension uninstall
```

Run `/reload` in any `pi` that is already open. The extension only adds a symlink; Pi's `settings.json` is untouched. While pi-remote is not running, it just retries a local socket (`~/.config/pi-remote/bridge.sock`, override with `PI_REMOTE_SOCKET`) every 3 seconds.

A session always has exactly one Pi process writing to it:

- **Open in a terminal:** the phone attaches to that terminal. It can read along live, send and queue messages, abort, change model and thinking level, compact, rename, and answer `ask_user_question` questionnaires raised in the terminal (first answer wins).
- **Open on the phone first, then in a terminal** (`pi -c`, `--session`, `/resume`): an idle background process hands the session to the terminal at once. A running one finishes its turn first while the terminal pauses input; the terminal then reloads the session and takes over. The phone offers "interrupt and hand over".
- **Terminal quits or switches session:** the phone continues on a background process automatically.
- **Two terminals on one session:** the second pauses input until the first closes.

The terminal footer shows `⇄` when linked, `⇄ 2` when two pages are watching, and `⇄ ‖` while input is paused. Set `PI_REMOTE_ICON` to use another glyph (e.g. a Nerd Font icon). `/remote` shows the status, `/remote off` unlinks this terminal, `/remote on` relinks it.

The phone's input box implements Pi's everyday built-in commands: `/model [name]`, `/thinking [level]`, `/name [name]`, `/compact [instructions]`, `/session`, `/copy`, `/new`, `/resume`, `/reload`. Terminal-only commands such as `/settings`, `/login`, `/tree`, `/fork` and `/export` are stopped with a notice instead of being sent to the model. Extension commands, skills and prompt templates go to Pi as usual.

Other extensions' select/confirm/input dialogs and custom screens raised in the terminal appear only on the computer; the phone tells you one is waiting.

## Configuration

Optional. Create `~/.config/pi-remote/config.json`, or point `PI_REMOTE_CONFIG` at another JSON file. These are the defaults:

```json
{
  "port": 8787,
  "listen": "tailscale",
  "hostname": "",
  "extraListen": [],
  "requireIdentity": false,
  "login": "",
  "browseRoot": "~/Code",
  "piExecutable": "pi",
  "idleMinutes": 15
}
```

| Key | Meaning |
|---|---|
| `listen` | `"tailscale"`: loopback plus this machine's Tailscale IPv4 address, read at startup. `"loopback"`: `127.0.0.1` only, for use behind `tailscale serve`. `"all"`: `0.0.0.0`. |
| `extraListen` | Extra IPv4 addresses of this machine to listen on, in addition to `listen`, for example a fixed LAN address `["192.168.1.10"]` so a phone at home can use `http://192.168.1.10:8787` without Tailscale. An address is bound only while the machine has it, checked every 5 seconds until it appears; ignored with `"all"`. Every device on that network can reach the service without authentication. |
| `hostname` | The machine's tailnet name (`<machine>.<tailnet>.ts.net`). When empty it is read from `tailscale status --json`. |
| `requireIdentity`, `login` | Only with `"loopback"` behind `tailscale serve`: accept remote requests only when the `Tailscale-User-Login` header equals `login`. |
| `browseRoot` | Root for browsing and picking new directories. Directories that already have sessions can be opened even outside it. This is not a sandbox for Pi. |
| `piExecutable` | Executable to run. Not a shell command. |
| `idleMinutes` | Idle workers with no browser attached are shut down after this long. Running workers are never recycled. |

## Access and security

- **`"tailscale"` (default).** Only tailnet devices can connect, so Tailscale ACLs decide who gets in. Traffic is encrypted by WireGuard, but the browser sees plain HTTP. If Tailscale is down at startup the server listens on loopback only, checks every 5 seconds, and adds the Tailscale address once it appears.
- **`"loopback"` with `tailscale serve`.** Use this when you need HTTPS, for example for browser features limited to secure contexts:

  ```sh
  tailscale serve http://127.0.0.1:8787
  ```

  Use Serve, not Funnel.
- **`"all"`.** Tailscale ACLs do not cover your local network. Every device on the same Wi-Fi or subnet can reach the service without authentication. Use it only on a network you fully trust.

In every mode the server checks `Host` and `Origin` and accepts only the machine's own names and addresses, which blocks DNS rebinding and cross-site requests from pages open in a local browser. The RPC commands a browser can send are allowlisted (no `bash`, `switch_session` or `export_html`). The only file contents the API serves are images, as described below.

## Model picker

Tap the model name in the chat header. The picker has two views, like Pi's `/model`: your scoped models (Pi's `enabledModels`, saved by `/scoped-models`) and all available models. Because Pi's RPC does not expose scoped models, the server reads the relevant fields of Pi's `settings.json`, the trust record and a trusted project's `.pi/settings.json` when a worker starts. It never writes them.

## Images

- **Sending.** Pick or paste images in the composer. Large or unusual formats (such as HEIC) are scaled and re-encoded to JPEG before sending. Tap a preview to view it full screen.
- **Local images in replies.** Markdown images that point to this machine are shown inline: absolute paths, `~/…`, paths relative to the session's working directory, and `file://` URLs. They are loaded through `GET /api/image?path=…`.
- **Tool results.** Images returned by a tool appear as thumbnails under the tool's one-line summary, even while the card is collapsed, and update while the tool is still running. When a successful tool returns no image but names an image file in a path-like field of its arguments or `details` (for example `savedPaths`), that file is shown too; files that cannot be loaded are silently skipped. Free text in tool output is never scanned for paths.
- **Remote images.** `https://` images in replies are shown as a placeholder and are requested only after you tap it, so a model cannot leak data through an image URL. `http://` images are shown as a link.
- **Viewer.** Tap any image to open the in-app viewer: pinch or wheel to zoom, drag to pan, double-tap to zoom in or reset, swipe or use the arrow keys to move between all images in the conversation, and swipe down, press Esc or use the Back button or gesture to close. Save downloads the image; Share uses the Web Share API where the browser allows it (HTTPS or localhost).

How the server limits this:

- `GET /api/image?path=` accepts an absolute path or `~/…` (relative paths are resolved by the page against the session's working directory). It resolves symlinks, serves only regular files up to 32 MiB, and decides the type from the file's magic bytes: PNG, JPEG, GIF or WebP only. Extensions are ignored and SVG is never served. Responses carry an `ETag` and `Cache-Control: private, no-cache`, plus `Content-Security-Policy: sandbox`. The same `Host`/`Origin`/`Sec-Fetch-Site` checks as every other endpoint apply.
- The path is not restricted to the working directory, because generated images often live in `/tmp` or `~/.pi`, and anyone who can use the service can already run commands as you through Pi. The narrowing is that only image content ever comes out.
- Snapshots and live events replace base64 image blocks with `{type: "image", mimeType, mediaUrl: "/api/media/<sha256>"}`, so reconnecting does not resend every image in the history (a long session can hold hundreds of MB of them). `GET /api/media/<sha256>` serves an image that is still in an open session, checked by magic bytes and cached as immutable. The `get_messages` command response uses the same form.
- The page's CSP allows `img-src https:` for tapped remote images. The Markdown sanitiser is the only place that can produce remote image URLs: it strips `srcset`, `background`, `poster` and model-supplied `data-*` attributes, and it never sets `src` on a remote image until you tap it.

## Limits

- Without the bridge extension, do not write to the same session from the terminal and the web page at once. Pi has no session lock. The server detects outside changes to the session file while a worker is idle and disables input until you reload, but it cannot tell concurrent writes apart during a run.
- Only the current branch of a session is shown. There is no tree, fork or clone view.
- No terminal, file browser, git panel, multi-machine or multi-user support, by design.
- Only Pi's default session directory (`~/.pi/agent/sessions`) is indexed.

## More

- [README.zh-CN.md](./README.zh-CN.md) has the full details, including the snapshot and event fields.
- [DESIGN.md](./DESIGN.md) (Chinese) explains the design and its trade-offs.
- Vendored frontend libraries (Preact, htm, marked, DOMPurify) are listed with versions, sources and licences in [web/vendor/VENDOR.md](./web/vendor/VENDOR.md).

## License

[MIT](./LICENSE)
