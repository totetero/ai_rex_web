// キー入力を Rex に順番どおり送るための待ち行列。
//
// com.superlogical.terminal.write はサーバー側で並行に実行されることがあるので、
// 前の呼び出しの応答を待ってから次を送る必要がある。待っている間に打たれた文字はまとめて送る。

export class InputQueue {
  private buffer = '';
  private inFlight = false;

  /**
   * @param send 文字列を 1 回送る関数。完了（応答）で resolve する。
   * @param onError 送信に失敗したとき。失敗した分は捨てて次へ進む。
   */
  constructor(
    private readonly send: (data: string) => Promise<unknown>,
    private readonly onError: (e: unknown) => void = () => {},
  ) {}

  push(data: string): void {
    if (data.length === 0) return;
    this.buffer += data;
    this.flush();
  }

  /** まだ送っていない文字があるか、送信中か。 */
  get busy(): boolean {
    return this.inFlight || this.buffer.length > 0;
  }

  private flush(): void {
    if (this.inFlight || this.buffer.length === 0) return;
    const data = this.buffer;
    this.buffer = '';
    this.inFlight = true;
    this.send(data)
      .catch((e) => this.onError(e))
      .finally(() => {
        this.inFlight = false;
        this.flush();
      });
  }
}
