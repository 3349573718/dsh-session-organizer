// dsh-session-organizer — 本地 HTTP API（供客户端「会话清理」面板调用）
//
// 只监听回环 + 同源，避免网页被跨站触发删除。
// 真正的删除/回滚由 ps/dsh-session-cleanup.ps1 经计划任务在 DSH 退出后离线执行，
// 本文件负责：会话清点、删除预览、备份列表、最近一次结果，以及派发 helper。
import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.dirname(HERE)
const PS1_CANDIDATES = [
  path.join(PKG_ROOT, 'ps', 'dsh-session-cleanup.ps1'),
  path.join(HERE, 'ps', 'dsh-session-cleanup.ps1'),
]
const BASE = '/dsh-session-organizer'
const MAX_BODY = 64 * 1024
const MAX_BATCH = 500
const MAX_PREVIEW_ENTRIES = 5000
const SID_RE = /^session-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const archiveHeaderCache = new Map()
let instanceCache = { at: 0, value: { count: 0, pids: [], multiple: false, unknown: true } }

// 检测同一台机器上正在运行的 DSH 主进程数量（排除 Electron 的 --type= 子进程）。
// 多开时 workspace.json 是后写覆盖先写，删除会话可能被另一个 DSH 实例写回，因此直接拒绝。
function queryDshInstances(force) {
  if (!force && Date.now() - instanceCache.at < 5000) return Promise.resolve(instanceCache.value)
  if (process.platform !== 'win32') return Promise.resolve({ count: 0, pids: [], multiple: false, unknown: true })
  return new Promise((resolve) => {
    const ps = "$ProgressPreference='SilentlyContinue';$p=@(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like '*DeepSeek Harness*' }); @{count=$p.Count;pids=@($p | ForEach-Object { [int]$_.Id })} | ConvertTo-Json -Compress"
    let done = false
    const finish = (val) => {
      if (done) return
      done = true
      instanceCache = { at: Date.now(), value: val }
      resolve(val)
    }
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { timeout: 5000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
        if (err) { finish({ count: 0, pids: [], multiple: false, unknown: true }); return }
        try {
          const j = JSON.parse(String(stdout || '').trim())
          const pids = Array.isArray(j.pids) ? j.pids : (j.pids ? [j.pids] : [])
          const count = Number(j.count) || pids.length
          finish({ count, pids, multiple: count > 1, unknown: false })
        } catch {
          finish({ count: 0, pids: [], multiple: false, unknown: true })
        }
      })
    } catch {
      finish({ count: 0, pids: [], multiple: false, unknown: true })
    }
  })
}

function currentIdFromBody(value) {
  return value && typeof value.currentSessionId === 'string' ? value.currentSessionId.trim() : ''
}

function multipleDshMessage(instances) {
  return '检测到 ' + (instances && instances.count || 2) + ' 个 DSH 主进程正在运行；同时操作同一 profile 可能导致 workspace.json 后写覆盖先写。请先关闭多余的 DSH 窗口，只保留当前一个后再试。'
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

// 只流式解压会话存档开头的第一行（session 头），尽快拿到 origin / parentSession。
// DSH 的子代理会话头里带有 parentSession，是判断“这些条目属于同一个会话”的最可靠依据。
function readArchiveHeader(file) {
  let st
  try { st = fs.statSync(file) } catch { return Promise.resolve(null) }
  const key = file + '|' + st.mtimeMs + '|' + st.size
  if (archiveHeaderCache.has(key)) return Promise.resolve(archiveHeaderCache.get(key))
  if (typeof zlib.createZstdDecompress !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    let done = false
    let text = ''
    let rs
    let zs
    const finish = (val, cache) => {
      if (done) return
      done = true
      try { if (rs) rs.destroy() } catch { /* closed */ }
      try { if (zs) zs.destroy() } catch { /* closed */ }
      if (cache && val) {
        if (archiveHeaderCache.size > 2000) archiveHeaderCache.clear()
        archiveHeaderCache.set(key, val)
      }
      resolve(val)
    }
    try {
      rs = fs.createReadStream(file, { start: 0, end: Math.min(st.size - 1, 128 * 1024) })
      zs = zlib.createZstdDecompress()
    } catch { finish(null, false); return }
    zs.on('data', (chunk) => {
      text += chunk.toString('utf8')
      const nl = text.indexOf('\n')
      if (nl >= 0) {
        try { finish(JSON.parse(text.slice(0, nl)), true) } catch { finish(null, false) }
      } else if (text.length > 200000) {
        try { finish(JSON.parse(text), true) } catch { finish(null, false) }
      }
    })
    zs.on('end', () => {
      if (!done) {
        try { finish(JSON.parse(text.split('\n')[0]), true) } catch { finish(null, false) }
      }
    })
    zs.on('error', () => finish(null, false))
    rs.on('error', () => finish(null, false))
    rs.pipe(zs)
  })
}

async function readArchiveMeta(dirs) {
  for (const d of dirs) {
    const f = path.join(d, 'session.v4.jsonl.zstd')
    try { if (!fs.statSync(f).isFile()) continue } catch { continue }
    const h = await readArchiveHeader(f)
    if (h && typeof h === 'object') {
      return {
        origin: typeof h.origin === 'string' ? h.origin : '',
        parentSessionId: typeof h.parentSession === 'string' ? canonSid(h.parentSession) : null,
        delegationDepth: Number(h.delegationDepth) || 0,
      }
    }
  }
  return { origin: '', parentSessionId: null, delegationDepth: 0 }
}

function isLoopbackHostname(hn) {
  const h = String(hn || '').toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  if (!h) return false
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1' || h === '::ffff:127.0.0.1') return true
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!m) return false
  return m.slice(1).every((s) => Number(s) >= 0 && Number(s) <= 255)
}

function findFile(candidates) {
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return p } catch { /* miss */ }
  }
  return undefined
}

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'"
}

function psEncodedArgs(body) {
  const prelude = '$ProgressPreference="SilentlyContinue";[Console]::OutputEncoding=[Text.Encoding]::UTF8;'
  const text = prelude + body
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(text, 'utf16le').toString('base64')]
}

function extractLastJson(text) {
  const s = text || ''
  let last
  let from = 0
  for (;;) {
    const start = s.indexOf('{', from)
    if (start < 0) return last
    let depth = 0
    let inStr = false
    let esc = false
    for (let i = start; i < s.length; i += 1) {
      const c = s[i]
      if (inStr) {
        if (esc) esc = false
        else if (c === '\\') esc = true
        else if (c === '"') inStr = false
        continue
      }
      if (c === '"') { inStr = true; continue }
      if (c === '{') depth += 1
      else if (c === '}') {
        depth -= 1
        if (depth === 0) {
          try { last = JSON.parse(s.slice(start, i + 1)) } catch { /* 继续找 */ }
          from = i + 1
          break
        }
      }
      if (i === s.length - 1) return last
    }
  }
}

function runPs1(argv, timeoutMs) {
  return new Promise((resolve) => {
    const ps1 = findFile(PS1_CANDIDATES)
    if (!ps1) {
      resolve({ ok: false, error: 'ps1-not-found', searched: PS1_CANDIDATES })
      return
    }
    const full = psEncodedArgs('& ' + psQuote(ps1) + ' ' + argv.join(' '))
    let child
    try {
      child = spawn('powershell.exe', full, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ ok: false, error: 'spawn-failed', detail: String(e && e.message) })
      return
    }
    let out = ''
    let err = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill() } catch { /* 已退出 */ }
      resolve({ ok: false, error: 'timeout', timeoutMs, stdout: out.slice(-2000), stderr: err.slice(-2000) })
    }, timeoutMs)
    child.stdout.on('data', (d) => { out += d.toString('utf8') })
    child.stderr.on('data', (d) => { err += d.toString('utf8') })
    child.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ ok: false, error: 'spawn-error', detail: String(e && e.message) })
    })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      const parsed = extractLastJson(out)
      if (parsed) {
        parsed.exitCode = code
        if (!parsed.ok && err.trim()) parsed.stderr = err.trim().slice(0, 1500)
        resolve(parsed)
      } else {
        resolve({ ok: false, error: 'bad-json', exitCode: code, stdout: out.slice(-2500), stderr: err.slice(-2500) })
      }
    })
  })
}

