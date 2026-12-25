// Rex サーバーの制御接続（/api/control, サブプロトコル rex.control.v1）のクライアント。
// プロトコルの詳細は docs/protocol.md を参照。

export const CONTROL_SUBPROTOCOL = 'rex.control.v1';
export const API_REVISION = 31;

const HELLO_TIMEOUT_MS = 5000;

export interface ClientInfo {
  kind?: 'app' | 'cli' | 'agent' | 'other';
  platform?: string;
  name?: string;
  version?: string;
  label?: string;
}

export interface Welcome {
  type: 'welcome';
  protocol: string;
  limits: { max_message_bytes: number };
  client?: { id: string; reconnect_token: string; resumed?: boolean } | null;
  api_revision?: number;
  api_server_revision?: number;
  api_min_revision?: number;
  features?: string[] | null;
}

/** サーバーから届いたイベント。session_event に包まれたものは中身を取り出し sessionId を付ける。 */
export interface RexEvent {
  seq: number;
  type: string;
  payload: unknown;
  sessionId?: string;
}

export interface CallResult<T> {
  payload: T;
  /** この応答が反映済みのイベントの seq。これより大きい seq のイベントを結果に重ねる。 */
  seq: number;
}

/** メソッド呼び出しがサーバーにエラーで返されたとき。 */
export class RexError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'RexError';
  }
}

/** 接続が閉じたため、呼び出しや接続が完了できなかったとき。 */
export class RexConnectionClosedError extends Error {
  constructor(
    readonly code: number,
    readonly reason: string,
  ) {
    super(`Rex の接続が閉じました (${code}${reason ? `: ${reason}` : ''})`);
    this.name = 'RexConnectionClosedError';
  }
}

export interface ControlOptions {
  /** 制御接続の URL。例: ws://127.0.0.1:7297/api/control */
  url: string;
  client?: ClientInfo;
  /** 前回の welcome の reconnect_token。渡すと同じクライアントとして再開を試みる。 */
  reconnectToken?: string;
  /** テスト用に差し替えられる WebSocket の実装。 */
  WebSocketImpl?: typeof WebSocket;
}

interface Pending {
  resolve: (r: CallResult<unknown>) => void;
  reject: (e: Error) => void;
}

type CloseListener = (e: RexConnectionClosedError) => void;

export class RexControlConnection {
  private nextId = 1;
  private readonly pending = new Map<string, Pending>();
  private readonly eventListeners = new Set<(e: RexEvent) => void>();
  private readonly closeListeners = new Set<CloseListener>();
  private closed: RexConnectionClosedError | null = null;
  private readonly encoder = new TextEncoder();

  private constructor(
    private readonly ws: WebSocket,
    readonly welcome: Welcome,
  ) {
    ws.onmessage = (ev) => this.handleMessage(ev.data);
    ws.onclose = (ev) => this.handleClose(ev.code, ev.reason);
  }

  /** 接続を開き、hello を送って welcome を受け取るまで待つ。 */
  static open(options: ControlOptions): Promise<RexControlConnection> {
    const WS = options.WebSocketImpl ?? WebSocket;
    const ws = new WS(options.url, CONTROL_SUBPROTOCOL);

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
        ws.close();
      };
      const timer = setTimeout(
        () => fail(new Error('Rex サーバーから welcome が届きません')),
        HELLO_TIMEOUT_MS,
      );

