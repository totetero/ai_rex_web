// スマホのソフトキーボードにないキー（Esc、Tab、Ctrl、矢印など）を送るためのバー。
//
// - ボタンを押してもフォーカスを端末から奪わない（ソフトキーボードが閉じないように、pointerdown を止める）。
// - Ctrl は「次の 1 文字だけ」効く。押すと点灯し、次にソフトキーボードかバーで打った文字を Ctrl 付きにする。

export interface KeyBarOptions {
  /** 端末に送る。 */
  send: (data: string) => void;
  /** カーソルキーをアプリケーションモード（ESC O A）で送るか。vim や less などが切り替える。 */
  applicationCursorKeys: () => boolean;
  /** ボタンを押したあと、端末にフォーカスを戻す。 */
  focus: () => void;
}

type Key =
  | { label: string; title: string; data: string }
  | { label: string; title: string; arrow: 'A' | 'B' | 'C' | 'D' }
  | { label: string; title: string; ctrl: true };

const KEYS: Key[] = [
  { label: 'Esc', title: 'Escape', data: '\x1b' },
  { label: 'Tab', title: 'Tab', data: '\t' },
  { label: 'Ctrl', title: '次の 1 文字を Ctrl 付きにする', ctrl: true },
  { label: '←', title: '左', arrow: 'D' },
  { label: '↓', title: '下', arrow: 'B' },
  { label: '↑', title: '上', arrow: 'A' },
  { label: '→', title: '右', arrow: 'C' },
  { label: '|', title: '|', data: '|' },
  { label: '~', title: '~', data: '~' },
  { label: '/', title: '/', data: '/' },
  { label: '-', title: '-', data: '-' },
];

export class KeyBar {
  private ctrl = false;
  private ctrlButton: HTMLButtonElement | null = null;

  constructor(
    container: HTMLElement,
    private readonly o: KeyBarOptions,
  ) {
    for (const key of KEYS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = key.label;
      b.title = key.title;
      b.tabIndex = -1;
      // フォーカスを奪うとソフトキーボードが閉じるので、押した時点の既定動作を止める
      b.addEventListener('pointerdown', (ev) => ev.preventDefault());
      b.addEventListener('click', () => {
        this.press(key);
        this.o.focus();
      });
      if ('ctrl' in key) this.ctrlButton = b;
      container.append(b);
    }
  }

  /**
   * ソフトキーボードから打たれた文字を、Ctrl が点灯していれば Ctrl 付きに変える。
   * 端末の onData から呼ぶ。
   */
  transform(data: string): string {
    if (!this.ctrl) return data;
    this.setCtrl(false);
    return ctrlKey(data);
  }

  private press(key: Key): void {
    if ('ctrl' in key) {
      this.setCtrl(!this.ctrl);
      return;
    }
    const data = 'arrow' in key ? arrowKey(key.arrow, this.o.applicationCursorKeys()) : key.data;
    this.o.send(this.transform(data));
  }

  private setCtrl(on: boolean): void {
    this.ctrl = on;
    this.ctrlButton?.classList.toggle('active', on);
    this.ctrlButton?.setAttribute('aria-pressed', String(on));
  }
}

/**
 * 1 文字を Ctrl 付きにする。a〜z と @ [ \ ] ^ _ と ? は制御文字に、それ以外はそのまま返す。
 * 2 文字以上（矢印キーなど）もそのまま返す。
 */
export function ctrlKey(data: string): string {
  if (data.length !== 1) return data;
  const c = data.toUpperCase().charCodeAt(0);
  if (c >= 0x40 && c <= 0x5f) return String.fromCharCode(c - 0x40); // @ A-Z [ \ ] ^ _
  if (data === '?') return '\x7f';
  if (data === ' ') return '\x00';
  return data;
}

/** 矢印キーのエスケープシーケンス。 */
export function arrowKey(dir: 'A' | 'B' | 'C' | 'D', application: boolean): string {
  return application ? `\x1bO${dir}` : `\x1b[${dir}`;
}
