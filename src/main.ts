import { reconnectOnPageReturn } from './page-connection.ts'
import { AppState } from './state/app.ts'
import { defaultWebSocketEndpoint, WebSocketTransport } from './transport/websocket.ts'
import { mount } from './ui/app.ts'
import './style.css'

const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
if (favicon) {
  const darkTheme = window.matchMedia('(prefers-color-scheme: dark)')
  const updateFavicon = () => {
    favicon.href = darkTheme.matches ? './favicon-dark.svg' : './favicon-light.svg'
  }
  updateFavicon()
  darkTheme.addEventListener('change', updateFavicon)
}

const app = new AppState(
  (endpoint, useCompression) => new WebSocketTransport(endpoint, undefined, useCompression),
  undefined,
  defaultWebSocketEndpoint(location),
)
mount(app)
window.addEventListener('storage', event => app.handleComposerStorage(event))
void app.connect()
reconnectOnPageReturn(app, document, window)
