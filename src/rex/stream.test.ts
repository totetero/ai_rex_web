import { describe, expect, it } from 'vitest';
import { TerminalStreamParser, type StreamItem } from './stream';

const NONCE = 13684600539499871680n;
const enc = new TextEncoder();
const dec = new TextDecoder();

const rexMsg = (json: object, nonce = NONCE) => `\x1b_rex1;${nonce};${JSON.stringify(json)}\x1b\\`;
const RESIZE = { type: 'resize', cols: 80, rows: 24, cell_width_px: 8, cell_height_px: 16, owner: null };
// 本物のスナップショットに似せたバイナリ（ESC や 0 を含む）
const SNAPSHOT = new Uint8Array([...enc.encode('GHOSTSNP'), 1, 0, 0x1b, 0x5f, 0, 0xff, 0x1b, 0x5c]);

function bytes(...parts: (string | Uint8Array)[]): Uint8Array {
  const arrays = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : p));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrays) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

/** 結果を読みやすい形にする。隣り合う出力はつなげる（区切りの位置には意味がないため）。 */
function simplify(items: StreamItem[]): (string | object)[] {
  const out: (string | object)[] = [];
  for (const it of items) {
    if (it.kind === 'output') {
      const s = dec.decode(it.data);
      if (typeof out[out.length - 1] === 'string') out[out.length - 1] += s;
      else out.push(s);
    } else out.push(it.message);
  }
  return out;
}

/** 1 バイトずつなど、好きな位置で区切って流し込む。 */
function feedInChunks(p: TerminalStreamParser, data: Uint8Array, size: number): StreamItem[] {
  const items: StreamItem[] = [];
  for (let i = 0; i < data.length; i += size) items.push(...p.feed(data.subarray(i, i + size)));
  return items;
}

describe('TerminalStreamParser', () => {
  it('スナップショットを捨て、resize の後の出力だけを渡す', () => {
    const p = new TerminalStreamParser(NONCE);
    const items = p.feed(bytes(SNAPSHOT, rexMsg(RESIZE), 'hello\r\n'));
    expect(simplify(items)).toEqual([RESIZE, 'hello\r\n']);
    expect(p.pastSnapshot).toBe(true);
  });

  it('最初の Rex メッセージが来るまでは何も出力しない', () => {
    const p = new TerminalStreamParser(NONCE);
    expect(p.feed(SNAPSHOT)).toEqual([]);
    expect(p.pastSnapshot).toBe(false);
  });

  it.each([1, 2, 3, 7, 64])('%i バイトずつ区切って届いても同じ結果になる', (size) => {
    const data = bytes(
      SNAPSHOT,
      rexMsg(RESIZE),
      'a\x1b[31mred\x1b[0m',
      rexMsg({ type: 'theme', background: '000000' }),
      'b',
      rexMsg({ type: 'child_exited', exit_code: 0 }),
    );
    const p = new TerminalStreamParser(NONCE);
    expect(simplify(feedInChunks(p, data, size))).toEqual([
      RESIZE,
      'a\x1b[31mred\x1b[0m',
      { type: 'theme', background: '000000' },
      'b',
      { type: 'child_exited', exit_code: 0 },
    ]);
  });

  it('nonce が違う Rex メッセージは、プログラムの出力としてそのまま渡す', () => {
    const p = new TerminalStreamParser(NONCE);
    const fake = rexMsg({ type: 'resize', cols: 1, rows: 1 }, 42n);
    const items = p.feed(bytes(SNAPSHOT, rexMsg(RESIZE), fake, 'x'));
    expect(simplify(items)).toEqual([RESIZE, fake + 'x']);
  });

  it('普通のエスケープシーケンスや別の APC はそのまま渡す', () => {
    const p = new TerminalStreamParser(NONCE);
    const other = '\x1b]0;title\x07\x1b_other\x1b\\\x1b[2J';
    expect(simplify(p.feed(bytes(SNAPSHOT, rexMsg(RESIZE), other)))).toEqual([RESIZE, other]);
  });

  it('JSON が壊れたメッセージは捨て、前後の出力は残す', () => {
    const p = new TerminalStreamParser(NONCE);
    const broken = `\x1b_rex1;${NONCE};{not json\x1b\\`;
    expect(simplify(p.feed(bytes(SNAPSHOT, rexMsg(RESIZE), 'a', broken, 'b')))).toEqual([
      RESIZE,
      'ab',
    ]);
  });

  it('マルチバイト文字の途中で区切られても、バイト列はそのまま渡す', () => {
    const p = new TerminalStreamParser(NONCE);
    const data = bytes(SNAPSHOT, rexMsg(RESIZE), 'こんにちは');
    const items = feedInChunks(p, data, 5);
    const out = items.filter((i) => i.kind === 'output').map((i) => (i as { data: Uint8Array }).data);
    expect(dec.decode(bytes(...out))).toBe('こんにちは');
  });
});
