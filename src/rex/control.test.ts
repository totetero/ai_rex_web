import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTROL_SUBPROTOCOL,
  RexConnectionClosedError,
  RexControlConnection,
  RexError,
  controlUrl,
  type RexEvent,
} from './control';

/** サーバー側の動きをテストから操作できる WebSocket の代役。 */
class FakeWebSocket {
  static last: FakeWebSocket;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closedWith: number | undefined;

  constructor(
    readonly url: string,
    readonly protocol: string,
  ) {
    FakeWebSocket.last = this;
  }

  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number) {
    this.closedWith = code;
  }

  // テストから呼ぶ
  serverOpen() {
    this.onopen?.();
  }
  serverSend(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(code: number, reason = '') {
    this.onclose?.({ code, reason });
  }
  sentJson(i: number) {
    return JSON.parse(this.sent[i]);
  }
}

const WS = FakeWebSocket as unknown as typeof WebSocket;

const welcome = {
  type: 'welcome',
  protocol: CONTROL_SUBPROTOCOL,
  limits: { max_message_bytes: 1024 },
  client: { id: 'client:1', reconnect_token: 'tok' },
  api_revision: 31,
};

async function connected() {
  const p = RexControlConnection.open({ url: 'ws://x/api/control', WebSocketImpl: WS });
  const ws = FakeWebSocket.last;
  ws.serverOpen();
  ws.serverSend(welcome);
  return { conn: await p, ws };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('open', () => {
  it('サブプロトコルを指定し、hello を送って welcome を待つ', async () => {
    const p = RexControlConnection.open({
      url: 'ws://x/api/control',
      WebSocketImpl: WS,
      client: { kind: 'other', platform: 'web', name: 'test' },
      reconnectToken: 'old',
    });
    const ws = FakeWebSocket.last;
    expect(ws.protocol).toBe(CONTROL_SUBPROTOCOL);

    ws.serverOpen();
    expect(ws.sentJson(0)).toEqual({
      type: 'hello',
      api_revision: 31,
      client: { kind: 'other', platform: 'web', name: 'test' },
      reconnect_token: 'old',
    });

    ws.serverSend(welcome);
    const conn = await p;
    expect(conn.welcome.client?.id).toBe('client:1');
  });

  it('welcome の前に閉じたら失敗する', async () => {
    const p = RexControlConnection.open({ url: 'ws://x/api/control', WebSocketImpl: WS });
    FakeWebSocket.last.serverClose(1008, 'no common API revision');
    await expect(p).rejects.toBeInstanceOf(RexConnectionClosedError);
  });

  it('最初のメッセージが welcome でなければ失敗する', async () => {
    const p = RexControlConnection.open({ url: 'ws://x/api/control', WebSocketImpl: WS });
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend({ type: 'event', seq: 1, payload: {} });
    await expect(p).rejects.toThrow('welcome');
  });

  it('welcome が来なければ 5 秒でタイムアウトする', async () => {
    vi.useFakeTimers();
    const p = RexControlConnection.open({ url: 'ws://x/api/control', WebSocketImpl: WS });
    const assertion = expect(p).rejects.toThrow('welcome');
    vi.advanceTimersByTime(5000);
    await assertion;
  });
});

describe('call', () => {
  it('id で応答を対応付ける（順不同でもよい）', async () => {
    const { conn, ws } = await connected();
    const a = conn.call('session.list');
    const b = conn.callWithSeq('session.view', { session_id: 's' });

    expect(ws.sentJson(1)).toEqual({ type: 'request', id: '1', method: 'session.list' });
    expect(ws.sentJson(2)).toEqual({
      type: 'request',
      id: '2',
      method: 'session.view',
      payload: { session_id: 's' },
    });

    ws.serverSend({ type: 'response', id: '2', seq: 7, payload: { revision: 3 } });
    ws.serverSend({ type: 'response', id: '1', seq: 0, payload: { sessions: [] } });

    expect(await b).toEqual({ payload: { revision: 3 }, seq: 7 });
    expect(await a).toEqual({ sessions: [] });
  });

  it('エラー応答は RexError になる', async () => {
    const { conn, ws } = await connected();
    const p = conn.call('block.close', { block_id: 'b' });
    ws.serverSend({
      type: 'response',
      id: '1',
      seq: 0,
      error: { code: 'not_found', message: 'block not found', status: 404 },
    });
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(RexError);
    expect(err).toMatchObject({ code: 'not_found', status: 404 });
  });

  it('上限を超えるリクエストは送らずに失敗させる', async () => {
    const { conn, ws } = await connected();
    const err = await conn
      .call('com.superlogical.terminal.write', { args: { data: 'x'.repeat(2000) } })
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'too_large' });
    expect(ws.sent).toHaveLength(1); // hello だけ
  });

  it('接続が閉じたら待っている呼び出しを失敗させ、以後の呼び出しも失敗する', async () => {
    const { conn, ws } = await connected();
    const onClose = vi.fn();
    conn.onClose(onClose);
    const p = conn.call('session.list');

    ws.serverClose(1001, 'keepalive timeout');

    await expect(p).rejects.toMatchObject({ code: 1001, reason: 'keepalive timeout' });
    await expect(conn.call('session.list')).rejects.toBeInstanceOf(RexConnectionClosedError);
    expect(onClose).toHaveBeenCalledOnce();
    expect(conn.isClosed).toBe(true);
  });
});

