import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './style.css';
import { RexControlConnection, controlUrl } from './rex/control';
import { listTerminalBlocks, pickDefaultBlock, type SessionView, type TerminalBlock } from './rex/view';
import { TerminalSession } from './terminal-session';

const SERVER_KEY = 'ai_rex_web.server';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = $<HTMLFormElement>('connect-form');
const serverInput = $<HTMLInputElement>('server-url');
const sessionSelect = $<HTMLSelectElement>('session');
const blockSelect = $<HTMLSelectElement>('block');
const fitButton = $<HTMLButtonElement>('fit');
const statusText = $<HTMLSpanElement>('status');

const term = new Terminal({ cursorBlink: true, fontSize: 14, scrollback: 5000 });
// 画面に合わせるときの大きさを測るためだけに使う。自動では合わせない（他の端末の表示を変えないため）
const fit = new FitAddon();
term.loadAddon(fit);
term.open($('terminal'));

let control: RexControlConnection | null = null;
let session: TerminalSession | null = null;
let serverUrl = '';
let sessionId = '';

const setStatus = (text: string) => (statusText.textContent = text);

serverInput.value =
  new URLSearchParams(location.search).get('server') ?? localStorage.getItem(SERVER_KEY) ?? '';

form.addEventListener('submit', (ev) => {
  ev.preventDefault();
  void connect(serverInput.value.trim());
});
sessionSelect.addEventListener('change', () => void openSession(sessionSelect.value));
blockSelect.addEventListener('change', () => void openBlock(blockSelect.value));
fitButton.addEventListener('click', () => void fitToScreen());

async function connect(url: string): Promise<void> {
  closeAll();
  setStatus('サーバーに接続しています…');
  try {
    control = await RexControlConnection.open({
      url: controlUrl(url),
      client: { kind: 'app', platform: 'web', name: 'ai_rex_web', version: '0.1.0' },
    });
  } catch (e) {
    setStatus(`接続できませんでした: ${(e as Error).message}`);
    return;
  }
  serverUrl = url;
  localStorage.setItem(SERVER_KEY, url);
  const conn = control;
  control.onClose((e) => {
    // 接続し直したときは、古い接続が閉じた知らせを無視する
    if (control !== conn) return;
    setStatus(e.message);
    disableSelectors();
  });

  const { sessions } = await control.call<{ sessions: { session_id: string; label: string }[] | null }>(
    'session.list',
  );
  fillSelect(
    sessionSelect,
    (sessions ?? []).map((s) => ({ value: s.session_id, label: s.label || s.session_id })),
  );
  if (!sessions?.length) {
    setStatus('セッションがありません');
    return;
  }
  await openSession(sessions[0].session_id);
}

async function openSession(id: string): Promise<void> {
  if (!control) return;
  if (sessionId && sessionId !== id) {
    closeSession();
    await control.call('session.detach', { session_id: sessionId }).catch(() => {});
  }
  sessionId = id;
  sessionSelect.value = id;

  const { view } = await control.call<{ view: SessionView }>('session.attach', { session_id: id });
  const blocks = listTerminalBlocks(view);
  fillSelect(blockSelect, blocks.map((b) => ({ value: b.blockId, label: blockLabel(b) })));
  const first = pickDefaultBlock(blocks);
  if (!first) {
    setStatus('このセッションには端末がありません');
    return;
  }
  await openBlock(first.blockId);
}

async function openBlock(blockId: string): Promise<void> {
  if (!control) return;
  closeSession();
  blockSelect.value = blockId;
  try {
    session = await TerminalSession.attach({
      control,
      serverUrl,
      sessionId,
      blockId,
      term,
      onStatus: setStatus,
      onClosed: () => (fitButton.disabled = true),
    });
  } catch (e) {
    setStatus(`端末を開けませんでした: ${(e as Error).message}`);
    return;
  }
  fitButton.disabled = false;
  term.focus();
}

async function fitToScreen(): Promise<void> {
  const dims = fit.proposeDimensions();
  if (!session || !dims) return;
  try {
    await session.fitTo(dims.cols, dims.rows);
  } catch (e) {
    setStatus(`大きさを変えられませんでした: ${(e as Error).message}`);
  }
  term.focus();
}

function closeSession(): void {
  session?.dispose();
  session = null;
  fitButton.disabled = true;
}

function closeAll(): void {
  closeSession();
  control?.close();
  control = null;
  sessionId = '';
  disableSelectors();
  fillSelect(sessionSelect, []);
  fillSelect(blockSelect, []);
}

function disableSelectors(): void {
  sessionSelect.disabled = true;
  blockSelect.disabled = true;
  fitButton.disabled = true;
}

function fillSelect(select: HTMLSelectElement, options: { value: string; label: string }[]): void {
  select.replaceChildren(
    ...options.map((o) => {
      const el = document.createElement('option');
      el.value = o.value;
      el.textContent = o.label;
      return el;
    }),
  );
  select.disabled = options.length === 0;
}

function blockLabel(b: TerminalBlock): string {
  const win = b.windowLabel || 'ウィンドウ';
  const name = b.label || b.blockId.slice(-6);
  return `${win} / ${name}${b.inActiveWindow && b.focused ? ' *' : ''}`;
}
