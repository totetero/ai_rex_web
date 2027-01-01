import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './style.css';
import { controlUrl } from './rex/control';
import { ReconnectingControl } from './rex/reconnecting-control';
import { listTerminalBlocks, pickDefaultBlock, type SessionView, type TerminalBlock } from './rex/view';
import { TerminalSession } from './terminal-session';
import { KeyBar } from './keybar';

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

let control: ReconnectingControl | null = null;
let session: TerminalSession | null = null;
let serverUrl = '';
let sessionId = '';
/** 表示しているペイン。出力接続が切れたときに開き直すために覚えておく。 */
let blockId = '';
let reopenTimer: ReturnType<typeof setTimeout> | undefined;
/** openBlock を呼ぶたびに増やす。待っている間に次の openBlock が始まったら、古い方の結果は捨てる。 */
let openSeq = 0;

/**
 * ペインを開き直している間に打たれたキー。開けたら送る。
 * 長く開けないときに古い入力が溜まり続けないよう、上限を超えた分は捨てる。
 */
let pendingInput = '';
const MAX_PENDING_INPUT = 4096;

/** 出力接続が切れたとき、開き直すまでに待つ時間。最後の値を繰り返す。 */
const REOPEN_DELAYS_MS = [500, 1_000, 2_000, 5_000];

const setStatus = (text: string) => (statusText.textContent = text);

// 接続先: ?server= → 前回の接続先 → このページと同じ場所（tailscale serve で Rex と一緒に配信したとき）
const knownServer =
  new URLSearchParams(location.search).get('server') ?? localStorage.getItem(SERVER_KEY);
serverInput.value = knownServer ?? (import.meta.env.DEV ? '' : location.origin);

form.addEventListener('submit', (ev) => {
  ev.preventDefault();
  void connect(serverInput.value.trim());
});
sessionSelect.addEventListener('change', () => void openSession(sessionSelect.value));
blockSelect.addEventListener('change', () => void openBlock(blockSelect.value));
fitButton.addEventListener('click', () => void fitToScreen());

function sendInput(data: string): void {
  if (session) session.sendInput(data);
  else if (blockId) pendingInput = (pendingInput + data).slice(-MAX_PENDING_INPUT);
}

const keyBar = new KeyBar($('keybar'), {
  send: sendInput,
  applicationCursorKeys: () => term.modes.applicationCursorKeysMode,
  focus: () => term.focus(),
});
term.onData((data) => sendInput(keyBar.transform(data)));

// スリープから戻ったときやネットワークが戻ったときは、接続が生きているかすぐに確かめる
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void control?.checkNow();
});
window.addEventListener('online', () => void control?.checkNow());

async function connect(url: string): Promise<void> {
  closeAll();
  setStatus('サーバーに接続しています…');
  try {
    control = await ReconnectingControl.connect({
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
  control.onStateChange((state) => {
    // 接続し直したときは、古い接続の知らせを無視する
    if (control !== conn) return;
    if (state === 'reconnecting') setStatus('再接続しています…');
    else if (state === 'connected') setStatus('');
  });
  control.onReconnected((resumed) => {
    if (control !== conn) return;
    void afterReconnect(resumed);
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

async function openBlock(id: string, attempt = 0): Promise<void> {
  if (!control) return;
  closeSession();
  const seq = ++openSeq;
  blockId = id;
  blockSelect.value = id;
  try {
    const opened = await TerminalSession.attach({
      control,
      serverUrl,
      sessionId,
      blockId: id,
      term,
      onStatus: setStatus,
      onClosed: (info) => {
        if (session !== opened) return;
        opened.dispose();
        session = null;
        fitButton.disabled = true;
        // ペインが閉じた（4000）とき以外（つなぎ直せなかったとき）は、しばらくして開き直す
        if (info.code !== 4000) scheduleReopen(0);
      },
    });
    if (seq !== openSeq) {
      // 待っている間に、別のペインが選ばれたか開き直しが始まった
      opened.dispose();
      return;
    }
    session = opened;
    if (pendingInput) {
      opened.sendInput(pendingInput);
      pendingInput = '';
    }
  } catch (e) {
    if (seq !== openSeq) return;
    setStatus(`端末を開けませんでした: ${(e as Error).message}`);
    if (control?.state === 'connected') scheduleReopen(attempt + 1);
    return;
  }
  fitButton.disabled = false;
  term.focus();
}

/** 出力接続を開き直す。制御接続がつなぎ直し中なら、つながったとき（afterReconnect）に開き直す。 */
function scheduleReopen(attempt: number): void {
  clearTimeout(reopenTimer);
  const id = blockId;
  const delay = REOPEN_DELAYS_MS[Math.min(attempt, REOPEN_DELAYS_MS.length - 1)];
  reopenTimer = setTimeout(() => {
    if (blockId === id && control?.state === 'connected') void openBlock(id, attempt);
  }, delay);
}

/**
 * 制御接続をつなぎ直したあと。
 * 同じクライアントのまま（resumed が true）なら、出力接続を RESUME で続きから受け取り直す。
 * 出力接続は、切れたことにまだ気づいていないだけかもしれない（同じ経路で黙っていることが多い）ため。
 * 新しいクライアントになったなら、サーバーは出力のストリームも終わらせているので、
 * セッションへのアタッチからやり直す。
 */
async function afterReconnect(resumed: boolean): Promise<void> {
  if (!control || !sessionId) return;
  if (resumed && session) {
    await session.refresh();
    return;
  }
  const id = blockId;
  closeSession();
  if (!resumed) {
    try {
      await control.call('session.attach', { session_id: sessionId });
    } catch (e) {
      setStatus(`セッションにアタッチし直せませんでした: ${(e as Error).message}`);
      return;
    }
  }
  if (id) await openBlock(id);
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
  clearTimeout(reopenTimer);
  session?.dispose();
  session = null;
  fitButton.disabled = true;
}

function closeAll(): void {
  closeSession();
  control?.close();
  control = null;
  sessionId = '';
  blockId = '';
  pendingInput = '';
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

// 接続先がわかっていれば、開いたらすぐ接続する（ホーム画面から開いたときに押す手間を省く）
if (serverInput.value && (knownServer || !import.meta.env.DEV)) void connect(serverInput.value);
