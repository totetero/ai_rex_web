// 端末ストリーム（rex.data.terminal.v1）の中身を、端末に渡す出力と Rex 独自のメッセージに分ける。
//
// ストリームの形:
//   [Ghostty スナップショット] [ESC _ rex1;<nonce>;{"type":"resize",...} ESC \] [プログラムの出力...]
//
// - 先頭のスナップショットは Ghostty 独自のバイナリ形式で、xterm.js では読めないので捨てる。
//   スナップショットの直後には必ず resize メッセージが来るので、最初の Rex メッセージまでを捨てればよい。
// - Rex メッセージは APC `ESC _ rex1;<nonce>;<json> ESC \`。nonce が一致しないものは
//   プログラムが出力した偽物なので、普通の出力として端末に渡す。
// - メッセージは WebSocket のメッセージ境界をまたいで届くことがある。

export type StreamMessage =
  | {
      type: 'resize';
      cols: number;
      rows: number;
      cell_width_px: number;
      cell_height_px: number;
      owner: unknown;
    }
  | {
      type: 'theme';
      foreground?: string;
      background?: string;
      cursor?: string;
      palette?: string[];
      scheme?: 'light' | 'dark';
    }
  | { type: 'child_exited'; exit_code: number }
  | { type: string; [key: string]: unknown };

export type StreamItem =
  | { kind: 'output'; data: Uint8Array }
  | { kind: 'message'; message: StreamMessage };

const ESC = 0x1b;
const BACKSLASH = 0x5c;

/** 終わりの ESC \ が見つからないまま、これ以上ためたら Rex メッセージではないとみなす。 */
const MAX_MESSAGE_BYTES = 1 << 20;

export class TerminalStreamParser {
  private readonly prefix: Uint8Array;
  private pending: Uint8Array = new Uint8Array(0);
  private inSnapshot = true;
  private readonly decoder = new TextDecoder();

  /** @param nonce WELCOME のチャネル nonce */
  constructor(nonce: bigint) {
    this.prefix = new TextEncoder().encode(`\x1b_rex1;${nonce.toString()};`);
  }

  /** スナップショットを読み飛ばし終えたか。 */
  get pastSnapshot(): boolean {
    return !this.inSnapshot;
  }

  /** 受け取ったバイト列を渡す。区切りの位置は自由でよい。 */
  feed(chunk: Uint8Array): StreamItem[] {
    const buf = concat(this.pending, chunk);
    const items: StreamItem[] = [];
    let start = 0; // まだ出力として出していない部分の先頭
    let i = 0;

    while (true) {
      const esc = buf.indexOf(ESC, i);
      if (esc < 0) break;

      const m = this.matchPrefix(buf, esc);
      if (m === 'no') {
        i = esc + 1;
        continue;
      }
      if (m === 'partial') {
        // 続きが来ないと判断できない。ここから後ろを持ち越す
        this.emitOutput(items, buf.subarray(start, esc));
        this.pending = buf.slice(esc);
        return items;
      }

      // 接頭辞が一致した。終わりの ESC \ を探す
      const bodyStart = esc + this.prefix.length;
      const end = findStringTerminator(buf, bodyStart);
      if (end < 0) {
        if (buf.length - esc > MAX_MESSAGE_BYTES) {
          // 長すぎる。Rex メッセージではないとみなして先へ進む
          i = esc + 1;
          continue;
        }
        this.emitOutput(items, buf.subarray(start, esc));
        this.pending = buf.slice(esc);
        return items;
      }

      this.emitOutput(items, buf.subarray(start, esc));
      const message = this.parseMessage(buf.subarray(bodyStart, end));
      if (message) {
        items.push({ kind: 'message', message });
        this.inSnapshot = false;
      }
      start = end + 2;
      i = start;
    }

    // ESC で終わっていなければ、残りはすべて出力
    this.emitOutput(items, buf.subarray(start));
    this.pending = new Uint8Array(0);
    return items;
  }

  /** buf[at] から始まる部分が接頭辞と一致するか。途中で切れていれば partial。 */
  private matchPrefix(buf: Uint8Array, at: number): 'yes' | 'no' | 'partial' {
    const n = Math.min(this.prefix.length, buf.length - at);
    for (let k = 0; k < n; k++) {
      if (buf[at + k] !== this.prefix[k]) return 'no';
    }
    return n === this.prefix.length ? 'yes' : 'partial';
  }

  private emitOutput(items: StreamItem[], data: Uint8Array): void {
    if (this.inSnapshot || data.length === 0) return;
    // buf は次の feed で作り直すので、コピーして渡す
    items.push({ kind: 'output', data: data.slice() });
  }

  private parseMessage(body: Uint8Array): StreamMessage | null {
    try {
      const value = JSON.parse(this.decoder.decode(body));
      if (value && typeof value === 'object' && typeof value.type === 'string') return value;
    } catch {
      // 壊れたメッセージは捨てる
    }
    return null;
  }
}

/** start 以降で最初の ESC \ の位置を返す。なければ -1。 */
function findStringTerminator(buf: Uint8Array, start: number): number {
  let i = start;
  while (true) {
    const esc = buf.indexOf(ESC, i);
    if (esc < 0 || esc + 1 >= buf.length) return -1;
    if (buf[esc + 1] === BACKSLASH) return esc;
    i = esc + 1;
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
