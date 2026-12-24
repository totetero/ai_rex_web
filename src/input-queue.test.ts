import { describe, expect, it, vi } from 'vitest';
import { InputQueue } from './input-queue';

/** 呼ばれた順に記録し、テストから 1 つずつ完了させられる送信関数。 */
function controllableSend() {
  const calls: { data: string; resolve: () => void; reject: (e: unknown) => void }[] = [];
  const send = (data: string) =>
    new Promise<void>((resolve, reject) => calls.push({ data, resolve, reject }));
  return { calls, send };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('InputQueue', () => {
  it('前の送信が終わるまで次を送らず、その間の入力はまとめて送る', async () => {
    const { calls, send } = controllableSend();
    const q = new InputQueue(send);

    q.push('a');
    q.push('b');
    q.push('c');
    expect(calls.map((c) => c.data)).toEqual(['a']);
    expect(q.busy).toBe(true);

    calls[0].resolve();
    await tick();
    expect(calls.map((c) => c.data)).toEqual(['a', 'bc']);

    calls[1].resolve();
    await tick();
    expect(calls).toHaveLength(2);
    expect(q.busy).toBe(false);
  });

  it('失敗しても onError に渡して次へ進む', async () => {
    const { calls, send } = controllableSend();
    const onError = vi.fn();
    const q = new InputQueue(send, onError);

    q.push('a');
    q.push('b');
    calls[0].reject(new Error('boom'));
    await tick();

    expect(onError).toHaveBeenCalledOnce();
    expect(calls.map((c) => c.data)).toEqual(['a', 'b']);
  });

  it('空文字は送らない', () => {
    const { calls, send } = controllableSend();
    new InputQueue(send).push('');
    expect(calls).toHaveLength(0);
  });
});