describe('events', () => {
  it('session_event の中身を取り出し、sessionId を付ける', async () => {
    const { conn, ws } = await connected();
    const events: RexEvent[] = [];
    conn.onEvent((e) => events.push(e));

    ws.serverSend({
      type: 'event',
      seq: 1,
      payload: { type: 'session_created', payload: { session: { session_id: 's1' } } },
    });
    ws.serverSend({
      type: 'event',
      seq: 2,
      payload: {
        type: 'session_event',
        payload: {
          session_id: 's1',
          event: { type: 'block_created', payload: { block_id: 'b1' } },
        },
      },
    });

    expect(events).toEqual([
      { seq: 1, type: 'session_created', payload: { session: { session_id: 's1' } } },
      { seq: 2, type: 'block_created', payload: { block_id: 'b1' }, sessionId: 's1' },
    ]);
  });

  it('知らない type のメッセージは無視し、解除したリスナーには届けない', async () => {
    const { conn, ws } = await connected();
    const listener = vi.fn();
    const off = conn.onEvent(listener);

    ws.serverSend({ type: 'something_new', foo: 1 });
    expect(listener).not.toHaveBeenCalled();

    off();
    ws.serverSend({ type: 'event', seq: 1, payload: { type: 'hosts_changed', payload: {} } });
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('close', () => {
  it('ステータス 1000 で閉じる', async () => {
    const { conn, ws } = await connected();
    conn.close();
    expect(ws.closedWith).toBe(1000);
  });

  it('abandon はクローズフレームを送らず、待っている呼び出しを失敗させる', async () => {
    const { conn, ws } = await connected();
    const onClose = vi.fn();
    conn.onClose(onClose);
    const p = conn.call('session.list');

    conn.abandon();

    expect(ws.closedWith).toBeUndefined();
    await expect(p).rejects.toBeInstanceOf(RexConnectionClosedError);
    expect(onClose).toHaveBeenCalledOnce();
    // 後から届いた応答や close は無視される
    ws.serverClose(1006);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('controlUrl', () => {
  it.each([
    ['http://127.0.0.1:7297', 'ws://127.0.0.1:7297/api/control'],
    ['https://rex.example.ts.net/', 'wss://rex.example.ts.net/api/control'],
    ['ws://host:1/whatever?x=1', 'ws://host:1/api/control'],
  ])('%s → %s', (input, expected) => {
    expect(controlUrl(input)).toBe(expected);
  });
});
