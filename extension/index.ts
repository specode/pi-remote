// pi-remote 终端桥接扩展：让终端里的 pi 与手机上的 pi-remote 共用同一个会话。
// 安装：pi-remote extension install（在 ~/.pi/agent/extensions/ 下建一个指向本目录的链接）。
// pi-remote 没运行时它只会每隔几秒尝试连接一次本机 socket，不影响终端使用。
import { Bridge, inert } from './bridge.ts';

export default function (pi: any) {
  if (inert()) return;
  new Bridge(pi);
}
