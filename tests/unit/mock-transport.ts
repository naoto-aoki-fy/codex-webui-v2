import type { Transport, TransportEvents } from '../../src/transport/websocket.ts'

type Frame = { id?: string | number; method?: string; params?: unknown; result?: unknown; error?: unknown }

export class MockTransport implements Transport {
  private events?: TransportEvents
  readonly sent: Frame[] = []

  async connect(events: TransportEvents) { this.events = events }
  send(raw: string) { this.sent.push(JSON.parse(raw) as Frame) }
  close() { this.disconnect() }

  receive(frame: object) { this.events?.message(JSON.stringify(frame)) }
  raw(frame: string) { this.events?.message(frame) }
  disconnect() { this.events?.disconnected(new Error('Fixture disconnected')) }

  reply(method: string, result: unknown) {
    const request = this.sent.findLast(frame => frame.method === method && frame.id !== undefined)
    if (!request) throw new Error(`No fixture request for ${method}`)
    this.receive({ id: request.id, result })
  }
}
