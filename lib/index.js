// @ts-check
/**
 * dsh-everything-search — host-only cordis plugin.
 *
 * Registers two agent tools backed by voidtools Everything via its CLI
 * (es.exe):
 *
 *   everything_search(query, root?, limit?, skipNoise?, content?, caseSensitive?)
 *     Instant filename search over the Everything index (NTFS MFT), with
 *     optional path scoping, node_modules/.git noise filtering and the same
 *     exact/prefix/substring ranking the GUI file tree uses.
 *   everything_status()
 *     Report whether the backend (es.exe + a running Everything) is usable and
 *     where es.exe was found.
 *
 * Design rules:
 *   - Never falls back to a slow recursive directory walk. If Everything is
 *     missing or not running, the tool returns a clear error telling the agent
 *     to use the regular glob/grep tools instead.
 *   - es.exe is discovered from a candidate list (beside a running Everything,
 *     Program Files, LOCALAPPDATA, ~/.dsh/bin/everything, PATH) and can be
 *     overridden with the EVERYTHING_ES environment variable.
 *   - Queries are treated as literal substrings (case-insensitive) by default;
 *     the Everything search syntax is passed through when the query contains
 *     '*' or '?' wildcards.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Stable cordis plugin name. */
export const name = 'everything-search'

/** Host services this plugin mounts on. */
export const inject = ['tools', 'systemPrompt']

/** Order of the announcement section within the tool-guidance band. */
const SECTION_ORDER = 155

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const ES_TIMEOUT_MS = 5_000
const ES_MAX_BUFFER = 16 * 1024 * 1024
/** Directories dropped from results unless skipNoise is false. */
const NOISE_DIRS = new Set(['node_modules', '.git'])

/** Model-facing announcement: plugin presence, capabilities, and limits. */
export const EVERYTHING_GUIDANCE =
  '本机已安装 dsh-everything-search 插件（基于 voidtools Everything 的即时文件名搜索）：' +
  'everything_search 直接读 NTFS MFT 索引，毫秒级返回整盘/指定目录下的文件名匹配（可按路径限定、过滤 node_modules/.git、' +
  '精确/前缀/子串排序）；everything_status 检查后端是否可用。查找文件名优先用它，比递归遍历快几个数量级；' +
  '搜文件内容仍用 grep 工具。Everything 未运行或未安装时工具会明确报错，此时退回 glob/grep。'

// ─────────────────────────── backend discovery ───────────────────────────

/**
 * Candidate es.exe locations, most specific first. `EVERYTHING_ES` wins when
 * set; the per-user `~/.dsh/bin/everything` location covers this machine's
 * portable Everything; the WindowsApps copy covers the voidtools-recommended
 * PATH install.
 */
function esCandidates() {
  const env = process.env
  const home = env.USERPROFILE || ''
  const pf = env.ProgramFiles || 'C:\\Program Files'
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const list = []
  if (env.EVERYTHING_ES) list.push(env.EVERYTHING_ES)
  list.push(
    join(home, '.dsh', 'bin', 'everything', 'es.exe'),
    join(pf, 'Everything', 'es.exe'),
    join(pf86, 'Everything', 'es.exe'),
    join(local, 'Everything', 'es.exe'),
    join(local, 'Microsoft', 'WindowsApps', 'es.exe'),
  )
  return [...new Set(list)]
}

/** First es.exe that exists on disk, else 'es.exe' for a PATH lookup. */
export function findEs() {
  for (const candidate of esCandidates()) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // ignore unreadable candidates
    }
  }
  return 'es.exe' // resolved via PATH at spawn time
}

/** Candidate Everything.exe locations (same directories as es.exe). */
function everythingCandidates() {
  const dirs = esCandidates().map((es) => es.replace(/[\\/]es\.exe$/i, ''))
  return [...new Set(dirs.map((dir) => `${dir}\\Everything.exe`))]
}

/** First Everything.exe that exists on disk, else null. */
export function findEverythingExe() {
  for (const candidate of everythingCandidates()) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // ignore unreadable candidates
    }
  }
  return null
}

