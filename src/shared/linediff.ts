// Line diff of two texts (longest common subsequence)
export interface DiffLine {
  op: ' ' | '-' | '+'
  text: string
}

/** Above this many cells the changed middle is shown as all removed, then all added */
const MAX_CELLS = 4_000_000

export function diffLines(a: string, b: string): DiffLine[] {
  const x = a.replace(/\r\n?/g, '\n').split('\n')
  const y = b.replace(/\r\n?/g, '\n').split('\n')
  const eq = (i: number, j: number) => x[i].trimEnd() === y[j].trimEnd()
  let head = 0
  while (head < x.length && head < y.length && eq(head, head)) head++
  let [ex, ey] = [x.length, y.length]
  while (ex > head && ey > head && eq(ex - 1, ey - 1)) {
    ex--
    ey--
  }
  const out: DiffLine[] = x.slice(0, head).map((text) => ({ op: ' ', text }))
  const [n, m] = [ex - head, ey - head]
  if (n * m > MAX_CELLS) {
    for (let i = head; i < ex; i++) out.push({ op: '-', text: x[i] })
    for (let j = head; j < ey; j++) out.push({ op: '+', text: y[j] })
  } else {
    const w = m + 1
    const len = new Uint32Array((n + 1) * w)
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) len[i * w + j] = eq(head + i, head + j) ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1])
    let [i, j] = [0, 0]
    while (i < n || j < m) {
      if (i < n && j < m && eq(head + i, head + j)) {
        out.push({ op: ' ', text: y[head + j] })
        i++
        j++
      } else if (i < n && (j >= m || len[(i + 1) * w + j] >= len[i * w + j + 1])) out.push({ op: '-', text: x[head + i++] })
      else out.push({ op: '+', text: y[head + j++] })
    }
  }
  for (let j = ey; j < y.length; j++) out.push({ op: ' ', text: y[j] })
  return out
}
