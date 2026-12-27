import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { parseSse, writeWithBackpressure } from '../src/utils/sse';

const enc = new TextEncoder();

async function* bytes(...parts: string[]): AsyncGenerator<Uint8Array> {
  for (const p of parts) yield enc.encode(p);
}

async function collect(gen: AsyncGenerator<{ event?: string; data: string }>) {
  const out: { event?: string; data: string }[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

describe('parseSse', () => {
  it('parses simple events', async () => {
    const events = await collect(parseSse(bytes('data: {"a":1}\n\ndata: {"a":2}\n\ndata: [DONE]\n\n')));
    expect(events.map((e) => e.data)).toEqual(['{"a":1}', '{"a":2}', '[DONE]']);
  });

  it('reassembles an event split across chunk boundaries', async () => {
    const events = await collect(parseSse(bytes('da', 'ta: {"hel', 'lo":"wor', 'ld"}\n', '\ndata: [DONE]\n\n')));
    expect(events.map((e) => e.data)).toEqual(['{"hello":"world"}', '[DONE]']);
  });

  it('handles CRLF line endings, including a CRLF split between chunks', async () => {
    const events = await collect(parseSse(bytes('data: one\r\n\r', '\ndata: two\r\n\r\n')));
    expect(events.map((e) => e.data)).toEqual(['one', 'two']);
  });

  it('ignores comments and joins multi-line data', async () => {
    const events = await collect(parseSse(bytes(': keep-alive\n\ndata: line1\ndata: line2\n\n')));
    expect(events).toEqual([{ event: undefined, data: 'line1\nline2' }]);
  });

  it('captures the event field', async () => {
    const events = await collect(parseSse(bytes('event: ping\ndata: x\n\n')));
    expect(events).toEqual([{ event: 'ping', data: 'x' }]);
  });

  it('flushes a final event that has no trailing blank line', async () => {
    const events = await collect(parseSse(bytes('data: tail')));
    expect(events.map((e) => e.data)).toEqual(['tail']);
  });

  it('decodes multi-byte characters split across chunks', async () => {
    const full = enc.encode('data: héllo €\n\n');
    async function* split(): AsyncGenerator<Uint8Array> {
      yield full.slice(0, 8); // cuts inside the "é" byte sequence
      yield full.slice(8);
    }
    const events = await collect(parseSse(split()));
    expect(events.map((e) => e.data)).toEqual(['héllo €']);
  });
});

describe('writeWithBackpressure', () => {
  it('waits for drain when the destination buffer is full', async () => {
    const written: string[] = [];
    const slow = new Writable({
      highWaterMark: 1, // any write overflows the buffer => write() returns false
      write(chunk, _enc, cb) {
        setTimeout(() => {
          written.push(chunk.toString());
          cb();
        }, 30);
      },
    });

    const start = Date.now();
    await writeWithBackpressure(slow, 'hello');
    const elapsed = Date.now() - start;

    expect(elapsed).toBeGreaterThanOrEqual(20); // it really waited for 'drain'
    expect(written).toEqual(['hello']);
    expect(slow.writableLength).toBe(0);
  });

  it('resolves immediately when the buffer has room', async () => {
    const fast = new Writable({ write: (_c, _e, cb) => cb() });
    const start = Date.now();
    await writeWithBackpressure(fast, 'x');
    expect(Date.now() - start).toBeLessThan(20);
  });

  it('does not hang if the destination closes while waiting', async () => {
    const dead = new Writable({
      highWaterMark: 1,
      write() {
        /* never calls cb: buffer never drains */
      },
    });
    const p = writeWithBackpressure(dead, 'data');
    setTimeout(() => dead.destroy(), 20);
    await expect(p).resolves.toBeUndefined();
  });

  it('is a no-op on an already destroyed stream', async () => {
    const w = new Writable({ write: (_c, _e, cb) => cb() });
    w.destroy();
    await expect(writeWithBackpressure(w, 'x')).resolves.toBeUndefined();
  });
});