/** Run es.exe with the given args; returns stdout or a structured error. */
async function runEs(args, timeoutMs = ES_TIMEOUT_MS) {
  try {
    const { stdout } = await execFileAsync(findEs(), args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: ES_MAX_BUFFER,
    })
    return { stdout }
  } catch (error) {
    const code = /** @type {any} */ (error).code
    if (code === 'ENOENT') return { error: 'es-not-found' }
    if (code === 'ETIMEDOUT' || /** @type {any} */ (error).killed) return { error: 'es-timeout' }
    const stderr = /** @type {any} */ (error).stderr
    return { error: 'es-failed', detail: String(stderr ?? error?.message ?? error) }
  }
}

/** Spawn Everything headless (-startup) so es.exe has a backend to talk to. */
export async function startEverything() {
  const exe = findEverythingExe()
  if (!exe) return false
  try {
    await execFileAsync(exe, ['-startup'], { windowsHide: true, timeout: 10_000 })
    // Give the IPC server a moment to come up.
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    return true
  } catch {
    return false
  }
}

/** Probe whether the backend answers at all. */
export async function probeEverything() {
  const result = await runEs(['-n', '1', 'a'], 3_000)
  if (result.error) return { reachable: false, error: result.error, detail: result.detail }
  return { reachable: true }
}

/** True when an es.exe failure just means "Everything is not running". */
function looksLikeNotRunning(error) {
  if (error !== 'es-failed') return false
  const detail = /** @type {any} */ (error).detail
  return typeof detail === 'string' && /no instance of everything|not running|connection/i.test(detail)
}

// ───────────────────────────── query building ────────────────────────────

/**
 * Turn a user substring into an Everything search term.
 * Everything matches a bare term as a substring of the filename, so no
 * quoting is applied: wrapping in quotes changes the matching semantics
 * (phrase/whole word) and empirically breaks dotted queries such as
 * "package.json". Wildcard mode passes '*'/'?' through unchanged.
 */
export function buildSearchTerm(query) {
  const q = query.trim()
  if (q === '') return ''
  if (q.includes('*') || q.includes('?')) return q // expert wildcard mode
  return q.replace(/"/g, '') // strip stray quotes; Everything substring-matches the rest
}

/** Normalize a root for -path: absolute, backslash form. */
function normalizeRoot(root) {
  if (!root || root.trim() === '') return undefined
  const value = root.trim()
  // Resolve against the workspace/OS drive rules; keep it a plain absolute path.
  const resolved = value.replace(/\//g, '\\').replace(/\\+/g, '\\')
  return resolved.endsWith('\\') ? resolved.slice(0, -1) : resolved
}

/** Split a Windows path into segments, dropping empty and drive parts. */
function segmentsOf(p) {
  return p.split(/[\\/]/).filter((part) => part !== '' && !/^[A-Za-z]:$/.test(part))
}

/** Does the path pass through a noise directory? */
function hasNoiseSegment(p) {
  return segmentsOf(p).some((part) => NOISE_DIRS.has(part.toLowerCase()))
}

// ─────────────────────────────── ranking ─────────────────────────────────

/**
 * Rank hits like the GUI file tree: exact name match, then prefix, then
 * substring; shorter paths first; alpha as the final tie-break.
 */
export function rankHits(hits, needle) {
  const rank = (hit) => {
    const name = hit.name.toLowerCase()
    if (name === needle) return 0
    if (name.startsWith(needle)) return 1
    return 2
  }
  return [...hits].sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb) return ra - rb
    const da = segmentsOf(a.path).length
    const db = segmentsOf(b.path).length
    if (da !== db) return da - db
    if (a.name.toLowerCase() !== b.name.toLowerCase()) {
      return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1
    }
    return a.path < b.path ? -1 : 1
  })
}

// ─────────────────────────────── the tools ───────────────────────────────

/** One text content block (the only render shape these tools emit). */
function text(value) {
  return [{ type: 'text', text: value }]
}

/** Shared hit schema for both tools' outputs. */
const HIT_ITEM = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    name: { type: 'string', required: true },
    isDir: { type: 'boolean', required: true },
  },
}

