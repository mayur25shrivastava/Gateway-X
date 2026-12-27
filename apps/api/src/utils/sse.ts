import type { Writable } from 'node:stream';

export interface SseEvent {
  event?: string;
  data: string;
}

/**
 * Incremental Server-Sent-Events parser over a byte stream.
 * Handles events split across arbitrary chunk boundaries, CRLF line endings, comment lines,
 * multi-line `data:` fields, and a final event that lacks the trailing blank line.
 */
export async function* parseSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const parseBlock = (block: string): SseEvent | null => {
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line === '' || line.startsWith(':')) continue; // blank / comment (keep-alive)
      const idx = line.indexOf(':');
      const field = idx === -1 ? line : line.slice(0, idx);
      let value = idx === -1 ? '' : line.slice(idx + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') dataLines.push(value);
      else if (field === 'event') event = value;
    }
    return dataLines.length > 0 ? { event, data: dataLines.join('\n') } : null;
  };

  for await (const chunk of body) {
    // Normalise on the whole buffer so a "\r" / "\n" pair split across chunks still collapses.
    buffer = (buffer + decoder.decode(chunk, { stream: true })).replace(/\r\n/g, '\n');
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const evt = parseBlock(block);
      if (evt) yield evt;
    }
  }

  buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n');
  if (buffer.trim() !== '') {
    const evt = parseBlock(buffer);
    if (evt) yield evt;
  }
}

/**
 * Write to a response honouring backpressure: if the socket buffer is full, wait for `drain`
 * (or for the stream to close, so we never hang on a dead client).
 */
export async function writeWithBackpressure(out: Writable, payload: string): Promise<void> {
  if (out.destroyed || out.writableEnded) return;
  if (out.write(payload)) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      out.off('drain', done);
      out.off('close', done);
      resolve();
    };
    out.once('drain', done);
    out.once('close', done);
  });
}

export const sseData = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
export const SSE_DONE = 'data: [DONE]\n\n';
