# ai_rex_web

[Rex](https://www.superlogical.com/rex) サーバーにブラウザから直接つなぐ Web クライアントです。
Android など公式クライアントのない端末から、Mac で使っているのと同じセッションを操作することを目指しています。
端末表示には [xterm.js](https://xtermjs.org/) を使います。

プロトコルの調査結果は [docs/protocol.md](docs/protocol.md) にあります。

## 開発

```bash
npm install
npm run dev     # http://localhost:5173
npm run build   # 型チェックと本番ビルド
```

### ブラウザで試す（ローカル）

Rex サーバーはふだん Unix ソケットだけで待ち受けているので、ブラウザから届くように待ち受けを足して起動します。
次の例は、今使っているサーバーとは別の、試験用のサーバーを立てるものです（`--allow-anonymous` は誰でも全権限で入れるので、127.0.0.1 だけで使ってください）。

```bash
mkdir -p /tmp/rex-dev
rex server run --state-dir /tmp/rex-dev --listen unix:///tmp/rex-dev/rex.sock \
  --extra-listen http://127.0.0.1:7297 --allow-anonymous \
  --websocket-origin-pattern 'http://localhost:5173'
```

`npm run dev` で開いたページに `http://127.0.0.1:7297` を入れて「接続」を押すと、最初のセッションの端末が表示されます。

- セッションとペインは上のメニューで切り替えられます
- スマホやタブレット（指で操作する端末）では、下に補助キー（Esc、Tab、Ctrl、矢印など）が出ます。Ctrl は次の 1 文字だけに効きます
- 接続先がわかっていれば（`?server=`、前回の接続先、または Rex と同じ場所から配信したとき）、開いたらすぐ接続します
- 表示する大きさは Rex 側の端末の大きさに従います。「画面に合わせる」を押すとブロックの所有権を取り、こちらの画面の大きさに変えます（Mac など他の端末で同じペインを見ている場合は、そちらの表示も変わります）

このコンテナの Tailscale はカーネルのネットワークインターフェースを持たない構成のため、
tailnet の IP アドレスに直接つないでも開発サーバーには届かないと見込んでいます。
Android からの確認は、後の PR で `tailscale serve` 経由にします。

## 進め方

小さな PR に分けて進めます。

1. 調査メモと土台
2. 制御接続のクライアント
3. 出力接続のクライアント
4. 端末を表示する（アタッチ、初期画面、入力、リサイズ）
5. 再接続
6. Android 向けの使い勝手と配信