/** The instant filename-search tool. */
export function everythingSearchTool() {
  return defineTool({
    name: 'everything_search',
    description:
      'Instant filename search backed by voidtools Everything (reads the NTFS MFT index — milliseconds, not a directory walk). ' +
      'Searches file/folder NAMES only (not contents). Use when you need to locate files or folders by name on this machine, ' +
      'especially inside large repos where a recursive walk would be slow. ' +
      'Pass root (an absolute Windows path) to scope the search to one folder tree; omit it to search the whole machine. ' +
      'Results are ranked exact-match first, then prefix, then substring. Content search is NOT included; use the grep tool for that.',
    parameters: {
      query: { type: 'string', required: true, description: 'Filename substring to find (case-insensitive). Wildcards * and ? pass through as Everything search syntax.' },
      root: { type: 'string', description: 'Optional absolute Windows folder path to restrict the search to (e.g. Z:\\Programming\\SmartQuestApp). Omit to search all indexed drives.' },
      limit: { type: 'integer', description: `Max results to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).` },
      skipNoise: { type: 'boolean', description: 'Drop node_modules/.git paths from results (default true).' },
      content: { type: 'boolean', description: 'Search file contents instead of names (requires Everything content indexing to be enabled; default false).' },
      caseSensitive: { type: 'boolean', description: 'Match case exactly (default false — Everything is case-insensitive).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          backend: { type: 'string', required: true },
          error: { type: 'string' },
          detail: { type: 'string' },
          query: { type: 'string', required: true },
          root: { type: 'string' },
          limit: { type: 'integer', required: true },
          count: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          elapsedMs: { type: 'integer', required: true },
          hint: { type: 'string' },
          hits: { type: 'array', required: true, items: HIT_ITEM },
        },
      },
      render: (_args, value) => {
        if (value.error) {
          const parts = [`[everything_search: ${value.error}]`]
          if (value.detail) parts.push('detail: ' + value.detail)
          if (value.hint) parts.push('hint: ' + value.hint)
          return text(parts.join('\n'))
        }
        const head = `${value.count} hit(s) in ${value.elapsedMs} ms${value.root ? ` under ${value.root}` : ' (whole machine)'}`
        const lines = value.hits.map((hit) => (hit.isDir ? hit.path + '\\' : hit.path))
        const tail = value.truncated ? `\n[truncated — showing first ${value.hits.length}]` : ''
        return text([head, ...lines, tail].join('\n'))
      },
    },
    async execute(args) {
      const started = Date.now()
      const query = String(args.query ?? '').trim()
      const limit = Math.min(Math.max(Number(args.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT)
      const skipNoise = args.skipNoise !== false
      const root = normalizeRoot(args.root)
      const failed = (error, detail) => ({
        backend: 'everything',
        error,
        ...(detail !== undefined && detail !== null ? { detail } : {}),
        query,
        ...(root !== undefined ? { root } : {}),
        limit,
        count: 0,
        truncated: false,
        elapsedMs: Date.now() - started,
        hint: 'Everything is unavailable — use the glob/grep tools for file search instead.',
        hits: [],
      })

      if (query === '') return failed('empty-query', 'query must not be blank')

      const term = args.content === true ? `content:${query.replace(/"/g, '')}` : buildSearchTerm(query)
      // Request headroom (4x) so post-ranking still fills the requested limit.
      const cap = Math.min(limit * 4, 500)
      const esArgs = ['-json', '-n', String(cap)]
      if (args.caseSensitive === true) esArgs.push('-i')
      if (root) esArgs.push('-path', root)
      esArgs.push(term)

      const result = await runEs(esArgs)
      // If Everything just is not running, try to start it once and retry.
      if (result.error === 'es-not-found' || looksLikeNotRunning(result)) {
        const started = await startEverything()
        if (started) {
          const retry = await runEs(esArgs)
          if (!retry.error) {
            result.stdout = retry.stdout
            result.error = undefined
          }
        }
      }
      if (result.error) return failed(result.error, result.detail)

      let rows
      const raw = (result.stdout ?? '').trim()
      if (raw === '') {
        rows = [] // no matches — es.exe prints nothing (not even "[]")
      } else {
        try {
          const parsed = JSON.parse(raw)
          rows = Array.isArray(parsed) ? parsed : []
        } catch {
          return failed('json-parse', 'es.exe returned unparseable output')
        }
      }

      const hits = []
      for (const row of rows) {
        if (typeof row?.filename !== 'string') continue
        const path = row.filename
        const isDir = path.endsWith('\\') || /folder/i.test(String(row.type ?? ''))
        if (isDir) continue // the GUI/agent tools target files; folders found via path prefix anyway
        const name = path.split(/[\\/]/).pop() ?? path
        if (skipNoise && hasNoiseSegment(path)) continue
        hits.push({ path, name, isDir })
        if (hits.length >= limit) break
      }

      const ranked = rankHits(hits, query.toLowerCase()).slice(0, limit)
      return {
        backend: 'everything',
        query,
        ...(root !== undefined ? { root } : {}),
        limit,
        count: ranked.length,
        truncated: ranked.length < rows.length ? false : hits.length >= limit || rows.length >= cap,
        elapsedMs: Date.now() - started,
        ...(args.content === true ? { hint: 'content search only sees files covered by Everything content indexing' } : {}),
        hits: ranked,
      }
    },
  })
}

/** The backend-diagnostic tool. */
export function everythingStatusTool() {
  return defineTool({
    name: 'everything_status',
    description:
      'Report whether the Everything search backend is usable: where es.exe was found, whether the Everything process is reachable, and what to do if not. ' +
      'Use when everything_search returns an error.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          backend: { type: 'string', required: true },
          esPath: { type: 'string', required: true },
          reachable: { type: 'boolean', required: true },
          error: { type: 'string' },
          detail: { type: 'string' },
          hint: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const lines = [
          `backend: ${value.backend}`,
          `esPath: ${value.esPath}`,
          `reachable: ${value.reachable}`,
        ]
        if (value.error) lines.push('error: ' + value.error)
        if (value.detail) lines.push('detail: ' + value.detail)
        if (value.hint) lines.push('hint: ' + value.hint)
        return text(lines.join('\n'))
      },
    },
    async execute() {
      const esPath = findEs()
      let probe = await probeEverything()
      let autoStarted = false
      // If Everything is installed but not running, start it once and re-probe.
      if (!probe.reachable && probe.error !== 'es-not-found' && findEverythingExe()) {
        autoStarted = await startEverything()
        if (autoStarted) probe = await probeEverything()
      }
      const hint = probe.reachable
        ? autoStarted
          ? 'Everything was not running — started it; everything_search is now ready.'
          : 'Everything is ready — everything_search will be instant.'
        : probe.error === 'es-not-found'
          ? 'es.exe not found — install Everything from voidtools.com and put es.exe beside Everything.exe, or set EVERYTHING_ES.'
          : 'Everything is not running or not answering — start Everything.exe (it stays in the tray and indexes in seconds).'
      return {
        backend: 'everything',
        esPath,
        reachable: probe.reachable,
        ...(probe.reachable || probe.error === undefined ? {} : { error: probe.error }),
        ...(probe.detail !== undefined && probe.detail !== null ? { detail: probe.detail } : {}),
        hint,
      }
    },
  })
}

// ─────────────────────────────── plugin mount ─────────────────────────────

/**
 * Mount the tools and the agent announcement.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host plugin context.
 */
export function apply(ctx) {
  ctx.effect(
    () => {
      const disposers = [everythingSearchTool(), everythingStatusTool()].map((tool) =>
        ctx.tools.register(tool),
      )
      return () => {
        for (const dispose of disposers) dispose()
      }
    },
    'dsh-everything-search: tools',
  )
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'plugin:dsh-everything-search',
        order: SECTION_ORDER,
        text: EVERYTHING_GUIDANCE,
      }),
    'dsh-everything-search: prompt',
  )
}
