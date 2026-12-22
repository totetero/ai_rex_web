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

このコンテナの Tailscale はカーネルのネットワークインターフェースを持たない構成のため、
tailnet の IP アドレスに直接つないでも開発サーバーには届かないと見込んでいます。
Android からの確認は、後の PR で `tailscale serve` 経由にします。

## 進め方

小さな PR に分けて進めます。

1. 調査メモと土台（この PR）
2. 制御接続のクライアント
3. 出力接続のクライアント
4. 端末を表示する（アタッチ、初期画面、入力、リサイズ）
5. 再接続
6. Android 向けの使い勝手と配信
