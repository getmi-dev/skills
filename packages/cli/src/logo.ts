// High-fidelity Skills CLI logo renderer modeled after mi-code's splash/epilogue renderer.
// Rasterizes the exact SKILLS SVG vector polygons (from skills-web MiLogo.tsx) into an anti-aliased
// RGBA8 PNG with drop shadow for Kitty / Ghostty / WezTerm / Konsole / Warp / iTerm2 terminals,
// and falls back to shadowed truecolor / ANSI-256 / monochrome Unicode half-blocks elsewhere.
import { deflateSync } from "node:zlib"

export type LogoRgb = readonly [number, number, number]
export type LogoProtocol = "kitty" | "iterm2" | "blocks"
export type LogoColorDepth = "truecolor" | "ansi256" | "none"
export type LogoPoint = readonly [number, number]
export type LogoBitmap = { readonly width: number; readonly height: number; readonly pixels: Uint8Array }

/** Exact bounding box of SKILLS_LOGO_PATH inside skills-web MiLogo.tsx (`viewBox="80 144 2278.64 544"`). */
export const SKILLS_LOGO_BOUNDS = { x: 80, y: 144, width: 2246.64, height: 512 } as const
/** Drop-shadow offset matching `<path transform="translate(32 32)" />` in MiLogo.tsx. */
export const SKILLS_LOGO_SHADOW_OFFSET = 32
/** Default height in terminal rows for pixel-rendered logos (4.19:1 wordmark -> ~25 cols wide). */
export const SKILLS_LOGO_ROWS = 3

/** Brand primary accent (`--primary` dark in skills-web: #5c9eff) and shadow blend target. */
export const SKILLS_PRIMARY_RGB: LogoRgb = [92, 158, 255]
export const SKILLS_SHADOW_BG_RGB: LogoRgb = [18, 26, 46]

/** Exact vector polygons from `SKILLS_LOGO_PATH` (S, K stem, K leg, I top, I bottom, L, L, S). */
export const SKILLS_LOGO_SHAPES: ReadonlyArray<ReadonlyArray<LogoPoint>> = [
  [
    [169.76, 144],
    [484, 144],
    [378, 250],
    [238.88, 250],
    [238.88, 347],
    [430.24, 347],
    [484, 400.76],
    [484, 602.24],
    [430.24, 656],
    [80, 656],
    [186, 550],
    [361.12, 550],
    [361.12, 453],
    [169.76, 453],
    [116, 399.24],
    [116, 197.76],
  ],
  [
    [548, 144],
    [670.88, 144],
    [670.88, 293.6],
    [820.48, 144],
    [992, 144],
    [670.88, 465.12],
    [670.88, 656],
    [548, 656],
  ],
  [
    [688.25, 523.77],
    [774.01, 438.01],
    [992, 656],
    [820.48, 656],
  ],
  [
    [1045.76, 144],
    [1168.64, 144],
    [1168.64, 192.64],
    [1045.76, 315.52],
  ],
  [
    [1045.76, 391.55],
    [1168.64, 268.67],
    [1168.64, 656],
    [1045.76, 656],
  ],
  [
    [1242.64, 144],
    [1365.52, 144],
    [1365.52, 542],
    [1524.64, 542],
    [1524.64, 656],
    [1242.64, 656],
  ],
  [
    [1586.64, 144],
    [1709.52, 144],
    [1709.52, 542],
    [1868.64, 542],
    [1868.64, 656],
    [1586.64, 656],
  ],
  [
    [2012.4, 144],
    [2326.64, 144],
    [2220.64, 250],
    [2081.52, 250],
    [2081.52, 347],
    [2272.88, 347],
    [2326.64, 400.76],
    [2326.64, 602.24],
    [2272.88, 656],
    [1922.64, 656],
    [2028.64, 550],
    [2203.76, 550],
    [2203.76, 453],
    [2012.4, 453],
    [1958.64, 399.24],
    [1958.64, 197.76],
  ],
]

/** Monochrome symmetric fallback lines (used when color is disabled). */
export const SKILLS_LOGO_LINES: ReadonlyArray<string> = [
  " ▄█████▀  ██  ▄██▀  ██   ██      ██      ▄█████▀",
  " ██       █████▀    █▀   ██      ██      ██     ",
  " ▀█████▄  ███▀      ▄█   ██      ██      ▀█████▄",
  "      ██  ██  ▄██▄  ██   ██      ██           ██",
  "▄██████▀  ██   ▀██▄ ██   ██████  ██████ ▄██████▀",
]

