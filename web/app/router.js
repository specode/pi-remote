// 基于 location.hash 的极简路由：#/path?k=v
// replace 模式用 history.replaceState，不触发 hashchange，因此自己通知订阅者。
import { useEffect, useState } from './html.js';

const listeners = new Set();

export function currentRoute() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const q = raw.indexOf('?');
  const path = q < 0 ? raw : raw.slice(0, q);
  const params = Object.fromEntries(new URLSearchParams(q < 0 ? '' : raw.slice(q + 1)));
  return { path: path || '/', params };
}

export function routeHref(path, params = {}) {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== ''));
  const qs = new URLSearchParams(clean).toString();
  return '#' + path + (qs ? '?' + qs : '');
}

export function navigate(path, params = {}, { replace = false } = {}) {
  const href = routeHref(path, params);
  if (replace) {
    history.replaceState(history.state, '', href);
    notify();
  } else {
    location.hash = href.slice(1);
  }
}

function notify() {
  const r = currentRoute();
  for (const fn of listeners) fn(r);
}

addEventListener('hashchange', notify);

export function useRoute() {
  const [route, setRoute] = useState(currentRoute);
  useEffect(() => {
    listeners.add(setRoute);
    return () => listeners.delete(setRoute);
  }, []);
  return route;
}
