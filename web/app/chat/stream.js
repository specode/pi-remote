// SSE 连接：snapshot / rpc / worker 三种事件。
// 断线后不记任何位置，重新连上时服务端会先发 snapshot，调用方据此整体重建。
//
// 状态：connecting（首次连接或等 snapshot）| live | reconnecting | gone（worker 不存在）
//
// EventSource 在网络错误时自动重连（readyState=CONNECTING）；收到非 200 时直接关闭
// （readyState=CLOSED）。关闭后用一次 fetch 探测：404 视为 worker 已不存在，其余按退避重试。
//
// 半死连接：服务端每 15 秒发一次 `event: ping`。超过 STALE_MS 没收到任何事件（含 ping），
// 说明连接已静默断开（手机切网、代理掐断等浏览器不报错的情况），主动重连拿新快照。

export const STALE_MS = 45000;
const WATCH_MS = 5000;

export class WorkerStream {
  constructor(url, handlers) {
    this.url = url;
    this.h = handlers; // { onSnapshot, onRpc, onWorker, onStatus, onGone }
    this.es = null;
    this.status = 'connecting';
    this.retryTimer = null;
    this.backoff = 1000;
    this.hiddenAt = 0;
    this.closed = false;
    this.lastEventAt = Date.now();
    this.watchdog = setInterval(() => this.checkStale(), WATCH_MS);
    this._onVisibility = () => this.onVisibility();
    this._onOnline = () => this.restart();
    document.addEventListener('visibilitychange', this._onVisibility);
    addEventListener('online', this._onOnline);
  }

  setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.h.onStatus?.(s);
  }

  start() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    this.es?.close();
    const es = new EventSource(this.url);
    this.es = es;
    this.lastEventAt = Date.now(); // 从发起连接起计时，连不上同样按超时处理
    if (this.status !== 'connecting') this.setStatus('reconnecting');
    const parse = (fn) => (e) => {
      if (es !== this.es) return;
      this.lastEventAt = Date.now();
      let data;
      try {
        data = JSON.parse(e.data);
      } catch {
        return;
      }
      fn(data);
    };
    es.addEventListener(
      'snapshot',
      parse((d) => {
        this.backoff = 1000;
        this.setStatus('live');
        this.h.onSnapshot(d);
      }),
    );
    es.addEventListener('rpc', parse((d) => this.h.onRpc(d)));
    es.addEventListener('worker', parse((d) => this.h.onWorker(d)));
    es.addEventListener('ping', () => {
      if (es === this.es) this.lastEventAt = Date.now();
    });
    es.onerror = () => {
      if (es !== this.es) return;
      if (es.readyState === EventSource.CLOSED) this.probe();
      else this.setStatus('reconnecting');
    };
  }

  // 连接被服务端拒绝后，判断是 worker 不存在还是暂时性故障
  async probe() {
    this.setStatus('reconnecting');
    const ctrl = new AbortController();
    let status = 0;
    try {
      const res = await fetch(this.url, { signal: ctrl.signal, cache: 'no-store' });
      status = res.status;
    } catch {}
    ctrl.abort();
    if (this.closed) return;
    if (status === 404 || status === 410) {
      this.es?.close();
      this.es = null;
      this.setStatus('gone');
      this.h.onGone?.();
      return;
    }
    this.retryTimer = setTimeout(() => this.start(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, 15000);
  }

  // 只在应当有数据流的状态下判断：gone 不再重连；正在退避等待（es 为空）时由退避定时器负责
  checkStale() {
    if (this.closed || this.status === 'gone' || !this.es) return;
    if (this.es.readyState === EventSource.CLOSED) return; // 交给 probe 的退避
    if (Date.now() - this.lastEventAt > STALE_MS) this.restart();
  }

  // 手机锁屏/切后台后，SSE 可能已被系统静默断开且浏览器不报错；回到前台时直接重连拿新快照
  onVisibility() {
    if (document.visibilityState === 'hidden') {
      this.hiddenAt = Date.now();
    } else if (this.hiddenAt && Date.now() - this.hiddenAt > 10000) {
      this.hiddenAt = 0;
      this.restart();
    }
  }

  restart() {
    if (this.closed || this.status === 'gone') return;
    this.setStatus('reconnecting');
    this.start();
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.watchdog);
    this.es?.close();
    this.es = null;
    document.removeEventListener('visibilitychange', this._onVisibility);
    removeEventListener('online', this._onOnline);
  }
}
