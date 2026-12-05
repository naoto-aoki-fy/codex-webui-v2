import { reconnectOnPageReturn } from './page-connection.ts'
import { AppState } from './state/app.ts'
import { browserConnection } from './transport/browser-connection.ts'
import { defaultWebSocketEndpoint } from './transport/websocket.ts'
import { mount } from './ui/app.ts'
import { mountFavicon } from './ui/favicon.ts'
import './style.css'

if (new URLSearchParams(location.search).get('demo') === '1') {
  void import('./demo/start.ts').then(({ startDemo }) => startDemo())
} else {
  const app = new AppState(
    browserConnection(() => { void app.connect() }),
    undefined,
    defaultWebSocketEndpoint(location),
  )
  mount(app, mountFavicon(app))
  window.addEventListener('storage', event => app.handleComposerStorage(event))
  void app.connect('initial')
  reconnectOnPageReturn(app, document, window)
}
