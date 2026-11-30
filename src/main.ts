import { reconnectOnPageReturn } from './page-connection.ts'
import { AppState } from './state/app.ts'
import { defaultWebSocketEndpoint, WebSocketTransport } from './transport/websocket.ts'
import { mount } from './ui/app.ts'
import './style.css'

const app = new AppState(
  (endpoint, useCompression) => new WebSocketTransport(endpoint, undefined, useCompression),
  undefined,
  defaultWebSocketEndpoint(location),
)
mount(app)
void app.connect()
reconnectOnPageReturn(app, document, window)