function dirStats(root) {
  let bytes = 0
  let files = 0
  let newest = 0
  const stack = [root]
  while (stack.length) {
    const cur = stack.pop()
    let ents
    try { ents = fs.readdirSync(cur, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      const full = path.join(cur, e.name)
      if (e.isDirectory()) { stack.push(full); continue }
      try {
        const st = fs.statSync(full)
        if (st.isFile()) files += 1
        bytes += st.size
        if (st.mtimeMs > newest) newest = st.mtimeMs
      } catch { /* skip */ }
    }
  }
  return { bytes, files, newest }
}

function scanTree(root) {
  const entries = []
  let bytes = 0
  let fileCount = 0
  let dirCount = 0
  let total = 0
  let truncated = false
  const walk = (dir, relBase) => {
    let ents
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    ents.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
    for (const e of ents) {
      const full = path.join(dir, e.name)
      const rel = relBase ? relBase + '/' + e.name : e.name
      total += 1
      if (e.isDirectory()) {
        dirCount += 1
        if (entries.length < MAX_PREVIEW_ENTRIES) entries.push({ rel, type: 'dir', size: 0, mtime: 0 })
        else truncated = true
        walk(full, rel)
      } else {
        let st
        try { st = fs.statSync(full) } catch { continue }
        fileCount += 1
        bytes += st.size
        if (e.isFile()) {
          if (entries.length < MAX_PREVIEW_ENTRIES) entries.push({ rel, type: 'file', size: st.size, mtime: st.mtimeMs })
          else truncated = true
        } else {
          if (entries.length < MAX_PREVIEW_ENTRIES) entries.push({ rel, type: 'other', size: st.size, mtime: st.mtimeMs })
          else truncated = true
        }
      }
    }
  }
  walk(root, '')
  return { entries, bytes, fileCount, dirCount, total, truncated }
}

function canonSid(name) {
  const s = String(name || '')
  if (SID_RE.test(s)) return s
  if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s)) return 'session-' + s
  return null
}

function readWorkspace(home) {
  const ws = readJson(path.join(home, 'storages', 'workspace.json'))
  if (!ws) return { ok: false, owner: new Map(), workspaces: [], archived: new Set(), pinned: new Set() }
  const owner = new Map()
  const workspaces = []
  const g = ws.global || {}
  const archived = new Set(Array.isArray(g.archivedSessionIds) ? g.archivedSessionIds : [])
  const pinned = new Set(Array.isArray(g.pinnedSessionIds) ? g.pinnedSessionIds : [])
  const tables = (ws.tables && ws.tables.workspaces) || {}
  for (const key of Object.keys(tables)) {
    const w = tables[key] || {}
    const title = typeof w.title === 'string' && w.title ? w.title : key
    const id = w.id || key
    const ids = Array.isArray(w.sessionIds) ? w.sessionIds : []
    workspaces.push({ id, title, sessionIds: ids.slice() })
    for (const sid of ids) {
      if (!owner.has(sid)) owner.set(sid, { workspaceId: id, workspaceTitle: title })
    }
  }
  return { ok: true, owner, workspaces, archived, pinned }
}

function readProjCache(home, sid) {
  const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  const bare = sid.replace(/^session-/, '')
  const candidates = [path.join(pcDir, sid + '.json'), path.join(pcDir, bare + '.json')]
  for (const f of candidates) {
    try {
      if (!fs.statSync(f).isFile()) continue
    } catch { continue }
    const j = readJson(f)
    const rows = (j && j.record && j.record.rows) || {}
    const title = (rows.title && rows.title.val) || (rows.titleInput && rows.titleInput.val && rows.titleInput.val.first && rows.titleInput.val.first.text) || ''
    const ident = (j && j.record && j.record.identity) || {}
    const subIdentity = rows.subagent && rows.subagent.val && rows.subagent.val.identity
    const catalogHead = rows.subagentCatalog && rows.subagentCatalog.val && rows.subagentCatalog.val.head && rows.subagentCatalog.val.head.values
    const catalogChildren = Array.isArray(catalogHead)
      ? catalogHead.map((e) => (e && e.childId ? canonSid(e.childId) : null)).filter(Boolean)
      : []
    return {
      file: f,
      size: (() => { try { return fs.statSync(f).size } catch { return 0 } })(),
      title: typeof title === 'string' ? title : '',
      createdAt: Number(ident.createdAt) || 0,
      cwd: typeof ident.cwd === 'string' ? ident.cwd : '',
      isSubagent: Boolean(subIdentity),
      subagentLabel: (subIdentity && typeof subIdentity.label === 'string') ? subIdentity.label : '',
      subagentMode: (subIdentity && typeof subIdentity.mode === 'string') ? subIdentity.mode : '',
      catalogChildren,
    }
  }
  return null
}

function findSessionDirs(home, sid) {
  const out = []
  const root = path.join(home, 'sessions')
  const bare = sid.replace(/^session-/, '')
  let slugs
  try { slugs = fs.readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const s of slugs) {
    if (!s.isDirectory()) continue
    for (const name of [sid, bare]) {
      const cand = path.join(root, s.name, name)
      try {
        if (fs.statSync(cand).isDirectory()) {
          out.push(cand)
          break
        }
      } catch { /* miss */ }
    }
  }
  return out
}

function listSearchCache(home) {
  const dir = path.join(home, 'cache', 'session-search')
  const files = []
  let bytes = 0
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile()) continue
      const full = path.join(dir, e.name)
      try {
        const st = fs.statSync(full)
        files.push({ name: e.name, size: st.size })
        bytes += st.size
      } catch { /* skip */ }
    }
  } catch { /* 无缓存目录 */ }
  return { dir, exists: fs.existsSync(dir), files, bytes }
}

async function listSessions(home, rootDir, pluginRegistry) {
  const wsInfo = readWorkspace(home)
  const owner = wsInfo.owner
  const ids = new Set(owner.keys())
  const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  try {
    for (const f of fs.readdirSync(pcDir)) {
      if (!f.endsWith('.json')) continue
      const sid = canonSid(f.slice(0, -5))
      if (sid) ids.add(sid)
    }
  } catch { /* 无 projcache */ }
  const sessRoot = path.join(home, 'sessions')
  try {
    for (const slug of fs.readdirSync(sessRoot, { withFileTypes: true })) {
      if (!slug.isDirectory()) continue
      let subs = []
      try { subs = fs.readdirSync(path.join(sessRoot, slug.name), { withFileTypes: true }) } catch { continue }
      for (const d of subs) {
        if (!d.isDirectory()) continue
        const sid = canonSid(d.name)
        if (sid) ids.add(sid)
      }
    }
  } catch { /* 无 sessions */ }
  if (pluginRegistry && pluginRegistry.sessions) {
    for (const sid of Object.keys(pluginRegistry.sessions)) if (SID_RE.test(sid)) ids.add(sid)
  }

  const base = []
  const catalogParent = new Map()
  for (const sid of ids) {
    const info = (pluginRegistry && pluginRegistry.sessions && pluginRegistry.sessions[sid]) || null
    const ownerInfo = owner.get(sid) || null
    const pc = readProjCache(home, sid)
    if (pc && pc.catalogChildren.length) {
      for (const childId of pc.catalogChildren) catalogParent.set(childId.toLowerCase(), sid)
    }
    const dirs = findSessionDirs(home, sid)
    const archive = await readArchiveMeta(dirs)
    let dshBytes = 0
    let dshFiles = 0
    let newest = 0
    for (const d of dirs) {
      const st = dirStats(d)
      dshBytes += st.bytes
      dshFiles += st.files
      if (st.newest > newest) newest = st.newest
    }
    let folderExists = false
    let folderBytes = 0
    let folderFiles = 0
    let folderNewest = 0
    if (info && info.folder) {
      try {
        if (fs.statSync(info.folder).isDirectory()) {
          folderExists = true
          const st = dirStats(info.folder)
          folderBytes = st.bytes
          folderFiles = st.files
          folderNewest = st.newest
        }
      } catch { /* 文件夹可能已被移走 */ }
    }
    if (pc) {
      if (pc.size) dshBytes += pc.size
      if (pc.createdAt > newest) newest = pc.createdAt
    }
    if (folderNewest > newest) newest = folderNewest
    const createdAt = (info && Number(info.createdAt)) || (pc && pc.createdAt) || 0
    let parentSessionId = archive.parentSessionId || catalogParent.get(sid.toLowerCase()) || null
    if (parentSessionId && parentSessionId.toLowerCase() === sid.toLowerCase()) parentSessionId = null
    const isSubagent = Boolean(
      (pc && pc.isSubagent) ||
      archive.origin === 'subagent' ||
      Boolean(parentSessionId) ||
      catalogParent.has(sid.toLowerCase())
    )
    const subagentLabel = (pc && pc.subagentLabel) || ''
    const title = isSubagent
      ? (subagentLabel || (pc && pc.title) || (info && info.title) || '（未命名）')
      : ((info && typeof info.title === 'string' && info.title) || (pc && pc.title) || '（未命名）')
    const ownBytes = folderBytes + dshBytes
    base.push({
      id: sid,
      shortId: sid.replace(/^session-/, '').slice(0, 8),
      title,
      cwd: (info && info.cwd) || (pc && pc.cwd) || '',
      workspace: ownerInfo ? ownerInfo.workspaceTitle : '（未登记）',
      workspaceId: ownerInfo ? ownerInfo.workspaceId : null,
      workspaceKey: (info && info.workspaceKey) || '',
      registered: Boolean(ownerInfo),
      archived: wsInfo.archived.has(sid),
      pinned: wsInfo.pinned.has(sid),
      hasLog: dirs.length > 0,
      hasProjCache: Boolean(pc),
      projCacheFile: pc ? pc.file : null,
      projCacheSize: pc ? pc.size : 0,
      sessionDirPaths: dirs.slice(),
      hasFolder: folderExists,
      folder: (info && info.folder) || null,
      aliases: (info && Array.isArray(info.aliases)) ? info.aliases : [],
      folderBytes,
      folderFiles,
      dshBytes,
      dshFiles,
      sizeBytes: ownBytes,
      ownBytes,
      createdAt,
      lastWrite: newest,
      isSubagent,
      subagentLabel,
      subagentMode: (pc && pc.subagentMode) || '',
      parentSessionId,
      delegationDepth: archive.delegationDepth || (isSubagent ? 1 : 0),
      orphan: false,
      childCount: 0,
      subagentCount: 0,
      subagentBytes: 0,
      subagentSearch: '',
    })
  }

  const byId = new Map(base.map((r) => [r.id, r]))
  const kids = new Map()
  for (const r of base) {
    if (!r.isSubagent) continue
    let pid = r.parentSessionId
    if (pid && !byId.has(pid)) {
      const alt = canonSid(pid)
      if (alt && byId.has(alt)) pid = alt
    }
    const parent = pid ? byId.get(pid) : null
    if (parent) {
      r.parentSessionId = parent.id
      if (!kids.has(parent.id)) kids.set(parent.id, [])
      kids.get(parent.id).push(r)
    } else {
      r.orphan = true
    }
  }

  // 递归统计每个会话会连带清理的全部子代理（含多层子代理）
  for (const r of base) {
    const desc = []
    const seen = new Set([r.id])
    const stack = (kids.get(r.id) || []).slice()
    while (stack.length) {
      const c = stack.pop()
      if (!c || seen.has(c.id)) continue
      seen.add(c.id)
      desc.push(c)
      for (const g of (kids.get(c.id) || [])) stack.push(g)
    }
    r.childCount = (kids.get(r.id) || []).length
    r.subagentCount = desc.length
    r.subagentBytes = desc.reduce((s, c) => s + (Number(c.ownBytes) || 0), 0)
    r.sizeBytes = (Number(r.ownBytes) || 0) + r.subagentBytes
    r.subagentSearch = desc
      .map((c) => [c.subagentLabel, c.title, c.shortId].filter(Boolean).join(' '))
      .join(' ')
      .slice(0, 30000)
  }

  // 左侧主列表只展示“根会话”和父会话已缺失的孤儿；子代理收进父会话，避免同一会话显示成十几二十行。
  const rows = base.filter((r) => !r.isSubagent || r.orphan)
  rows.sort((a, b) => {
    // 先按工作区分组，同组按创建时间新到旧
    const wa = String(a.workspace || '')
    const wb = String(b.workspace || '')
    if (wa !== wb) {
      if (wa === '（未登记）') return 1
      if (wb === '（未登记）') return -1
      return wa.localeCompare(wb, 'zh-CN')
    }
    return (b.createdAt - a.createdAt) || (b.lastWrite - a.lastWrite) || a.id.localeCompare(b.id)
  })
  return { rows, allRows: base, wsInfo, byId, kids }
}

