import { AppState } from './state/app.ts'
import { WebSocketTransport } from './transport/websocket.ts'
import { mount } from './ui/app.ts'
import './style.css'

const app = new AppState(() => new WebSocketTransport())
mount(app)
void app.connect()
