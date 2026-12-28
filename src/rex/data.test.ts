import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RexDataConnection,
  RexDataRejectedError,
  TERMINAL_SUBPROTOCOL,
  dataUrl,
  encodeHello,
  encodeResume,
  parseServerHandshake,
} from './data';
import type { StreamMessage } from './stream';

// 16 バイト 0x00..0x0f を base64url にしたもの（ドキュメントの例と同じ）
const TICKET = 'AAECAwQFBgcICQoLDA0ODw';
const TICKET_BYTES = Array.from({ length: 16 }, (_, i) => i);
const NONCE = 13684600539499871680n;

function welcomeBytes(nonce = NONCE, keepMs = 60000): Uint8Array {
  const b = new Uint8Array(32);
  const v = new DataView(b.buffer);
  b[0] = 0x81;
  for (let i = 0; i < 16; i++) b[1 + i] = 0xa0 + i;
  v.setUint32(20, keepMs, true);
  v.setBigUint64(24, nonce, true);
  return b;
}

class FakeWebSocket {
  static last: FakeWebSocket;
  readonly sent: Uint8Array[] = [];
  binaryType = 'blob';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closedWith: number | undefined;
  readyState = 1;

  constructor(
    readonly url: string,
    readonly protocol: string,
  ) {
    FakeWebSocket.last = this;
  }
  send(data: Uint8Array) {
    this.sent.push(data);
  }
  close(code?: number) {
    this.closedWith = code;
    this.readyState = 3;
  }

  serverOpen() {
    this.onopen?.();
  }
  serverSend(data: Uint8Array | string) {
    const payload =
      typeof data === 'string'
        ? data
        : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    this.onmessage?.({ data: payload });
  }
  serverClose(code: number, reason = '') {
    this.onclose?.({ code, reason });
  }
}

const WS = FakeWebSocket as unknown as typeof WebSocket;

afterEach(() => {
  vi.useRealTimers();
});

describe('handshake encoding', () => {
  it('HELLO は 0x01 とチケットの 16 バイト', () => {
    expect(Array.from(encodeHello(TICKET))).toEqual([0x01, ...TICKET_BYTES]);
  });

  it('チケットが 16 バイトでなければ例外', () => {
    expect(() => encodeHello('AAEC')).toThrow('16');
  });

  it('RESUME は 0x02、トークン、受信済みバイト数（u64 LE）', () => {
    const token = new Uint8Array(TICKET_BYTES);
    const b = encodeResume(token, 0x0102_0304);
    expect(b.length).toBe(25);
    expect(b[0]).toBe(0x02);
    expect(Array.from(b.subarray(1, 17))).toEqual(TICKET_BYTES);
    expect(Array.from(b.subarray(17))).toEqual([4, 3, 2, 1, 0, 0, 0, 0]);
  });

  it('WELCOME を読む', () => {
    const hs = parseServerHandshake(welcomeBytes());
    expect(hs).toMatchObject({ type: 'welcome', keepMs: 60000, nonce: NONCE });
    if (hs.type === 'welcome') expect(hs.reconnectToken[0]).toBe(0xa0);
  });

  it('REJECT を読む', () => {
    expect(parseServerHandshake(new Uint8Array([0x82, 0x07]))).toEqual({ type: 'reject', reason: 7 });
  });

  it('知らない形式は例外', () => {
    expect(() => parseServerHandshake(new Uint8Array([0x81, 0]))).toThrow();
  });
});