function expandSelection(requestedIds, allRows) {
  const byId = new Map((allRows || []).map((r) => [r.id, r]))
  const kids = new Map()
  for (const r of (allRows || [])) {
    if (r.isSubagent && r.parentSessionId && byId.has(r.parentSessionId)) {
      if (!kids.has(r.parentSessionId)) kids.set(r.parentSessionId, [])
      kids.get(r.parentSessionId).push(r)
    }
  }
  const expanded = []
  const seen = new Set()
  const groups = []
  const rootBySid = new Map()
  for (const raw of (requestedIds || [])) {
    const rid = canonSid(raw)
    if (!rid) continue
    const group = { rootId: rid, rootExists: byId.has(rid), childCount: 0, childIds: [] }
    const queue = [rid]
    let first = true
    while (queue.length) {
      const id = queue.shift()
      const key = id.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const row = byId.get(id)
      if (row) {
        expanded.push(id)
        if (!first) {
          group.childIds.push(id)
          rootBySid.set(id, rid)
        }
      }
      first = false
      const children = kids.get(id) || []
      children.sort((a, b) => (a.createdAt - b.createdAt) || a.id.localeCompare(b.id))
      for (const c of children) queue.push(c.id)
    }
    group.childCount = group.childIds.length
    groups.push(group)
  }
  return { expanded, groups, rootBySid }
}

function buildPreview(home, rootDir, pluginRegistry, sid, meta) {
  const wsInfo = (meta && meta.wsInfo) || readWorkspace(home)
  const info = (pluginRegistry && pluginRegistry.sessions && pluginRegistry.sessions[sid]) || null
  const ownerInfo = wsInfo.owner.get(sid) || null
  const row = meta && meta.byId ? meta.byId.get(sid) : null
  const pc = row
    ? (row.projCacheFile ? { file: row.projCacheFile, size: row.projCacheSize || 0 } : null)
    : readProjCache(home, sid)
  const dirs = (row && Array.isArray(row.sessionDirPaths)) ? row.sessionDirPaths : findSessionDirs(home, sid)

  const folderPath = (info && info.folder) || null
  let folder = { path: folderPath, exists: false, entries: [], bytes: 0, fileCount: 0, dirCount: 0, truncated: false }
  if (folderPath) {
    try {
      if (fs.statSync(folderPath).isDirectory()) {
        const tree = scanTree(folderPath)
        folder = Object.assign({ path: folderPath, exists: true }, tree)
      }
    } catch { /* 缺失 */ }
  }

  // 会话专属文件夹的上一层 = 该会话所属工作区文件夹（真实产物常常直接放在这一层）
  let workspaceFolder = {
    path: null, exists: false, entries: [], bytes: 0, fileCount: 0, dirCount: 0, truncated: false,
    owners: [], otherSessions: [], exclusive: false, canCleanup: false,
    unownedEntries: [], unownedCount: 0, cleanupBlockReason: '',
  }
  if (folderPath) {
    try {
      const parent = path.dirname(folderPath)
      const rootResolved = path.resolve(rootDir).toLowerCase()
      if (parent && path.resolve(parent).toLowerCase() !== rootResolved && isInsideOrEqual(parent, rootDir) && fs.statSync(parent).isDirectory()) {
        const wtree = scanTree(parent)
        workspaceFolder = Object.assign({ path: parent, exists: true }, wtree, {
          owners: [], otherSessions: [], exclusive: false, canCleanup: false,
          unownedEntries: [], unownedCount: 0, cleanupBlockReason: '',
        })
        // 统计注册表里还有哪些会话的专属文件夹/旧壳位于这个工作区文件夹内
        const owners = new Set()
        if (pluginRegistry && pluginRegistry.sessions) {
          for (const [otherSid, otherInfo] of Object.entries(pluginRegistry.sessions)) {
            if (!otherInfo) continue
            const paths = []
            if (otherInfo.folder) paths.push(otherInfo.folder)
            if (Array.isArray(otherInfo.aliases)) for (const a of otherInfo.aliases) if (a) paths.push(a)
            if (paths.some((p) => isInsideOrEqual(p, parent))) owners.add(otherSid)
          }
        }
        const ownerList = Array.from(owners)
        const parentResolved = path.resolve(parent)
        const directAllowed = new Set()
        const addDirectAllowed = (p) => {
          try {
            const full = path.resolve(p)
            if (path.dirname(full).toLowerCase() === parentResolved.toLowerCase()) directAllowed.add(full.toLowerCase())
          } catch { /* ignore */ }
        }
        for (const ownerSid of ownerList) {
          const oi = pluginRegistry && pluginRegistry.sessions ? pluginRegistry.sessions[ownerSid] : null
          if (!oi) continue
          if (oi.folder) addDirectAllowed(oi.folder)
          if (Array.isArray(oi.aliases)) for (const a of oi.aliases) if (a) addDirectAllowed(a)
        }
        // 保守策略：工作区文件夹这一层的每个顶层条目，都必须正好是所选会话登记过的专属文件夹/旧壳；
        // 任何未登记文件、直接放在工作区层的产物、未登记会话目录都算「未归属内容」，禁止整夹清理。
        let topNames = []
        try { topNames = fs.readdirSync(parent) } catch { topNames = [] }
        const unowned = topNames.filter((name) => !directAllowed.has(path.resolve(parent, name).toLowerCase())).sort((a, b) => a.localeCompare(b, 'zh-CN'))
        const targetSet = (meta && meta.targetSids) || null
        const others = ownerList.filter((ownerSid) => !(targetSet && targetSet.has(String(ownerSid).toLowerCase())))
        const allOwnersSelected = Boolean(targetSet && ownerList.length > 0 && ownerList.every((ownerSid) => targetSet.has(String(ownerSid).toLowerCase())))
        workspaceFolder.owners = ownerList
        workspaceFolder.otherSessions = others.map((ownerSid) => ({
          id: ownerSid,
          title: (pluginRegistry.sessions[ownerSid] && pluginRegistry.sessions[ownerSid].title) || '（未命名）',
        }))
        workspaceFolder.unownedEntries = unowned.slice(0, 100)
        workspaceFolder.unownedCount = unowned.length
        workspaceFolder.exclusive = ownerList.length > 0 && others.length === 0 && unowned.length === 0
        workspaceFolder.canCleanup = Boolean(workspaceFolder.exclusive && allOwnersSelected)
        if (!workspaceFolder.canCleanup) {
          if (unowned.length > 0) workspaceFolder.cleanupBlockReason = 'unowned-entries'
          else if (others.length > 0) workspaceFolder.cleanupBlockReason = 'other-sessions'
          else if (!ownerList.length) workspaceFolder.cleanupBlockReason = 'no-owner'
          else if (!allOwnersSelected) workspaceFolder.cleanupBlockReason = 'not-selected'
          else workspaceFolder.cleanupBlockReason = 'unknown'
        }
      }
    } catch { /* 无工作区父目录或不可读 */ }
  }

  const sessionDirs = dirs.map((d) => {
    const tree = scanTree(d)
    return {
      path: d,
      bytes: tree.bytes,
      fileCount: tree.fileCount,
      entries: tree.entries.slice(0, 200),
      truncated: tree.truncated || tree.total > 200,
    }
  })

  const aliases = []
  const aliasTrees = []
  if (info && Array.isArray(info.aliases)) {
    for (const a of info.aliases) {
      try {
        if (!fs.existsSync(a)) continue
        const ast = fs.statSync(a)
        if (!ast.isDirectory()) continue
        aliases.push(a)
        const tree = scanTree(a)
        aliasTrees.push(Object.assign({ path: a, exists: true }, tree))
      } catch { /* skip */ }
    }
  }

  const hasAnyData = folder.exists || sessionDirs.length > 0 || Boolean(pc) || Boolean(ownerInfo) || Boolean(info)
  const fallbackTitle = (info && info.title) || (pc && pc.subagentLabel) || (pc && pc.title) || '（未命名）'
  return {
    ok: true,
    sessionId: sid,
    title: (row && row.title) || fallbackTitle,
    workspace: ownerInfo ? ownerInfo.workspaceTitle : '（未登记）',
    isSubagent: row ? Boolean(row.isSubagent) : Boolean(pc && pc.isSubagent),
    subagentLabel: row ? (row.subagentLabel || '') : ((pc && pc.subagentLabel) || ''),
    parentSessionId: row ? (row.parentSessionId || null) : null,
    delegationDepth: row ? (row.delegationDepth || 0) : 0,
    rootSessionId: (meta && meta.rootBySid && meta.rootBySid.get(sid)) || sid,
    folder,
    workspaceFolder,
    aliases,
    aliasTrees,
    dsh: {
      sessionDirs,
      projCache: pc ? [{ path: pc.file, size: pc.size }] : [],
      workspace: ownerInfo
        ? { found: true, workspaceId: ownerInfo.workspaceId, workspaceTitle: ownerInfo.workspaceTitle, archived: wsInfo.archived.has(sid), pinned: wsInfo.pinned.has(sid) }
        : { found: false },
      searchCache: listSearchCache(home),
      registry: info ? { found: true, path: path.join(rootDir, '.registry.json'), folder: info.folder || null } : { found: false, path: path.join(rootDir, '.registry.json') },
    },
    hasAnyData,
  }
}

