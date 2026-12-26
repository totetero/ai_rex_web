import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RexConnectionClosedError, RexError, type ControlOptions, type RexControlConnection, type RexEvent } from './control';
import { ReconnectingControl } from './reconnecting-control';

/** RexControlConnection の代役。呼び出しはテストから完了させる。 */
class FakeConn {
  calls: { method: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
  private closeL: ((e: RexConnectionClosedError) => void)[] = [];
  private eventL: ((e: RexEvent) => void)[] = [];
  closed = false;
  abandoned = false;

  constructor(
    readonly options: ControlOptions,
    readonly welcome: { client?: { id: string; reconnect_token: string; resumed?: boolean } },
  ) {}

  call(method: string) {
    if (this.closed) return Promise.reject(new RexConnectionClosedError(1006, ''));
    return new Promise((resolve, reject) => this.calls.push({ method, resolve, reject }));
  }
  onEvent(l: (e: RexEvent) => void) {
    this.eventL.push(l);
    return () => {};
  }
  onClose(l: (e: RexConnectionClosedError) => void) {
    this.closeL.push(l);
    return () => {};
  }
  close() {
    this.closed = true;
  }
  abandon() {
    this.abandoned = true;
    this.drop();
  }

  // テストから呼ぶ
  drop(code = 1006) {
    if (this.closed && !this.abandoned) return;
    this.closed = true;
    const err = new RexConnectionClosedError(code, '');
    for (const c of this.calls) c.reject(err);
    for (const l of this.closeL) l(err);
  }
  emit(e: RexEvent) {
    for (const l of this.eventL) l(e);
  }
}

/** openConnection の代役。開かれた接続を記録し、成功・失敗をテストから決める。 */
function opener() {
  const opened: FakeConn[] = [];
  const attempts: ControlOptions[] = [];
  let n = 0;
  let failNext = 0;
  const open = async (o: ControlOptions) => {
    attempts.push(o);
    if (failNext > 0) {
      failNext--;
      throw new Error('connect failed');
    }
    n++;
    const resumed = o.reconnectToken === `tok${n - 1}`;
    const c = new FakeConn(o, { client: { id: 'client:1', reconnect_token: `tok${n}`, resumed } });
    opened.push(c);
    return c as unknown as RexControlConnection;
  };
  return { open, opened, attempts, failTimes: (k: number) => (failNext = k) };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function setup(extra: Partial<Parameters<typeof ReconnectingControl.connect>[0]> = {}) {
  const o = opener();
  const rc = await ReconnectingControl.connect({
    url: 'ws://x/api/control',
    openConnection: o.open,
    heartbeatMs: 0,
    backoffMs: [100, 200],
    ...extra,
  });
  return { rc, ...o };
}

describe('ReconnectingControl', () => {
  it('切れたら最後のトークンでつなぎ直し、resumed を知らせる', async () => {
    const { rc, opened, attempts } = await setup();
    const states: string[] = [];
    rc.onStateChange((s) => states.push(s));
    const reconnected = vi.fn();
    rc.onReconnected(reconnected);

    opened[0].drop();
    await flush();

    expect(attempts[1].reconnectToken).toBe('tok1');
    expect(rc.state).toBe('connected');
    expect(states).toEqual(['reconnecting', 'connected']);
    expect(reconnected).toHaveBeenCalledWith(true);
  });

  it('つなぎ直しに失敗したら待ってから繰り返す', async () => {
    const { rc, opened, attempts, failTimes } = await setup();
    failTimes(2);
    opened[0].drop();
    await flush();
    expect(attempts).toHaveLength(2);
    expect(rc.state).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(200);
    expect(attempts).toHaveLength(4);
    expect(rc.state).toBe('connected');
  });

  it('つなぎ直し中の call は、つながってから新しい接続で送る', async () => {
    const { rc, opened, failTimes } = await setup();
    failTimes(1);
    opened[0].drop();
    await flush();

    const p = rc.call('session.list');
    await vi.advanceTimersByTimeAsync(100);
    expect(opened).toHaveLength(2);
    expect(opened[1].calls.map((c) => c.method)).toEqual(['session.list']);
    opened[1].calls[0].resolve({ sessions: [] });
    expect(await p).toEqual({ sessions: [] });
  });

  it('切れた時点で応答待ちだった call は失敗させる（送り直さない）', async () => {
    const { rc, opened } = await setup();
    const p = rc.call('com.superlogical.terminal.write');
    opened[0].drop();
    await expect(p).rejects.toBeInstanceOf(RexConnectionClosedError);
    await flush();
    expect(opened[1].calls).toHaveLength(0);
  });

  it('つながらないまま待ち時間を過ぎた call は失敗する', async () => {
    const { rc, opened, failTimes } = await setup({ waitTimeoutMs: 1000 });
    failTimes(100);
    opened[0].drop();
    await flush();
    const p = rc.call('session.list');
    const assertion = expect(p).rejects.toThrow('つなぎ直せません');
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    rc.close();
  });

  it('今の接続のイベントだけを渡す', async () => {
    const { rc, opened } = await setup();
    const events: RexEvent[] = [];
    rc.onEvent((e) => events.push(e));
    opened[0].drop();
    await flush();

    opened[0].emit({ seq: 1, type: 'old', payload: {} });
    opened[1].emit({ seq: 1, type: 'new', payload: {} });
    expect(events.map((e) => e.type)).toEqual(['new']);
  });

  describe('生存確認', () => {
    it('応答がなければ接続を見捨ててつなぎ直す', async () => {
      const { rc, opened } = await setup({ heartbeatMs: 1000, heartbeatTimeoutMs: 500 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(opened[0].calls.map((c) => c.method)).toEqual(['server.version']);

      await vi.advanceTimersByTimeAsync(500);
      expect(opened[0].abandoned).toBe(true);
      await flush();
      expect(opened).toHaveLength(2);
      expect(rc.state).toBe('connected');
      rc.close();
    });

    it('応答があれば何もしない。エラー応答でも生きているとみなす', async () => {
      const { rc, opened } = await setup({ heartbeatMs: 0, heartbeatTimeoutMs: 500 });
      const first = rc.checkNow();
      opened[0].calls[0].resolve({});
      await first;

      const second = rc.checkNow();
      opened[0].calls[1].reject(new RexError('internal', 'x', 500));
      await second;

      await vi.advanceTimersByTimeAsync(1000);
      expect(opened[0].abandoned).toBe(false);
      expect(opened).toHaveLength(1);
    });
  });

  it('close したらつなぎ直さない', async () => {
    const { rc, opened, attempts } = await setup();
    rc.close();
    expect(opened[0].closed).toBe(true);
    opened[0].drop();
    await flush();
    expect(attempts).toHaveLength(1);
    expect(rc.state).toBe('closed');
    await expect(rc.call('session.list')).rejects.toBeInstanceOf(RexConnectionClosedError);
  });
});
