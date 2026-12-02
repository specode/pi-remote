// 与服务端的 JSON 接口（见契约）。失败统一抛出 ApiError，message 取服务端的 error 字段。

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
  } catch (e) {
    throw new ApiError('网络错误：' + (e.message || e), 0);
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) throw new ApiError((data && data.error) || `HTTP ${res.status}`, res.status);
  return data;
}

const q = (params) => new URLSearchParams(params).toString();

export const api = {
  dirs: () => request('GET', '/api/dirs'),
  browse: (path) => request('GET', '/api/browse' + (path ? '?' + q({ path }) : '')),
  sessions: (cwd) => request('GET', '/api/sessions?' + q({ cwd })),
  openSession: (path) => request('POST', '/api/sessions/open', { path }),
  newSession: (cwd) => request('POST', '/api/sessions/open', { cwd }),
  models: (workerId) => request('GET', `/api/workers/${encodeURIComponent(workerId)}/models`),
  eventsUrl: (workerId) => `/api/workers/${encodeURIComponent(workerId)}/events`,
  // 返回 Pi 的 response 记录原样；HTTP 层失败（403/404/5xx）抛 ApiError
  command: (workerId, cmd) => request('POST', `/api/workers/${encodeURIComponent(workerId)}/command`, cmd),
  uiResponse: (workerId, body) =>
    request('POST', `/api/workers/${encodeURIComponent(workerId)}/ui-response`, body),
  // 回答电脑终端里的 ask_user_question 问卷
  ask: (workerId, body) => request('POST', `/api/workers/${encodeURIComponent(workerId)}/ask`, body),
  // 让 Pi 重新加载扩展等资源；完成后会收到 detached 事件，页面随之重新打开
  reload: (workerId) => request('POST', `/api/workers/${encodeURIComponent(workerId)}/reload`, {}),
};

// 发送命令并要求 success:true，返回 data
export async function rpc(workerId, cmd) {
  const res = await api.command(workerId, cmd);
  if (!res || res.success === false) throw new ApiError((res && res.error) || `${cmd.type} 失败`, 200);
  return res.data;
}