function collectSessionIds(value) {
  const raw = Array.isArray(value.sessionIds)
    ? value.sessionIds
    : (value.sessionId ? [value.sessionId] : [])
  const out = []
  const seen = new Set()
  for (const item of raw) {
    const sid = String(item || '').trim()
    if (!SID_RE.test(sid)) return { error: 'bad-session-id', bad: sid }
    const key = sid.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(sid)
  }
  if (!out.length) return { error: 'missing-session-id', ids: [] }
  if (out.length > MAX_BATCH) return { error: 'too-many-sessions', ids: out }
  return { ids: out }
}

// ---------------------------------------------------------------- 文件内容只读预览

const MAX_TEXT_PREVIEW = 240000
const MAX_ARCHIVE_COMPRESSED = 80 * 1024 * 1024
const MAX_ARCHIVE_OUTPUT = 220000
const MAX_IMAGE_PREVIEW = 8 * 1024 * 1024
const IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
}

function isInsideOrEqual(child, parent) {
  const c = path.resolve(child).toLowerCase()
  const p = path.resolve(parent).toLowerCase().replace(/[\\/]+$/, '')
  return c === p || c.startsWith(p + path.sep)
}

function looksBinary(buf) {
  if (!buf || !buf.length) return false
  let nul = 0
  const limit = Math.min(buf.length, 4096)
  for (let i = 0; i < limit; i++) {
    const b = buf[i]
    if (b === 0) nul++
  }
  return nul > 0
}

function clipText(s, n) {
  s = String(s == null ? '' : s)
  return s.length > n ? s.slice(0, n) + ' …（截断）' : s
}

// 把 DSH 的 .jsonl.zstd 会话存档逐帧解开（DSH 每个/每批记录是一个独立 zstd 帧）
function splitZstdFrames(buf) {
  const frames = []
  let p = 0
  while (p + 4 <= buf.length) {
    if (buf.readUInt32LE(p) !== 0xFD2FB528) break
    const start = p
    p += 4
    if (p >= buf.length) throw new Error('truncated frame header')
    const fhd = buf[p++]
    const fcsFlag = fhd >>> 6
    const single = (fhd >>> 5) & 1
    const checksum = (fhd >>> 2) & 1
    const dictFlag = fhd & 3
    if (!single) p += 1
    p += [0, 1, 2, 4][dictFlag]
    p += fcsFlag === 0 ? (single ? 1 : 0) : (fcsFlag === 1 ? 2 : (fcsFlag === 2 ? 4 : 8))
    if (p > buf.length) throw new Error('truncated frame header')
    let last = 0
    while (!last) {
      if (p + 3 > buf.length) throw new Error('truncated block header')
      const h = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)
      p += 3
      last = h & 1
      const bt = (h >>> 1) & 3
      const bs = h >>> 3
      if (bt === 3) throw new Error('reserved block type')
      p += bt === 1 ? 1 : bs
      if (p > buf.length) throw new Error('truncated block body')
    }
    if (checksum) {
      p += 4
      if (p > buf.length) throw new Error('truncated checksum')
    }
    frames.push(buf.subarray(start, p))
  }
  return { frames, consumed: p, complete: p === buf.length }
}

function contentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    if ((item.type === 'text' || item.type === 'input_text') && typeof item.text === 'string') parts.push(item.text)
  }
  return parts.join('\n')
}

function formatArchiveTime(ms) {
  const n = Number(ms)
  if (!n) return ''
  try {
    const d = new Date(n)
    const p = (x) => String(x).padStart(2, '0')
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  } catch { return String(ms) }
}

