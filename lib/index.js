// dsh-session-organizer — 每个 DSH 会话一个专属文件夹，集中归档。
//
// 目录结构（根目录 → 工作区文件夹 → 会话文件夹）：
//   E:\DSH-工作区\               ← 统一根目录
//   ├── _index.md                ← 全局索引
//   ├── _trash\                  ← 统一回收站
//   ├── DSH\                     ← 工作区文件夹（对应 E:\DSH）
//   │   └── <时间>_<标题>_<短ID>\ ← 会话文件夹
//   └── ...
//
// 红线：任何一步失败都不能影响 DSH 启动与运行（全部 try/catch + 写日志）。
import { promises as fsp } from 'node:fs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerWebApi } from './api.js'

export const name = 'dsh-session-organizer'
export const inject = []

const ROOT = process.env.DSH_SESSION_ORGANIZER_ROOT || 'E:\\DSH-工作区'
const TRASH_DIR = '_trash'
const REGISTRY_FILE = '.registry.json'
const MANIFEST_FILE = '_session.md'
const INDEX_FILE = '_index.md'

let logFile = ''

function logLine(msg) {
  try {
    if (!logFile) {
      const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
      logFile = path.join(home, 'logs', 'dsh-session-organizer.log')
    }
    fs.mkdirSync(path.dirname(logFile), { recursive: true })
    fs.appendFileSync(logFile, new Date().toISOString() + ' ' + msg + '\n', 'utf8')
  } catch { /* 诊断绝不能影响宿主 */ }
}

function pad(n) { return String(n).padStart(2, '0') }

