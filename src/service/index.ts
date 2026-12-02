// 把 pi-remote 注册为 macOS 的用户级 launchd 服务（LaunchAgent）：登录后自启，异常退出后重启。
// 只由 `pi-remote service install` 显式注册，不会自动安装。
import { execFileSync } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export const LABEL = 'com.specode.pi-remote';
const USAGE = '用法：pi-remote service <install|uninstall|status>';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const strings = (items: string[], pad: string) => items.map((s) => `${pad}<string>${esc(s)}</string>`).join('\n');

export function plist(o: { shell: string; entry: string; log: string; home: string; config?: string }) {
  const env = o.config
    ? `  <key>EnvironmentVariables</key>
  <dict>
    <key>PI_REMOTE_CONFIG</key>
    <string>${esc(o.config)}</string>
  </dict>
`
    : '';
  // 经登录 + 交互 shell 启动，让服务及其 Pi 子进程拿到与终端一致的 PATH 和环境变量；
  // launchd 自带的 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，找不到 node、pi、tailscale。
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strings([o.shell, '-lic', 'exec node "$0"', o.entry], '    ')}
  </array>
${env}  <key>WorkingDirectory</key>
  <string>${esc(o.home)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${esc(o.log)}</string>
  <key>StandardErrorPath</key>
  <string>${esc(o.log)}</string>
</dict>
</plist>
`;
}

function launchctl(...args: string[]) {
  try {
    return { ok: true, out: execFileSync('launchctl', args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString() };
  } catch (e) {
    return { ok: false, out: String(e.stderr ?? e.message).trim() };
  }
}

export async function service(args: string[]) {
  const [cmd, ...extra] = args;
  if (!['install', 'uninstall', 'status'].includes(cmd) || extra.length) throw Error(USAGE);
  if (process.platform !== 'darwin') throw Error('service 子命令目前只支持 macOS（launchd）');
  const home = homedir(),
    domain = `gui/${userInfo().uid}`,
    target = `${domain}/${LABEL}`,
    file = join(home, 'Library/LaunchAgents', `${LABEL}.plist`),
    log = join(home, 'Library/Logs/pi-remote.log');
  const state = () => {
    const r = launchctl('print', target);
    if (!r.ok) return null;
    const field = (k: string) => r.out.match(new RegExp(`^\\s*${k} = (.+)$`, 'm'))?.[1] ?? '';
    return { state: field('state'), pid: field('pid'), lastExit: field('last exit code') };
  };
  const report = () => {
    const s = state();
    console.log(`配置文件：${existsSync(file) ? file : '未安装'}`);
    console.log(
      s
        ? `状态：${s.state || '未知'}${s.pid ? `，pid ${s.pid}` : ''}${s.lastExit ? `，上次退出码 ${s.lastExit}` : ''}`
        : '状态：未加载',
    );
    console.log(`日志：${log}`);
    return s;
  };
  // bootout 是异步的：等服务确实卸下，否则紧接着的 bootstrap 会失败。
  const unload = async () => {
    if (!state()) return;
    launchctl('bootout', target);
    for (let i = 0; i < 100 && state(); i++) await sleep(100);
    if (state()) throw Error('服务未能停止，请稍后重试');
  };

  if (cmd === 'status') {
    report();
    return;
  }
  await unload();
  if (cmd === 'uninstall') {
    await rm(file, { force: true });
    console.log('已卸载。日志文件保留，可自行删除。');
    return;
  }
  const shell = ['zsh', 'bash'].includes(basename(process.env.SHELL ?? '')) ? process.env.SHELL! : '/bin/zsh';
  const config = process.env.PI_REMOTE_CONFIG && resolve(process.env.PI_REMOTE_CONFIG);
  await mkdir(join(home, 'Library/LaunchAgents'), { recursive: true });
  await mkdir(join(home, 'Library/Logs'), { recursive: true });
  await writeFile(
    file,
    plist({ shell, entry: join(import.meta.dirname, '../server.ts'), log, home, config }),
  );
  const r = launchctl('bootstrap', domain, file);
  if (!r.ok) throw Error(`launchctl bootstrap 失败：${r.out}`);
  for (let i = 0; i < 30 && state()?.state !== 'running'; i++) await sleep(100);
  await sleep(1000); // 启动即失败（配置错误、端口被占）会在这段时间内退出
  if (report()?.state !== 'running') {
    process.exitCode = 1;
    console.log('服务没有保持运行，请查看日志；launchd 会每 10 秒重试一次。');
  } else console.log('已安装：登录后自动启动，异常退出后自动重启。移动仓库目录后需重新 install。');
}
