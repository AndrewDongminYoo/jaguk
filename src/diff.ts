/** Above this edit distance the exact algorithm costs too much memory, and anchors are used instead. */
const MAX_D = 3000;

/**
 * Longest common subsequence of two line arrays, as pairs of matching indices in ascending order.
 * Myers' O(ND) algorithm, with a patience-style fallback for inputs that differ too much.
 */
export function lcsPairs(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    pairs.push([start, start]);
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  if (endA > start && endB > start) {
    const ids = new Map<string, number>();
    const intern = (s: string): number => {
      let id = ids.get(s);
      if (id === undefined) {
        id = ids.size;
        ids.set(s, id);
      }
      return id;
    };
    const ia = new Int32Array(endA - start);
    const ib = new Int32Array(endB - start);
    for (let i = 0; i < ia.length; i++) ia[i] = intern(a[start + i]!);
    for (let i = 0; i < ib.length; i++) ib[i] = intern(b[start + i]!);
    for (const [x, y] of myers(ia, ib) ?? anchors(ia, ib)) pairs.push([start + x, start + y]);
  }
  for (let i = endA, j = endB; i < a.length; i++, j++) pairs.push([i, j]);
  return pairs;
}

function myers(a: Int32Array, b: Int32Array): Array<[number, number]> | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_D);
  // v[k + off] is the furthest x reached on diagonal k.
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return null;

  const out: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    // trace[d] holds diagonals -d-1 .. d+1 of the state before step d.
    const snap = trace[d]!;
    const at = (k: number): number => snap[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push([x - 1, y - 1]);
      x--;
      y--;
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    out.push([x - 1, y - 1]);
    x--;
    y--;
  }
  return out.reverse();
}

/** Lines that occur exactly once on both sides, kept where their order agrees. */
function anchors(a: Int32Array, b: Int32Array): Array<[number, number]> {
  const countA = new Map<number, number>();
  const countB = new Map<number, number>();
  const posB = new Map<number, number>();
  for (const id of a) countA.set(id, (countA.get(id) ?? 0) + 1);
  for (let j = 0; j < b.length; j++) {
    const id = b[j]!;
    countB.set(id, (countB.get(id) ?? 0) + 1);
    posB.set(id, j);
  }
  const candidates: Array<[number, number]> = [];
  for (let i = 0; i < a.length; i++) {
    const id = a[i]!;
    if (countA.get(id) === 1 && countB.get(id) === 1) candidates.push([i, posB.get(id)!]);
  }
  // Longest increasing subsequence over the positions in b.
  const tails: number[] = [];
  const prev = new Int32Array(candidates.length).fill(-1);
  for (let c = 0; c < candidates.length; c++) {
    const j = candidates[c]![1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (candidates[tails[mid]!]![1] < j) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[c] = tails[lo - 1]!;
    tails[lo] = c;
  }
  const out: Array<[number, number]> = [];
  for (let c = tails.length > 0 ? tails[tails.length - 1]! : -1; c >= 0; c = prev[c]!) out.push(candidates[c]!);
  return out.reverse();
}
