// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { KeyBar, arrowKey, ctrlKey } from './keybar';

describe('ctrlKey', () => {
  it.each([
    ['c', '\x03'],
    ['C', '\x03'],
    ['a', '\x01'],
    ['z', '\x1a'],
    ['[', '\x1b'],
    ['@', '\x00'],
    [' ', '\x00'],
    ['?', '\x7f'],
    ['1', '1'],
    ['あ', 'あ'],
    ['\x1b[A', '\x1b[A'],
  ])('%j → %j', (input, expected) => {
    expect(ctrlKey(input)).toBe(expected);
  });
});

describe('arrowKey', () => {
  it('通常モードは ESC [、アプリケーションモードは ESC O', () => {
    expect(arrowKey('A', false)).toBe('\x1b[A');
    expect(arrowKey('D', true)).toBe('\x1bOD');
  });
});

describe('KeyBar', () => {
  function setup(application = false) {
    const container = document.createElement('div');
    const send = vi.fn();
    const focus = vi.fn();
    const bar = new KeyBar(container, { send, focus, applicationCursorKeys: () => application });
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
    return { bar, send, focus, button };
  }

  it('Esc や矢印を送り、端末にフォーカスを戻す', () => {
    const { send, focus, button } = setup(true);
    button('Esc').click();
    button('↑').click();
    expect(send.mock.calls).toEqual([['\x1b'], ['\x1bOA']]);
    expect(focus).toHaveBeenCalledTimes(2);
  });

  it('Ctrl は次の 1 文字だけに効き、点灯を表示する', () => {
    const { bar, button } = setup();
    const ctrl = button('Ctrl');
    ctrl.click();
    expect(ctrl.classList.contains('active')).toBe(true);

    expect(bar.transform('c')).toBe('\x03');
    expect(ctrl.classList.contains('active')).toBe(false);
    expect(bar.transform('c')).toBe('c');
  });

  it('Ctrl をもう一度押すと取り消せる', () => {
    const { bar, button } = setup();
    button('Ctrl').click();
    button('Ctrl').click();
    expect(bar.transform('c')).toBe('c');
  });

  it('pointerdown の既定動作を止める（フォーカスを奪わない）', () => {
    const { button } = setup();
    const ev = new Event('pointerdown', { cancelable: true });
    button('Tab').dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });
});