interface CompiledShape {
  readonly pts: ReadonlyArray<LogoPoint>
  readonly minX: number
  readonly maxX: number
  readonly minY: number
  readonly maxY: number
  readonly edges: ReadonlyArray<readonly [number, number, number, number, number]>
}

const COMPILED_SHAPES: ReadonlyArray<CompiledShape> = SKILLS_LOGO_SHAPES.map((pts) => {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const [x, y] of pts) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  const edges = pts.map((a, i) => {
    const b = pts[(i + 1) % pts.length]!
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    return [a[0], a[1], dx, dy, dx * dx + dy * dy] as const
  })
  return { pts, minX, maxX, minY, maxY, edges }
})

function insideCompiledShape(px: number, py: number, shape: CompiledShape): boolean {
  if (px < shape.minX || px > shape.maxX || py < shape.minY || py > shape.maxY) return false
  let crossings = 0
  const pts = shape.pts
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i]![0]
    const yi = pts[i]![1]
    const xj = pts[j]![0]
    const yj = pts[j]![1]
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) crossings++
  }
  return (crossings & 1) === 1
}

export function insideSkillsLogo(px: number, py: number): boolean {
  for (let i = 0; i < COMPILED_SHAPES.length; i++) {
    if (insideCompiledShape(px, py, COMPILED_SHAPES[i]!)) return true
  }
  return false
}

function nearLogoEdge(px: number, py: number, pad: number, radSq: number): boolean {
  for (let i = 0; i < COMPILED_SHAPES.length; i++) {
    const s = COMPILED_SHAPES[i]!
    if (px < s.minX - pad || px > s.maxX + pad || py < s.minY - pad || py > s.maxY + pad) continue
    for (let e = 0; e < s.edges.length; e++) {
      const [x1, y1, dx, dy, lenSq] = s.edges[e]!
      let t = lenSq > 0 ? ((px - x1) * dx + (py - y1) * dy) / lenSq : 0
      if (t < 0) t = 0
      else if (t > 1) t = 1
      const ex = x1 + t * dx - px
      const ey = y1 + t * dy - py
      if (ex * ex + ey * ey <= radSq) return true
    }
  }
  return false
}

