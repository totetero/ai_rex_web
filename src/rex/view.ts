// session.view / session.attach が返す「view」（セッションの構造）から、表示できる端末を取り出す。

export interface SessionView {
  revision: number;
  session_id?: string | null;
  label?: string;
  active_window_id?: string | null;
  windows?: ViewWindow[] | null;
}

export interface ViewWindow {
  window_id?: string | null;
  label?: string;
  focused_block_id?: string | null;
  layers?: ViewLayer[] | null;
}

export interface ViewLayer {
  layer_id?: string | null;
  kind?: string;
  state?: string;
  blocks?: ViewBlock[] | null;
}

export interface ViewBlock {
  block_id?: string | null;
  label?: string;
  creator_name?: string;
  flavor?: string;
}

export interface TerminalBlock {
  blockId: string;
  label: string;
  windowId: string;
  windowLabel: string;
  /** そのウィンドウでフォーカスされているブロックか。 */
  focused: boolean;
  /** セッションが今表示しているウィンドウにあるか。 */
  inActiveWindow: boolean;
}

export const TERMINAL_CREATOR = 'com.superlogical.terminal';

/** view の中の端末ブロックを、ウィンドウの順に並べて返す。 */
export function listTerminalBlocks(view: SessionView): TerminalBlock[] {
  const out: TerminalBlock[] = [];
  for (const w of view.windows ?? []) {
    if (!w.window_id) continue;
    for (const layer of w.layers ?? []) {
      for (const b of layer.blocks ?? []) {
        if (!b.block_id || b.creator_name !== TERMINAL_CREATOR) continue;
        out.push({
          blockId: b.block_id,
          label: b.label ?? '',
          windowId: w.window_id,
          windowLabel: w.label ?? '',
          focused: b.block_id === w.focused_block_id,
          inActiveWindow: w.window_id === view.active_window_id,
        });
      }
    }
  }
  return out;
}

/** 最初に開くブロックを選ぶ。表示中のウィンドウのフォーカス、なければ最初の端末。 */
export function pickDefaultBlock(blocks: TerminalBlock[]): TerminalBlock | undefined {
  return blocks.find((b) => b.inActiveWindow && b.focused) ?? blocks[0];
}
