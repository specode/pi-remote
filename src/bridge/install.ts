// `pi-remote extension install|uninstall|status`：把桥接扩展链接进 Pi 的全局扩展目录。
// 只建一个符号链接，不改 Pi 的 settings.json；删掉链接即卸载。
import { lstat, mkdir, readlink, symlink, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createConnection } from 'node:net';
import { defaultSocketPath } from './index.ts';

const USAGE = '用法：pi-remote extension <install|uninstall|status>';
export const extensionSource = resolve(import.meta.dirname, '../../extension');
export const extensionTarget = () =>
  join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent'), 'extensions', 'pi-remote');

async function current(target: string) {
  try {
    const s = await lstat(target);
    return s.isSymbolicLink() ? resolve(join(target, '..'), await readlink(target)) : 'other';
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function serverRunning(path: string) {
  return new Promise<boolean>((ok) => {
    const s = createConnection(path);
    s.once('connect', () => (s.destroy(), ok(true)));
    s.once('error', () => ok(false));
  });
}

export async function extension(args: string[]) {
  const [cmd, ...rest] = args;
  if (rest.length || !['install', 'uninstall', 'status'].includes(cmd)) throw Error(USAGE);
  const target = extensionTarget(),
    link = await current(target);
  if (cmd === 'install') {
    if (link === extensionSource) return console.log('已安装：' + target);
    if (link) throw Error(`${target} 已存在且不是本扩展，请先手动处理`);
    await mkdir(join(target, '..'), { recursive: true });
    await symlink(extensionSource, target, 'dir');
    console.log(`已安装：${target} -> ${extensionSource}`);
    console.log('新开的终端 pi 会自动连接 pi-remote；已在运行的 pi 执行 /reload 后生效。');
  } else if (cmd === 'uninstall') {
    if (!link) return console.log('未安装');
    if (link !== extensionSource) throw Error(`${target} 不是本扩展的链接，未删除`);
    await unlink(target);
    console.log('已卸载。已在运行的 pi 执行 /reload 或重启后生效。');
  } else {
    console.log('扩展：' + (link === extensionSource ? '已安装 ' + target : link ? '路径被占用 ' + target : '未安装'));
    const sock = defaultSocketPath();
    console.log('桥接服务：' + ((await serverRunning(sock)) ? '运行中 ' : '未运行 ') + sock);
  }
}