/** Rasterizes the SKILLS vector logo into an anti-aliased RGBA8 bitmap with its 32u offset drop shadow. */
export function rasterizeSkillsLogo(options: {
  readonly height?: number
  readonly color?: LogoRgb
  readonly shadowAlpha?: number
  readonly samples?: number
} = {}): LogoBitmap {
  const shadow = SKILLS_LOGO_SHADOW_OFFSET
  const totalWidth = SKILLS_LOGO_BOUNDS.width + shadow
  const totalHeight = SKILLS_LOGO_BOUNDS.height + shadow
  const height = Math.max(16, Math.round(options.height ?? 108))
  const width = Math.max(1, Math.round((height * totalWidth) / totalHeight))
  const color = options.color ?? SKILLS_PRIMARY_RGB
  const shadowAlpha = Math.max(0, Math.min(255, Math.round((options.shadowAlpha ?? 0.35) * 255)))
  const samples = Math.max(1, Math.round(options.samples ?? 4))
  const totalSamples = samples * samples

  const stepX = totalWidth / width
  const stepY = totalHeight / height
  const pad = Math.max(stepX, stepY)
  const radSq = (stepX * 0.5) ** 2 + (stepY * 0.5) ** 2 + 1e-6

  const pixels = new Uint8Array(width * height * 4)
  const r = Math.round(color[0])
  const g = Math.round(color[1])
  const b = Math.round(color[2])

  for (let py = 0; py < height; py++) {
    const cy = SKILLS_LOGO_BOUNDS.y + (py + 0.5) * stepY
    const rowOffset = py * width * 4
    for (let px = 0; px < width; px++) {
      const cx = SKILLS_LOGO_BOUNDS.x + (px + 0.5) * stepX
      const offset = rowOffset + px * 4
      const near =
        samples > 1 && (nearLogoEdge(cx, cy, pad, radSq) || nearLogoEdge(cx - shadow, cy - shadow, pad, radSq))

      if (!near) {
        if (insideSkillsLogo(cx, cy)) {
          pixels[offset] = r
          pixels[offset + 1] = g
          pixels[offset + 2] = b
          pixels[offset + 3] = 255
        } else if (insideSkillsLogo(cx - shadow, cy - shadow)) {
          pixels[offset] = r
          pixels[offset + 1] = g
          pixels[offset + 2] = b
          pixels[offset + 3] = shadowAlpha
        }
        continue
      }

      let alphaSum = 0
      for (let syi = 0; syi < samples; syi++) {
        const sy = SKILLS_LOGO_BOUNDS.y + (py + (syi + 0.5) / samples) * stepY
        for (let sxi = 0; sxi < samples; sxi++) {
          const sx = SKILLS_LOGO_BOUNDS.x + (px + (sxi + 0.5) / samples) * stepX
          if (insideSkillsLogo(sx, sy)) alphaSum += 255
          else if (insideSkillsLogo(sx - shadow, sy - shadow)) alphaSum += shadowAlpha
        }
      }
      if (alphaSum > 0) {
        pixels[offset] = r
        pixels[offset + 1] = g
        pixels[offset + 2] = b
        pixels[offset + 3] = Math.round(alphaSum / totalSamples)
      }
    }
  }

  return { width, height, pixels }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

/** Encodes a straight-RGBA8 bitmap into a standard PNG buffer using Node's built-in zlib. */
export function encodePng(bitmap: LogoBitmap): Buffer {
  const { width, height, pixels } = bitmap
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = new Uint8Array(13)
  const view = new DataView(ihdr.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const raw = new Uint8Array((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  }
  const idat = deflateSync(raw)
  return Buffer.concat([signature, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", new Uint8Array(0))])
}

/** Encodes a PNG as inline Kitty graphics (`a=T`, `f=100`, `q=2` quiet) in <=4096-byte base64 chunks. */
export function encodeKittyPng(png: Buffer, rows: number): string {
  const base64 = png.toString("base64")
  const chunkSize = 4096
  const parts: string[] = []
  for (let offset = 0; offset < base64.length || offset === 0; offset += chunkSize) {
    const slice = base64.slice(offset, offset + chunkSize)
    const more = offset + chunkSize < base64.length ? 1 : 0
    if (offset === 0) parts.push(`\x1b_Ga=T,f=100,r=${rows},q=2,m=${more};${slice}\x1b\\`)
    else parts.push(`\x1b_Gm=${more};${slice}\x1b\\`)
  }
  return parts.join("")
}

/** Encodes a PNG as an iTerm2 inline image (OSC 1337) scaled to `rows` character rows. */
export function encodeITerm2Png(png: Buffer, rows: number): string {
  return `\x1b]1337;File=inline=1;size=${png.length};height=${rows};preserveAspectRatio=1:${png.toString("base64")}\x07`
}

/** Maps an 8-bit RGB triple to the closest xterm 256-color index. */
export function rgbToAnsi256(rgb: LogoRgb): number {
  const r = Math.max(0, Math.min(255, Math.round(rgb[0])))
  const g = Math.max(0, Math.min(255, Math.round(rgb[1])))
  const b = Math.max(0, Math.min(255, Math.round(rgb[2])))
  const cubeIndex = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)))
  const cubeValue = (i: number) => (i === 0 ? 0 : 55 + i * 40)
  const cr = cubeIndex(r)
  const cg = cubeIndex(g)
  const cb = cubeIndex(b)
  const cubeCode = 16 + 36 * cr + 6 * cg + cb
  const cubeDist = (r - cubeValue(cr)) ** 2 + (g - cubeValue(cg)) ** 2 + (b - cubeValue(cb)) ** 2
  const gray = Math.round((r + g + b) / 3)
  const gi = Math.max(0, Math.min(23, Math.round((gray - 8) / 10)))
  const gv = 8 + gi * 10
  const grayDist = (r - gv) ** 2 + (g - gv) ** 2 + (b - gv) ** 2
  return grayDist < cubeDist ? 232 + gi : cubeCode
}

function ansiColor(rgb: LogoRgb, depth: "truecolor" | "ansi256", background: boolean): string {
  const prefix = background ? 48 : 38
  if (depth === "truecolor") {
    return `\x1b[${prefix};2;${Math.round(rgb[0])};${Math.round(rgb[1])};${Math.round(rgb[2])}m`
  }
  return `\x1b[${prefix};5;${rgbToAnsi256(rgb)}m`
}

function shadeRgb(base: LogoRgb, bg: LogoRgb, amount: number): LogoRgb {
  return [
    base[0] + (bg[0] - base[0]) * amount,
    base[1] + (bg[1] - base[1]) * amount,
    base[2] + (bg[2] - base[2]) * amount,
  ]
}

const RESET = "\x1b[0m"
const DIM = "\x1b[2m"

export function supportsColor(
  stream: { readonly isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false
  if (env.FORCE_COLOR === "0") return false
  if (env.FORCE_COLOR && env.FORCE_COLOR !== "0") return true
  return Boolean(stream.isTTY) && env.TERM !== "dumb"
}

export function resolveLogoColorDepth(
  stream: { readonly isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): LogoColorDepth {
  if (!supportsColor(stream, env)) return "none"
  const ct = (env.COLORTERM ?? "").toLowerCase()
  if (ct.includes("truecolor") || ct.includes("24bit")) return "truecolor"
  const term = (env.TERM ?? "").toLowerCase()
  if (term.includes("truecolor") || term.includes("direct") || term.includes("ghostty") || term.includes("kitty")) {
    return "truecolor"
  }
  if (
    term.includes("256color") ||
    env.TERM_PROGRAM === "iTerm.app" ||
    env.TERM_PROGRAM === "WezTerm" ||
    env.TERM_PROGRAM === "Apple_Terminal"
  ) {
    return "ansi256"
  }
  return "ansi256"
}

export function resolveLogoProtocol(
  stream: { readonly isTTY?: boolean; readonly columns?: number } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): LogoProtocol {
  const override = env.MI_SKILLS_LOGO_PROTOCOL?.trim().toLowerCase()
  if (override === "kitty" || override === "iterm2" || override === "blocks") return override
  if (!stream.isTTY || (env.NO_COLOR !== undefined && env.NO_COLOR !== "")) return "blocks"
  if (env.TMUX || env.STY) return "blocks"
  if (typeof stream.columns === "number" && stream.columns > 0 && stream.columns < 32) return "blocks"

  const term = (env.TERM ?? "").toLowerCase()
  const termProgram = (env.TERM_PROGRAM ?? "").toLowerCase()
  const lcTerminal = (env.LC_TERMINAL ?? "").toLowerCase()

  if (
    Boolean(env.KITTY_WINDOW_ID) ||
    term.includes("kitty") ||
    termProgram === "ghostty" ||
    term.includes("ghostty") ||
    Boolean(env.GHOSTTY_RESOURCES_DIR) ||
    termProgram === "wezterm" ||
    Boolean(env.WEZTERM_EXECUTABLE) ||
    Boolean(env.KONSOLE_VERSION) ||
    termProgram === "warpterminal"
  ) {
    return "kitty"
  }

  if (
    termProgram === "iterm.app" ||
    lcTerminal === "iterm2" ||
    termProgram === "tabby" ||
    termProgram === "rio" ||
    termProgram === "hyper"
  ) {
    return "iterm2"
  }

  return "blocks"
}

/**
 * Renders the SKILLS vector logo into shadowed Unicode half-blocks (▀ ▄ █) for terminals without pixel graphics.
 * Face pixels use `SKILLS_PRIMARY_RGB`; drop-shadow pixels (1 pixel right & down) use a shaded tone.
 */
export function renderShadowedBlockLogo(depth: LogoColorDepth): string[] {
  if (depth === "none") return [...SKILLS_LOGO_LINES]

  const faceW = 46
  const faceH = 10
  const width = faceW + 1
  const height = faceH + 1

  const face = (x: number, y: number) =>
    x >= 0 &&
    y >= 0 &&
    x < faceW &&
    y < faceH &&
    insideSkillsLogo(
      SKILLS_LOGO_BOUNDS.x + ((x + 0.5) * SKILLS_LOGO_BOUNDS.width) / faceW,
      SKILLS_LOGO_BOUNDS.y + ((y + 0.5) * SKILLS_LOGO_BOUNDS.height) / faceH,
    )

  // 0 = empty, 1 = face, 2 = shadow
  const grid: number[][] = Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => {
      if (face(x, y)) return 1
      if (face(x - 1, y - 1)) return 2
      return 0
    }),
  )

  const faceRgb = SKILLS_PRIMARY_RGB
  const shadowRgb = shadeRgb(faceRgb, SKILLS_SHADOW_BG_RGB, 0.62)
  const faceFg = ansiColor(faceRgb, depth, false)
  const shadowFg = ansiColor(shadowRgb, depth, false)
  const shadowBg = ansiColor(shadowRgb, depth, true)
  const faceBg = ansiColor(faceRgb, depth, true)

  const out: string[] = []
  for (let y = 0; y < height; y += 2) {
    const topRow = grid[y]!
    const botRow = grid[y + 1]
    let last = width - 1
    while (last >= 0 && topRow[last] === 0 && (!botRow || botRow[last] === 0)) last--
    if (last < 0) continue

    let line = ""
    let activeKey = ""
    for (let x = 0; x <= last; x++) {
      const t = topRow[x]!
      const b = botRow ? botRow[x]! : 0
      if (t === 0 && b === 0) {
        if (activeKey !== "") {
          line += RESET
          activeKey = ""
        }
        line += " "
        continue
      }
      let ch: string
      let fgCode: string
      let bgCode = ""
      if (b === 0) {
        ch = "▀"
        fgCode = t === 1 ? faceFg : shadowFg
      } else if (t === 0) {
        ch = "▄"
        fgCode = b === 1 ? faceFg : shadowFg
      } else if (t === b) {
        ch = "█"
        fgCode = t === 1 ? faceFg : shadowFg
      } else {
        ch = "▀"
        fgCode = t === 1 ? faceFg : shadowFg
        bgCode = b === 1 ? faceBg : shadowBg
      }
      const key = `${fgCode}|${bgCode}`
      if (key !== activeKey) {
        if (activeKey !== "" && !bgCode) line += RESET
        line += fgCode + bgCode
        activeKey = key
      }
      line += ch
    }
    if (activeKey !== "") line += RESET
    out.push(line)
  }

  return out
}

let cachedDefaultPng: Buffer | null = null

function getDefaultLogoPng(): Buffer {
  if (!cachedDefaultPng) {
    cachedDefaultPng = encodePng(rasterizeSkillsLogo({ height: 108, samples: 4 }))
  }
  return cachedDefaultPng
}

export function renderSkillsLogo(options: {
  readonly protocol?: LogoProtocol
  readonly colorDepth?: LogoColorDepth
  readonly color?: boolean
  readonly version?: string
  readonly stream?: { readonly isTTY?: boolean; readonly columns?: number }
  readonly env?: NodeJS.ProcessEnv
} = {}): string {
  const env = options.env ?? process.env
  const stream = options.stream ?? process.stdout
  const depth: LogoColorDepth =
    options.colorDepth ??
    (options.color === false ? "none" : options.color === true ? "truecolor" : resolveLogoColorDepth(stream, env))
  const overrideProtocol = env.MI_SKILLS_LOGO_PROTOCOL?.trim().toLowerCase()
  const protocol: LogoProtocol =
    options.protocol ??
    (overrideProtocol === "kitty" || overrideProtocol === "iterm2" || overrideProtocol === "blocks"
      ? overrideProtocol
      : depth === "none"
        ? "blocks"
        : resolveLogoProtocol(stream, env))

  const useColor = depth !== "none"
  const dim = useColor ? DIM : ""
  const reset = useColor ? RESET : ""
  const footer = options.version ? `\n${dim}v${options.version} · https://skills.getmi.dev${reset}` : ""

  if (protocol === "kitty") {
    return `${encodeKittyPng(getDefaultLogoPng(), SKILLS_LOGO_ROWS)}${footer}`
  }
  if (protocol === "iterm2") {
    return `${encodeITerm2Png(getDefaultLogoPng(), SKILLS_LOGO_ROWS)}${footer}`
  }

  return `${renderShadowedBlockLogo(depth).join("\n")}${footer}`
}

/**
 * Returns true when it is safe and helpful to display the Skills CLI logo banner.
 * Suppresses output for JSON/machine-readable commands, stdio MCP, version checks, and quiet hooks.
 */
export function shouldShowLogo(argv: ReadonlyArray<string>, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MI_SKILLS_NO_LOGO === "1" || env.MI_SKILLS_NO_LOGO === "true") return false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--json" || arg === "--quiet" || arg === "-q") return false
    if (arg === "--format=json") return false
    if (arg === "--format" && argv[i + 1] === "json") return false
  }

  const cmd = argv[0]
  const sub = argv[1]
  if (cmd === "-v" || cmd === "--version" || cmd === "version") return false
  if (cmd === "mcp" || cmd === "card") return false
  if (cmd === "config" && sub === "get") return false
  if (cmd === "notify" && sub === "hook") return false
  if (cmd === "auto" && sub === "run") return false

  return true
}

export function printSkillsLogo(version: string): void {
  process.stdout.write(`\n${renderSkillsLogo({ version })}\n\n`)
}
