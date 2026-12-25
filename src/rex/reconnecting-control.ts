// 切れたら自動でつなぎ直す制御接続。
//
// - 接続が切れたら、最後の welcome の reconnect_token を使ってつなぎ直す。サーバーは切断後 60 秒間
//   クライアントを保持するので、その間なら同じクライアント（アタッチ状態もそのまま）として再開できる。
//   それを過ぎていれば新しいクライアントになるので、呼び出し側でアタッチし直す（onReconnected の resumed）。
// - スマホのスリープなどで、切れたことにブラウザが気づかないことがある。そのため定期的に軽いメソッドを呼び、
//   応答がなければ接続を見捨ててつなぎ直す（生存確認）。
// - つなぎ直している間に呼ばれた call は、つながるまで待ってから送る。
//   切断の時点で応答待ちだった呼び出しは失敗させる（サーバーで実行済みかもしれないので、送り直さない）。

import {
  RexConnectionClosedError,
  RexControlConnection,
  type ControlOptions,
  type RexEvent,
} from './control';

export type ControlState = 'connected' | 'reconnecting' | 'closed';

export interface ReconnectingControlOptions extends Omit<ControlOptions, 'reconnectToken'> {
  /** 生存確認の間隔。0 で止める。 */
  heartbeatMs?: number;
  /** 生存確認の応答をこれだけ待つ。 */
  heartbeatTimeoutMs?: number;
  /** 再接続に失敗したときに待つ時間。最後の値を繰り返す。 */
  backoffMs?: number[];
  /** つなぎ直し中の call が接続を待つ最大の時間。 */
  waitTimeoutMs?: number;
  /** テスト用に差し替えられる接続の開き方。 */
  openConnection?: (o: ControlOptions) => Promise<RexControlConnection>;
}

const DEFAULTS = {
  heartbeatMs: 15_000,
  heartbeatTimeoutMs: 8_000,
  backoffMs: [500, 1_000, 2_000, 5_000, 10_000],
  waitTimeoutMs: 15_000,
};

/** 生存確認に使うメソッド。どの経路でも使えて、副作用がない。 */
const HEARTBEAT_METHOD = 'server.version';

export class ReconnectingControl {
  private conn: RexControlConnection;
  private token: string | undefined;
  private _state: ControlState = 'connected';
  private readonly eventListeners = new Set<(e: RexEvent) => void>();
  private readonly stateListeners = new Set<(s: ControlState) => void>();
  private readonly reconnectedListeners = new Set<(resumed: boolean) => void>();
  private waiters: { resolve: () => void; reject: (e: Error) => void }[] = [];
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private heartbeatInFlight = false;
  private readonly o: Required<Omit<ReconnectingControlOptions, 'client' | 'WebSocketImpl'>> &
    ReconnectingControlOptions;

  private constructor(conn: RexControlConnection, options: ReconnectingControlOptions) {
    this.o = { ...DEFAULTS, openConnection: RexControlConnection.open, ...options };
    this.conn = conn;
    this.adopt(conn);
    if (this.o.heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => void this.checkNow(), this.o.heartbeatMs);
    }
  }

  /** 最初の接続を開く。これが失敗したときはつなぎ直さずに失敗する。 */
  static async connect(options: ReconnectingControlOptions): Promise<ReconnectingControl> {
    const open = options.openConnection ?? RexControlConnection.open;
    const conn = await open(baseOptions(options));
    return new ReconnectingControl(conn, options);
  }

  get state(): ControlState {
    return this._state;
  }

  /** 今の接続の welcome。つなぎ直すと変わる。 */
  get welcome() {
    return this.conn.welcome;
  }

  /** メソッドを呼ぶ。つなぎ直している間は、つながるまで待ってから送る。 */
  async call<T = unknown>(method: string, payload?: unknown): Promise<T> {
    if (this._state === 'reconnecting') await this.waitConnected();
    if (this._state === 'closed') throw new RexConnectionClosedError(1000, 'closed');
    return this.conn.call<T>(method, payload);
  }

  onEvent(listener: (e: RexEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onStateChange(listener: (s: ControlState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /**
   * つなぎ直したとき。resumed が false なら新しいクライアントなので、
   * セッションへのアタッチや出力接続は作り直す必要がある。
   */
  onReconnected(listener: (resumed: boolean) => void): () => void {
    this.reconnectedListeners.add(listener);
    return () => this.reconnectedListeners.delete(listener);
  }

  /** 今すぐ生存を確かめる。画面に戻ったときやネットワークが戻ったときに呼ぶ。 */
  async checkNow(): Promise<void> {
    if (this._state !== 'connected' || this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    const conn = this.conn;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const alive = await Promise.race([
        conn.call(HEARTBEAT_METHOD).then(
          () => true,
          // 呼び出しのエラー（RexError）は、応答が返ったということなので生きている
          (e) => !(e instanceof RexConnectionClosedError),
        ),
        new Promise<boolean>((r) => (timer = setTimeout(() => r(false), this.o.heartbeatTimeoutMs))),
      ]);
      // 待っている間に別の接続に替わっていたら、何もしない
      if (!alive && this.conn === conn && this._state === 'connected') conn.abandon();
    } finally {
      clearTimeout(timer);
      this.heartbeatInFlight = false;
    }
  }

  /** 閉じる。以後はつなぎ直さない。サーバーはこのクライアントをすぐに終わらせる。 */
  close(): void {
    if (this._state === 'closed') return;
    clearInterval(this.heartbeatTimer);
    this.setState('closed');
    const err = new RexConnectionClosedError(1000, 'closed');
    for (const w of this.waiters) w.reject(err);
    this.waiters = [];
    this.conn.close();
  }

  private adopt(conn: RexControlConnection): void {
    this.token = conn.welcome.client?.reconnect_token ?? this.token;
    conn.onEvent((e) => {
      if (this.conn === conn) for (const l of this.eventListeners) l(e);
    });
    conn.onClose(() => {
      if (this.conn === conn && this._state === 'connected') void this.reconnectLoop();
    });
  }

  private async reconnectLoop(): Promise<void> {
    this.setState('reconnecting');
    for (let attempt = 0; ; attempt++) {
      if (this._state === 'closed') return;
      try {
        const conn = await this.o.openConnection({ ...baseOptions(this.o), reconnectToken: this.token });
        // 開いている間に close されたかもしれない
        if ((this._state as ControlState) === 'closed') {
          conn.close();
          return;
        }
        this.conn = conn;
        this.adopt(conn);
        this.setState('connected');
        for (const w of this.waiters) w.resolve();
        this.waiters = [];
        const resumed = conn.welcome.client?.resumed === true;
        for (const l of this.reconnectedListeners) l(resumed);
        return;
      } catch {
        const delays = this.o.backoffMs;
        await sleep(delays[Math.min(attempt, delays.length - 1)]);
      }
    }
  }

  private waitConnected(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error('Rex サーバーにつなぎ直せません'));
      }, this.o.waitTimeoutMs);
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      this.waiters.push(waiter);
    });
  }

  private setState(s: ControlState): void {
    if (this._state === s) return;
    this._state = s;
    for (const l of this.stateListeners) l(s);
  }
}

function baseOptions(o: ReconnectingControlOptions): ControlOptions {
  return { url: o.url, client: o.client, WebSocketImpl: o.WebSocketImpl };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