      ws.onopen = () => {
        const hello: Record<string, unknown> = {
          type: 'hello',
          api_revision: API_REVISION,
          client: options.client ?? null,
        };
        if (options.reconnectToken) hello.reconnect_token = options.reconnectToken;
        ws.send(JSON.stringify(hello));
      };
      ws.onclose = (ev) => fail(new RexConnectionClosedError(ev.code, ev.reason));
      ws.onerror = () => {
        // 詳細は続く close イベントで受け取る
      };
      ws.onmessage = (ev) => {
        let msg: unknown;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return fail(new Error('Rex サーバーの最初のメッセージが JSON ではありません'));
        }
        const m = msg as Partial<Welcome>;
        if (m.type !== 'welcome' || m.protocol !== CONTROL_SUBPROTOCOL) {
          return fail(new Error('Rex サーバーの最初のメッセージが welcome ではありません'));
        }
        settled = true;
        clearTimeout(timer);
        resolve(new RexControlConnection(ws, m as Welcome));
      };
    });
  }

  get isClosed(): boolean {
    return this.closed !== null;
  }

  /** メソッドを呼び、結果の payload を返す。 */
  async call<T = unknown>(method: string, payload?: unknown): Promise<T> {
    return (await this.callWithSeq<T>(method, payload)).payload;
  }

  /** メソッドを呼び、payload と seq を返す。イベントと結果を突き合わせるときに使う。 */
  callWithSeq<T = unknown>(method: string, payload?: unknown): Promise<CallResult<T>> {
    if (this.closed) return Promise.reject(this.closed);

    const id = String(this.nextId++);
    const request: Record<string, unknown> = { type: 'request', id, method };
    if (payload !== undefined) request.payload = payload;
    const text = JSON.stringify(request);

    // 上限を超えるリクエストはサーバーが接続ごと切るので、送る前にこの呼び出しだけを失敗させる
    const bytes = this.encoder.encode(text).length;
    if (bytes > this.welcome.limits.max_message_bytes) {
      return Promise.reject(
        new RexError('too_large', `リクエストが大きすぎます (${bytes} バイト)`, 413),
      );
    }

    return new Promise<CallResult<T>>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as Pending['resolve'], reject });
      this.ws.send(text);
    });
  }

  /** イベントを受け取る。戻り値の関数を呼ぶと解除する。 */
  onEvent(listener: (e: RexEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** 接続が閉じたときに呼ばれる。戻り値の関数を呼ぶと解除する。 */
  onClose(listener: CloseListener): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** 接続を閉じる。クローズフレームを送るので、サーバーはこのクライアントを保持しない。 */
  close(): void {
    this.ws.close(1000);
  }

  /**
   * 応答のない接続を見捨てる。クローズフレームを送らないので、サーバーはこのクライアントを
   * しばらく保持し、reconnect_token で再開できる。待っている呼び出しは失敗させ、onClose も呼ぶ。
   */
  abandon(): void {
    this.ws.onmessage = null;
    this.ws.onclose = null;
    this.handleClose(1006, 'abandoned');
  }

  private handleMessage(data: unknown): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }

    if (msg.type === 'response') {
      const id = msg.id as string;
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      const error = msg.error as { code: string; message: string; status: number } | undefined;
      if (error) p.reject(new RexError(error.code, error.message, error.status));
      else p.resolve({ payload: msg.payload, seq: msg.seq as number });
      return;
    }

    if (msg.type === 'event') {
      const event = unwrapEvent(msg.seq as number, msg.payload);
      if (event) for (const l of this.eventListeners) l(event);
    }
    // 知らない type は無視する（新しいサーバーで増えるため）
  }

  private handleClose(code: number, reason: string): void {
    if (this.closed) return;
    const err = new RexConnectionClosedError(code, reason);
    this.closed = err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    for (const l of this.closeListeners) l(err);
  }
}

function unwrapEvent(seq: number, payload: unknown): RexEvent | null {
  const outer = payload as { type?: unknown; payload?: unknown } | null;
  if (!outer || typeof outer.type !== 'string') return null;

  if (outer.type === 'session_event') {
    const inner = outer.payload as {
      session_id?: string;
      event?: { type?: unknown; payload?: unknown };
    } | null;
    if (!inner?.event || typeof inner.event.type !== 'string') return null;
    return {
      seq,
      type: inner.event.type,
      payload: inner.event.payload,
      sessionId: inner.session_id,
    };
  }

  return { seq, type: outer.type, payload: outer.payload };
}

/** http(s)://host[:port] のようなサーバーの URL から制御接続の URL を作る。 */
export function controlUrl(serverUrl: string): string {
  const u = new URL(serverUrl);
  u.protocol = u.protocol === 'https:' || u.protocol === 'wss:' ? 'wss:' : 'ws:';
  u.pathname = '/api/control';
  u.search = '';
  u.hash = '';
  return u.toString();
}
