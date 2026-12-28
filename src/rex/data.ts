// Rex サーバーの出力接続（/api/data）のクライアント。
// 端末の出力だけがサーバーからクライアントへ流れる。入力は制御接続で送る。
// プロトコルの詳細は docs/protocol.md を参照。

import { TerminalStreamParser, type StreamMessage } from './stream';

export const TERMINAL_SUBPROTOCOL = 'rex.data.terminal.v1';

const HANDSHAKE_TIMEOUT_MS = 5000;

const HELLO = 0x01;
const RESUME = 0x02;
const WELCOME = 0x81;
const REJECT = 0x82;

export interface DataWelcome {
  /** 再開（RESUME）に使うトークン 16 バイト。 */
  reconnectToken: Uint8Array;
  /** 切断後、サーバーがストリームを保持する時間。 */
  keepMs: number;
  /** Rex メッセージを見分けるためのチャネル nonce。 */
  nonce: bigint;
}

export type ServerHandshake =
  | ({ type: 'welcome' } & DataWelcome)
  | { type: 'reject'; reason: number };

/** HELLO: 0x01 + チケット 16 バイト。チケットは base64url（パディングなし）。 */
export function encodeHello(ticket: string): Uint8Array<ArrayBuffer> {
  const bytes = base64UrlDecode(ticket);
  if (bytes.length !== 16) throw new Error(`チケットの長さが 16 バイトではありません (${bytes.length})`);
  const out = new Uint8Array(17);
  out[0] = HELLO;
  out.set(bytes, 1);
  return out;
}

/** RESUME: 0x02 + 再接続トークン 16 バイト + 受信済みバイト数（u64 LE）。 */
export function encodeResume(reconnectToken: Uint8Array, bytesReceived: number): Uint8Array<ArrayBuffer> {
  if (reconnectToken.length !== 16) throw new Error('再接続トークンの長さが 16 バイトではありません');
  const out = new Uint8Array(25);
  out[0] = RESUME;
  out.set(reconnectToken, 1);
  new DataView(out.buffer).setBigUint64(17, BigInt(bytesReceived), true);
  return out;
}

/** サーバーのハンドシェイク（WELCOME 32 バイト か REJECT 2 バイト）を読む。 */
export function parseServerHandshake(buf: Uint8Array): ServerHandshake {
  if (buf[0] === WELCOME && buf.length === 32) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    return {
      type: 'welcome',
      reconnectToken: buf.slice(1, 17),
      keepMs: view.getUint32(20, true),
      nonce: view.getBigUint64(24, true),
    };
  }
  if (buf[0] === REJECT && buf.length >= 2) {
    return { type: 'reject', reason: buf[1] };
  }
  throw new Error('出力接続のハンドシェイクを読めません');
}

const REJECT_REASONS: Record<number, string> = {
  0x01: 'チケットかトークンが無効です（期限切れ、使用済み、別ユーザー、セッション消滅）',
  0x02: 'このブロックへの出力接続がすでにあります',
  0x03: 'ストリームがありません（ブロックが閉じた、など）',
  0x04: '上限に達しています。あとで試してください',
  0x05: 'ハンドシェイクが不正か、時間内に届きませんでした',
  0x06: 'サーバーで障害が起きました',
  0x07: 'チケットのサブプロトコルが違います',
};

export class RexDataRejectedError extends Error {
  constructor(readonly reason: number) {
    super(
      `出力接続が拒否されました (0x${reason.toString(16).padStart(2, '0')}: ${
        REJECT_REASONS[reason] ?? '不明な理由'
      })`,
    );
    this.name = 'RexDataRejectedError';
  }
}

export interface DataCloseInfo {
  code: number;
  reason: string;
}

export interface DataOptions {
  /** 出力接続の URL。例: ws://127.0.0.1:7297/api/data */
  url: string;
  /** data.connect で得たチケット。 */
  ticket: string;
  /** テスト用に差し替えられる WebSocket の実装。 */
  WebSocketImpl?: typeof WebSocket;
}

export interface DataHandlers {
  /** 端末に渡す出力。スナップショットと Rex メッセージは取り除いてある。 */
  onOutput?: (data: Uint8Array) => void;
  /** Rex 独自のメッセージ（resize、theme、child_exited など）。 */
  onMessage?: (message: StreamMessage) => void;
  /** 接続が閉じたとき。code 4000 はブロックが閉じたことを表す。 */
  onClose?: (info: DataCloseInfo) => void;
}

export class RexDataConnection {
  private parser: TerminalStreamParser;
  private _bytesReceived = 0;
  private _welcome: DataWelcome;
  private ws: WebSocket;

