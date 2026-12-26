import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalSession, type ControlCaller, type TerminalLike } from './terminal-session';

const TICKET = 'AAECAwQFBgcICQoLDA0ODw';
const NONCE = 7n;
const enc = new TextEncoder();
const dec = new TextDecoder();

function welcome(nonce = NONCE): Uint8Array {
  const b = new Uint8Array(32);
  b[0] = 0x81;
  for (let i = 0; i < 16; i++) b[1 + i] = 0xa0 + i;
  new DataView(b.buffer).setUint32(20, 60000, true);
  new DataView(b.buffer).setBigUint64(24, nonce, true);
  return b;
}
const resizeMsg = `\x1b_rex1;${NONCE};{"type":"resize","cols":80,"rows":24}\x1b\\`;

class FakeWebSocket {
  static all: FakeWebSocket[] = [];
  readonly sent: Uint8Array[] = [];
  binaryType = 'blob';
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closedWith: number | undefined;
  constructor(
    readonly url: string,
    readonly protocol: string,
  ) {
    FakeWebSocket.all.push(this);
  }
  send(d: Uint8Array) {
    this.sent.push(d);
  }
  close(code?: number) {
    this.closedWith = code;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  push(data: Uint8Array | string) {
    const b = typeof data === 'string' ? enc.encode(data) : data;
    this.onmessage?.({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  }
  drop(code = 1006, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}
const WS = FakeWebSocket as unknown as typeof WebSocket;
const lastWs = () => FakeWebSocket.all[FakeWebSocket.all.length - 1];

function fakeControl() {
  const calls: string[] = [];
  const control: ControlCaller = {
    async call<T>(method: string): Promise<T> {
      calls.push(method);
      if (method === 'data.connect') return { ticket: TICKET } as T;
      if (method.endsWith('.format')) return { content: 'SCREEN' } as T;
      return {} as T;
    },
  };
  return { control, calls };
}

function fakeTerm() {
  const writes: string[] = [];
  let resets = 0;
  const term: TerminalLike = {
    cols: 80,
    rows: 24,
    write: (d) => writes.push(typeof d === 'string' ? d : dec.decode(d)),
    reset: () => resets++,
    resize: () => {},
    options: {},
  };
  return { term, writes, resets: () => resets };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** 新しく開かれた出力接続に WELCOME を返し、スナップショットの終わりまで流す。 */
async function serveFresh() {
  await flush();
  const ws = lastWs();
  ws.open();
  ws.push(welcome());
  await flush();
  ws.push(`SNAPSHOT${resizeMsg}`);
  await flush();
  return ws;
}

/** RESUME を受けた接続に WELCOME（か REJECT）を返す。 */
async function serveResume(reply: Uint8Array = welcome()) {
  await flush();
  const ws = lastWs();
  ws.open();
  ws.push(reply);
  await flush();
  return ws;
}

async function attached() {
  const c = fakeControl();
  const t = fakeTerm();
  const onClosed = vi.fn();
  const p = TerminalSession.attach({
    control: c.control,
    serverUrl: 'http://x',
    sessionId: 's',
    blockId: 'b',
    term: t.term,
    onClosed,
    WebSocketImpl: WS,
  });
  const ws = await serveFresh();
  const session = await p;
  return { session, ws, onClosed, ...c, ...t };
}

beforeEach(() => {
  FakeWebSocket.all = [];
});

describe('TerminalSession', () => {
  it('初期画面を描き、そのあとの出力を描く', async () => {
    const { ws, writes, resets } = await attached();
    expect(resets()).toBe(1);
    expect(writes).toEqual(['SCREEN']);
    ws.push('live');
    expect(writes).toEqual(['SCREEN', 'live']);
  });

  it('切れたら RESUME で続きを受け取り、描き直さない', async () => {
    const { ws, writes, resets, calls } = await attached();
    ws.push('a');
    const counted = SNAPSHOT_BYTES() + 1;
    ws.drop();

    const ws2 = await serveResume();
    expect(ws2).not.toBe(ws);
    expect(ws2.sent[0][0]).toBe(0x02);
    expect(Number(new DataView(ws2.sent[0].buffer).getBigUint64(17, true))).toBe(counted);

    ws2.push('b');
    expect(writes).toEqual(['SCREEN', 'a', 'b']);
    expect(resets()).toBe(1);
    expect(calls.filter((m) => m === 'data.connect')).toHaveLength(1);
  });

  it('RESUME が断られたら、新しいチケットで始め直して描き直す', async () => {
    const { ws, writes, resets, calls } = await attached();
    ws.drop();
    await serveResume(new Uint8Array([0x82, 0x03]));
    const ws3 = await serveFresh();
    ws3.push('new');

    expect(calls.filter((m) => m === 'data.connect')).toHaveLength(2);
    expect(resets()).toBe(2);
    expect(writes).toEqual(['SCREEN', 'SCREEN', 'new']);
  });

  it('1013 なら RESUME せずに始め直す', async () => {
    const { ws, calls } = await attached();
    ws.drop(1013, 'data reconnect required');
    const ws2 = await serveFresh();
    expect(ws2.sent[0][0]).toBe(0x01); // HELLO
    expect(calls.filter((m) => m === 'data.connect')).toHaveLength(2);
  });

  it('ペインが閉じた（4000）ら onClosed を呼び、つなぎ直さない', async () => {
    const { ws, onClosed } = await attached();
    ws.drop(4000, 'block closed');
    await flush();
    expect(onClosed).toHaveBeenCalledWith({ code: 4000, reason: 'block closed' });
    expect(FakeWebSocket.all).toHaveLength(1);
  });

  it('refresh() は開いている接続を 4001 で閉じて RESUME する。重ねて呼んでも 1 回だけ', async () => {
    const { session, ws, writes } = await attached();
    const p1 = session.refresh();
    const p2 = session.refresh();
    const ws2 = await serveResume();
    await Promise.all([p1, p2]);

    expect(ws.closedWith).toBe(4001);
    expect(FakeWebSocket.all).toHaveLength(2);
    ws2.push('x');
    expect(writes).toEqual(['SCREEN', 'x']);
  });

  it('dispose したら 1000 で閉じ、つなぎ直さない', async () => {
    const { session, ws } = await attached();
    session.dispose();
    expect(ws.closedWith).toBe(1000);
    ws.drop();
    await flush();
    expect(FakeWebSocket.all).toHaveLength(1);
  });
});

function SNAPSHOT_BYTES() {
  return enc.encode(`SNAPSHOT${resizeMsg}`).length;
}
