# pi-remote

[English](./README.md) | [简体中文](./README.zh-CN.md)

在手机浏览器里经 Tailscale 使用本机的 [Pi](https://github.com/earendil-works/pi)：选目录、看会话、恢复或新建、对话。一份会话共用一个 `pi --mode rpc` 子进程；关闭页面不会中止运行。服务端只读扫描 `~/.pi/agent/sessions`，历史和写入都交给 Pi；不链接 SDK、不读取凭据。可选的桥接扩展让电脑终端里的 `pi` 与手机实时共用同一个会话（见下文）。

## 本机启动

需要 Node.js 26、已在终端配置好的 `pi`（实测 1.7.0），以及仓库内的 `web/`。不用 `npm install`。

```sh
./bin/pi-remote            # 或 node src/server.ts
# 打开 http://127.0.0.1:8787
node --test               # 离线测试；所有子进程都是 fake-pi
```

默认监听回环地址和本机的 Tailscale 地址（`listen: "tailscale"`），手机连入 tailnet 后直接打开 `http://<机器名>:8787`，不需要 `tailscale serve`。Ctrl-C 会先关闭各子进程的 stdin，超时才发送终止信号。启动 Worker 时会移除全部 `PI_SUBAGENT_*` 环境变量，不继承父任务的控制桥。

## 注册为后台服务（可选，macOS）

```sh
./bin/pi-remote service install      # 注册并立即启动；重复执行即更新
./bin/pi-remote service status
./bin/pi-remote service uninstall    # 停止并移除
```

`install` 写入 `~/Library/LaunchAgents/com.specode.pi-remote.plist` 并交给 launchd：登录后自动启动，异常退出后重启（间隔至少 10 秒），输出写到 `~/Library/Logs/pi-remote.log`。这是用户级服务，登录后才运行。不执行 `install` 就不会注册。

- 服务经登录 shell（`$SHELL -lic`，仅 zsh / bash，其余用 `/bin/zsh`）启动，因此 `node`、`pi`、`tailscale` 的查找以及 Pi 子进程拿到的环境变量与新开的终端一致。改了 shell 配置后需重启服务（再执行一次 `install`）。
- plist 记录的是仓库的绝对路径，移动仓库后要重新 `install`。安装时若设置了 `PI_REMOTE_CONFIG`，其绝对路径也会写入。
- 服务停止或重启时，正在运行的 Pi 子进程会一并结束。手动启动的实例占着同一端口时，服务会启动失败并反复重试。
- Mac 睡眠后无法访问，这需要在系统设置里另行处理。

## 电脑终端协同（可选）

装上桥接扩展后，终端里的 `pi` 与手机共用同一个会话，两边的输入和逐字输出实时同步，不用刷新：

```sh
./bin/pi-remote extension install    # 在 ~/.pi/agent/extensions/ 下建一个指向 extension/ 的链接
./bin/pi-remote extension status
./bin/pi-remote extension uninstall
```

已在运行的 `pi` 执行 `/reload` 后生效。扩展只建符号链接，不改 Pi 的 `settings.json`；pi-remote 没运行时它只是每 3 秒尝试连一次本机 socket（`~/.config/pi-remote/bridge.sock`，可用 `PI_REMOTE_SOCKET` 改），不影响终端。

一个会话同一时间只由一个 Pi 进程写入：

- **终端开着这个会话**：手机直接附着到终端，能看、能发消息、排队、中断、切模型和思考强度、压缩、重命名，也能回答终端里 `ask_user_question` 的问卷（先提交的一端生效）。会话列表标「电脑终端」，对话顶栏显示「终端」。
- **手机先开着（后台进程），终端再打开**（`pi -c`、`--session`、`/resume`）：后台进程空闲就立即交给终端；正在运行则终端暂停输入、显示原因，本轮结束后自动交接并载入手机端的新内容。手机上可以点「中断并交给电脑」。
- **终端退出或换到别的会话**：手机自动改由后台进程继续。
- **同一会话开了两个终端**：后开的暂停输入，先开的那个关闭后自动接手。

终端底栏的 `⇄` 表示已协同，`⇄ 2` 表示有两个页面在看，`⇄ ‖` 表示输入暂停、等待接手。可用环境变量 `PI_REMOTE_ICON` 换成其他字形（如 Nerd Font 图标）。`/remote` 查看状态，`/remote off` 让本终端脱离协同，`/remote on` 恢复。

手机输入框支持 Pi 的常用内置命令：`/model [名称]`、`/thinking [级别]`、`/name [名称]`、`/compact [说明]`、`/session`、`/copy`、`/new`、`/resume`、`/reload`。`/settings`、`/login`、`/tree`、`/fork`、`/export` 等只能在电脑终端使用，网页会拦下并保留输入。扩展命令、技能和提示模板照常发给 Pi。

限制：终端里其他扩展弹出的选择/确认/输入框和自定义界面只在电脑上显示（手机会提示有对话框在等待）；终端里的排队消息不能从手机撤回；自动重试进度不显示。设计细节见 [DESIGN.md](./DESIGN.md) 第 13 节。

## 可选配置

手动创建 `~/.config/pi-remote/config.json`；也可用环境变量 `PI_REMOTE_CONFIG` 指向其他 JSON 文件。以下为全部默认值：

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

- **远程访问**：`hostname` 是这台机器的 tailnet 域名（`<机器名>.<tailnet>.ts.net`，不带协议、端口）。留空时启动会用 `tailscale status --json` 自动取得；取不到则只接受系统主机名和 IP。默认不校验身份头，访问控制交给 Tailscale ACL。若想在服务端再加一层，设 `requireIdentity: true` 并把 `login` 填为获准访问的完整 Tailscale 登录名（精确匹配，未填则远程请求一律拒绝）。不使用 `X-Forwarded-Host` 来授权。
- `listen` 决定监听范围：
  - `"tailscale"`（默认）：回环 + 启动时本机的 Tailscale IPv4 地址。只有 tailnet 内的设备能连，访问者由 Tailscale ACL 控制；流量由 WireGuard 加密，但浏览器看到的是 HTTP。启动时 Tailscale 未连接则先只监听回环，每 5 秒检查一次，地址出现后自动补上监听。
  - `"loopback"`：只监听 `127.0.0.1`，远程访问走下面的 `tailscale serve`（HTTPS）。`requireIdentity: true` 只能在这个模式下使用，因为身份头只有经 Serve 转发才可信。
  - `"all"`：监听 `0.0.0.0`。**ACL 管不到局域网**：同一 Wi-Fi/网段的任何设备都能无鉴权访问，等于能以本机用户执行命令。只在完全可信的网络使用。
  - `extraListen`：在上述范围之外再监听的本机 IPv4 地址，例如固定的局域网 IP `["192.168.1.10"]`，这样手机不开 Tailscale 也能在家访问 `http://192.168.1.10:8787`。只在本机持有该地址时才绑定（不在该网络或网络晚就绪时每 5 秒检查一次），`"all"` 模式下忽略。**该网络上的任何设备都能无鉴权访问**，与 `"all"` 的区别只是范围限定在这一个地址所在的网络。
  - 任何模式都校验 `Host` 与 `Origin`，只接受本机名、tailnet 域名及本机地址。
- `browseRoot` 限制目录浏览及新目录选择；已有历史会话的工作目录即使在根之外也可打开。**不是 Pi 的文件访问沙箱**。`piExecutable` 只指定可执行文件，不是 shell 命令。
- `idleMinutes` 只回收没有浏览器且空闲的 Worker。Pi 和本服务使用默认的会话存储布局；自定义 Pi 会话库不在索引范围内。

## 对话中的模型选择

点对话顶栏的模型名打开面板。有可用的自选模型时默认显示「自选模型」，可切到「全部模型」；未配置、配置为空或没有模式命中时只显示全部。搜索支持提供商、模型 ID 和名称。✓ 标记的是当前会话的模型，并非启动默认模型。

- 全部模型来自该 Worker 的 `get_available_models` RPC，不是 Pi 的完整公开目录。Pi 1.7.0 不通过只读 RPC 暴露 scoped models。服务因此在 Worker 启动时只读 agent 目录（默认 `~/.pi/agent`）的 `settings.json`、`trust.json` 和受信任项目的 `.pi/settings.json`，只保留模型筛选及默认模型字段。不读凭据或 `models.json`，不改设置。
- 自选来源是 Pi 的 `enabledModels`（TUI 的 `/scoped-models` 可保存）。受信任项目同名数组**替换**全局数组，缺省才继承。只取当前工作目录的项目设置；信任按最近的已保存目录决定，其次用全局 `defaultProjectTrust`（RPC 不能弹窗询问信任）。CLI 的 `--models` 优先于配置，pi-remote 不传这个参数。
- 模式依次解析：支持 `provider/id`、裸 ID、ID/名称片段及不区分大小写的 glob（如 `openai/*:high`）。自选保留模式和匹配顺序、重复项取首次；全部把当前模型、配置的默认模型置前，其余按 provider 稳定排序。后缀用于 Pi 启动或轮换，普通点选只发 `set_model`，思考强度由 Pi 决定，也可在面板单独调整。
- 这是持久化设置在 RPC 可用目录上的视图。另一个 TUI 未保存的勾选、扩展在内存里改写的 scope 或临时信任决定，RPC 无法同步。修改配置后新开的 Worker 会读取新设置；服务不跟随设置文件本身的符号链接。

## Tailscale Serve（可选，需要 HTTPS 时）

默认的直连模式是 HTTP；需要 HTTPS（例如把页面加到主屏幕作为 PWA、使用剪贴板等只在安全上下文可用的功能）时，设 `listen: "loopback"` 并用 Serve。

先验证本机可用并确认 `hostname`，再由你在目标机器上执行：

```sh
tailscale serve http://127.0.0.1:8787     # 前台；Ctrl-C 停止此转发
tailscale serve status
```

在手机上连入 tailnet，打开 `https://<hostname>/`。使用 **Serve，不是 Funnel**。确认该端口未被其他 Serve 服务占用。不要公开反代、开放局域网监听，也不要让不可信的本机进程/代理代填身份头。默认依赖 ACL 限制访问者；没有 ACL 隔离时应开启 `requireIdentity`。能操作 Pi 基本等于能以本机用户运行命令。Serve 端到端、带标签节点及手机锁屏请在自己的 tailnet 实测。

## 图片

- **发送**：输入框可选图或粘贴；过大或不常见的格式（如 HEIC）会先缩放、转成 JPEG。点预览可全屏查看。
- **回复里的本机图片**：Markdown 图片指向本机时直接显示，支持绝对路径、`~/…`、相对会话工作目录的路径和 `file://` URL，经 `GET /api/image?path=…` 加载。
- **工具结果**：工具返回的图片在卡片折叠时也以缩略图显示在摘要行下方，运行中的图片更新会实时替换。成功结束的工具如果没有返回图片，但在参数或 `details` 的路径类字段里给出了图片文件（例如图片生成工具的 `savedPaths`），也会显示该文件；读不到的静默跳过。不从工具输出的正文里猜路径。
- **远程图片**：回复里的 `https://` 图片先显示占位，点按后才请求，模型无法借图片 URL 外带数据；`http://` 图片只给链接。
- **查看器**：点按任意图片在应用内全屏查看。双指或滚轮缩放、拖动平移、双击放大/复原；左右滑动或方向键在整段对话的图片之间切换；下滑、Esc、返回键或返回手势关闭。“保存”下载图片；浏览器支持 Web Share（HTTPS 或 localhost）时可“分享”。
- **体验**：缩略图框高度固定，加载前后不改变行高；历史里的图片按需懒加载；加载失败显示原因（文件不存在、格式不支持、过大等），点按重试。

服务端的边界：

- `GET /api/image?path=` 接受绝对路径或 `~/…`（相对路径由页面按会话工作目录解析后再传）。先解析 realpath，只读普通文件（不打开 FIFO、设备），上限 32 MiB；类型只按文件头魔数判定，只放行 PNG、JPEG、GIF、WebP，不看扩展名，不出 SVG。响应带 `ETag`、`Cache-Control: private, no-cache` 和 `Content-Security-Policy: sandbox`；`download=1` 时以附件返回。与其他接口一样校验 `Host`、`Origin`、`Sec-Fetch-Site`。
- 不限制在工作目录内：生成的图片常在 `/tmp`、`~/.pi` 等处，而能访问本服务的人本来就能经 Pi 以本机用户执行命令。收窄靠“只出图片内容”。
- 快照和实时事件把 base64 图片块换成 `{type: "image", mimeType, mediaUrl: "/api/media/<sha256>"}`，重连时不再重传历史里的图片（长会话里的图片可达数百 MB）。`GET /api/media/<sha256>` 返回仍在某个打开的会话里的图片，同样核对魔数，按内容地址长期缓存（`immutable`）；会话关闭后返回 404，重新打开即可。`get_messages` 命令的响应也是这种形式。
- 页面 CSP 为点按加载的远程图片放开 `img-src https:`。远程图片地址只能由 Markdown 过滤钩子产生：它去掉 `srcset`、`background`、`poster` 和模型给出的 `data-*` 属性，远程图片在点按前不设 `src`。

## 并存与限制

- 没装桥接扩展时，同一会话别同时在 CLI 和网页写。服务轮询文件的 inode、大小和修改时间，检测**空闲期**的外部改动并阻止新写命令；重新打开后加载磁盘历史。最近 30 秒改动且没有活跃 Worker 的文件也会在列表提示。不是文件锁，无法可靠区分运行期间的并发写入。装了扩展的终端由上节的交接机制保证只有一个写入方。
- SSE 每次连接先发送 `snapshot`，随后每 15 秒发送具名心跳 `event: ping`（`data: {}`）。不订阅 `ping` 不影响实时事件。
- 快照中的 `dialogDeadlines` 按对话框 ID 给出 ISO 8601 截止时间，只含带 `timeout` 的未作答对话框，重连不会重置倒计时。`runningTools` 按 `toolCallId` 列出已开始但未结束的工具；每项包含 `toolName`、`args` 和最近一次更新的 `partialResult`（尚无更新时为 `null`）。两个字段没有条目时均为 `{}`。
- 快照还包含 `host`（`{kind: "worker"}` 或 `{kind: "terminal", pid}`）、`asks`（终端里打开的问卷）、`hostPrompt`（终端里只能在电脑作答的对话框）和 `takeover`（有终端在等后台进程空闲后接手）。`worker` 事件新增 `detached`（宿主离开，`reason` 为 `handover`、`reload`、`terminal_switched`、`terminal_closed`，页面应重新打开会话）和 `takeover`。
- RPC 事件保留 Pi 原格式（含毫秒时间戳），唯一的改写是图片块外置为 `mediaUrl`（见上节）；服务生成的日期为 ISO 8601。`worker.dialog_resolved`（`event: worker`，`data: {"type":"dialog_resolved","id":"…"}`）通知其他标签页关闭已作答 / 超时的弹框。
- 图片和命令使用 JSON，请求体上限 16 MiB。冷启动和大历史首次加载可能有短暂等待；不预热 Pi，不会自动注册后台自启。

## 设计与许可

- 设计背景与取舍见 [DESIGN.md](./DESIGN.md)。
- 前端内置的第三方库（Preact、htm、marked、DOMPurify）的版本、来源与许可见 [web/vendor/VENDOR.md](./web/vendor/VENDOR.md)。
- 本项目以 [MIT](./LICENSE) 许可发布。
