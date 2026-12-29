export function resolveTarget(platform?: string, arch?: string): string | null
export function resolveCacheDir(env?: Readonly<Record<string, string | undefined>>, homedir?: string): string
export function parseExpectedSha256(sumsText: string, archiveName: string): string | null
export function sha256Buffer(buf: Buffer | Uint8Array): string
export function formatBytes(bytes: number): string
export function formatDownloadProgressLine(
  label: string,
  receivedBytes: number,
  totalBytes: number,
  elapsedMs: number,
  options?: { readonly frame?: number; readonly color?: boolean; readonly width?: number },
): string