function buildArchivePreview(buf) {
  let split = null
  let fallbackError = ''
  try { split = splitZstdFrames(buf) } catch (e) { fallbackError = String(e && e.message || e) }
  let frames = split && split.frames && split.frames.length ? split.frames : []
  if (!frames.length) {
    // 兼容只有单个 zstd 帧或非标准封装的旧文件
    try {
      const text = zlib.zstdDecompressSync(buf).toString('utf8')
      frames = [text]
    } catch (e) {
      return {
        kind: 'binary',
        note: '无法解压该会话存档为可读文本（' + (fallbackError || (e && e.message) || '未知错误') + '）。文件仍会被完整清理与备份。',
      }
    }
  }
  const out = []
  let chars = 0
  let records = 0
  let shown = 0
  let truncated = false
  let title = ''
  let headerInfo = ''
  const maxFrames = Math.min(frames.length, 3000)
  for (let fi = 0; fi < maxFrames && !truncated; fi++) {
    let text
    try {
      text = typeof frames[fi] === 'string' ? frames[fi] : zlib.zstdDecompressSync(frames[fi]).toString('utf8')
    } catch { continue }
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim()
      if (!line) continue
      records++
      let obj
      try { obj = JSON.parse(line) } catch { continue }
      const type = obj && obj.type ? String(obj.type) : ''
      const data = (obj && obj.data) || {}
      let block = ''
      if (type === 'session') {
        const bits = []
        if (obj.id) bits.push('ID：' + obj.id)
        if (obj.createdAt) bits.push('创建：' + formatArchiveTime(obj.createdAt))
        if (obj.cwd) bits.push('工作目录：' + obj.cwd)
        if (obj.origin) bits.push('来源：' + obj.origin)
        if (obj.parentSession) bits.push('父会话：' + obj.parentSession)
        headerInfo = bits.join(' · ')
        block = '[会话信息] ' + headerInfo
      } else if (type === 'session/title') {
        const t = data.title ? String(data.title) : ''
        if (t) { title = t; block = '[标题] ' + t }
      } else if (type === 'user/message') {
        const msg = data.message || data
        let txt = contentToText(msg && msg.content).trim()
        if (txt && !/^<(system-reminder|available_skills)\b/i.test(txt) && !/^Time sampled while preparing turn/.test(txt)) {
          block = '[用户]\n' + clipText(txt, 30000)
        }
      } else if (type === 'assistant/message') {
        const msg = data.message || data
        const parts = []
        if (Array.isArray(msg && msg.content)) {
          for (const c of msg.content) {
            if (!c || typeof c !== 'object') continue
            if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) parts.push(c.text.trim())
            else if (c.type === 'tool-call') {
              const args = typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments || c.input || {})
              parts.push('[调用工具 ' + (c.name || '') + '] ' + clipText(args, 900))
            }
          }
        } else if (msg && typeof msg.content === 'string' && msg.content.trim()) {
          parts.push(msg.content.trim())
        }
        if (parts.length) block = '[助手]\n' + parts.join('\n')
      } else if (type === 'tool/call') {
        const name = data.name || ''
        const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments || '')
        block = '[调用工具 ' + name + '] ' + clipText(args, 900)
      } else if (type === 'tool/result') {
        const msg = data.message || data
        const txt = contentToText(msg && msg.content).trim()
        if (txt) block = '[工具结果]\n' + clipText(txt, 1800)
      }
      if (!block) continue
      if (chars + block.length > MAX_ARCHIVE_OUTPUT) { truncated = true; break }
      out.push(block)
      chars += block.length + 2
      shown++
    }
  }
  if (frames.length > maxFrames) truncated = true
  return {
    kind: 'session-archive',
    content: out.length ? out.join('\n\n') : '（已解压存档，但没有找到可读的用户/助手消息记录。）',
    truncated,
    recordCount: records,
    shownCount: shown,
    frameCount: frames.length,
    title,
    header: headerInfo,
  }
}

function readPreviewFile(absPath, st, opts) {
  const ext = path.extname(absPath).toLowerCase()
  const base = { name: path.basename(absPath), size: st.size, ext }
  const o = opts || {}

  if (ext === '.zstd' || ext === '.zst') {
    if (st.size > MAX_ARCHIVE_COMPRESSED) {
      return Object.assign(base, {
        kind: 'binary',
        note: '会话存档压缩包较大（' + st.size + ' 字节），超过在线预览上限，未在面板内展开；删除/备份仍会完整处理该文件。',
      })
    }
    let buf
    try { buf = fs.readFileSync(absPath) } catch (e) {
      return Object.assign(base, { kind: 'binary', note: '读取失败：' + (e && e.message ? e.message : e) })
    }
    return Object.assign(base, buildArchivePreview(buf))
  }

  if (IMAGE_MIME[ext]) {
    if (o.lazyImages) {
      return Object.assign(base, {
        kind: 'image', mime: IMAGE_MIME[ext], lazy: true,
        note: '图片 ' + Math.round(st.size / 1024) + ' KB；列表不一次性传输，点击「加载图片预览」按需读取。',
      })
    }
    if (st.size > MAX_IMAGE_PREVIEW) {
      return Object.assign(base, { kind: 'binary', note: '图片超过 8 MB，未在面板内加载，避免卡顿；可用默认程序打开原文件。' })
    }
    try {
      const buf = fs.readFileSync(absPath)
      return Object.assign(base, { kind: 'image', mime: IMAGE_MIME[ext], dataUrl: 'data:' + IMAGE_MIME[ext] + ';base64,' + buf.toString('base64') })
    } catch (e) {
      return Object.assign(base, { kind: 'binary', note: '读取图片失败：' + (e && e.message ? e.message : e) })
    }
  }

  // 普通文本：最多读取前 240 KB 用于面板预览
  let fd
  try {
    fd = fs.openSync(absPath, 'r')
    const want = Math.min(st.size, MAX_TEXT_PREVIEW + 1)
    const buf = Buffer.allocUnsafe(want)
    const n = fs.readSync(fd, buf, 0, want, 0)
    const head = buf.subarray(0, n)
    const truncated = n > MAX_TEXT_PREVIEW || st.size > MAX_TEXT_PREVIEW
    const slice = head.subarray(0, Math.min(n, MAX_TEXT_PREVIEW))
    if (looksBinary(slice)) {
      return Object.assign(base, {
        kind: 'binary',
        headHex: slice.subarray(0, 16).toString('hex').replace(/(..)/g, '$1 ').trim(),
        note: '这是二进制文件（或非 UTF-8 文本），大小 ' + st.size + ' 字节；面板不内联展示内容，可用默认程序打开或定位文件。',
      })
    }
    let content = slice.toString('utf8')
    if (ext === '.json' && !truncated && content.length < 120000) {
      try { content = JSON.stringify(JSON.parse(content), null, 2) } catch { /* 保持原文 */ }
    }
    return Object.assign(base, { kind: 'text', content, truncated })
  } catch (e) {
    return Object.assign(base, { kind: 'binary', note: '读取失败：' + (e && e.message ? e.message : e) })
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd) } catch { /* ignore */ }
  }
}

function isAllowedSessionTarget(row, targetReal, rootDir) {
  try {
    if (row.projCacheFile) {
      const pcReal = fs.realpathSync(row.projCacheFile)
      if (pcReal.toLowerCase() === targetReal.toLowerCase()) return true
    }
  } catch { /* 无缓存文件 */ }
  const roots = []
  if (row.folder) roots.push(row.folder)
  for (const a of (row.aliases || [])) roots.push(a)
  for (const d of (row.sessionDirPaths || [])) roots.push(d)
  // 会话专属文件夹的上一层是该会话所属工作区文件夹（真实产物常放在这一层），也纳入只读查看/打开范围
  if (row.folder && rootDir) {
    try {
      const parent = path.dirname(row.folder)
      if (isInsideOrEqual(parent, rootDir) && path.resolve(parent).toLowerCase() !== path.resolve(rootDir).toLowerCase()) roots.push(parent)
    } catch { /* ignore */ }
  }
  for (const rDir of roots) {
    try {
      const rr = fs.realpathSync(rDir)
      if (isInsideOrEqual(targetReal, rr)) return true
    } catch { /* 目录已不存在 */ }
  }
  return false
}

function manifestItems(manifest, homeDir) {
  const normalize = (it) => {
    const sid = it.sessionId || ''
    let title = it.title || ''
    let isSubagent = false
    if (homeDir && SID_RE.test(sid)) {
      const pc = readProjCache(homeDir, sid)
      if (pc) {
        if (!title) title = pc.subagentLabel || pc.title || ''
        isSubagent = Boolean(pc.isSubagent)
      }
    }
    if (!title && isSubagent) title = '（未命名子代理）'
    return {
      sessionId: sid,
      uuid: it.uuid || '',
      title,
      folderPath: it.folderPath || '',
      workspaceTitle: it.workspaceTitle || '',
      wasArchived: Boolean(it.wasArchived),
      wasPinned: Boolean(it.wasPinned),
      hasFolder: Boolean(it.folder && it.folder.backupName),
      sessionDirCount: Array.isArray(it.sessionDirs) ? it.sessionDirs.length : 0,
      isSubagent,
      restoredAt: it.restoredAt || null,
    }
  }
  if (Array.isArray(manifest.items) && manifest.items.length) {
    return manifest.items.map(normalize)
  }
  if (manifest.sessionId) {
    return [normalize({
      sessionId: manifest.sessionId,
      uuid: manifest.uuid,
      title: manifest.title,
      folderPath: manifest.folderPath,
      workspaceTitle: manifest.workspaceTitle,
      wasArchived: manifest.wasArchived,
      wasPinned: manifest.wasPinned,
      folder: manifest.folder,
      sessionDirs: manifest.sessionDirs,
      restoredAt: manifest.restoredAt,
    })]
  }
  return []
}