describe('RexDataConnection', () => {
  it('HELLO を送り、WELCOME の後の出力とメッセージを渡し、バイト数を数える', async () => {
    const outputs: string[] = [];
    const messages: StreamMessage[] = [];
    const p = RexDataConnection.open(
      { url: 'ws://x/api/data', ticket: TICKET, WebSocketImpl: WS },
      {
        onOutput: (d) => outputs.push(new TextDecoder().decode(d)),
        onMessage: (m) => messages.push(m),
      },
    );
    const ws = FakeWebSocket.last;
    expect(ws.protocol).toBe(TERMINAL_SUBPROTOCOL);
    expect(ws.binaryType).toBe('arraybuffer');

    ws.serverOpen();
    expect(Array.from(ws.sent[0])).toEqual([0x01, ...TICKET_BYTES]);

    ws.serverSend(welcomeBytes());
    const conn = await p;
    expect(conn.welcome.nonce).toBe(NONCE);

    const enc = new TextEncoder();
    const chunk1 = enc.encode(`GHOSTSNP\x1b_rex1;${NONCE};{"type":"resize","cols":80,"rows":24}\x1b\\`);
    const chunk2 = enc.encode('ls\r\n');
    ws.serverSend(chunk1);
    ws.serverSend(chunk2);

    expect(messages).toEqual([{ type: 'resize', cols: 80, rows: 24 }]);
    expect(outputs.join('')).toBe('ls\r\n');
    expect(conn.bytesReceived).toBe(chunk1.length + chunk2.length);
  });

  it('REJECT なら理由つきで失敗する', async () => {
    const p = RexDataConnection.open({ url: 'ws://x/api/data', ticket: TICKET, WebSocketImpl: WS });
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend(new Uint8Array([0x82, 0x01]));
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(RexDataRejectedError);
    expect(err.reason).toBe(1);
  });

  it('WELCOME の前に閉じたら失敗する', async () => {
    const p = RexDataConnection.open({ url: 'ws://x/api/data', ticket: TICKET, WebSocketImpl: WS });
    FakeWebSocket.last.serverClose(1008, 'data handshake rejected');
    await expect(p).rejects.toThrow('1008');
  });

  it('WELCOME が来なければ 5 秒でタイムアウトする', async () => {
    vi.useFakeTimers();
    const p = RexDataConnection.open({ url: 'ws://x/api/data', ticket: TICKET, WebSocketImpl: WS });
    const assertion = expect(p).rejects.toThrow('WELCOME');
    vi.advanceTimersByTime(5000);
    await assertion;
  });

  it('接続後に閉じたら onClose に code を渡す。close() は 1000 で閉じる', async () => {
    const onClose = vi.fn();
    const p = RexDataConnection.open(
      { url: 'ws://x/api/data', ticket: TICKET, WebSocketImpl: WS },
      { onClose },
    );
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend(welcomeBytes());
    const conn = await p;

    ws.serverClose(4000, 'block closed');
    expect(onClose).toHaveBeenCalledWith({ code: 4000, reason: 'block closed' });

    conn.close();
    expect(ws.closedWith).toBe(1000);
  });
});

describe('resume', () => {
  async function opened(onOutput: (s: string) => void = () => {}, onMessage = vi.fn()) {
    const p = RexDataConnection.open(
      { url: 'ws://x/api/data', ticket: TICKET, WebSocketImpl: WS },
      { onOutput: (d) => onOutput(new TextDecoder().decode(d)), onMessage },
    );
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend(welcomeBytes());
    return { conn: await p, ws, onMessage };
  }
  const enc = new TextEncoder();

  it('古い接続を 4001 で閉じ、RESUME にトークンと受信済みバイト数を入れて続きを読む', async () => {
    let out = '';
    const { conn, ws: first, onMessage } = await opened((s) => (out += s));
    const head = enc.encode(`SNAP\x1b_rex1;${NONCE};{"type":"resize","cols":80,"rows":24}\x1b\\ab`);
    first.serverSend(head);
    // Rex メッセージの途中で切れる
    const msg = `\x1b_rex1;${NONCE};{"type":"theme"}\x1b\\`;
    first.serverSend(enc.encode(msg.slice(0, 10)));
    const counted = conn.bytesReceived;

    const p = conn.resume();
    expect(first.closedWith).toBe(4001);
    const second = FakeWebSocket.last;
    expect(second).not.toBe(first);
    second.serverOpen();
    const sent = second.sent[0];
    expect(sent[0]).toBe(0x02);
    expect(Array.from(sent.subarray(1, 17))).toEqual(Array.from({ length: 16 }, (_, i) => 0xa0 + i));
    expect(new DataView(sent.buffer).getBigUint64(17, true)).toBe(BigInt(counted));

    second.serverSend(welcomeBytes());
    await p;

    // 途中で切れたメッセージの残りと、続きの出力
    second.serverSend(enc.encode(msg.slice(10) + 'cd'));
    expect(out).toBe('abcd');
    expect(onMessage).toHaveBeenLastCalledWith({ type: 'theme' });

    // 古い接続から遅れて届いたものは無視する
    first.serverSend(enc.encode('zz'));
    expect(out).toBe('abcd');
  });

  it('REJECT なら RexDataRejectedError で失敗する', async () => {
    const { conn } = await opened();
    const p = conn.resume();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend(new Uint8Array([0x82, 0x03]));
    await expect(p).rejects.toMatchObject({ reason: 3 });
  });

  it('nonce が変わっていたら失敗する', async () => {
    const { conn } = await opened();
    const p = conn.resume();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend(welcomeBytes(42n));
    await expect(p).rejects.toThrow('nonce');
  });
});

describe('dataUrl', () => {
  it.each([
    ['http://127.0.0.1:7297', 'ws://127.0.0.1:7297/api/data'],
    ['https://rex.example.ts.net/', 'wss://rex.example.ts.net/api/data'],
  ])('%s → %s', (input, expected) => {
    expect(dataUrl(input)).toBe(expected);
  });
});
