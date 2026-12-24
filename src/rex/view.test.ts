import { describe, expect, it } from 'vitest';
import { listTerminalBlocks, pickDefaultBlock, type SessionView } from './view';

const term = (id: string, label = '') => ({
  block_id: id,
  label,
  creator_name: 'com.superlogical.terminal',
  flavor: 'com.superlogical.terminal.shell',
});

const view: SessionView = {
  revision: 3,
  session_id: 's',
  active_window_id: 'w2',
  windows: [
    {
      window_id: 'w1',
      label: 'editor',
      focused_block_id: 'b1',
      layers: [{ kind: 'tiled', blocks: [term('b1', 'vim'), { block_id: 'x', creator_name: 'other' }] }],
    },
    {
      window_id: 'w2',
      label: 'build',
      focused_block_id: 'b3',
      layers: [
        { kind: 'tiled', blocks: [term('b2')] },
        { kind: 'floating', blocks: [term('b3', 'log')] },
      ],
    },
  ],
};

describe('listTerminalBlocks', () => {
  it('端末ブロックだけを、ウィンドウとレイヤーの順に返す', () => {
    expect(listTerminalBlocks(view)).toEqual([
      { blockId: 'b1', label: 'vim', windowId: 'w1', windowLabel: 'editor', focused: true, inActiveWindow: false },
      { blockId: 'b2', label: '', windowId: 'w2', windowLabel: 'build', focused: false, inActiveWindow: true },
      { blockId: 'b3', label: 'log', windowId: 'w2', windowLabel: 'build', focused: true, inActiveWindow: true },
    ]);
  });

  it('ウィンドウがなければ空', () => {
    expect(listTerminalBlocks({ revision: 1 })).toEqual([]);
  });
});

describe('pickDefaultBlock', () => {
  it('表示中のウィンドウでフォーカスされているブロックを選ぶ', () => {
    expect(pickDefaultBlock(listTerminalBlocks(view))?.blockId).toBe('b3');
  });

  it('なければ最初の端末を選ぶ', () => {
    const blocks = listTerminalBlocks({ ...view, active_window_id: null });
    expect(pickDefaultBlock(blocks)?.blockId).toBe('b1');
  });

  it('端末がなければ undefined', () => {
    expect(pickDefaultBlock([])).toBeUndefined();
  });
});
