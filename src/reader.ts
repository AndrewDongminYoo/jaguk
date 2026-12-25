import { closeSync, openSync, readSync } from "node:fs";

const CHUNK = 4 << 20;

/**
 * Calls `onLine` for every complete line after `offset` and returns the offset that follows the last complete line.
 * A final line with no newline is left for the next run, because a live session may still be writing it.
 * The buffer passed to `onLine` is valid only during the call.
 */
export function readLines(path: string, offset: number, onLine: (line: Buffer) => void): number {
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.allocUnsafe(CHUNK);
    let carry: Buffer[] = [];
    let position = offset;
    let consumed = offset;
    for (;;) {
      const n = readSync(fd, chunk, 0, CHUNK, position);
      if (n === 0) break;
      position += n;
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(10, start);
        if (nl === -1 || nl >= n) break;
        let line = chunk.subarray(start, nl);
        if (carry.length > 0) {
          carry.push(line);
          line = Buffer.concat(carry);
          carry = [];
        }
        consumed += line.length + 1;
        if (line.length > 0) onLine(line);
        start = nl + 1;
      }
      if (start < n) carry.push(Buffer.from(chunk.subarray(start, n)));
    }
    return consumed;
  } finally {
    closeSync(fd);
  }
}