function listBackups(homeDir) {
  const out = []
  let names
  try { names = fs.readdirSync(homeDir) } catch { return out }
  for (const name of names) {
    if (!/^session-delete-backup-\d{8}-\d{6}/.test(name)) continue
    const dir = path.join(homeDir, name)
    let st
    try { st = fs.statSync(dir) } catch { continue }
    if (!st.isDirectory()) continue
    const manifest = readJson(path.join(dir, 'manifest.json'))
    if (!manifest || manifest.kind !== 'dsh-session-organizer-backup') continue
    const items = manifestItems(manifest, homeDir)
    if (!items.length) continue
    const sz = dirStats(dir)
    out.push({
      id: name,
      dir,
      createdAt: manifest.createdAt || st.mtimeMs,
      batch: items.length > 1,
      sessionId: items[0].sessionId,
      sessionIds: items.map((it) => it.sessionId),
      uuid: items[0].uuid,
      title: items.length === 1 ? items[0].title : `${items.length} 个会话`,
      workspaceTitle: items.length === 1 ? items[0].workspaceTitle : '多个会话',
      folderPath: items[0].folderPath,
      wasArchived: items[0].wasArchived,
      wasPinned: items[0].wasPinned,
      hasFolder: items.some((it) => it.hasFolder),
      hasWorkspaceFolder: Array.isArray(manifest.workspaceFolders) && manifest.workspaceFolders.length > 0,
      workspaceFolderCount: Array.isArray(manifest.workspaceFolders) ? manifest.workspaceFolders.length : 0,
      sessionDirCount: items.reduce((sum, it) => sum + it.sessionDirCount, 0),
      items,
      bytes: sz.bytes,
      restoredAt: manifest.restoredAt || null,
    })
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id.localeCompare(a.id))
  return out
}

// ---------------------------------------------------------------- 路由