function ts(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

function shortId(id) {
  const bare = String(id).replace(/^session-/i, '')
  return bare.slice(0, 8)
}

function sanitize(s) {
  if (!s) return ''
  return String(s)
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
}

function systemPromptService(ctx) {
  try {
    const s = ctx.get ? ctx.get('systemPrompt') : undefined
    if (s && typeof s.section === 'function') return s
  } catch { /* 可选服务 */ }
  try {
    const s = ctx.systemPrompt
    if (s && typeof s.section === 'function') return s
  } catch { /* 可选服务 */ }
  return null
}

function sessionTitleService(ctx) {
  try {
    const s = ctx.get ? ctx.get('sessionTitle') : undefined
    if (s && typeof s.get === 'function') return s
  } catch { /* 可选服务 */ }
  try {
    const s = ctx.sessionTitle
    if (s && typeof s.get === 'function') return s
  } catch { /* 可选服务 */ }
  return null
}

function workspaceRegistryService(ctx) {
  try {
    const r = ctx.get ? ctx.get('workspaceRegistry') : undefined
    if (r && typeof r.deleteSession === 'function') return r
  } catch { /* 可选服务 */ }
  try {
    const r = ctx.workspaceRegistry
    if (r && typeof r.deleteSession === 'function') return r
  } catch { /* 可选服务 */ }
  return null
}

function commandsService(ctx) {
  try {
    const c = ctx.get ? ctx.get('commands') : undefined
    if (c && typeof c.register === 'function') return c
  } catch { /* 可选服务 */ }
  try {
    const c = ctx.commands
    if (c && typeof c.register === 'function') return c
  } catch { /* 可选服务 */ }
  return null
}

export function apply(ctx) {
  logLine('plugin loaded pid=' + process.pid)
  try { registerWebApi(ctx, { root: ROOT, logLine }) } catch (e) { logLine('registerWebApi failed: ' + (e && e.message ? e.message : e)) }

  const workspaces = new Map()   // cwd -> workspaceKey
  const sessions = new Map()     // sessionId -> info
  let lock = Promise.resolve()
  let loaded = false
  let loading = null

  function withLock(fn) {
    const next = lock.then(fn, fn)
    lock = next.catch(() => {})
    return next
  }

  // 启动后按当前注册表重写一次索引（离线删除/回滚 helper 改过 .registry.json 后，
  // _index.md 由此自动对齐，不依赖模型或事件）。
  setTimeout(() => {
    ensureLoaded().then(() => rewriteIndex()).catch(() => {})
  }, 800)

  const registryPath = () => path.join(ROOT, REGISTRY_FILE)

  function ensureLoaded() {
    if (loaded) return Promise.resolve()
    if (loading) return loading
    loading = (async () => {
      try {
        const raw = await fsp.readFile(registryPath(), 'utf8')
        const data = JSON.parse(raw)
        if (data && data.workspaces) {
          for (const [k, v] of Object.entries(data.workspaces)) workspaces.set(k, String(v))
        }
        if (data && data.sessions) {
          for (const [k, v] of Object.entries(data.sessions)) sessions.set(k, v)
        }
      } catch { /* 首次运行，无注册表 */ }
      loaded = true
    })()
    return loading
  }

  async function saveRegistry() {
    try {
      await fsp.mkdir(ROOT, { recursive: true })
      const data = {
        workspaces: Object.fromEntries(workspaces),
        sessions: Object.fromEntries(sessions),
      }
      await fsp.writeFile(registryPath(), JSON.stringify(data, null, 2), 'utf8')
    } catch (e) { logLine('saveRegistry failed: ' + (e && e.message ? e.message : e)) }
  }

  function workspaceKeyFor(cwd) {
    if (workspaces.has(cwd)) return workspaces.get(cwd)
    const base = sanitize(path.basename(cwd)) || 'workspace'
    let key = base
    let i = 2
    const values = new Set(workspaces.values())
    while (values.has(key)) {
      key = base + '_' + i
      i += 1
    }
    workspaces.set(cwd, key)
    return key
  }

  // 把 src 目录里的全部内容合并进 dest，并在清空后移除 src 空壳；遇同名文件冲突则保留不动（安全）。
  async function moveDirContents(src, dest) {
    let entries
    try { entries = await fsp.readdir(src, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const s = path.join(src, ent.name)
      const d = path.join(dest, ent.name)
      if (ent.isDirectory()) {
        try {
          await fsp.mkdir(d, { recursive: true })
          await moveDirContents(s, d)
          try { await fsp.rmdir(s) } catch { /* 有冲突就保留 */ }
        } catch { /* 跳过该项 */ }
      } else {
        try { await fsp.rename(s, d) } catch { /* 目标已存在则保留 */ }
      }
    }
    try {
      const rest = await fsp.readdir(src)
      if (!rest.length) await fsp.rmdir(src)
    } catch { /* 忽略 */ }
  }

  // 收编"旧夹名"里的遗留内容：标题改名后，若模型仍按旧提示路径写入（旧名目录被重建），
  // 把其中内容合并进现目录，并删掉空壳目录。只动登记过的别名路径，绝不碰其他目录。
  async function reconcileAliases(info) {
    try {
      if (!info || !info.folder) return
      const aliases = Array.isArray(info.aliases) ? info.aliases.slice() : []
      if (!aliases.length) return
      if (!fs.existsSync(info.folder)) return
      for (const old of aliases) {
        if (!old || old === info.folder) continue
        let st
        try { st = fs.lstatSync(old) } catch { continue }
        if (st.isSymbolicLink()) {
          try { await fsp.unlink(old) } catch { /* 忽略 */ }
          continue
        }
        if (!st.isDirectory()) continue
        let entries = []
        try { entries = await fsp.readdir(old) } catch { continue }
        if (entries.length) {
          await moveDirContents(old, info.folder)
          logLine('alias merged: ' + old + ' -> ' + info.folder)
        } else {
          try {
            await fsp.rmdir(old)
            logLine('alias removed (empty): ' + old)
          } catch { /* 忽略 */ }
        }
      }
    } catch (e) { logLine('reconcileAliases failed: ' + (e && e.message ? e.message : e)) }
  }

  async function writeManifest(folder, info) {
    const when = new Date(info.createdAt).toLocaleString('zh-CN', { hour12: false })
    const md = [
      '# 会话清单',
      '',
      '- 会话 ID：' + info.id,
      '- 短 ID：' + shortId(info.id),
      '- 标题：' + (info.title || '（未命名）'),
      '- 创建时间：' + when,
      '- 工作区目录：' + info.cwd,
      '- 工作区文件夹：' + info.workspaceKey,
      '- 本会话目录：' + folder,
      '',
      '## 说明',
      '本会话产生的所有文件、文档、代码、图片、下载等内容，都应保存在本目录内。',
      '若需引用其他会话或工作区已有的内容，请勿复制；在本文件「跨会话引用」处登记：来源工作区、来源会话、具体内容与路径。',
      '',
      '## 跨会话引用',
      '（暂无）',
      '',
    ].join('\n')
    await fsp.writeFile(path.join(folder, MANIFEST_FILE), md, 'utf8')
  }

  async function rewriteIndex() {
    try {
      await fsp.mkdir(ROOT, { recursive: true })
      const byWs = new Map()
      for (const info of sessions.values()) {
        const k = info.workspaceKey || '未分组'
        if (!byWs.has(k)) byWs.set(k, [])
        byWs.get(k).push(info)
      }
      const lines = ['# 会话归档总索引', '']
      const wsNames = Array.from(byWs.keys()).sort((a, b) => a.localeCompare(b, 'zh-CN'))
      if (!wsNames.length) {
        lines.push('（暂无会话）')
      } else {
        for (const ws of wsNames) {
          lines.push('', '## ' + ws)
          const infos = byWs.get(ws).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          for (const it of infos) {
            const when = new Date(it.createdAt || 0).toLocaleString('zh-CN', { hour12: false })
            lines.push('- ' + (it.title || '（未命名）') + '　`' + path.basename(it.folder) + '`　— ' + when)
          }
        }
      }
      lines.push('', '> 本文件由 dsh-session-organizer 自动生成，请勿手动编辑。')
      await fsp.writeFile(path.join(ROOT, INDEX_FILE), lines.join('\n'), 'utf8')
    } catch (e) { logLine('rewriteIndex failed: ' + (e && e.message ? e.message : e)) }
  }

  async function ensureSessionFolder(session) {
    try {
      const header = session && session.header
      const id = session && session.id
      if (!header || !id || !header.cwd) return null
      if (header.origin === 'subagent' || header.origin === 'side') return null
      const cwd = header.cwd
      const createdAt = header.createdAt || Date.now()

      const hit = sessions.get(id)
      if (hit) {
        await reconcileAliases(hit)
        return hit.folder
      }

      let title = ''
      let renamed = false
      const sts = sessionTitleService(ctx)
      if (sts) {
        try { title = sts.get(session)?.title || '' } catch { /* 标题服务不可用 */ }
      }
      const st = sanitize(title)
      if (st) renamed = true

      const workspaceKey = workspaceKeyFor(cwd)
      const name = st
        ? ts(createdAt) + '_' + st + '_' + shortId(id)
        : ts(createdAt) + '_' + shortId(id)
      const folder = path.join(ROOT, workspaceKey, name)
      await fsp.mkdir(folder, { recursive: true })

      const info = { id, folder, cwd, workspaceKey, createdAt, title, renamed }
      await writeManifest(folder, info)
      sessions.set(id, info)
      await saveRegistry()
      await rewriteIndex()
      logLine('folder created: ' + folder)
      return folder
    } catch (e) {
      logLine('ensureSessionFolder failed: ' + (e && e.message ? e.message : e))
      return null
    }
  }

  async function applyTitle(session, title) {
    try {
      const id = session && session.id
      const info = sessions.get(id)
      if (!info) return
      const st = sanitize(title)
      if (!st) return
      info.title = st
      if (!info.renamed) {
        const newName = ts(info.createdAt) + '_' + st + '_' + shortId(id)
        const newFolder = path.join(ROOT, info.workspaceKey, newName)
        if (newFolder !== info.folder) {
          const oldFolder = info.folder
          try {
            await fsp.rename(oldFolder, newFolder)
            info.folder = newFolder
            info.renamed = true
            if (!Array.isArray(info.aliases)) info.aliases = []
            if (!info.aliases.includes(oldFolder)) info.aliases.push(oldFolder)
            logLine('folder renamed: ' + oldFolder + ' -> ' + newFolder)
          } catch (e) { logLine('rename skipped: ' + (e && e.message ? e.message : e)) }
        }
      }
      sessions.set(id, info)
      try { await fsp.writeFile(path.join(info.folder, '标题.txt'), st, 'utf8') } catch { /* 忽略 */ }
      await writeManifest(info.folder, info).catch(() => {})
      await saveRegistry()
      await rewriteIndex().catch(() => {})
      await reconcileAliases(info)
    } catch (e) { logLine('applyTitle failed: ' + (e && e.message ? e.message : e)) }
  }

  async function moveToTrash(info) {
    try {
      if (!info || !info.folder) return
      await reconcileAliases(info)
      const trashRoot = path.join(ROOT, TRASH_DIR)
      await fsp.mkdir(trashRoot, { recursive: true })
      const target = path.join(trashRoot, path.basename(info.folder) + '_deleted-' + ts(Date.now()))
      await fsp.rename(info.folder, target)
      logLine('moved to trash: ' + target)
      // 收尾：别名旧壳若已空，删除；仍有冲突残留则记录，不硬删
      for (const old of (Array.isArray(info.aliases) ? info.aliases : [])) {
        try {
          if (old && old !== info.folder && fs.existsSync(old) && fs.readdirSync(old).length === 0) await fsp.rmdir(old)
        } catch { /* 忽略 */ }
      }
    } catch (e) { logLine('moveToTrash failed: ' + (e && e.message ? e.message : e)) }
  }

  // 1) 会话/智能体创建时：确保专属文件夹存在（幂等）。
  ctx.on('agent/created', async (payload) => {
    const session = payload && payload.agent && payload.agent.session
    if (!session) return
    await withLock(async () => {
      await ensureLoaded()
      await ensureSessionFolder(session)
    })
  })

  // 2) 标题生成/重命名时：把标题补进夹名与清单（仅一次）。
  let aliasCheckTimer = null
  const scheduleAliasCheck = () => {
    if (aliasCheckTimer) return
    aliasCheckTimer = setTimeout(() => {
      aliasCheckTimer = null
      withLock(async () => {
        await ensureLoaded()
        for (const info of sessions.values()) await reconcileAliases(info)
      }).catch(() => {})
    }, 1500)
    if (typeof aliasCheckTimer.unref === 'function') aliasCheckTimer.unref()
  }
  ctx.on('session/event', (session, event) => {
    if (event && event.type === 'session/title' && event.data && event.data.title) {
      withLock(async () => {
        await ensureLoaded()
        await applyTitle(session, event.data.title)
      })
    } else {
      scheduleAliasCheck()
    }
  })

  // 3) 删除会话时：把其专属文件夹移到回收区（不物理删除）。
  ctx.on('workspace/session-deleted', async (request) => {
    const ids = (request && request.sessionIds) || []
    for (const id of ids) {
      await withLock(async () => {
        await ensureLoaded()
        const info = sessions.get(id)
        if (!info) return
        await moveToTrash(info)
        sessions.delete(id)
        await saveRegistry()
        await rewriteIndex().catch(() => {})
      })
    }
  })

  // 4) 写入规则：让模型把产物写进自己的文件夹（服务可能晚加载，重试）。
  let ruleRegistered = false
  const registerRule = () => {
    if (ruleRegistered) return true
    const sp = systemPromptService(ctx)
    if (!sp) return false
    sp.section({
      name: 'session-organizer:folder-rule',
      order: 9100,
      text: (context) => {
        try {
          const session = context && context.session
          if (!session) return ''
          const info = sessions.get(session.id)
          if (!info) return ''
          return [
            '【专属工作目录】本会话的所有产物文件必须保存在下面的专属目录内：',
            '　' + info.folder,
            '目录可能因标题生成而刚被改名：以本会话 `_session.md` 里的「本会话目录」为准；若你此前已按旧路径写入，直接用新路径即可，插件会自动把旧路径内容并入新目录，不要新建或搬动目录。',
            '不要把本会话产物写到工作区的其他位置，也不要写到其他会话的目录。',
            '若需引用其他会话或工作区已有的内容，请勿复制文件；在本会话目录下的 `_session.md` 的「跨会话引用」小节登记：来源工作区、来源会话、具体内容与路径。',
          ].join('\n')
        } catch { return '' }
      },
    })
    ruleRegistered = true
    logLine('system prompt rule registered')
    return true
  }
  if (!registerRule()) {
    let tries = 0
    const timer = setInterval(() => {
      tries += 1
      if (registerRule() || tries >= 30) clearInterval(timer)
    }, 1000)
    if (typeof timer.unref === 'function') timer.unref()
  }

  // 5) 注册 /sweep 命令：DSH 桌面 UI 只有「归档（隐藏）」，没有「永久删除」，
  //    所以由插件提供一个真正的删除入口；删除会触发上面的 workspace/session-deleted 收尾。
  let sweepRegistered = false
  const registerSweep = () => {
    try {
      const cmds = commandsService(ctx)
      if (!cmds) return false
      cmds.register({
        name: 'sweep',
        description: '永久删除一个 DSH 会话，并把它的专属文件夹移入回收站',
        input: { hint: 'list 查看全部；输入短ID或标题片段删除；留空删除当前会话' },
        async handler(invocation) {
          try {
            await ensureLoaded()
            const reg = workspaceRegistryService(ctx)
            if (!reg) return { kind: 'error', text: 'workspaceRegistry 服务不可用，无法删除会话。' }
            const raw = String((invocation && invocation.rawInput) || '').trim()

            if (raw === 'list' || raw === 'ls') {
              const arr = Array.from(sessions.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
              if (!arr.length) return { kind: 'success', text: '暂无已跟踪的会话归档。' }
              const lines = arr.map((it) => '　' + shortId(it.id) + '　' + (it.title || '（未命名）') + '　[' + (it.workspaceKey || '?') + ']')
              return {
                kind: 'success',
                text: '已跟踪会话（短ID｜标题｜工作区，新到旧）：\n' + lines.join('\n') +
                  '\n\n用法：/sweep <短ID或标题片段> 删除指定会话；/sweep 删除当前会话。',
              }
            }

            let targetId = null
            if (raw) {
              // 完整会话 ID（session-<uuid>）直接删除，即使不在本插件的注册表里
              if (/^session-[\w-]+$/i.test(raw)) {
                targetId = raw
              } else if (sessions.has(raw)) {
                targetId = raw
              } else {
                // 短 ID 精确匹配
                const byShort = Array.from(sessions.keys()).filter((id) => shortId(id) === raw)
                if (byShort.length === 1) targetId = byShort[0]
                else if (byShort.length > 1) {
                  const lines = byShort.map((id) => '　' + shortId(id) + '　' + (((sessions.get(id) || {}).title) || '（未命名）'))
                  return { kind: 'error', text: '短 ID 匹配到多个会话：\n' + lines.join('\n') + '\n请用更完整的短 ID。' }
                }
                // 标题片段匹配
                if (!targetId) {
                  const q = raw.toLowerCase()
                  const matches = Array.from(sessions.entries()).filter(([, it]) => (it.title || '').toLowerCase().includes(q))
                  if (matches.length === 1) targetId = matches[0][0]
                  else if (matches.length > 1) {
                    const lines = matches.map(([id, it]) => '　' + shortId(id) + '　' + (it.title || '（未命名）') + '　[' + (it.workspaceKey || '?') + ']')
                    return { kind: 'error', text: '标题片段匹配到多个会话：\n' + lines.join('\n') + '\n请用短 ID 删除。' }
                  }
                }
              }
              if (!targetId) return { kind: 'error', text: '没找到匹配的会话。用 /sweep list 查看全部。' }
            } else {
              const cur = invocation && invocation.agent && invocation.agent.session
              const id = cur && cur.id
              if (id) targetId = id
              else return { kind: 'error', text: '无法确定当前会话，请用 /sweep list 后用短 ID 删除。' }
            }

            const info = sessions.get(targetId)
            const label = (info && info.title ? info.title : '（未命名）') + '「' + shortId(targetId) + '」'
            let deleted
            try {
              deleted = await reg.deleteSession(targetId)
            } catch (e) {
              const msg = String(e && e.message ? e.message : e)
              logLine('/sweep deleteSession failed: ' + msg)
              if (/active write handle|already owned/i.test(msg)) {
                return {
                  kind: 'error',
                  text: '删除失败：该会话正被 DSH 占用（在界面里打开着它，或后台会话句柄尚未释放）。\n' +
                    '处理办法：先切到别的会话；若仍提示占用，重启 DSH 后立刻执行 /sweep ' + shortId(targetId) + '。\n' +
                    '本次没有删除任何内容，会话文件夹仍在原处。',
                }
              }
              return { kind: 'error', text: '删除失败：' + msg }
            }
            const n = Array.isArray(deleted) ? deleted.length : 0
            return {
              kind: 'success',
              text: '已永久删除会话 ' + label + (n > 1 ? '（连同 ' + (n - 1) + ' 个子会话）' : '') +
                '。它的专属文件夹即将由插件移入回收站 _trash。',
            }
          } catch (e) {
            logLine('/sweep handler error: ' + (e && e.message ? e.message : e))
            return { kind: 'error', text: '命令执行出错：' + (e && e.message ? e.message : e) }
          }
        },
      })
      sweepRegistered = true
      logLine('command /sweep registered')
      return true
    } catch (e) {
      logLine('register /sweep failed: ' + (e && e.message ? e.message : e))
      return true
    }
  }
  if (!registerSweep()) {
    let tries = 0
    const timer = setInterval(() => {
      tries += 1
      if (registerSweep()) { clearInterval(timer); return }
      if (tries >= 60) {
        clearInterval(timer)
        logLine('commands service unavailable, /sweep not registered')
      }
    }, 1000)
    if (typeof timer.unref === 'function') timer.unref()
  }
}
