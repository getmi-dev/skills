import { diffLines } from "diff"
import type { DiffLine } from "./types"

/**
 * Compute a Myers line-by-line diff between two skill/rule/agent documents.
 * Used for base-drift comparison and side-by-side comparison of similar community skills.
 */
export function computeLineDiff(baseText: string, forkText: string): DiffLine[] {
  const normalizedBase = baseText.replace(/\r\n/g, "\n")
  const normalizedFork = forkText.replace(/\r\n/g, "\n")
  const changes = diffLines(normalizedBase, normalizedFork)

  const lines: DiffLine[] = []
  let oldLine = 1
  let newLine = 1

  for (const part of changes) {
    const rawLines = part.value.split("\n")
    // diffLines keeps trailing newline on non-final segments; drop the trailing empty string it creates.
    if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop()
    }
    for (const text of rawLines) {
      if (part.added) {
        lines.push({ type: "add", oldLine: null, newLine: newLine++, text })
      } else if (part.removed) {
        lines.push({ type: "remove", oldLine: oldLine++, newLine: null, text })
      } else {
        lines.push({ type: "context", oldLine: oldLine++, newLine: newLine++, text })
      }
    }
  }

  return lines
}