  private constructor(
    ws: WebSocket,
    welcome: DataWelcome,
    private readonly options: Omit<DataOptions, 'ticket'>,
    private readonly handlers: DataHandlers,
  ) {
    this._welcome = welcome;
    this.parser = new TerminalStreamParser(welcome.nonce);
    this.ws = ws;
    this.adopt(ws);
  }

  /** 接続を開いて HELLO を送り、WELCOME を受け取るまで待つ。 */
  static async open(options: DataOptions, handlers: DataHandlers = {}): Promise<RexDataConnection> {
    const { ws, welcome } = await handshake(options, encodeHello(options.ticket));
    return new RexDataConnection(ws, welcome, options, handlers);
  }

  get welcome(): DataWelcome {
    return this._welcome;
  }

  /** WELCOME の後に受け取ったストリームのバイト数。再開（RESUME）で使う。 */
  get bytesReceived(): number {
    return this._bytesReceived;
  }

  /**
   * 新しい接続を開き、RESUME で続きから受け取る。チケットも制御接続も要らない。
   * 今の接続がまだ開いていれば、ストリームを終わらせないコード（4001）で閉じる。
   * サーバーは古い接続を新しい接続に置き換え、まだ受け取っていない最初のバイトから送り直す。
   * 断られたら RexDataRejectedError で失敗する。そのときは新しいチケットで始め直す必要がある。
   */
  async resume(): Promise<void> {
    const old = this.ws;
    old.onmessage = null;
    old.onclose = null;
    // 0: CONNECTING, 1: OPEN
    if (old.readyState === 0 || old.readyState === 1) {
      old.close(4001, 'resuming');
    }

    const resumeMsg = encodeResume(this._welcome.reconnectToken, this._bytesReceived);
    const { ws, welcome } = await handshake(this.options, resumeMsg);
    if (welcome.nonce !== this._welcome.nonce) {
      // 同じストリームなら nonce は変わらない。違えば続きとして読めない
      ws.close(1000);
      throw new Error('再開した出力接続のチャネル nonce が前と違います');
    }
    this._welcome = welcome;
    this.ws = ws;
    this.adopt(ws);
  }

  /** ステータス 1000 で閉じる。サーバーはストリームを終わらせる。 */
  close(): void {
    this.ws.onclose = null;
    this.ws.close(1000);
  }

  private adopt(ws: WebSocket): void {
    ws.onmessage = (ev) => this.handleData(new Uint8Array(ev.data as ArrayBuffer));
    ws.onclose = (ev) => this.handlers.onClose?.({ code: ev.code, reason: ev.reason });
  }

  private handleData(chunk: Uint8Array): void {
    this._bytesReceived += chunk.length;
    for (const item of this.parser.feed(chunk)) {
      if (item.kind === 'output') this.handlers.onOutput?.(item.data);
      else this.handlers.onMessage?.(item.message);
    }
  }
}

/** 出力接続を開き、最初のメッセージ（HELLO か RESUME）を送って WELCOME を待つ。 */
function handshake(
  options: Omit<DataOptions, 'ticket'>,
  first: Uint8Array<ArrayBuffer>,
): Promise<{ ws: WebSocket; welcome: DataWelcome }> {
  const WS = options.WebSocketImpl ?? WebSocket;
  const ws = new WS(options.url, TERMINAL_SUBPROTOCOL);
  ws.binaryType = 'arraybuffer';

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
      () => fail(new Error('Rex サーバーから出力接続の WELCOME が届きません')),
      HANDSHAKE_TIMEOUT_MS,
    );

    ws.onopen = () => ws.send(first);
    ws.onerror = () => {
      // 詳細は続く close イベントで受け取る
    };
    ws.onclose = (ev) =>
      fail(new Error(`出力接続が閉じました (${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`));
    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) {
        return fail(new Error('出力接続の最初のメッセージがバイナリではありません'));
      }
      let hs: ServerHandshake;
      try {
        hs = parseServerHandshake(new Uint8Array(ev.data));
      } catch (e) {
        return fail(e as Error);
      }
      if (hs.type === 'reject') return fail(new RexDataRejectedError(hs.reason));
      settled = true;
      clearTimeout(timer);
      const { type: _, ...welcome } = hs;
      resolve({ ws, welcome });
    };
  });
}

/** http(s)://host[:port] のようなサーバーの URL から出力接続の URL を作る。 */
export function dataUrl(serverUrl: string): string {
  const u = new URL(serverUrl);
  u.protocol = u.protocol === 'https:' || u.protocol === 'wss:' ? 'wss:' : 'ws:';
  u.pathname = '/api/data';
  u.search = '';
  u.hash = '';
  return u.toString();
}

function base64UrlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
