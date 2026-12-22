import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './style.css';

const container = document.getElementById('terminal');
if (!container) throw new Error('#terminal が見つかりません');

const term = new Terminal({
  cursorBlink: true,
  fontSize: 14,
  scrollback: 5000,
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open(container);
fit.fit();
window.addEventListener('resize', () => fit.fit());

// Rex サーバーへの接続は次の PR で実装する。今は入力をそのまま表示するだけ。
term.writeln('ai_rex_web: Rex サーバーにはまだ接続していません。');
term.writeln(`サイズ: ${term.cols}x${term.rows}`);
term.onData((data) => term.write(data === '\r' ? '\r\n' : data));
term.focus();
