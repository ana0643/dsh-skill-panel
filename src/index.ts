/**
 * dsh-skill-panel -- host half (Node).
 *
 * Route: GET /skill-panel/skills -> { skills, scannedAt, roots, errors }
 *
 * Skill roots (in order, later roots win on duplicate names):
 *   1. $DSH_SKILL_DIRS  (':' or ';' separated, optional)
 *   2. ~/.agents/skills
 *   3. ~/.dsh/skills
 *
 * Each skill may carry a meta.yaml next to SKILL.md:
 *   display-name-zh / summary-cn / tag
 *
 * SKILL.md frontmatter is read for the invocation switches:
 *   disable-model-invocation: true  -> 只能手动 /名字，模型不会自动调用
 *
 * Results are cached for CACHE_TTL_MS; GET /skill-panel/skills?refresh=1 forces a rescan.
 */
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'dsh-skill-panel'
export const inject = ['webServer']

interface Skill {
  name: string
  title: string
  summary: string
  tag: string
  /** false = frontmatter 写了 disable-model-invocation: true */
  modelInvocable: boolean
}

interface Snapshot {
  skills: Skill[]
  scannedAt: number
  roots: string[]
  errors: string[]
}

const KEY_TITLE = 'display-name-zh'
const KEY_SUMMARY = 'summary-cn'
const KEY_TAG = 'tag'
const DEFAULT_TAG = '\u672a\u5206\u7c7b'
const CACHE_TTL_MS = 10_000

function resolveRoots(): string[] {
  const roots: string[] = []
  const extra = process.env.DSH_SKILL_DIRS
  if (extra) {
    for (const part of extra.split(delimiter)) {
      const trimmed = part.trim()
      if (trimmed !== '') roots.push(trimmed)
    }
  }
  roots.push(join(homedir(), '.agents', 'skills'))
  roots.push(join(homedir(), '.dsh', 'skills'))
  return roots
}

function parseMeta(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (!m) continue
    let v = m[2].trim()
    if (v.length >= 2) {
      const a = v[0]
      const b = v[v.length - 1]
      if ((a === '"' && b === '"') || (a === "'" && b === "'")) v = v.slice(1, -1)
    }
    out[m[1]] = v
  }
  return out
}

const TRUTHY = new Set(['true', 'yes', 'on', '1'])

/**
 * Read the YAML frontmatter block of SKILL.md and report whether the model may
 * invoke this skill on its own. A missing file or missing key means "yes".
 */
function modelInvocableFrom(raw: string): boolean {
  // Strip a UTF-8 BOM before looking for the opening fence.
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  if (!text.startsWith('---')) return true
  const end = text.indexOf('\n---', 3)
  const fm = end === -1 ? text.slice(3) : text.slice(3, end)
  for (const line of fm.split(/\r?\n/)) {
    const m = /^\s*disable-model-invocation\s*:\s*(.*)$/i.exec(line)
    if (!m) continue
    let v = m[1].trim()
    if (v.length >= 2) {
      const a = v[0]
      const b = v[v.length - 1]
      if ((a === '"' && b === '"') || (a === "'" && b === "'")) v = v.slice(1, -1)
    }
    return !TRUTHY.has(v.toLowerCase())
  }
  return true
}

interface Entry {
  name: string
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

async function readOne(root: string, name: string, errors: string[]): Promise<Skill | null> {
  let meta: Record<string, string> = {}
  try {
    meta = parseMeta(await readFile(join(root, name, 'meta.yaml'), 'utf8'))
  } catch {
    /* meta.yaml optional */
  }
  let invocable = true
  try {
    invocable = modelInvocableFrom(await readFile(join(root, name, 'SKILL.md'), 'utf8'))
  } catch {
    /* SKILL.md missing: leave it invocable, the provider drops it anyway */
  }
  return {
    name,
    title: meta[KEY_TITLE] ?? name,
    summary: meta[KEY_SUMMARY] ?? '',
    tag: meta[KEY_TAG] ?? DEFAULT_TAG,
    modelInvocable: invocable,
  }
}

async function scan(): Promise<Snapshot> {
  const roots = resolveRoots()
  const errors: string[] = []
  const byName = new Map<string, Skill>()

  for (const root of roots) {
    let entries: Entry[] = []
    try {
      entries = (await readdir(root, { withFileTypes: true })) as Entry[]
    } catch (error) {
      // A root that simply is not there is normal (~/.dsh/skills is optional);
      // only surface errors for roots that exist but cannot be read.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(root + ': ' + (error instanceof Error ? error.message : String(error)))
      }
      continue
    }
    // `_disabled/` and other underscore dirs are archives, not skills.
    // On Windows, junctions report isDirectory()=false and isSymbolicLink()=true.
    const dirs = entries.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !/^_/.test(e.name))
    const loaded = await Promise.all(dirs.map((e) => readOne(root, e.name, errors)))
    for (const skill of loaded) {
      if (skill !== null) byName.set(skill.name, skill)
    }
  }

  const skills = [...byName.values()].sort((a, b) =>
    a.tag === b.tag ? a.title.localeCompare(b.title, 'zh') : a.tag.localeCompare(b.tag, 'zh'),
  )

  return { skills, scannedAt: Date.now(), roots, errors }
}

export function apply(ctx: Context): void {
  const server = (ctx as unknown as {
    webServer?: {
      register?: (route: {
        kind: 'exact' | 'prefix'
        path: string
        handler: (req: { url?: string }, res: any) => void
      }) => () => void
    }
  }).webServer

  if (!server?.register) {
    console.error('[dsh-skill-panel] webServer service unavailable')
    return
  }

  let cache: Snapshot | null = null

  ctx.effect(() => {
    const off = server.register!({
      kind: 'exact',
      path: '/skill-panel/skills',
      handler: async (req, res) => {
        try {
          const force = typeof req.url === 'string' && req.url.includes('refresh=1')
          const fresh = cache !== null && Date.now() - cache.scannedAt < CACHE_TTL_MS
          if (force || !fresh) cache = await scan()
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(cache))
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
      },
    })
    return () => {
      off()
    }
  }, 'dsh-skill-panel: route')
}