export function registerWebApi(ctx, opts) {
  const ROOT = opts.root
  const logLine = opts.logLine || (() => {})
  const home = dshHome()
  const lastRunFile = path.join(home, 'session-organizer-last-run.json')

  ctx.inject(['webServer'], (c) => {
    const webServer = c.webServer
    if (!webServer || typeof webServer.register !== 'function') {
      logLine('webServer service unavailable, panel API not registered')
      return
    }
    const disposers = []

    function rejected(req, res) {
      const host = String(req.headers.host || '')
      const hostname = host.replace(/:\d+$/, '')
      if (!isLoopbackHostname(hostname)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('forbidden: non-loopback host')
        return true
      }
      if (String(req.headers['sec-fetch-site'] || '') === 'cross-site') {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('forbidden: cross-site')
        return true
      }
      const origin = req.headers.origin
      if (origin) {
        try {
          const o = new URL(String(origin))
          if (o.host !== host) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end('forbidden: cross-origin')
            return true
          }
        } catch {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('forbidden: bad origin')
          return true
        }
      }
      return false
    }

    function json(res, code, obj) {
      const body = JSON.stringify(obj)
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      })
      res.end(body)
    }

    function route(entry) {
      const inner = entry.handler
      return webServer.register(Object.assign({}, entry, {
        handler: async (req, res) => {
          if (rejected(req, res)) return
          try { return await inner(req, res) } catch (e) {
            logLine('api handler error ' + entry.path + ': ' + (e && e.message ? e.message : e))
            try { json(res, 500, { ok: false, error: 'handler-threw', detail: String(e && e.message ? e.message : e) }) } catch { /* 已发送 */ }
          }
        },
      }))
    }

    function readBody(req) {
      return new Promise((resolve) => {
        let body = ''
        let tooBig = false
        req.on('data', (chunk) => {
          body += chunk
          if (body.length > MAX_BODY) { tooBig = true; req.destroy() }
        })
        req.on('end', () => {
          if (tooBig) return resolve({ tooBig: true, value: {} })
          try { resolve({ value: body ? JSON.parse(body) : {} }) } catch { resolve({ value: {} }) }
        })
        req.on('error', () => resolve({ value: {} }))
      })
    }

    function readPluginRegistry() {
      return readJson(path.join(ROOT, '.registry.json')) || { workspaces: {}, sessions: {} }
    }

    // ---- 会话清单缓存：按关键元数据 mtime/大小失效，避免每次点击都全量扫描 243 个会话 ----
    let inventoryCache = null
    let inventoryInflight = null
    function statSig(p) {
      try {
        const st = fs.statSync(p)
        return Math.round(st.mtimeMs) + ':' + st.size
      } catch { return '0' }
    }
    function inventoryKey() {
      const bits = []
      bits.push('ws:' + statSig(path.join(home, 'storages', 'workspace.json')))
      bits.push('reg:' + statSig(path.join(ROOT, '.registry.json')))
      const sr = path.join(home, 'sessions')
      bits.push('sr:' + statSig(sr))
      try {
        for (const d of fs.readdirSync(sr).sort()) bits.push(d + ':' + statSig(path.join(sr, d)))
      } catch { /* ignore */ }
      const pcd = path.join(home, 'storages', 'session_projcache', 'sessions')
      bits.push('pc:' + statSig(pcd))
      try {
        const ents = fs.readdirSync(pcd).sort()
        bits.push('pcn:' + ents.length)
        let newest = 0
        let total = 0
        for (const f of ents) {
          try {
            const st = fs.statSync(path.join(pcd, f))
            if (st.mtimeMs > newest) newest = st.mtimeMs
            total += st.size
          } catch { /* ignore */ }
        }
        bits.push('pct:' + Math.round(newest) + ':' + total)
      } catch { /* ignore */ }
      return bits.join('|')
    }
    function startInventoryRefresh() {
      if (inventoryInflight) return inventoryInflight
      const p = (async () => {
        const reg = readPluginRegistry()
        const value = await listSessions(home, ROOT, reg)
        inventoryCache = { key: inventoryKey(), at: Date.now(), value }
        return value
      })()
      inventoryInflight = p
      p.then(() => { if (inventoryInflight === p) inventoryInflight = null }, () => { if (inventoryInflight === p) inventoryInflight = null })
      return p
    }
    async function getInventory(opts) {
      const o = opts || {}
      const key = inventoryKey()
      const now = Date.now()
      const c = inventoryCache
      const freshMs = o.freshMs == null ? 15000 : o.freshMs
      const staleMs = o.staleMs == null ? 120000 : o.staleMs
      if (!o.force && c && c.key === key && now - c.at < freshMs) return c.value
      if (!o.force && c && c.key === key && now - c.at < staleMs) {
        if (!inventoryInflight) { try { startInventoryRefresh().catch(() => {}) } catch { /* ignore */ } }
        return c.value
      }
      return startInventoryRefresh()
    }
    async function findRow(sid) {
      let inv = await getInventory({ staleMs: 120000 })
      let row = inv.allRows.find((r) => String(r.id).toLowerCase() === sid.toLowerCase())
      if (!row) {
        inv = await getInventory({ force: true })
        row = inv.allRows.find((r) => String(r.id).toLowerCase() === sid.toLowerCase())
      }
      return { row, inventory: inv }
    }

    // GET /sessions — 全部会话清点（子代理已归入父会话，不再单独占一行）
    disposers.push(route({
      kind: 'exact',
      path: BASE + '/sessions',
      handler: async (req, res) => {
        if (req.method !== 'GET') { json(res, 405, { ok: false, error: 'method-not-allowed' }); return }
        let force = false
        try { force = new URL(String(req.url || ''), 'http://localhost').searchParams.get('refresh') === '1' } catch { /* ignore */ }
        const { rows, allRows } = await getInventory({ force })
        const instances = await queryDshInstances(false)
        json(res, 200, {
          ok: true,
          dshHome: home,
          organizerRoot: ROOT,
          sessions: rows,
          instances,
          totals: {
            count: rows.length,
            allCount: allRows.length,
            subagentCount: allRows.filter((r) => r.isSubagent).length,
            withLog: rows.filter((r) => r.hasLog).length,
            withFolder: rows.filter((r) => r.hasFolder).length,
          },
        })
      },
    }))

    // POST /preview { sessionId } 或 { sessionIds: [...] } — 会话的全部内容（自动展开全部子代理）
    disposers.push(route({
      kind: 'exact',
      path: BASE + '/preview',
      handler: async (req, res) => {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'method-not-allowed' }); return }
        const { value } = await readBody(req)
        const picked = collectSessionIds(value)
        if (picked.error) { json(res, 400, { ok: false, error: picked.error, detail: picked.bad || '' }); return }
        const reg = readPluginRegistry()
        const inventory = await getInventory({ force: value.refresh === true })
        const exp = expandSelection(picked.ids, inventory.allRows)
        const currentId = currentIdFromBody(value).toLowerCase()
        if (currentId && exp.expanded.some((sid) => String(sid).toLowerCase() === currentId)) {
          json(res, 400, { ok: false, error: 'current-session', detail: '当前正在查看的会话不能删除；请先切换到其他会话后再操作。' })
          return
        }
        const instances = await queryDshInstances(false)
        if (instances.multiple) {
          json(res, 409, { ok: false, error: 'multiple-dsh', detail: multipleDshMessage(instances), instances })
          return
        }
        if (exp.expanded.length > MAX_BATCH) { json(res, 400, { ok: false, error: 'too-many-sessions', detail: '含子代理共 ' + exp.expanded.length + ' 个，上限 ' + MAX_BATCH }); return }
        const meta = { wsInfo: inventory.wsInfo, byId: inventory.byId, rootBySid: exp.rootBySid, targetSids: new Set(exp.expanded.map((sid) => String(sid).toLowerCase())) }
        const items = exp.expanded.map((sid) => buildPreview(home, ROOT, reg, sid, meta))
        const summary = items.reduce((acc, it) => {
          acc.count += 1
          acc.folderBytes += (it.folder && it.folder.bytes) || 0
          acc.folderFiles += (it.folder && it.folder.fileCount) || 0
          acc.dshBytes += (it.dsh.sessionDirs || []).reduce((s, d) => s + (d.bytes || 0), 0)
            + (it.dsh.projCache || []).reduce((s, f) => s + (f.size || 0), 0)
          return acc
        }, { count: 0, folderBytes: 0, folderFiles: 0, dshBytes: 0 })
        summary.totalBytes = summary.folderBytes + summary.dshBytes
        summary.searchCache = items[0] ? items[0].dsh.searchCache : null
        summary.requestedCount = picked.ids.length
        summary.rootCount = exp.groups.filter((g) => g.rootExists).length
        summary.subagentCount = items.filter((it) => it.isSubagent).length
        json(res, 200, {
          ok: true,
          batch: items.length > 1,
          sessionId: items.length === 1 ? items[0].sessionId : '',
          requestedIds: picked.ids,
          sessionIds: exp.expanded,
          groups: exp.groups,
          items,
          summary,
        })
      },
    }))

    // POST /file { sessionId, path } — 只读预览会话内某个文件的具体内容（含 .jsonl.zstd 转可读对话）
    disposers.push(route({
      kind: 'exact',
      path: BASE + '/file',
      handler: async (req, res) => {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'method-not-allowed' }); return }
        const { value } = await readBody(req)
        const sid = String(value.sessionId || '').trim()
        if (!SID_RE.test(sid)) { json(res, 400, { ok: false, error: 'bad-session-id' }); return }
        const targetRaw = String(value.path || '')
        if (!targetRaw.trim() || targetRaw.includes('\0') || !path.isAbsolute(targetRaw)) {
          json(res, 400, { ok: false, error: 'bad-file-path' }); return
        }
        let st
        try { st = fs.statSync(targetRaw) } catch { json(res, 404, { ok: false, error: 'file-not-found' }); return }
        if (!st.isFile()) { json(res, 400, { ok: false, error: 'not-a-file' }); return }

        const { row } = await findRow(sid)
        if (!row) { json(res, 404, { ok: false, error: 'session-not-found' }); return }

        let targetReal
        try { targetReal = fs.realpathSync(targetRaw) } catch { json(res, 404, { ok: false, error: 'file-not-found' }); return }
        if (!isAllowedSessionTarget(row, targetReal, ROOT)) {
          json(res, 403, { ok: false, error: 'path-not-in-session', detail: '只能查看属于该会话的文件' }); return
        }

        const file = readPreviewFile(targetReal, st)
        json(res, 200, Object.assign({ ok: true, path: targetRaw, sessionId: row.id, size: st.size }, file))
      },
    }))

    // POST /open-path { sessionId, path } — 用 Windows 资源管理器打开该会话的文件夹（或定位文件）
    disposers.push(route({
      kind: 'exact',
      path: BASE + '/open-path',
      handler: async (req, res) => {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'method-not-allowed' }); return }
        const { value } = await readBody(req)
        const sid = String(value.sessionId || '').trim()
        if (!SID_RE.test(sid)) { json(res, 400, { ok: false, error: 'bad-session-id' }); return }
        const targetRaw = String(value.path || '')
        if (!targetRaw.trim() || targetRaw.includes('\0') || !path.isAbsolute(targetRaw)) {
          json(res, 400, { ok: false, error: 'bad-path' }); return
        }
        let st
        try { st = fs.statSync(targetRaw) } catch { json(res, 404, { ok: false, error: 'path-not-found' }); return }
        if (!st.isDirectory() && !st.isFile()) { json(res, 400, { ok: false, error: 'not-openable' }); return }
        const { row } = await findRow(sid)
        if (!row) { json(res, 404, { ok: false, error: 'session-not-found' }); return }
        let targetReal
        try { targetReal = fs.realpathSync(targetRaw) } catch { json(res, 404, { ok: false, error: 'path-not-found' }); return }
        if (!isAllowedSessionTarget(row, targetReal, ROOT)) {
          json(res, 403, { ok: false, error: 'path-not-in-session', detail: '只能打开属于该会话的路径' }); return
        }
        if (process.platform !== 'win32') { json(res, 501, { ok: false, error: 'unsupported-platform' }); return }
        const isDir = st.isDirectory()
        const action = String(value.action || '').trim() === 'open' && !isDir ? 'open' : (String(value.action || '').trim() === 'reveal' ? 'reveal' : (isDir ? 'folder' : 'reveal'))
        if (action === 'open') {
          const ext = path.extname(targetReal).toLowerCase()
          const TEXT_OPEN_EXTS = new Set(['.md', '.markdown', '.txt', '.log', '.json', '.jsonl', '.csv', '.tsv', '.yaml', '.yml', '.xml', '.ini', '.cfg', '.conf', '.toml', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.c', '.cpp', '.h', '.hpp', '.cs', '.go', '.rs', '.php', '.rb', '.sh', '.bat', '.cmd', '.ps1', '.sql', '.css', '.scss', '.html', '.htm', '.vue', '.svelte', '.env', '.gitignore'])
          const psPath = "'" + targetReal.replace(/'/g, "''") + "'"
          const textLike = TEXT_OPEN_EXTS.has(ext) ? '$true' : '$false'
          const psScript = "$ErrorActionPreference='Stop'; $p=" + psPath + "; $ext=[IO.Path]::GetExtension($p).ToLowerInvariant(); $has=$false; " +
            "if($ext){ if(Test-Path -LiteralPath ('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\' + $ext + '\\UserChoice')){ $has=$true } elseif((Get-ItemProperty -LiteralPath ('Registry::HKEY_CLASSES_ROOT\\' + $ext) -ErrorAction SilentlyContinue).'(default)'){ $has=$true } }; " +
            "if($has){ try { Start-Process -FilePath $p -ErrorAction Stop } catch { $has=$false } }; " +
            "if(-not $has){ if(" + textLike + "){ Start-Process -FilePath 'notepad.exe' -ArgumentList ('\"' + $p + '\"') -ErrorAction Stop } else { throw ('系统没有为扩展名 ' + $ext + ' 关联打开程序；请用「在资源管理器中定位」后选择打开方式。') } }"
          const out = await new Promise((resolve) => {
            execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript], { timeout: 8000, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
              resolve({ ok: !err, detail: err ? String(stderr || err.message || err).trim() : '' })
            })
          })
          if (!out.ok) {
            logLine('open-path open failed: ' + targetReal + ' :: ' + out.detail.slice(0, 400))
            json(res, 500, { ok: false, error: 'open-failed', detail: out.detail.slice(0, 500) || '系统没有为这种文件类型关联打开程序；可在资源管理器中定位后选择打开方式。' }); return
          }
          logLine('open-path: open ' + targetReal)
          json(res, 200, { ok: true, sessionId: row.id, path: targetReal, kind: 'file', action })
          return
        }
        const args = isDir ? [targetReal] : ['/select,', targetReal]
        let spawnErr = null
        await new Promise((resolve) => {
          let done = false
          const finish = (err) => { if (done) return; done = true; spawnErr = err || null; resolve() }
          try {
            const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore', windowsHide: false })
            child.once('error', (e) => finish(e))
            child.once('spawn', () => { try { child.unref() } catch { /* ignore */ } finish(null) })
            setTimeout(() => { try { child.unref() } catch { /* ignore */ } finish(null) }, 1200)
          } catch (e) { finish(e) }
        })
        if (spawnErr) {
          logLine('open-path failed: ' + (spawnErr && spawnErr.message ? spawnErr.message : spawnErr))
          json(res, 500, { ok: false, error: 'open-failed', detail: String(spawnErr && spawnErr.message ? spawnErr.message : spawnErr) }); return
        }
        logLine('open-path: ' + action + ' ' + targetReal)
        json(res, 200, { ok: true, sessionId: row.id, path: targetReal, kind: isDir ? 'folder' : 'file', action })
      },
    }))

    // POST /folder-contents { sessionId, path } — 一次性读取该会话某个文件夹内的全部文件内容（用于“查看文件夹全部内容”）
    disposers.push(route({
      kind: 'exact',
      path: BASE + '/folder-contents',
      handler: async (req, res) => {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'method-not-allowed' }); return }
        const { value } = await readBody(req)
        const sid = String(value.sessionId || '').trim()
        if (!SID_RE.test(sid)) { json(res, 400, { ok: false, error: 'bad-session-id' }); return }
        const targetRaw = String(value.path || '')
        if (!targetRaw.trim() || targetRaw.includes('\0') || !path.isAbsolute(targetRaw)) {
          json(res, 400, { ok: false, error: 'bad-path' }); return
        }
        let st
        try { st = fs.statSync(targetRaw) } catch { json(res, 404, { ok: false, error: 'folder-not-found' }); return }
        if (!st.isDirectory()) { json(res, 400, { ok: false, error: 'not-a-directory' }); return }
        const { row } = await findRow(sid)
        if (!row) { json(res, 404, { ok: false, error: 'session-not-found' }); return }
        let rootReal
        try { rootReal = fs.realpathSync(targetRaw) } catch { json(res, 404, { ok: false, error: 'folder-not-found' }); return }
        if (!isAllowedSessionTarget(row, rootReal, ROOT)) {
          json(res, 403, { ok: false, error: 'path-not-in-session', detail: '只能查看属于该会话的文件夹' }); return
        }
        const tree = scanTree(rootReal)
        const directories = tree.entries.filter((en) => en.type === 'dir').map((en) => en.rel)
        const fileEntries = tree.entries.filter((en) => en.type === 'file')
        const MAX_ITEMS = 500
        const MAX_CHARS = 700000
        const items = []
        let chars = 0
        let expanded = 0
        let lazyImages = 0
        let binaryFiles = 0
        let skippedFiles = 0
        let truncated = tree.truncated || tree.fileCount > fileEntries.length
        for (const en of fileEntries) {
          if (items.length >= MAX_ITEMS) { truncated = true; break }
          const full = path.join(rootReal, ...en.rel.split('/'))
          let fst
          try { fst = fs.statSync(full) } catch { continue }
          if (!fst.isFile()) continue
          let freal
          try { freal = fs.realpathSync(full) } catch { continue }
          if (!isInsideOrEqual(freal, rootReal)) continue
          const file = readPreviewFile(freal, fst, { lazyImages: true })
          const item = Object.assign({ rel: en.rel, path: full }, file)
          if (file.kind === 'text' || file.kind === 'session-archive') {
            const len = (file.content || '').length
            if (chars + len > MAX_CHARS) {
              item.kind = 'skipped'
              item.skipReason = 'text-budget'
              item.canLazyLoad = true
              delete item.content
              item.note = '全量内容展示已达到本次文本上限（约 70 万字符），已改为按需加载；点击「加载文本内容」只读取这一个文件。'
              truncated = true
              skippedFiles++
            } else { chars += len; expanded++ }
          } else if (file.kind === 'image') {
            lazyImages++
          } else if (file.kind === 'binary') {
            binaryFiles++
          } else { expanded++ }
          items.push(item)
        }
        if (tree.truncated || tree.fileCount > items.length) truncated = true
        json(res, 200, {
          ok: true,
          sessionId: row.id,
          path: rootReal,
          totalFiles: tree.fileCount,
          totalBytes: tree.bytes,
          directories: directories.slice(0, 1000),
          items,
          shownFiles: items.length,
          expandedFiles: expanded,
          lazyImages,
          binaryFiles,
          skippedFiles,
          truncated,
        })
      },
    }))

    // POST /delete { sessionId | sessionIds, backup, confirm } — 派发离线 helper（DSH 自动退出→整批删除→重启）
    disposers.push(route({
      kind: 'exact',
      path: BASE + '/delete',
      handler: async (req, res) => {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'method-not-allowed' }); return }
        const { value } = await readBody(req)
        const picked = collectSessionIds(value)
        if (picked.error) { json(res, 400, { ok: false, error: picked.error, detail: picked.bad || '' }); return }
        if (String(value.confirm || '') !== 'DELETE') {
          json(res, 400, { ok: false, error: 'confirm-required', detail: '必须输入纯英文大写 DELETE 才能确认删除' })
          return
        }
        const reg = readPluginRegistry()
        const inventory = await getInventory({ force: true })
        const exp = expandSelection(picked.ids, inventory.allRows)
        const sids = exp.expanded
        if (!sids.length) { json(res, 400, { ok: false, error: 'missing-session-id' }); return }
        const currentId = currentIdFromBody(value).toLowerCase()
        if (currentId && sids.some((sid) => String(sid).toLowerCase() === currentId)) {
          json(res, 400, { ok: false, error: 'current-session', detail: '当前正在查看的会话不能删除；请先切换到其他会话后再操作。' })
          return
        }
        if (sids.length > MAX_BATCH) { json(res, 400, { ok: false, error: 'too-many-sessions', detail: '含子代理共 ' + sids.length + ' 个，上限 ' + MAX_BATCH }); return }
        const instances = await queryDshInstances(true)
        if (instances.multiple) {
          json(res, 409, { ok: false, error: 'multiple-dsh', detail: multipleDshMessage(instances), instances })
          return
        }
        const argv = ['-SessionId', psQuote(sids[0]), '-SessionIds', psQuote(sids.join(',')), '-Execute', '-AutoRestart', '-QuitDelaySec', '8',
          '-DshHome', psQuote(home), '-OrganizerRoot', psQuote(ROOT)]
        if (value.backup === true) argv.push('-Backup')
        if (value.cleanWorkspaceFolder === true) argv.push('-CleanWorkspaceFolder')
        argv.push('-Json')
        logLine('delete requested: ' + sids.length + ' session(s) (roots=' + picked.ids.length + ', subagents=' + (sids.length - picked.ids.length) + ') [' + sids.join(',') + '] backup=' + (value.backup === true) + ' cleanWorkspaceFolder=' + (value.cleanWorkspaceFolder === true))
        const out = await runPs1(argv, 90000)
        if (out.ok) inventoryCache = null
        logLine('delete dispatch result: ' + JSON.stringify({ ok: out.ok, error: out.error, dispatched: out.dispatched, helperLog: out.helperLog }))
        json(res, out.ok ? 200 : 500, out)
      },
    }))

    // GET /backups — 备份列表
    disposers.push(route({
      kind: 'exact',
      path: BASE + '/backups',
      handler: (req, res) => {
        if (req.method !== 'GET') { json(res, 405, { ok: false, error: 'method-not-allowed' }); return }
        json(res, 200, { ok: true, backups: listBackups(home) })
      },
    }))

    // POST /rollback { backupDir } — 派发离线 helper 回滚（DSH 自动退出→恢复→重启）
    disposers.push(route({
      kind: 'exact',
      path: BASE + '/rollback',
      handler: async (req, res) => {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'method-not-allowed' }); return }
        const { value } = await readBody(req)
        const name = String(value.backupId || '').trim()
        if (!/^session-delete-backup-\d{8}-\d{6}(-\d+)?$/.test(name)) {
          json(res, 400, { ok: false, error: 'bad-backup-id' })
          return
        }
        const dir = path.join(home, name)
        let st
        try { st = fs.statSync(dir) } catch { st = null }
        const manifest = st && st.isDirectory() ? readJson(path.join(dir, 'manifest.json')) : null
        if (!manifest || manifest.kind !== 'dsh-session-organizer-backup') {
          json(res, 404, { ok: false, error: 'backup-not-found' })
          return
        }
        let onlySids = []
        if (Array.isArray(value.sessionIds) && value.sessionIds.length) {
          const picked = collectSessionIds({ sessionIds: value.sessionIds })
          if (picked.error) { json(res, 400, { ok: false, error: picked.error, detail: picked.bad || '' }); return }
          const inBackup = new Set(manifestItems(manifest, home).map((it) => String(it.sessionId).toLowerCase()))
          const missing = picked.ids.filter((sid) => !inBackup.has(sid.toLowerCase()))
          if (missing.length) { json(res, 400, { ok: false, error: 'session-not-in-backup', detail: missing.join(',') }); return }
          onlySids = picked.ids
        }
        const argv = ['-Rollback', psQuote(dir), '-AutoRestart', '-QuitDelaySec', '8',
          '-DshHome', psQuote(home), '-OrganizerRoot', psQuote(ROOT)]
        if (onlySids.length) argv.push('-SessionIds', psQuote(onlySids.join(',')))
        argv.push('-Json')
        logLine('rollback requested: ' + name + (onlySids.length ? ' sessions=' + onlySids.length : ' all'))
        const out = await runPs1(argv, 90000)
        logLine('rollback dispatch result: ' + JSON.stringify({ ok: out.ok, error: out.error, dispatched: out.dispatched, helperLog: out.helperLog }))
        json(res, out.ok ? 200 : 500, out)
      },
    }))

    // GET /last-run — 最近一次 helper 结果
    disposers.push(route({
      kind: 'exact',
      path: BASE + '/last-run',
      handler: (req, res) => {
        if (req.method !== 'GET') { json(res, 405, { ok: false, error: 'method-not-allowed' }); return }
        const r = readJson(lastRunFile)
        json(res, 200, r ? { ok: true, found: true, result: r } : { ok: true, found: false })
      },
    }))

    c.effect(() => () => {
      for (const d of disposers) { try { d() } catch { /* ignore */ } }
    })
    logLine('panel API registered under ' + BASE)
  })
}
