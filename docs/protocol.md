# Rex サーバーのプロトコル調査メモ

Rex サーバー 1.0.1（API リビジョン 31）を相手に、ブラウザから直接つなぐために調べた内容です。
一次資料はサーバー自身が配信する `GET /llms.txt`（Markdown）と `GET /api/help`（JSON Schema つき）です。
下の「確認済み」はローカルに立てた使い捨てサーバーで実際に動かして確かめたものです。

## エンドポイント

| パス | 内容 |
| --- | --- |
| `GET /api/control` | 制御用 WebSocket。メソッド呼び出しとイベントがすべてここを通る |
| `GET /api/data` | 出力用 WebSocket。1 本で 1 ブロック（ペイン）の出力を流す |
| `GET /api/help` | 全メソッドの説明と JSON Schema |
| `GET /llms.txt` | API の解説（Markdown）。サーバーのバージョンに常に一致する |

## 制御接続 `/api/control`（確認済み）

- WebSocket のサブプロトコルは `rex.control.v1`。
- メッセージはすべて JSON オブジェクト 1 つを 1 テキストメッセージで送る。バイナリを送ると 1003 で切断される。
- 開いてから 5 秒以内に `hello` を送る。サーバーは最初に必ず `welcome` を返す。

```json
{"type": "hello", "api_revision": 31, "client": {"kind": "other", "platform": "web", "name": "ai_rex_web", "version": "0.1.0"}}
```

```json
{"type": "welcome", "protocol": "rex.control.v1", "limits": {"max_message_bytes": 1048576},
 "client": {"id": "client:<uuid>", "reconnect_token": "<token>"}, "api_revision": 31}
```

- `hello` は 512 バイト未満にし、圧縮しない（再接続トークンを含むため）。
- 呼び出しは `{"type":"request","id":"1","method":"...","payload":{...}}`。
  応答は同じ `id` の `{"type":"response","id":"1","seq":N,"payload":{...}}`、失敗時は `payload` の代わりに `error: {code, message, status}`。
- 応答は順不同で返ることがある。`block.event` や `client.key` など入力系の一部メソッドは到着順に実行される。
- サーバーからは `{"type":"event","seq":N,"payload":{"type":"...","payload":{...}}}` が届く。
  セッション内のイベントは `session_event` に包まれて `session_id` 付きで届く。
- `seq` は 1 から欠番なしで増える。応答の `seq` 以下のイベントはその結果に含まれているので読み飛ばす。
- 知らない `type` のメッセージやイベントは無視する（新しいサーバーで増えるため）。

### 再接続

- 切断（クローズフレームなし）後 60 秒間、サーバーはクライアントを保持する。
- 新しい接続の `hello` に最後の `reconnect_token` を入れると、同じクライアントとして再開できる（`welcome.client.resumed: true`）。
- 切断中のイベントは失われるので、再開後に `session.view` などで状態を読み直す。
- サーバーは 120 秒ごとに ping を送る（ブラウザが自動で応答する）。

### アタッチ

- セッションを使うには先に `session.attach` か `session.bootstrap` が必要。`session.attach_all` だけでは出力接続を開けない。

## 主に使うメソッド

| メソッド | 用途 |
| --- | --- |
| `session.list` / `session.bootstrap` | セッション一覧、接続直後の初期化 |
| `session.attach` | セッションにアタッチし、`view`（ウィンドウ・レイアウト・ブロック）を得る |
| `session.view` | 構造のスナップショット（`revision` で新旧比較） |
| `data.connect` | 出力接続用の使い捨てチケットを得る |
| `com.superlogical.terminal.write` | 端末へ入力（`args.data` に文字列。矢印キーなどはエスケープシーケンスで） |
| `com.superlogical.terminal.resize` | 端末サイズ変更（`args.columns`, `args.rows`）。ブロックの所有者か所有者不在のときに即反映 |
| `com.superlogical.terminal.format` | 画面とスクロールバックを取得。`format: "vt"` で色付きの再描画用シーケンス |
| `session.own_block` | ブロックの所有権を取る（サイズは所有者に従う） |

ブロックメソッドは `{"session_id", "block_id", "args": {...}}` の形で呼ぶ。

## 出力接続 `/api/data`（確認済み）

1. 制御接続で `data.connect` を呼ぶ:
   `{"session_id", "block_id", "data_ref_id": "terminal", "subprotocol": "rex.data.terminal.v1"}`。
   結果の `ticket` は 16 バイトを base64url（パディングなし）にしたもの。1 回限り、60 秒有効。
