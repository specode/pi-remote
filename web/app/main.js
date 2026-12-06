// 入口：路由 + 布局。手机单列；宽屏（≥900px）时左侧显示上一级列表，右侧显示当前屏。
import { html, render, useEffect, useState } from './html.js';
import { useRoute } from './router.js';
import { Toasts } from './ui.js';
import { ImageViewer } from './viewer.js';
import { installViewportFit } from './viewport.js';
import { DirsScreen, BrowseScreen } from './screens/dirs.js';
import { SessionsScreen } from './screens/sessions.js';
import { ChatRoute } from './screens/chat.js';

function useMedia(query) {
  const [m, setM] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const fn = () => setM(mq.matches);
    mq.addEventListener('change', fn);
    return () => mq.removeEventListener('change', fn);
  }, [query]);
  return m;
}

function App() {
  const { path, params } = useRoute();
  const wide = useMedia('(min-width: 900px)');
  let main;
  let side = null;
  switch (path) {
    case '/browse':
      main = html`<${BrowseScreen} key=${'b:' + (params.path || '')} path=${params.path} />`;
      side = html`<${DirsScreen} />`;
      break;
    case '/dir':
      main = html`<${SessionsScreen} key=${'s:' + params.cwd} cwd=${params.cwd} />`;
      side = html`<${DirsScreen} activeCwd=${params.cwd} />`;
      break;
    case '/chat':
      main = html`<${ChatRoute} params=${params} />`;
      if (params.cwd)
        side = html`<${SessionsScreen}
          key=${'s:' + params.cwd}
          cwd=${params.cwd}
          activePath=${params.path}
          activeWorker=${params.w}
          embedded=${false}
        />`;
      break;
    default:
      main = html`<${DirsScreen} />`;
  }
  return html`<div class=${wide && side ? 'app split' : 'app'}>
    ${wide && side ? html`<aside class="pane side">${side}</aside>` : null}
    <main class="pane main">${main}</main>
    <${ImageViewer} />
    <${Toasts} />
  </div>`;
}

installViewportFit();
render(html`<${App} />`, document.getElementById('root'));
