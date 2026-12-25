// 1 つの Rex 端末ブロックを xterm.js に表示する。
//
// 流れ:
//  1. data.connect でチケットをもらい、出力接続を開く
//  2. 最初の resize メッセージ（= スナップショットの終わり）を待つ
//  3. com.superlogical.terminal.format（vt 形式）で今の画面とスクロールバックを取り、描く
//  4. 以後は出力接続から届く出力をそのまま描き、キー入力は terminal.write で送る
//
// 3 の応答が届く前に出力接続から届いた出力は捨てる。format の結果にほぼ含まれているので、
// 重ねて描くと二重になるため。応答の直前に出た出力が format に入っていなかった場合だけ、
// その分が欠ける（端末が静かなときは起きない）。

import { RexDataConnection, dataUrl, type DataCloseInfo } from './rex/data';
import type { StreamMessage } from './rex/stream';
import { InputQueue } from './input-queue';

/** xterm.js の Terminal のうち、ここで使う部分。 */
export interface TerminalLike {
  readonly cols: number;
  readonly rows: number;
  write(data: string | Uint8Array): void;
  reset(): void;
  resize(cols: number, rows: number): void;
  options: { theme?: { foreground?: string; background?: string; cursor?: string } };
}

/** 制御接続のうち、ここで使う部分。RexControlConnection と ReconnectingControl のどちらでもよい。 */
export interface ControlCaller {
  call<T = unknown>(method: string, payload?: unknown): Promise<T>;
}

export interface TerminalSessionOptions {
  control: ControlCaller;
  serverUrl: string;
  sessionId: string;
  blockId: string;
  term: TerminalLike;
  /** 状態の変化を人に見せるための文。 */
  onStatus?: (text: string) => void;
  /** 出力接続が閉じたとき。 */
  onClosed?: (info: DataCloseInfo) => void;
  /** テスト用に差し替えられる WebSocket の実装。 */
  WebSocketImpl?: typeof WebSocket;
}

const TERMINAL = 'com.superlogical.terminal';
const FORMAT_MAX_BYTES = 983040;

export class TerminalSession {
  private data: RexDataConnection | null = null;
  private painted = false;
  private disposed = false;
  private readonly input: InputQueue;

  private constructor(private readonly o: TerminalSessionOptions) {
    this.input = new InputQueue(
      (data) => this.callBlock('write', { data }),
      (e) => o.onStatus?.(`入力を送れませんでした: ${(e as Error).message}`),
    );
  }

  static async attach(options: TerminalSessionOptions): Promise<TerminalSession> {
    const s = new TerminalSession(options);
    try {
      await s.start();
    } catch (e) {
      s.dispose();
      throw e;
    }
    return s;
  }

  /** キー入力を送る。前の送信が終わるまで待ってから、順番どおりに送る。 */
  sendInput(data: string): void {
    if (!this.disposed) this.input.push(data);
  }

  /**
   * この端末の大きさを、こちらの画面に合わせる。
   * ブロックの所有権を取るので、Mac など他の端末で同じペインを見ている場合はそちらの大きさも変わる。
   */
  async fitTo(cols: number, rows: number): Promise<void> {
    await this.o.control.call('session.own_block', {
      session_id: this.o.sessionId,
      block_ids: [this.o.blockId],
      mode: 'take',
    });
    await this.callBlock('resize', { columns: cols, rows });
  }

  /** 出力接続を閉じ、入力の受け付けをやめる。セッション自体はサーバーで動き続ける。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.data?.close();
    this.data = null;
  }

  private async start(): Promise<void> {
    const { control, sessionId, blockId, term } = this.o;
    this.o.onStatus?.('接続しています…');

    const { ticket } = await control.call<{ ticket: string }>('data.connect', {
      session_id: sessionId,
      block_id: blockId,
      data_ref_id: 'terminal',
      subprotocol: 'rex.data.terminal.v1',
    });

    // スナップショットの終わりを待つ。その前に閉じたら失敗にする
    let resolveFirst!: () => void;
    let rejectFirst!: (e: Error) => void;
    const firstMessage = new Promise<void>((res, rej) => {
      resolveFirst = res;
      rejectFirst = rej;
    });

    this.data = await RexDataConnection.open(
      { url: dataUrl(this.o.serverUrl), ticket, WebSocketImpl: this.o.WebSocketImpl },
      {
        onOutput: (d) => {
          if (this.painted && !this.disposed) term.write(d);
        },
        onMessage: (m) => {
          this.handleMessage(m);
          resolveFirst();
        },
        onClose: (info) => {
          rejectFirst(new Error(`出力接続が閉じました (${info.code})`));
          if (this.disposed) return;
          this.o.onStatus?.(
            info.code === 4000 ? 'このペインは閉じられました' : `出力接続が切れました (${info.code})`,
          );
          this.o.onClosed?.(info);
        },
      },
    );

    await firstMessage;
    const screen = await this.readScreen();
    if (this.disposed) return;

    // resize メッセージで大きさは合わせ済み。reset すると大きさは保ったまま中身が消える
    term.reset();
    term.write(screen);
    this.painted = true;
    this.o.onStatus?.('');
  }

  private handleMessage(m: StreamMessage): void {
    const { term } = this.o;
    switch (m.type) {
      case 'resize': {
        const { cols, rows } = m as { cols: number; rows: number };
        if (cols > 0 && rows > 0 && (cols !== term.cols || rows !== term.rows)) term.resize(cols, rows);
        break;
      }
      case 'theme': {
        const t = m as { foreground?: string; background?: string; cursor?: string };
        term.options.theme = {
          ...term.options.theme,
          foreground: color(t.foreground),
          background: color(t.background),
          cursor: color(t.cursor),
        };
        break;
      }
      case 'child_exited': {
        const code = (m as { exit_code?: number }).exit_code;
        if (this.painted) term.write(`\r\n\x1b[2m[プロセスが終了しました: ${code ?? '?'}]\x1b[0m\r\n`);
        break;
      }
    }
  }

  /** 画面とスクロールバックを VT 形式で読む。大きければ blob_read で続きを読む。 */
  private async readScreen(): Promise<string> {
    const first = await this.callBlock<{ content: string; id?: number }>('format', {
      format: 'vt',
      extra_cursor: true,
      extra_modes: true,
      extra_style: true,
      extra_palette: true,
      extra_scrolling_region: true,
      extra_tabstops: true,
      extra_charsets: true,
      extra_keyboard: true,
      max_bytes: FORMAT_MAX_BYTES,
    });
    let content = first.content;
    if (first.id === undefined) return content;

    const enc = new TextEncoder();
    let offset = enc.encode(content).length;
    while (true) {
      const part = await this.callBlock<{ data: string; eof: boolean }>('blob_read', {
        id: first.id,
        offset,
        max_bytes: FORMAT_MAX_BYTES,
      });
      content += part.data;
      offset += enc.encode(part.data).length;
      if (part.eof || part.data.length === 0) return content;
    }
  }

  private callBlock<T = unknown>(method: string, args: unknown): Promise<T> {
    return this.o.control.call<T>(`${TERMINAL}.${method}`, {
      session_id: this.o.sessionId,
      block_id: this.o.blockId,
      args,
    });
  }
}

/** Rex の色（RRGGBB か #RRGGBB）を xterm.js の形（#RRGGBB）にする。なければ undefined。 */
export function color(c: string | undefined): string | undefined {
  if (!c) return undefined;
  return c.startsWith('#') ? c : `#${c}`;
}
