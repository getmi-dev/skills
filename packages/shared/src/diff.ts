import type { DiffLine } from "./types"

/**
 * Compute a clean line-by-line LCS diff between two skill/rule/agent documents.
 * Used for base-drift comparison and side-by-side comparison of similar community skills.
 */
export function computeLineDiff(baseText: string, forkText: string): DiffLine[] {
  const a = baseText.replace(/\r\n/g, "\n").split("\n")
  const b = forkText.replace(/\r\n/g, "\n").split("\n")
  const n = a.length
  const m = b.length

  if (n * m > 250_000) {
    const out: DiffLine[] = []
    const maxLen = Math.max(n, m)
    for (let i = 0; i < maxLen; i++) {
      const la = a[i]
      const lb = b[i]
      if (la === lb && la !== undefined) {
        out.push({ type: "context", oldLine: i + 1, newLine: i + 1, text: la })
      } else {
        if (la !== undefined) out.push({ type: "remove", oldLine: i + 1, newLine: null, text: la })
        if (lb !== undefined) out.push({ type: "add", oldLine: null, newLine: i + 1, text: lb })
      }
    }
    return out
  }

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!
    const nextRow = dp[i + 1]!
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1
      } else {
        row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0)
      }
    }
  }

  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push({ type: "context", oldLine: i + 1, newLine: j + 1, text: a[i]! })
      i++
      j++
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      lines.push({ type: "remove", oldLine: i + 1, newLine: null, text: a[i]! })
      i++
    } else {
      lines.push({ type: "add", oldLine: null, newLine: j + 1, text: b[j]! })
      j++
    }
  }
  while (i < n) {
    lines.push({ type: "remove", oldLine: i + 1, newLine: null, text: a[i]! })
    i++
  }
  while (j < m) {
    lines.push({ type: "add", oldLine: null, newLine: j + 1, text: b[j]! })
    j++
  }

  return lines
}