2. `/api/data` をサブプロトコル `rex.data.terminal.v1` で開く。
3. 5 秒以内に HELLO をバイナリで送る。
4. WELCOME を受け取ったら、以降のバイナリメッセージはすべてストリームの続き（区切りに意味はない）。

ハンドシェイクの形式（整数はリトルエンディアン）:

| メッセージ | サイズ | 中身 |
| --- | --- | --- |
| HELLO | 17 | `0x01` + チケット 16 バイト |
| RESUME | 25 | `0x02` + 最新の再接続トークン 16 バイト + 受信済みバイト数（u64） |
| WELCOME | 32 | `0x81` + 再接続トークン 16 バイト + 0 を 3 バイト + 保持時間 ms（u32） + チャネル nonce（u64、0 以外） |
| REJECT | 2 | `0x82` + 理由コード |

REJECT の理由: `0x01` チケット不正・期限切れ、`0x02` 同じデータ源へ接続済み（RESUME を使う）、`0x03` ストリームなし、`0x05` 形式不正・タイムアウト、`0x06` サーバー障害、`0x07` サブプロトコル不一致。

### ストリームの中身

```
[Ghostty スナップショット (GHOSTSNP)] [ESC _ rex1;<nonce>;{"type":"resize",...} ESC \] [プログラムの出力 (VT)...]
```

- 先頭は Ghostty 独自のバイナリ形式のスナップショット（マジック `GHOSTSNP`）。**xterm.js でも ghostty-web 0.4.0 でも読めない。**
- その直後に必ず `resize` の Rex メッセージが来る。以降は普通の VT 出力で、xterm.js にそのまま渡せる。
- Rex メッセージは `ESC _ rex1;<nonce>;<json> ESC \`（APC）。`<nonce>` は WELCOME のチャネル nonce の 10 進表記。
  nonce が一致しないものはプログラムが出力した偽物なので、そのまま無視する。
  - `resize`: `cols`, `rows`, `cell_width_px`, `cell_height_px`, `owner`
  - `theme`: `foreground`, `background`, `cursor`, `palette`, `scheme`
  - `child_exited`: `exit_code`

### 初期画面の扱い（方針）

スナップショットは読めないので、最初の `rex1` の `resize` メッセージまでを読み飛ばし、
代わりに `com.superlogical.terminal.format`（`format: "vt"`, `extra_cursor`, `extra_modes`, `extra_style` など）で
画面とスクロールバックを VT として受け取って描画する。色付きで再現できることを確認済み。

`format` を呼ぶタイミングとストリームの開始位置がわずかにずれる可能性があるので、実装時に扱いを決める。

### 出力接続の再開

- 切断後 60 秒間、ストリームは保持される。新しい `/api/data` に RESUME（トークン + 受信済みバイト数）を送ると続きから受け取れる。チケットも制御接続も不要。
- バイト数は正確でなければならない（ずれると拒否されストリームが終わる）。WELCOME は数えない。
- クライアントがステータス 1000 で閉じるとストリームは終わる。それ以外の切断なら再開を待つ。
- クローズコード `4000 block closed` はブロック終了。再接続しない。
- **黙ったまま止まった接続の場合（確認済み）:** サーバーが切断に気づく前に書き出したバイトは、届いていなくても「送信済み」として扱われ、再送されない。
  そのため、止まっている間に出力があると RESUME は `REJECT 0x03`（受信済みバイト数が送信済みより少ない）で断られる。
  このときは新しいチケットで始め直すしかない。止まっている間に出力がなければ RESUME は成功し、古い接続は置き換えられる。
  TCP が切れた（RST など）場合はサーバーがすぐに気づくので、その後の出力は保持され、RESUME で受け取れる。

## ブラウザからの接続許可（確認済み）

- サーバーは別オリジンからの WebSocket を既定で拒否する。
- `rex server run --websocket-origin-pattern 'http://localhost:5173'` のようにオリジンを完全な形で渡すと許可される（繰り返し指定可）。
  許可したオリジンは 101、それ以外は 403 になることを確認した。
- 管理ポリシーの `websocket_origins` で許可できるパターンが制限される場合がある。

## 待ち受け方法

既定では Unix ソケットだけで待ち受ける。ブラウザから届かせるには次のどれかを足す。

- `--extra-listen tailnet://:7297`（tailscaled 経由。既定ではノードの所有者だけ許可）
- `--extra-listen tailnet-serve://...` と `tailscale serve`（HTTPS）
- `--tailscale`（サーバー自身が tailnet のノードになる）
- `--extra-listen http://127.0.0.1:PORT --allow-anonymous`（全権限で誰でも入れる。ローカルでの実験用のみ）

ローカルの Unix ソケットだけで使える `server.*` 系メソッドがあり、それ以外の経路では 403 になる。
