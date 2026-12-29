export function resolveTarget(platform?: string, arch?: string): string | null
export function resolveCacheDir(env?: Readonly<Record<string, string | undefined>>, homedir?: string): string
export function parseExpectedSha256(sumsText: string, archiveName: string): string | null
export function sha256Buffer(buf: Buffer | Uint8Array): string
