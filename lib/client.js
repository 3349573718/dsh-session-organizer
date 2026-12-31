/* dsh-session-organizer — 客户端半区
 *
 * 提供：
 *   1) 会话右键菜单项「彻底删除会话…」（sidebar.workspaces.session.menu.item）
 *   2) 侧栏入口「会话清理」+ 主区页面（sidebar.panellist / main）
 *   3) 全屏模态面板：全部会话列表 → 预览删除（会话文件夹全部内容 + DSH 数据）→
 *      可选备份 → 输入大写 DELETE → 派发离线 helper（退出 DSH→删除/回滚→重启）
 *
 * 无构建依赖，手写 ModuleLoader 包格式；React 与 ui-primitives 取自 DSH 的静态模块表。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-organizer',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement
    var API = '/dsh-session-organizer'
    var PANEL_ID = 'dsh-session-organizer'
    var STYLE_ID = 'dso-panel-style'
    var dlg = null

    // ------------------------------------------------------------------ 小工具
    function formatSize(n) {
      var v = Number(n) || 0
      if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB'
      if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB'
      if (v >= 1024) return (v / 1024).toFixed(1) + ' KB'
      return v + ' B'
    }
    function pad2(n) { return n < 10 ? '0' + n : '' + n }
    function formatTime(v) {
      if (!v) return '—'
      var d = new Date(Number(v) || v)
      if (isNaN(d.getTime())) return String(v)
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
    }
    function formatRelative(v) {
      var ms = Number(v) || 0
      if (!ms) return ''
      var diff = Date.now() - ms
      if (diff < 0) diff = 0
      var min = Math.floor(diff / 60000)
      if (min < 1) return '刚刚'
      if (min < 60) return min + ' 分钟前'
      var hr = Math.floor(min / 60)
      if (hr < 24) return hr + ' 小时前'
      var day = Math.floor(hr / 24)
      if (day < 30) return day + ' 天前'
      return formatTime(ms)
    }

    // ------------------------------------------------------------------ 当前会话 / 首次说明
    var GUIDE_KEY = 'dsh.session-organizer.guide'
    var GUIDE_VERSION = 1

    function getCurrentSessionId() {
      try {
        var raw = localStorage.getItem('dsh.sessions.current')
        if (!raw) return ''
        var v = JSON.parse(raw)
        if (v && typeof v === 'object') return String(v.sessionId || '')
        if (typeof v === 'string') return v
      } catch (e) { /* localStorage 不可用或内容损坏时按未知处理 */ }
      return ''
    }

    function guideSeen() {
      try {
        return Number(localStorage.getItem(GUIDE_KEY) || 0) >= GUIDE_VERSION
      } catch (e) {
        return false
      }
    }

    function markGuideSeen() {
      try { localStorage.setItem(GUIDE_KEY, String(GUIDE_VERSION)) } catch (e) { /* 隐私模式忽略 */ }
    }

    function guideP(html) {
      var n = document.createElement('p')
      n.style.margin = '4px 0'
      n.innerHTML = html
      return n
    }

    function guideH4(text) {
      var n = document.createElement('h4')
      n.textContent = text
      return n
    }

    function guideUl(items) {
      var ul = document.createElement('ul')
      items.forEach(function (it) {
        var li = document.createElement('li')
        li.innerHTML = it
        ul.appendChild(li)
      })
      return ul
    }

    function showGuide(opts) {
      opts = opts || {}
      var firstRun = !!opts.firstRun
      if (document.getElementById('dso-guide-mask')) return

      var mask = el('div', 'dso-guide-mask')
      mask.id = 'dso-guide-mask'
      applyPalette(mask)
      var box = el('div', 'dso-guide')
      mask.appendChild(box)

      var head = el('div', 'dso-guide-head')
      var h3 = el('h3', '', firstRun ? '首次使用：先读这几条' : '会话清理 · 使用说明与注意事项')
      head.appendChild(h3)
      head.appendChild(el('span', 'dso-guide-ver', 'dsh-session-organizer v0.6.1'))
      box.appendChild(head)

      var body = el('div', 'dso-guide-body')
      body.appendChild(guideH4('它做什么'))
      body.appendChild(guideP('把选中会话的<b>专属文件夹</b>与 DSH 里的全部痕迹一次清掉，避免删完还留下残留：'))
      body.appendChild(guideUl([
        '会话专属文件夹（含改名遗留的旧壳目录）内的全部文件',
        'DSH 会话存档、标题缓存（projcache）、workspace.json 登记 / 归档 / 置顶',
        '本插件注册表、会话搜索缓存（下次启动自动重建）',
        '主会话名下的<b>全部子代理会话</b>会自动归组，随主会话一起预览、备份、删除与回滚',
        '可选：若该工作区文件夹<b>只属于所选会话</b>，且工作区这一层没有未登记/未归属内容（每个顶层条目都必须是所选会话登记过的专属文件夹或旧壳），可在最终确认区勾选「同时清理并备份整个工作区文件夹」整夹删除；只要存在其他会话、未登记文件、直接放在工作区层的产物或未归属目录，该选项就不可用，只清理专属子文件夹与 DSH 数据，未归属内容原样保留'
      ]))

      body.appendChild(guideH4('注意事项（务必先看）'))
      var risk = el('div', 'dso-guide-risk')
      risk.innerHTML = '<b>删除不可逆。</b>不勾选备份时没有回收站、没有撤销；勾选备份后可在「备份与回滚」中恢复。'
      body.appendChild(risk)
      body.appendChild(guideUl([
        '<b>DSH 会被关闭再自动重启。</b>删除在 DSH 完全退出后离线执行，完成后自动拉起 DSH，页面会断开约 10–25 秒，属于正常现象。',
        '<b>当前正在查看的会话不能删除。</b>列表里会锁定该会话，服务端也会再次拒绝，避免删掉自己脚下的会话。',
        '<b>不要同时开多个 DSH 操作同一 profile。</b>检测到多个 DSH 主进程时插件会阻止预览和删除，请先关闭多余窗口。',
        '<b>先预览再删。</b>「预览删除」只读，不会改动任何文件；核对清楚会话、子代理和文件列表后再输入 DELETE。',
        '<b>仅支持 Windows。</b>依赖 PowerShell 5.1+、任务计划程序和 Win32 窗口消息。'
      ]))

      body.appendChild(guideH4('怎么用'))
      body.appendChild(guideUl([
        '左侧「会话清理」或右键会话「彻底删除会话…」打开面板，勾选一个或多个主会话。',
        '点击「预览删除」，核对专属文件夹、DSH 存档、缓存与子代理明细；预览底部的最终确认区固定在右侧底栏，随时可见。',
        '预览里 ① 首先显示<b>工作区文件夹</b>（本会话真实文件所在，例如 E:\\DSH-工作区\\项目名），文件树默认折叠目录、支持展开/收起全部；点「在资源管理器中打开」或「查看文件夹全部内容」即可查看真实文件，全量内容支持搜索筛选、按类型筛选、折叠/展开文件，图片与超出单次文本上限的文件按需点击加载；② 是 C 盘的 DSH 内部程序存档，不是你的会话文件夹。',
        '需要回滚就保持勾选「删除前创建备份」；只有工作区文件夹只属于所选会话且这一层没有未归属内容时，才能勾选「同时清理并备份整个工作区文件夹」。',
        '在确认框输入纯英文大写 <code>DELETE</code>，再点「确认删除」。'
      ]))

      body.appendChild(guideH4('删错了怎么办'))
      body.appendChild(guideP('进入「备份与回滚」页，选择备份批次，勾选要恢复的会话后点「回滚所选」。回滚会先退出并重启 DSH，恢复所选会话的文件夹、会话存档、标题缓存，并把这些会话合并放回原工作区；不会覆盖其他会话的新改动。'))

      body.appendChild(guideH4('卸载'))
      body.appendChild(guideP('在插件管理里禁用或移除 <code>dsh-session-organizer</code> 后重启 DSH 即可，插件本身不额外留后台服务。'))
      box.appendChild(body)

      var foot = el('div', 'dso-guide-foot')
      var okCheck = null
      if (firstRun) {
        var label = el('label', 'dso-guide-check')
        okCheck = document.createElement('input')
        okCheck.type = 'checkbox'
        label.appendChild(okCheck)
        label.appendChild(document.createTextNode('我已了解删除不可逆'))
        foot.appendChild(label)
        foot.appendChild(el('span', 'dso-grow', '')).style.flex = '1'
      } else {
        foot.appendChild(el('span', 'dso-grow', '')).style.flex = '1'
      }
      var closeBtn = el('button', 'dso-btn primary', firstRun ? '开始使用' : '知道了')
      closeBtn.type = 'button'
      if (firstRun) closeBtn.disabled = true
      if (okCheck) okCheck.addEventListener('change', function () { closeBtn.disabled = !okCheck.checked })

      function onKey(e) {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        if (!firstRun || (okCheck && okCheck.checked)) close()
      }
      function close() {
        markGuideSeen()
        if (mask.parentNode) mask.parentNode.removeChild(mask)
        document.removeEventListener('keydown', onKey, true)
      }
      closeBtn.addEventListener('click', close)
      foot.appendChild(closeBtn)
      box.appendChild(foot)

      mask.addEventListener('mousedown', function (e) {
        if (!firstRun && e.target === mask) close()
      })
      document.addEventListener('keydown', onKey, true)
      document.body.appendChild(mask)
    }

    function el(tag, cls, text) {
      var n = document.createElement(tag)
      if (cls) n.className = cls
      if (text !== undefined && text !== null) n.textContent = String(text)
      return n
    }
    function clear(node) { while (node.firstChild) node.removeChild(node.firstChild) }
    function basename(p) {
      if (!p) return ''
      var s = String(p).replace(/[\\/]+$/, '')
      var i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
      return i >= 0 ? s.slice(i + 1) : s
    }
    function fetchJson(path, options) {
      var opts = options || {}
      opts.credentials = 'same-origin'
      if (opts.body && !opts.headers) opts.headers = { 'Content-Type': 'application/json' }
      return fetch(API + path, opts).then(function (res) {
        return res.text().then(function (t) {
          var data = null
          try { data = t ? JSON.parse(t) : null } catch (e) { data = null }
          if (!res.ok || !data || data.ok === false) {
            var msg = data ? (data.detail || data.error || ('HTTP ' + res.status)) : ('HTTP ' + res.status + ' ' + String(t || '').slice(0, 200))
            var err = new Error(msg)
            err.data = data
            throw err
          }
          return data
        })
      })
    }

    // ------------------------------------------------------------------ 样式
    function ensureStyle() {
      if (document.getElementById(STYLE_ID)) return
      var st = document.createElement('style')
      st.id = STYLE_ID
      st.textContent = [
        '.dso-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.52);backdrop-filter:blur(2px);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",sans-serif;font-size:13px;line-height:1.5;color:var(--dso-fg)}',
        '.dso-modal{width:min(1120px,94vw);height:min(790px,92vh);background:var(--dso-bg);border:1px solid var(--dso-border);border-radius:14px;box-shadow:0 24px 80px rgba(0,0,0,.45);display:flex;flex-direction:column;overflow:hidden}',
        '.dso-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:16px 20px 10px;flex:none}',
        '.dso-title{font-size:17px;font-weight:650;letter-spacing:.2px}',
        '.dso-sub{font-size:12px;color:var(--dso-muted);margin-top:3px}',
        '.dso-x{border:0;background:transparent;color:var(--dso-muted);font-size:22px;line-height:1;cursor:pointer;padding:2px 8px;border-radius:8px;flex:none}',
        '.dso-x:hover{background:var(--dso-hover);color:var(--dso-fg)}',
        '.dso-tabs{display:flex;align-items:center;gap:4px;padding:0 20px;border-bottom:1px solid var(--dso-border);flex:none}',
        '.dso-tab{border:0;background:transparent;color:var(--dso-muted);padding:9px 12px 8px;font-size:13px;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px}',
        '.dso-tab:hover{color:var(--dso-fg)}',
        '.dso-tab.active{color:var(--dso-fg);border-bottom-color:var(--dso-accent);font-weight:600}',
        '.dso-last-chip{margin-left:auto;font-size:12px;color:var(--dso-muted);cursor:pointer;padding:4px 8px;border-radius:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:46%}',
        '.dso-last-chip:hover{background:var(--dso-hover);color:var(--dso-fg)}',
        '.dso-banner{margin:10px 20px 0;padding:9px 12px;border-radius:9px;border:1px solid var(--dso-border);background:var(--dso-panel);display:flex;align-items:center;gap:10px;font-size:12px;flex:none}',
        '.dso-banner .dso-grow{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dso-link{color:var(--dso-accent);cursor:pointer;background:none;border:0;padding:0;font-size:12px;text-decoration:underline}',
        '.dso-warnbar{margin:10px 20px 0;padding:8px 12px;border-radius:9px;border:1px solid var(--dso-warn-border);background:var(--dso-warn-bg);color:var(--dso-warn);display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:1.5;flex:none}',
        '.dso-warnbar-body{flex:1;min-width:0}',
        '.dso-warnbar b{font-weight:650}',
        '.dso-guide-mask{position:fixed;inset:0;z-index:2147483200;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.62);padding:20px}',
        '.dso-guide{width:min(680px,94vw);max-height:88vh;overflow:auto;background:var(--dso-bg);color:var(--dso-fg);border:1px solid var(--dso-border);border-radius:14px;box-shadow:0 24px 80px rgba(0,0,0,.5);font-size:13px;line-height:1.65}',
        '.dso-guide-head{display:flex;align-items:center;gap:10px;padding:14px 18px 10px;border-bottom:1px solid var(--dso-border)}',
        '.dso-guide-head h3{margin:0;font-size:15px}',
        '.dso-guide-ver{margin-left:auto;font-size:11.5px;color:var(--dso-muted)}',
        '.dso-guide-body{padding:10px 18px 4px}',
        '.dso-guide-body h4{margin:11px 0 4px;font-size:13px}',
        '.dso-guide-body ul{margin:4px 0 8px;padding-left:20px}',
        '.dso-guide-body li{margin:3px 0}',
        '.dso-guide-body code{font-family:Consolas,"Cascadia Mono",monospace;font-size:11.5px;background:var(--dso-panel);padding:1px 4px;border-radius:4px}',
        '.dso-guide-risk{border:1px solid var(--dso-danger-border);background:var(--dso-danger-bg);color:var(--dso-danger);border-radius:8px;padding:8px 11px;font-size:12.5px;margin:6px 0 8px}',
        '.dso-guide-foot{display:flex;align-items:center;gap:10px;padding:12px 18px 14px;border-top:1px solid var(--dso-border);flex-wrap:wrap}',
        '.dso-guide-check{display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer}',
        '.dso-guide-check input{width:15px;height:15px;accent-color:var(--dso-accent)}',
        '.dso-body{flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column}',
        '.dso-cols{display:flex;flex:1;min-height:0}',
        '.dso-left{width:330px;min-width:260px;border-right:1px solid var(--dso-border);display:flex;flex-direction:column;min-height:0;flex:none}',
        '.dso-search{margin:12px 12px 8px;padding:7px 10px;border-radius:8px;border:1px solid var(--dso-border);background:var(--dso-panel);color:var(--dso-fg);font-size:12.5px;outline:none;flex:none}',
        '.dso-search:focus{border-color:var(--dso-accent)}',
        '.dso-selbar{display:flex;align-items:center;gap:6px;padding:0 12px 8px;font-size:11.5px;color:var(--dso-muted);flex:none;flex-wrap:wrap}',
        '.dso-selbar .dso-grow{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.dso-mini-btn{border:1px solid var(--dso-border);background:transparent;color:var(--dso-fg);border-radius:6px;padding:2px 7px;font-size:11px;cursor:pointer;font-family:inherit}',
        '.dso-mini-btn:hover:not(:disabled){background:var(--dso-hover)}',
        '.dso-mini-btn:disabled{opacity:.4;cursor:not-allowed}',
        '.dso-list{flex:1;overflow-y:auto;padding:0 8px 12px}',
        '.dso-row{display:flex;align-items:flex-start;gap:8px;width:100%;box-sizing:border-box;border:1px solid transparent;background:transparent;color:inherit;border-radius:9px;padding:8px 10px;margin-bottom:3px;cursor:pointer;font:inherit}',
        '.dso-row:hover{background:var(--dso-hover)}',
        '.dso-row.sel{background:var(--dso-sel);border-color:var(--dso-accent)}',
        '.dso-row-cb{margin:3px 0 0;width:15px;height:15px;accent-color:var(--dso-accent);flex:none;cursor:pointer}',
        '.dso-row-main{flex:1;min-width:0;border:0;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer;padding:0}',
        '.dso-row-top{display:flex;align-items:center;gap:6px}',
        '.dso-row-title{font-weight:600;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.dso-row-meta{font-size:11.5px;color:var(--dso-muted);margin-top:3px;display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
        '.dso-badge{display:inline-block;padding:0 6px;border-radius:5px;font-size:10.5px;line-height:17px;border:1px solid var(--dso-border);color:var(--dso-muted);white-space:nowrap}',
        '.dso-badge.danger{border-color:var(--dso-danger-border);color:var(--dso-danger);background:var(--dso-danger-bg)}',
        '.dso-badge.warn{border-color:var(--dso-warn-border);color:var(--dso-warn);background:var(--dso-warn-bg)}',
        '.dso-badge.ok{border-color:var(--dso-ok-border);color:var(--dso-ok);background:var(--dso-ok-bg)}',
        '.dso-right{flex:1;min-width:0;min-height:0;overflow:hidden;display:flex;flex-direction:column}',
        '.dso-right-scroll{flex:1;min-height:0;overflow-y:auto;padding:14px 20px 24px}',
        '.dso-confirm-dock{flex:none;max-height:38%;overflow-y:auto;border-top:1px solid var(--dso-border);background:var(--dso-panel2);padding:6px 20px 8px;box-shadow:0 -8px 24px rgba(0,0,0,.28)}',
        '.dso-confirm-dock .dso-backup-opt{margin-top:5px;padding:5px 9px;gap:7px;border-radius:8px;background:var(--dso-panel);font-size:12px;line-height:1.45}',
        '.dso-confirm-dock .dso-backup-opt input{margin-top:1px;width:14px;height:14px}',
        '.dso-confirm-dock .dso-note{font-size:11px;line-height:1.4;margin:2px 0 0}',
        '.dso-confirm-dock .dso-danger-zone{margin-top:6px;padding:7px 10px;border-radius:8px}',
        '.dso-confirm-dock .dso-danger-title{margin-bottom:3px;font-size:12.5px}',
        '.dso-confirm-dock .dso-danger-desc{margin-bottom:5px;font-size:11.5px;line-height:1.45}',
        '.dso-confirm-dock .dso-confirm-row{gap:7px;align-items:center}',
        '.dso-confirm-dock .dso-confirm-input{height:32px;min-height:32px;line-height:18px;padding:0 9px;font-size:12.5px;box-sizing:border-box}',
        '.dso-confirm-dock .dso-btn{padding:5px 11px;font-size:12px;line-height:18px;height:32px;box-sizing:border-box}',
        '.dso-confirm-dock .dso-confirm-hint{margin-top:4px;font-size:11px;line-height:1.4}',
        '.dso-confirm-dock .dso-warnbox{margin-top:5px;padding:5px 8px;font-size:11.5px}',
        '.dso-empty{padding:40px 20px;color:var(--dso-muted);text-align:center}',
        '.dso-sel-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:10px}',
        '.dso-sel-title{font-size:15.5px;font-weight:650;word-break:break-all}',
        '.dso-sel-id{font-size:11.5px;color:var(--dso-muted);font-family:Consolas,"Cascadia Mono",monospace;word-break:break-all;margin-top:2px}',
        '.dso-btn{border:1px solid var(--dso-border);background:var(--dso-panel);color:var(--dso-fg);border-radius:8px;padding:6px 12px;font-size:12.5px;cursor:pointer;font-family:inherit;white-space:nowrap}',
        '.dso-btn:hover:not(:disabled){background:var(--dso-hover)}',
        '.dso-btn:disabled{opacity:.45;cursor:not-allowed}',
        '.dso-btn.primary{background:var(--dso-accent);border-color:var(--dso-accent);color:var(--dso-accent-fg);font-weight:600}',
        '.dso-btn.primary:hover:not(:disabled){filter:brightness(1.08);background:var(--dso-accent)}',
        '.dso-btn.danger{background:var(--dso-danger);border-color:var(--dso-danger);color:#fff;font-weight:650}',
        '.dso-btn.danger:hover:not(:disabled){filter:brightness(1.08);background:var(--dso-danger)}',
        '.dso-card{border:1px solid var(--dso-border);border-radius:10px;margin:10px 0;overflow:hidden;background:var(--dso-panel)}',
        '.dso-card-head{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--dso-border);font-weight:600;background:var(--dso-panel2)}',
        '.dso-card-head .dso-count{font-weight:400;color:var(--dso-muted);font-size:11.5px;margin-left:auto;white-space:nowrap}',
        '.dso-card-body{padding:9px 12px}',
        '.dso-batch-item{border-top:1px dashed var(--dso-border);margin-top:14px;padding-top:12px}',
        '.dso-batch-item:first-of-type{border-top:0;margin-top:0;padding-top:0}',
        '.dso-batch-head{display:flex;align-items:baseline;gap:8px;margin-bottom:2px}',
        '.dso-batch-title{font-size:14px;font-weight:650;word-break:break-all}',
        '.dso-batch-head .dso-count{margin-left:auto;font-weight:400;color:var(--dso-muted);font-size:11.5px;white-space:nowrap}',
        '.dso-bk-items{margin-top:8px;border:1px solid var(--dso-border);border-radius:8px;overflow:hidden}',
        '.dso-bk-item{display:flex;align-items:center;gap:8px;padding:6px 9px;border-top:1px solid var(--dso-border);font-size:12px}',
        '.dso-bk-item:first-child{border-top:0}',
        '.dso-bk-item input{width:14px;height:14px;accent-color:var(--dso-accent);flex:none;cursor:pointer}',
        '.dso-bk-item .nm{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.dso-bk-item .meta{color:var(--dso-muted);font-size:11px;flex:none}',
        '.dso-path{font-family:Consolas,"Cascadia Mono",monospace;font-size:11.5px;color:var(--dso-muted);word-break:break-all}',
        '.dso-note{font-size:12px;color:var(--dso-muted);margin:4px 0}',
        '.dso-tree{max-height:260px;overflow:auto;border:1px solid var(--dso-border);border-radius:7px;background:var(--dso-bg);padding:5px 0;margin-top:6px}',
        '.dso-tree-wrap.has-bar .dso-tree{margin-top:0}',
        '.dso-tree-bar{display:flex;align-items:center;gap:6px;margin-top:6px;margin-bottom:4px}',
        '.dso-entry.dir{cursor:pointer;user-select:none}',
        '.dso-entry .arrow{width:14px;text-align:center;flex:none;font-size:10px;opacity:.75}',
        '.dso-entry .cnt{font-size:10.5px;color:var(--dso-muted);flex:none}',
        '.dso-viewer-toolbar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:2px 0 10px}',
        '.dso-chip{border:1px solid var(--dso-border);background:var(--dso-panel);color:var(--dso-fg);border-radius:999px;padding:3px 9px;font-size:11.5px;cursor:pointer;font-family:inherit}',
        '.dso-chip:hover{background:var(--dso-hover)}',
        '.dso-chip.active{background:var(--dso-accent);border-color:var(--dso-accent);color:var(--dso-accent-fg);font-weight:600}',
        '.dso-viewer-search{flex:1;min-width:160px;padding:5px 9px;border-radius:8px;border:1px solid var(--dso-border);background:var(--dso-panel);color:var(--dso-fg);font-size:12px;outline:none}',
        '.dso-allfile-head{cursor:pointer;user-select:none}',
        '.dso-allfile .dso-caret{flex:none;font-size:10px;opacity:.75}',
        '.dso-allfile.loading{opacity:.7}',
        '.dso-sub-details{margin-top:6px}',
        '.dso-sub-details summary{cursor:pointer;font-size:12px;color:var(--dso-accent);outline:none;user-select:none}',
        '.dso-sub-list{margin-top:6px;max-height:320px;overflow:auto;border:1px solid var(--dso-border);border-radius:7px;background:var(--dso-bg)}',
        '.dso-sub-item{padding:6px 10px;border-top:1px solid var(--dso-border);font-size:12px}',
        '.dso-sub-item:first-child{border-top:0}',
        '.dso-sub-item:hover{background:var(--dso-hover)}',
        '.dso-sub-name{display:flex;gap:6px;align-items:baseline}',
        '.dso-sub-name .nm{font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dso-sub-name .id{font-family:Consolas,"Cascadia Mono",monospace;font-size:11px;color:var(--dso-muted);flex:none}',
        '.dso-sub-meta{font-size:11px;color:var(--dso-muted);margin-top:2px;word-break:break-all}',
        '.dso-sub-files{display:flex;flex-wrap:wrap;gap:3px 10px;margin-top:4px}',
        '.dso-entry{display:flex;align-items:baseline;gap:6px;padding:1px 10px;font-size:12px;white-space:nowrap}',
        '.dso-entry:hover{background:var(--dso-hover)}',
        '.dso-entry .ic{width:16px;text-align:center;flex:none;font-size:11px;opacity:.75}',
        '.dso-entry .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}',
        '.dso-entry.dir .nm{color:var(--dso-fg);font-weight:550}',
        '.dso-entry .sz{color:var(--dso-muted);font-size:11px;flex:none}',
        '.dso-entry.clickable{cursor:pointer}',
        '.dso-entry.clickable:hover .nm{color:var(--dso-accent);text-decoration:underline}',
        '.dso-entry .view{font-size:10.5px;color:var(--dso-accent);flex:none;opacity:.85}',
        '.dso-entry .openlink{font-size:10.5px;color:var(--dso-accent);flex:none;cursor:pointer;border:1px solid var(--dso-border);border-radius:5px;padding:0 5px;margin-left:5px}',
        '.dso-entry .openlink:hover{background:var(--dso-hover);text-decoration:none}',
        '.dso-filebtn{border:0;background:transparent;padding:0;margin:0;color:var(--dso-accent);cursor:pointer;font:inherit;text-align:left;word-break:break-all}',
        '.dso-filebtn:hover{text-decoration:underline}',
        '.dso-viewer-mask{position:fixed;inset:0;z-index:2147483100;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.58);backdrop-filter:blur(2px);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",sans-serif;font-size:13px;line-height:1.5;color:var(--dso-fg)}',
        '.dso-viewer{width:min(940px,92vw);height:min(760px,88vh);background:var(--dso-bg);color:var(--dso-fg);border:1px solid var(--dso-border);border-radius:14px;box-shadow:0 24px 80px rgba(0,0,0,.5);display:flex;flex-direction:column;overflow:hidden}',
        '.dso-viewer-head{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--dso-border);background:var(--dso-panel2);flex:none}',
        '.dso-viewer-title{font-size:14px;font-weight:650;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dso-viewer-meta{font-size:11.5px;color:var(--dso-muted);margin-left:auto;flex:none}',
        '.dso-viewer-close{border:1px solid var(--dso-border);background:var(--dso-panel);color:var(--dso-fg);border-radius:7px;width:28px;height:28px;font-size:17px;line-height:1;cursor:pointer;flex:none}',
        '.dso-viewer-close:hover{background:var(--dso-hover)}',
        '.dso-viewer-path{padding:7px 16px;border-bottom:1px solid var(--dso-border);background:var(--dso-panel);flex:none}',
        '.dso-viewer-body{flex:1;overflow:auto;padding:12px 16px 18px;min-height:0}',
        '.dso-viewer-pre{margin:0;white-space:pre-wrap;word-break:break-word;font-family:Consolas,"Cascadia Mono","Microsoft YaHei UI",monospace;font-size:12.5px;line-height:1.65;color:var(--dso-fg);user-select:text}',
        '.dso-viewer-img{max-width:100%;max-height:100%;display:block;margin:0 auto;border-radius:8px;border:1px solid var(--dso-border)}',
        '.dso-viewer-note{font-size:11.5px;color:var(--dso-muted);margin:10px 0 0}',
        '.dso-folder-actions{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin:6px 0 8px}',
        '.dso-folder-actions .dso-btn{padding:4px 9px;font-size:11.5px;border-radius:7px}',
        '.dso-allfile{border:1px solid var(--dso-border);border-radius:9px;margin:10px 0;overflow:hidden;background:var(--dso-panel)}',
        '.dso-allfile-head{display:flex;align-items:baseline;gap:8px;padding:7px 10px;background:var(--dso-panel2);border-bottom:1px solid var(--dso-border);font-size:12px}',
        '.dso-allfile-head .nm{font-weight:650;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:Consolas,"Cascadia Mono",monospace}',
        '.dso-allfile-head .sz{margin-left:auto;color:var(--dso-muted);font-size:11px;flex:none}',
        '.dso-allfile-body{padding:8px 10px}',
        '.dso-allfile-body .dso-viewer-img{max-height:520px}',
        '.dso-muted{color:var(--dso-muted)}',
        '.dso-warnbox{border:1px solid var(--dso-warn-border);background:var(--dso-warn-bg);color:var(--dso-warn);border-radius:8px;padding:8px 11px;font-size:12px;margin-top:8px}',
        '.dso-errbox{border:1px solid var(--dso-danger-border);background:var(--dso-danger-bg);color:var(--dso-danger);border-radius:8px;padding:8px 11px;font-size:12px;margin-top:8px;white-space:pre-wrap;word-break:break-word}',
        '.dso-okbox{border:1px solid var(--dso-ok-border);background:var(--dso-ok-bg);color:var(--dso-ok);border-radius:8px;padding:7px 11px;font-size:12px;margin-top:8px}',
        '.dso-backup-opt{display:flex;align-items:flex-start;gap:9px;padding:10px 12px;border:1px solid var(--dso-border);border-radius:10px;margin-top:10px;background:var(--dso-panel);cursor:pointer}',
        '.dso-backup-opt input{margin-top:2px;width:15px;height:15px;accent-color:var(--dso-accent);flex:none;cursor:pointer}',
        '.dso-danger-zone{border:1px solid var(--dso-danger-border);border-radius:10px;padding:12px 13px;margin-top:12px;background:var(--dso-danger-bg)}',
        '.dso-danger-title{font-weight:650;color:var(--dso-danger);margin-bottom:5px;font-size:13px}',
        '.dso-danger-desc{font-size:12px;color:var(--dso-fg);opacity:.88;margin-bottom:9px}',
        '.dso-confirm-row{display:flex;gap:9px;align-items:center;flex-wrap:wrap}',
        '.dso-confirm-input{flex:1;min-width:190px;padding:8px 10px;border-radius:8px;border:1px solid var(--dso-danger-border);background:var(--dso-bg);color:var(--dso-fg);font-family:Consolas,"Cascadia Mono",monospace;font-size:13px;letter-spacing:1.5px;outline:none}',
        '.dso-confirm-input:focus{border-color:var(--dso-danger);box-shadow:0 0 0 2px var(--dso-danger-bg)}',
        '.dso-confirm-hint{font-size:11.5px;color:var(--dso-muted);margin-top:6px}',
        '.dso-backups-tab{flex:1;overflow-y:auto;padding:16px 22px 26px}',
        '.dso-section-title{font-size:14px;font-weight:650;margin:6px 0 8px;display:flex;align-items:center;gap:10px}',
        '.dso-backup-card{border:1px solid var(--dso-border);border-radius:10px;padding:11px 13px;margin-bottom:9px;background:var(--dso-panel)}',
        '.dso-backup-card .top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.dso-backup-card .ttl{font-weight:600;font-size:13.5px}',
        '.dso-backup-card .meta{font-size:11.5px;color:var(--dso-muted);margin-top:4px;display:flex;gap:10px;flex-wrap:wrap}',
        '.dso-backup-card .actions{margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
        '.dso-pre{max-height:190px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:Consolas,"Cascadia Mono",monospace;font-size:11.5px;background:var(--dso-bg);border:1px solid var(--dso-border);border-radius:7px;padding:8px 10px;margin:6px 0 0;color:var(--dso-fg)}',
        '.dso-spinner{width:20px;height:20px;border-radius:50%;border:2px solid var(--dso-border);border-top-color:var(--dso-accent);animation:dso-spin .8s linear infinite;flex:none}',
        '@keyframes dso-spin{to{transform:rotate(360deg)}}',
        '.dso-fullmsg{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:40px;gap:14px}',
        '.dso-fullmsg h3{margin:0;font-size:16px}',
        '.dso-fullmsg p{margin:0;color:var(--dso-muted);max-width:560px;white-space:pre-wrap}',
        '.dso-menu-item{display:flex;align-items:center;gap:8px;width:100%;padding:5px 10px;border:0;background:transparent;color:#e5534b;border-radius:6px;cursor:pointer;font:inherit;text-align:left}',
        '.dso-menu-item:hover{background:rgba(229,83,75,.12)}',
        '.dso-panel-page{height:100%;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}',
        '.dso-panel-card{max-width:520px;text-align:center}',
        '.dso-panel-card h2{font-size:18px;margin:0 0 8px}',
        '.dso-panel-card p{margin:0 0 16px;opacity:.72;font-size:13px;line-height:1.7}'
      ].join('\n')
      document.head.appendChild(st)
    }

    function computePalette() {
      var dark = true
      try {
        var bg = getComputedStyle(document.body).backgroundColor || ''
        var m = /rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(bg)
        if (m) {
          var lum = (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000
          dark = lum < 140
        } else {
          dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        }
      } catch (e) { /* 默认深色 */ }
      if (dark) {
        return {
          '--dso-bg': '#17181c', '--dso-panel': '#1f2127', '--dso-panel2': '#24262e', '--dso-fg': '#eceef2',
          '--dso-muted': 'rgba(236,238,242,.58)', '--dso-border': 'rgba(255,255,255,.12)', '--dso-hover': 'rgba(255,255,255,.08)',
          '--dso-sel': 'rgba(96,150,255,.16)', '--dso-accent': '#6f9dff', '--dso-accent-fg': '#0d1220',
          '--dso-danger': '#ff6b6b', '--dso-danger-bg': 'rgba(255,107,107,.09)', '--dso-danger-border': 'rgba(255,107,107,.38)',
          '--dso-warn': '#e6b450', '--dso-warn-bg': 'rgba(230,180,80,.09)', '--dso-warn-border': 'rgba(230,180,80,.35)',
          '--dso-ok': '#63d18b', '--dso-ok-bg': 'rgba(99,209,139,.09)', '--dso-ok-border': 'rgba(99,209,139,.35)'
        }
      }
      return {
        '--dso-bg': '#ffffff', '--dso-panel': '#f7f8fa', '--dso-panel2': '#f0f2f5', '--dso-fg': '#1c1e22',
        '--dso-muted': 'rgba(28,30,34,.58)', '--dso-border': 'rgba(0,0,0,.12)', '--dso-hover': 'rgba(0,0,0,.055)',
        '--dso-sel': 'rgba(45,110,240,.10)', '--dso-accent': '#2d6ef0', '--dso-accent-fg': '#ffffff',
        '--dso-danger': '#d9383a', '--dso-danger-bg': 'rgba(217,56,58,.06)', '--dso-danger-border': 'rgba(217,56,58,.36)',
        '--dso-warn': '#a66a00', '--dso-warn-bg': 'rgba(200,130,0,.08)', '--dso-warn-border': 'rgba(200,130,0,.32)',
        '--dso-ok': '#1f8a4c', '--dso-ok-bg': 'rgba(31,138,76,.08)', '--dso-ok-border': 'rgba(31,138,76,.3)'
      }
    }

    function applyPalette(node) {
      var p = computePalette()
      Object.keys(p).forEach(function (k) { node.style.setProperty(k, p[k]) })
    }

    // ------------------------------------------------------------------ 状态
    function initialState() {
      return {
        tab: 'delete',
        sessions: null, sessionsError: '', instances: null,
        currentSessionId: '',
        filter: '',
        selectedIds: {},
        preview: null, previewKey: '', previewLoading: false, previewError: '',
        backup: true,
        cleanWorkspaceFolder: false,
        confirmText: '',
        busy: false, actionError: '',
        backups: null, backupsLoading: false, backupsError: '',
        lastRun: null, lastRunLoading: false, lastRunLoaded: false,
        rollbackConfirm: null, rollbackPicks: {}, rollbackError: ''
      }
    }

    function selectedIdList() {
      if (!dlg) return []
      var st = dlg.state
      return Object.keys(st.selectedIds).filter(function (id) { return st.selectedIds[id] === true })
    }
    function selectionKey(ids) {
      return ids.slice().sort().join(',')
    }
    function findSession(id) {
      if (!dlg || !dlg.state.sessions) return null
      var rows = dlg.state.sessions
      for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return rows[i]
      return null
    }

    // ------------------------------------------------------------------ 对话框骨架
    function buildDialog() {
      ensureStyle()
      var overlay = el('div', 'dso-overlay')
      applyPalette(overlay)
      var modal = el('div', 'dso-modal')
      overlay.appendChild(modal)

      var head = el('div', 'dso-head')
      var titleWrap = el('div', '')
      titleWrap.appendChild(el('div', 'dso-title', '彻底删除会话'))
      titleWrap.appendChild(el('div', 'dso-sub', '清理会话文件夹 + DSH 会话存档 / 缓存 / 登记；删除前可备份，误删可回滚'))
      head.appendChild(titleWrap)
      var closeBtn = el('button', 'dso-x', '×')
      closeBtn.type = 'button'
      closeBtn.title = '关闭（Esc）'
      closeBtn.addEventListener('click', closeDialog)
      var helpBtn = el('button', 'dso-mini-btn', '使用说明')
      helpBtn.type = 'button'
      helpBtn.title = '查看使用说明与注意事项'
      helpBtn.style.marginRight = '2px'
      helpBtn.addEventListener('click', function () { showGuide({ firstRun: false }) })
      head.appendChild(helpBtn)
      head.appendChild(closeBtn)
      modal.appendChild(head)

      var tabs = el('div', 'dso-tabs')
      var tabDelete = el('button', 'dso-tab active', '删除会话')
      tabDelete.type = 'button'
      tabDelete.addEventListener('click', function () { switchTab('delete') })
      var tabBackups = el('button', 'dso-tab', '备份与回滚')
      tabBackups.type = 'button'
      tabBackups.addEventListener('click', function () { switchTab('backups') })
      var lastChip = el('div', 'dso-last-chip')
      lastChip.addEventListener('click', function () { switchTab('backups') })
      tabs.appendChild(tabDelete); tabs.appendChild(tabBackups); tabs.appendChild(lastChip)
      modal.appendChild(tabs)

      // 常驻风险提示条：不可关闭，避免用户误以为删除可撤销
      var warnbar = el('div', 'dso-warnbar')
      warnbar.appendChild(el('span', '', '⚠'))
      var warnbody = el('div', 'dso-warnbar-body')
      warnbody.appendChild(el('b', '', '删除不可逆。'))
      warnbody.appendChild(document.createTextNode(' 会清理所选会话的专属文件夹与 DSH 存档 / 缓存 / 登记，DSH 将自动退出并在清理后重启；只有勾选备份才可回滚。'))
      var warnLink = el('button', 'dso-link', '完整说明')
      warnLink.type = 'button'
      warnLink.style.marginLeft = '4px'
      warnLink.addEventListener('click', function () { showGuide({ firstRun: false }) })
      warnbody.appendChild(warnLink)
      warnbar.appendChild(warnbody)
      modal.appendChild(warnbar)

      var banner = el('div', 'dso-banner')
      banner.style.display = 'none'
      modal.appendChild(banner)

      var body = el('div', 'dso-body')
      modal.appendChild(body)

      overlay.addEventListener('mousedown', function (e) { if (e.target === overlay && !dlg.state.busy) closeDialog() })
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && !document.getElementById('dso-guide-mask') && dlg && dlg.overlay.style.display !== 'none' && !dlg.state.busy) closeDialog()
      })

      document.body.appendChild(overlay)
      dlg = {
        overlay: overlay, modal: modal, body: body, banner: banner,
        tabDelete: tabDelete, tabBackups: tabBackups, lastChip: lastChip,
        helpBtn: helpBtn,
        state: initialState()
      }
      dlg.state.lastRunLoaded = false
    }

    function closeDialog() {
      if (!dlg) return
      dlg.overlay.style.display = 'none'
    }

    function openDialog(preselectId) {
      ensureStyle()
      if (!dlg) buildDialog()
      applyPalette(dlg.overlay)
      dlg.overlay.style.display = 'flex'
      dlg.state = initialState()
      dlg.state.currentSessionId = getCurrentSessionId()
      if (preselectId && preselectId !== dlg.state.currentSessionId) dlg.state.selectedIds[preselectId] = true
      if (!guideSeen()) showGuide({ firstRun: true })
      refreshLastRun()
      loadSessions(preselectId || null)
    }

    function switchTab(tab) {
      if (!dlg || dlg.state.busy) return
      dlg.state.tab = tab
      dlg.state.actionError = ''
      dlg.state.rollbackError = ''
      dlg.state.rollbackConfirm = null
      render()
      if (tab === 'backups') {
        refreshLastRun()
        if (!dlg.state.backups && !dlg.state.backupsLoading) loadBackups()
      }
    }

    // ------------------------------------------------------------------ 数据加载
    function refreshLastRun(force) {
      if (!dlg) return
      if (dlg.state.lastRunLoaded && !force) { renderLastChip(); renderBanner(); return }
      dlg.state.lastRunLoading = true
      fetchJson('/last-run').then(function (d) {
        if (!dlg) return
        dlg.state.lastRun = d.found ? d.result : null
        dlg.state.lastRunLoading = false
        dlg.state.lastRunLoaded = true
        renderLastChip(); renderBanner()
        if (dlg.state.tab === 'backups') render()
      }).catch(function () {
        if (!dlg) return
        dlg.state.lastRunLoading = false
        dlg.state.lastRunLoaded = true
      })
    }

    function loadSessions(preselectId) {
      if (!dlg) return
      var st = dlg.state
      st.sessions = null
      st.sessionsError = ''
      st.preview = null
      st.previewKey = ''
      st.previewError = ''
      st.cleanWorkspaceFolder = false
      st.confirmText = ''
      render()
      fetchJson('/sessions').then(function (d) {
        if (!dlg) return
        dlg.state.sessions = d.sessions || []
        dlg.state.instances = d.instances || null
        dlg.state.currentSessionId = getCurrentSessionId()
        if (dlg.state.currentSessionId && dlg.state.selectedIds[dlg.state.currentSessionId]) delete dlg.state.selectedIds[dlg.state.currentSessionId]
        if (preselectId && preselectId !== dlg.state.currentSessionId) {
          var exists = dlg.state.sessions.some(function (s) { return s.id === preselectId })
          if (exists) {
            dlg.state.selectedIds = {}
            dlg.state.selectedIds[preselectId] = true
            requestPreview([preselectId])
          }
        }
        render()
      }).catch(function (e) {
        if (!dlg) return
        dlg.state.sessionsError = String(e.message || e)
        render()
      })
    }

    function loadBackups() {
      if (!dlg) return
      var st = dlg.state
      st.backupsLoading = true
      st.backupsError = ''
      render()
      fetchJson('/backups').then(function (d) {
        if (!dlg) return
        dlg.state.backups = d.backups || []
        dlg.state.backupsLoading = false
        render()
      }).catch(function (e) {
        if (!dlg) return
        dlg.state.backupsLoading = false
        dlg.state.backupsError = String(e.message || e)
        render()
      })
    }

    function requestPreview(idsOverride) {
      if (!dlg) return
      var st = dlg.state
      var ids = Array.isArray(idsOverride) ? idsOverride.slice() : selectedIdList()
      ids = ids.filter(function (id) { return id !== st.currentSessionId })
      if (!ids.length) return
      var key = selectionKey(ids)
      st.preview = null
      st.previewKey = ''
      st.previewError = ''
      st.previewLoading = true
      st.cleanWorkspaceFolder = false
      st.confirmText = ''
      st.actionError = ''
      render()
      fetchJson('/preview', { method: 'POST', body: JSON.stringify({ sessionIds: ids, currentSessionId: st.currentSessionId || '' }) }).then(function (d) {
        if (!dlg) return
        if (selectionKey(selectedIdList()) !== key) return
        dlg.state.preview = d
        dlg.state.previewKey = key
        dlg.state.previewLoading = false
        render()
      }).catch(function (e) {
        if (!dlg) return
        if (selectionKey(selectedIdList()) !== key) return
        dlg.state.previewLoading = false
        dlg.state.previewError = String(e.message || e)
        render()
      })
    }

    // ------------------------------------------------------------------ 动作
    function executeDelete() {
      var st = dlg && dlg.state
      if (!st || st.busy || !st.preview) return
      if (st.confirmText !== 'DELETE') return
      var ids = st.preview.sessionIds && st.preview.sessionIds.length ? st.preview.sessionIds.slice() : selectedIdList()
      ids = ids.filter(function (id) { return id !== st.currentSessionId })
      if (!ids.length) return
      st.busy = true
      st.actionError = ''
      render()
      fetchJson('/delete', {
        method: 'POST',
        body: JSON.stringify({ sessionIds: ids, backup: st.backup === true, cleanWorkspaceFolder: st.cleanWorkspaceFolder === true, confirm: 'DELETE', currentSessionId: st.currentSessionId || '' })
      }).then(function (d) {
        if (!dlg) return
        var n = ids.length
        var sum = st.preview.summary || {}
        var roots = Number(sum.rootCount) || 0
        var subs = Number(sum.subagentCount) || Math.max(0, n - roots)
        var subject = (roots > 0 ? roots + ' 个会话' : n + ' 个清理目标') + (subs > 0 ? '（含 ' + subs + ' 个子代理，共 ' + n + ' 个清理目标）' : '')
        var backupHint = d.backup ? '\n备份已创建（删除完成后可在「备份与回滚」中查看并回滚）。' : '\n本次未创建备份，删除后不可回滚。'
        var wfHint = st.cleanWorkspaceFolder ? '\n已同时选择清理整个工作区文件夹（只属于所选会话时才会整夹清理，并随备份一起保存）。' : ''
        showRestartScreen('删除任务已派发', '已选 ' + subject + '。DSH 将在约 ' + (d.quitIn || 8) + ' 秒后自动退出，随后离线清理这 ' + n + ' 个目标（主会话及其全部子代理）的全部内容，完成后自动重启。\n请稍候，无需手动操作。' + backupHint + wfHint)
      }).catch(function (e) {
        if (!dlg) return
        dlg.state.busy = false
        dlg.state.actionError = '派发失败：' + String(e.message || e)
        render()
      })
    }

    function executeRollback(backupId) {
      var st = dlg && dlg.state
      if (!st || st.busy) return
      var picks = st.rollbackPicks[backupId] || {}
      var ids = Object.keys(picks).filter(function (id) { return picks[id] === true })
      if (!ids.length) return
      st.busy = true
      st.rollbackError = ''
      render()
      fetchJson('/rollback', { method: 'POST', body: JSON.stringify({ backupId: backupId, sessionIds: ids }) }).then(function () {
        if (!dlg) return
        showRestartScreen('回滚任务已派发', '将恢复 ' + ids.length + ' 个会话。DSH 将在约 8 秒后自动退出，随后把所选会话的文件夹、会话存档、标题缓存和工作区登记合并恢复，完成后自动重启。\n请稍候，无需手动操作。')
      }).catch(function (e) {
        if (!dlg) return
        dlg.state.busy = false
        dlg.state.rollbackError = '派发失败：' + String(e.message || e)
        dlg.state.rollbackConfirm = null
        render()
      })
    }

    function showRestartScreen(title, text) {
      if (!dlg) return
      clear(dlg.body)
      var wrap = el('div', 'dso-fullmsg')
      var sp = el('div', 'dso-spinner')
      wrap.appendChild(sp)
      wrap.appendChild(el('h3', '', title))
      wrap.appendChild(el('p', '', text))
      dlg.body.appendChild(wrap)
    }

    // ------------------------------------------------------------------ 渲染入口
    function render() {
      if (!dlg) return
      var st = dlg.state
      if (st.busy && dlg.body.querySelector('.dso-fullmsg')) return
      dlg.tabDelete.className = 'dso-tab' + (st.tab === 'delete' ? ' active' : '')
      dlg.tabBackups.className = 'dso-tab' + (st.tab === 'backups' ? ' active' : '')
      renderLastChip()
      renderBanner()
      clear(dlg.body)
      if (st.tab === 'delete') renderDeleteTab()
      else renderBackupsTab()
    }

    function renderLastChip() {
      if (!dlg) return
      var r = dlg.state.lastRun
      if (!r) { dlg.lastChip.textContent = ''; return }
      var label = r.mode === 'rollback' ? '上次回滚' : '上次删除'
      dlg.lastChip.textContent = label + (r.ok ? '成功' : (r.partial ? '部分完成' : '失败')) + ' · ' + formatTime(r.finishedAt) + '  ›'
      dlg.lastChip.title = '点击查看最近一次操作详情'
    }

    function lastRunSubject(r) {
      var n = (r && r.sessionIds && r.sessionIds.length) || 1
      if (n > 1) return n + ' 个会话'
      var t = (r && (r.title || r.sessionId)) || ''
      return t ? '「' + t + '」' : ''
    }

    function renderBanner() {
      if (!dlg) return
      var st = dlg.state
      var r = st.lastRun
      var b = dlg.banner
      clear(b)
      if (!r) { b.style.display = 'none'; return }
      b.style.display = 'flex'
      var dot = el('span', '', r.ok ? '●' : (r.partial ? '◆' : '▲'))
      dot.style.color = r.ok ? 'var(--dso-ok)' : (r.partial ? 'var(--dso-warn)' : 'var(--dso-danger)')
      dot.style.fontSize = '11px'
      b.appendChild(dot)
      var subj = lastRunSubject(r)
      var txt = (r.mode === 'rollback' ? '上次回滚' : '上次删除') + (r.ok ? '成功' : (r.partial ? '部分完成' : '失败')) + '：' +
        (subj ? subj + ' ' : '') + formatTime(r.finishedAt) +
        (r.mode === 'delete' && r.backupDir ? ' · 已备份' : '')
      var span = el('span', 'dso-grow', txt)
      b.appendChild(span)
      var btn = el('button', 'dso-link', '查看详情')
      btn.type = 'button'
      btn.addEventListener('click', function () { switchTab('backups') })
      b.appendChild(btn)
    }

    // ------------------------------------------------------------------ 删除页
    function renderDeleteTab() {
      var st = dlg.state
      var cols = el('div', 'dso-cols')
      var left = el('div', 'dso-left')
      var search = el('input', 'dso-search')
      search.type = 'search'
      search.placeholder = '搜索会话标题 / 工作区 / 短 ID'
      search.value = st.filter
      left.appendChild(search)
      var selBar = el('div', 'dso-selbar')
      left.appendChild(selBar)
      var listBox = el('div', 'dso-list')
      left.appendChild(listBox)
      cols.appendChild(left)
      var right = el('div', 'dso-right')
      cols.appendChild(right)
      if (st.instances && st.instances.multiple) {
        var multiBox = el('div', 'dso-errbox', '检测到 ' + st.instances.count + ' 个 DSH 主进程正在运行。同时操作同一 profile 可能让 workspace.json 后写覆盖先写，请先关闭多余的 DSH 窗口，只保留当前一个；否则预览和删除会被拒绝。')
        multiBox.style.margin = '10px 20px 0'
        dlg.body.appendChild(multiBox)
      }
      dlg.body.appendChild(cols)

      function filteredRows() {
        if (!st.sessions) return []
        var q = String(st.filter || '').trim().toLowerCase()
        return st.sessions.filter(function (s) {
          if (!q) return true
          return (String(s.title || '') + ' ' + String(s.workspace || '') + ' ' + String(s.shortId || '') + ' ' + String(s.id || '') + ' ' + String(s.subagentSearch || '')).toLowerCase().indexOf(q) >= 0
        })
      }

      function invalidatePreview() {
        st.preview = null
        st.previewKey = ''
        st.previewError = ''
        st.cleanWorkspaceFolder = false
        st.confirmText = ''
        st.actionError = ''
      }

      function toggleId(id) {
        if (id && id === st.currentSessionId) return
        if (st.selectedIds[id]) delete st.selectedIds[id]
        else st.selectedIds[id] = true
        invalidatePreview()
        fillList()
        renderDetail()
      }

      function renderSelBar() {
        clear(selBar)
        var ids = selectedIdList()
        var total = 0
        var subTotal = 0
        ids.forEach(function (id) {
          var row = findSession(id)
          if (row) {
            total += Number(row.sizeBytes) || 0
            subTotal += Number(row.subagentCount) || 0
          }
        })
        var span = el('span', 'dso-grow', '已选 ' + ids.length + ' 个' + (subTotal ? ' · 含 ' + subTotal + ' 子代理' : '') + (ids.length ? ' · ' + formatSize(total) : ''))
        span.title = subTotal ? ('已选 ' + ids.length + ' 个主会话，自动包含 ' + subTotal + ' 个子代理会话' ) : ''
        selBar.appendChild(span)
        var visible = filteredRows()
        var selectable = visible.filter(function (s) { return s.id !== st.currentSessionId })
        var allSel = selectable.length > 0 && selectable.every(function (s) { return st.selectedIds[s.id] === true })
        var btnAll = el('button', 'dso-mini-btn', allSel ? '取消全选' : '全选' + (selectable.length ? '（' + selectable.length + '）' : ''))
        btnAll.type = 'button'
        btnAll.disabled = !selectable.length || st.busy
        btnAll.addEventListener('click', function () {
          if (allSel) selectable.forEach(function (s) { delete st.selectedIds[s.id] })
          else selectable.forEach(function (s) { st.selectedIds[s.id] = true })
          invalidatePreview()
          fillList()
          renderDetail()
        })
        selBar.appendChild(btnAll)
        var btnClear = el('button', 'dso-mini-btn', '清空')
        btnClear.type = 'button'
        btnClear.disabled = !ids.length || st.busy
        btnClear.addEventListener('click', function () {
          st.selectedIds = {}
          invalidatePreview()
          fillList()
          renderDetail()
        })
        selBar.appendChild(btnClear)
      }

      function fillList() {
        clear(listBox)
        if (st.sessionsError) {
          listBox.appendChild(el('div', 'dso-errbox', '加载会话列表失败：' + st.sessionsError))
          renderSelBar()
          return
        }
        if (st.sessions === null) {
          var loading = el('div', 'dso-empty', '正在清点全部会话…')
          listBox.appendChild(loading)
          renderSelBar()
          return
        }
        var rows = filteredRows()
        if (!st.sessions.length) {
          listBox.appendChild(el('div', 'dso-empty', '没有发现任何会话'))
          renderSelBar()
          return
        }
        if (!rows.length) {
          listBox.appendChild(el('div', 'dso-empty', '没有匹配的会话'))
          renderSelBar()
          return
        }
        rows.forEach(function (s) {
          var isCurrent = Boolean(st.currentSessionId && s.id === st.currentSessionId)
          var on = !isCurrent && st.selectedIds[s.id] === true
          var row = el('div', 'dso-row' + (on ? ' sel' : ''))
          var cb = document.createElement('input')
          cb.type = 'checkbox'
          cb.className = 'dso-row-cb'
          cb.checked = on
          cb.disabled = st.busy || isCurrent
          if (isCurrent) cb.title = '当前正在查看的会话不能删除'
          cb.addEventListener('change', function () { if (!isCurrent) toggleId(s.id) })
          row.appendChild(cb)
          var main = el('button', 'dso-row-main')
          main.type = 'button'
          var top = el('div', 'dso-row-top')
          top.appendChild(el('span', 'dso-row-title', s.title || '（未命名）'))
          if (isCurrent) {
            var bCur = el('span', 'dso-badge danger', '当前会话 · 不可删除')
            bCur.title = '当前正在查看的会话已锁定，不能勾选删除；请切换到其他会话后再操作。'
            top.appendChild(bCur)
          }
          if (s.archived) top.appendChild(el('span', 'dso-badge', '已归档'))
          if (s.pinned) top.appendChild(el('span', 'dso-badge', '置顶'))
          if (s.subagentCount > 0) top.appendChild(el('span', 'dso-badge ok', '含 ' + s.subagentCount + ' 个子代理'))
          if (s.orphan) top.appendChild(el('span', 'dso-badge warn', '子代理残留'))
          main.appendChild(top)
          var meta = el('div', 'dso-row-meta')
          meta.appendChild(el('span', '', s.workspace || '（未登记）'))
          meta.appendChild(el('span', '', '· ' + formatTime(s.createdAt || s.lastWrite)))
          meta.appendChild(el('span', '', '· ' + formatSize(s.sizeBytes)))
          main.appendChild(meta)
          var flags = el('div', 'dso-row-meta')
          if (!s.registered) {
            var bUnreg = el('span', 'dso-badge warn', '未登记')
            bUnreg.title = '不在当前 workspace.json 侧栏工作区中：可能是以前移除/删除工作区留下的历史会话，或早期测试残留；删除前建议先预览确认。'
            flags.appendChild(bUnreg)
          }
          if (!s.hasLog) {
            var bNoLog = el('span', 'dso-badge warn', '无会话存档')
            bNoLog.title = '~/.dsh/sessions 下没有该会话的存档目录，通常只剩 projcache 标题缓存；内容很少，多为历史残留。'
            flags.appendChild(bNoLog)
          }
          if (!s.hasFolder) {
            var bNoFolder = el('span', 'dso-badge', '无专属文件夹')
            bNoFolder.title = '该会话创建于本插件启用之前（或是子代理会话），当时还没有专属文件夹；它的内容仍在 DSH 会话存档里，删除时会一并清理。'
            flags.appendChild(bNoFolder)
          } else {
            flags.appendChild(el('span', 'dso-badge ok', s.folderFiles + ' 个文件'))
          }
          if (s.dshBytes > 0 && s.folderBytes === 0) flags.appendChild(el('span', 'dso-badge', '仅 DSH 数据'))
          main.appendChild(flags)
          main.addEventListener('click', function () { if (!isCurrent) toggleId(s.id) })
          row.appendChild(main)
          listBox.appendChild(row)
        })
        renderSelBar()
      }

      function renderDetail() {
        clear(right)
        var scroller = el('div', 'dso-right-scroll')
        right.appendChild(scroller)
        var dock = null
        function ensureDock() {
          if (!dock) {
            dock = el('div', 'dso-confirm-dock')
            right.appendChild(dock)
          }
          return dock
        }
        var ids = selectedIdList()
        var rows = ids.map(findSession).filter(function (x) { return Boolean(x) })
        if (!rows.length) {
          var hint = el('div', 'dso-empty')
          hint.appendChild(el('div', '', '勾选左侧一个或多个会话'))
          hint.appendChild(el('div', 'dso-note', '可点列表勾选框，或用「全选」；选中后点「预览删除」查看所选会话的全部内容，再输入 DELETE 确认。'))
          if (st.currentSessionId) hint.appendChild(el('div', 'dso-note', '当前正在查看的会话已锁定（显示「当前会话 · 不可删除」），不能勾选；这是为了避免删除你正在使用的会话。'))
          scroller.appendChild(hint)
          return
        }
        var single = rows.length === 1
        var s = rows[0]
        var totalBytes = 0
        var totalSubagents = 0
        rows.forEach(function (r) {
          totalBytes += Number(r.sizeBytes) || 0
          totalSubagents += Number(r.subagentCount) || 0
        })
        // 标题区
        var head = el('div', 'dso-sel-head')
        var info = el('div', '')
        info.appendChild(el('div', 'dso-sel-title', single ? (s.title || '（未命名）') : ('已选 ' + rows.length + ' 个会话')))
        if (single) {
          info.appendChild(el('div', 'dso-sel-id', s.id))
        } else {
          info.appendChild(el('div', 'dso-sel-id', rows.map(function (r) { return r.shortId || r.id }).join(' · ')))
        }
        var mb = el('div', 'dso-row-meta')
        if (single) {
          mb.appendChild(el('span', '', '工作区：' + (s.workspace || '（未登记）')))
          mb.appendChild(el('span', '', '· 创建：' + formatTime(s.createdAt)))
          mb.appendChild(el('span', '', '· 合计：' + formatSize(s.sizeBytes)))
          if (s.archived) mb.appendChild(el('span', 'dso-badge', '已归档'))
          if (s.pinned) mb.appendChild(el('span', 'dso-badge', '置顶'))
          if (s.subagentCount > 0) mb.appendChild(el('span', 'dso-badge ok', '含 ' + s.subagentCount + ' 个子代理'))
          if (s.orphan) mb.appendChild(el('span', 'dso-badge warn', '子代理残留（父会话已缺失）'))
        } else {
          var wsNames = []
          rows.forEach(function (r) { var w = r.workspace || '（未登记）'; if (wsNames.indexOf(w) < 0) wsNames.push(w) })
          mb.appendChild(el('span', '', '工作区：' + wsNames.join('、')))
          mb.appendChild(el('span', '', '· 合计：' + formatSize(totalBytes)))
          if (totalSubagents > 0) mb.appendChild(el('span', 'dso-badge ok', '含 ' + totalSubagents + ' 个子代理'))
          var noFolder = rows.filter(function (r) { return !r.hasFolder }).length
          if (noFolder) mb.appendChild(el('span', 'dso-badge', noFolder + ' 个无专属文件夹'))
        }
        info.appendChild(mb)
        if (rows.length === 1 && s.subagentCount > 0) {
          info.appendChild(el('div', 'dso-note', '该会话名下有 ' + s.subagentCount + ' 个子代理会话，已自动归入本会话；预览、备份、删除、回滚都会整组处理，无需逐个勾选子代理。'))
        } else if (rows.length > 1 && totalSubagents > 0) {
          info.appendChild(el('div', 'dso-note', '所选会话合计包含 ' + totalSubagents + ' 个子代理会话，会随各自的主会话一并预览、备份、删除与回滚。'))
        }
        head.appendChild(info)
        var curKey = selectionKey(ids)
        var loaded = st.preview && st.previewKey === curKey
        var previewBtn = el('button', 'dso-btn primary', st.previewLoading ? '预览中…' : (loaded ? '重新预览' : ('预览删除' + (ids.length > 1 ? '（' + ids.length + ' 个）' : ''))))
        previewBtn.type = 'button'
        previewBtn.disabled = st.previewLoading || st.busy
        previewBtn.addEventListener('click', function () { requestPreview(ids) })
        head.appendChild(previewBtn)
        scroller.appendChild(head)

        if (st.actionError) {
          scroller.appendChild(el('div', 'dso-errbox', st.actionError))
        }
        if (st.previewError) {
          scroller.appendChild(el('div', 'dso-errbox', '预览失败：' + st.previewError))
        }
        if (st.previewLoading) {
          var l = el('div', 'dso-empty')
          l.appendChild(el('div', 'dso-spinner'))
          l.lastChild.style.margin = '0 auto 10px'
          l.appendChild(el('div', '', '正在读取所选 ' + ids.length + ' 个会话的文件夹与 DSH 数据…'))
          scroller.appendChild(l)
        }
        if (!loaded) {
          if (!st.previewLoading) {
            var tip = el('div', 'dso-note')
            tip.style.marginTop = '10px'
            tip.textContent = '点击「预览删除」查看所选会话专属文件夹内的全部文件，以及将一并清理的 DSH 会话存档、标题缓存、工作区登记、搜索缓存；主会话的子代理会话会自动整组展开。预览结果里的文件行可点击查看具体内容。'
            scroller.appendChild(tip)
            scroller.appendChild(buildScopeCard())
          }
          return
        }
        renderBatchPreview(scroller, st.preview, { skipConfirm: true })
        // 底部最终确认区固定在右侧底栏，不再需要滚过全部文件清单才能看到
        var pitems = st.preview.items || []
        var pgroups = (st.preview.groups || []).filter(function (g) { return g.rootExists })
        var psub = pitems.filter(function (it) { return it.isSubagent === true }).length
        var proot = pgroups.length || Math.max(0, pitems.length - psub)
        renderConfirmSection(ensureDock(), pitems.length, proot, psub)
      }

      function buildScopeCard() {
        var card = el('div', 'dso-card')
        var hd = el('div', 'dso-card-head', '删除会覆盖的范围')
        card.appendChild(hd)
        var b = el('div', 'dso-card-body')
        var lines = [
          '① 每个会话专属文件夹（<归档根>\\<工作区>\\<会话文件夹>）内的全部文件与子目录',
          '② DSH 会话存档目录（~/.dsh/sessions/<slug>/<session-id>）',
          '③ 标题/投影缓存（~/.dsh/storages/session_projcache/sessions/<session-id>.json）',
          '④ 侧栏工作区登记（workspace.json 中的 sessionIds / 归档 / 置顶记录）',
          '⑤ 会话搜索缓存（~/.dsh/cache/session-search，整批删除后清空一次，下次启动自动重建）',
          '⑥ 本插件注册表 .registry.json 中的这些会话记录（_index.md 重启后自动重写）',
          '⑦ 主会话名下的全部子代理会话（自动归组并随主会话一并清理、备份与回滚，无需逐个勾选）',
          '⑧ 可选：若底部勾选「同时清理工作区文件夹」，且该工作区文件夹只属于所选会话，会连同整个工作区文件夹（含直接放在这一层的产物）先备份再整夹删除'
        ]
        lines.forEach(function (t) { b.appendChild(el('div', 'dso-note', t)) })
        card.appendChild(b)
        return card
      }

      fillList()
      renderDetail()

      search.addEventListener('input', function () {
        st.filter = search.value
        fillList()
      })
    }

    function joinFilePath(base, rel) {
      return String(base).replace(/[\\/]+$/, '') + '\\' + String(rel).replace(/^[\\/]+/, '').replace(/\//g, '\\')
    }

    function bindFileOpen(row, sessionId, filePath) {
      row.classList.add('clickable')
      row.title = filePath + '（点击查看内容；右侧「打开原文件」可用系统默认程序打开）'
      row.appendChild(el('span', 'view', '查看'))
      var openLink = el('span', 'openlink', '打开原文件')
      openLink.title = '用系统默认程序打开这个文件（任何文件类型，包括 PDF / Word / Excel / 压缩包等）'
      openLink.addEventListener('click', function (e) {
        e.preventDefault()
        e.stopPropagation()
        openInExplorer(sessionId, filePath, openLink, 'open')
      })
      row.appendChild(openLink)
      row.addEventListener('click', function () { openFileViewer(sessionId, filePath) })
    }

    function openFileViewer(sessionId, filePath) {
      ensureStyle()
      var old = document.getElementById('dso-viewer-mask')
      if (old && old.parentNode) old.parentNode.removeChild(old)
      var mask = el('div', 'dso-viewer-mask')
      mask.id = 'dso-viewer-mask'
      applyPalette(mask)
      var box = el('div', 'dso-viewer')
      var head = el('div', 'dso-viewer-head')
      head.appendChild(el('div', 'dso-viewer-title', basename(filePath)))
      var meta = el('div', 'dso-viewer-meta', '读取中…')
      head.appendChild(meta)
      var nativeBtn = el('button', 'dso-btn', '用默认程序打开')
      nativeBtn.type = 'button'
      nativeBtn.title = '用系统默认程序打开原文件（任何文件类型都可以）'
      nativeBtn.style.cssText = 'padding:4px 9px;font-size:11.5px'
      nativeBtn.addEventListener('click', function () { openInExplorer(sessionId, filePath, nativeBtn, 'open') })
      head.appendChild(nativeBtn)
      var closeBtn = el('button', 'dso-viewer-close', '×')
      closeBtn.type = 'button'
      closeBtn.title = '关闭（Esc）'
      head.appendChild(closeBtn)
      box.appendChild(head)
      var pathBar = el('div', 'dso-viewer-path')
      pathBar.appendChild(el('div', 'dso-path', filePath))
      box.appendChild(pathBar)
      var body = el('div', 'dso-viewer-body')
      var loading = el('div', 'dso-fullmsg')
      loading.style.padding = '28px'
      loading.appendChild(el('div', 'dso-spinner'))
      loading.appendChild(el('div', 'dso-note', '正在读取文件内容…'))
      body.appendChild(loading)
      box.appendChild(body)
      mask.appendChild(box)

      function close() {
        document.removeEventListener('keydown', onKey, true)
        if (mask.parentNode) mask.parentNode.removeChild(mask)
      }
      function onKey(e) {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        close()
      }
      closeBtn.addEventListener('click', close)
      mask.addEventListener('mousedown', function (e) { if (e.target === mask) close() })
      document.addEventListener('keydown', onKey, true)
      document.body.appendChild(mask)

      fetchJson('/file', {
        method: 'POST',
        body: JSON.stringify({ sessionId: sessionId, path: filePath }),
      }).then(function (d) {
        if (!mask.parentNode) return
        clear(body)
        meta.textContent = formatSize(d.size) + (d.truncated ? ' · 仅显示部分' : '')
        if (d.kind === 'image' && d.dataUrl) {
          var img = document.createElement('img')
          img.className = 'dso-viewer-img'
          img.src = d.dataUrl
          img.alt = d.name || basename(filePath)
          body.appendChild(img)
          return
        }
        if (d.kind === 'binary') {
          body.appendChild(el('div', 'dso-warnbox', '无法在面板内直接预览该类型：点右上角「用默认程序打开」即可用系统自带软件查看原文件。\n' + (d.note || '')))
          return
        }
        if (d.kind === 'session-archive') {
          var bits = []
          if (d.title) bits.push('标题：' + d.title)
          if (d.frameCount) bits.push('存档帧 ' + d.frameCount + ' 个')
          if (d.shownCount) bits.push('已展示 ' + d.shownCount + ' 条记录')
          if (d.truncated) bits.push('内容较长，仅展示开头部分')
          body.appendChild(el('div', 'dso-note', bits.length ? bits.join(' · ') : '会话存档已转为可读对话：'))
        } else if (d.truncated) {
          body.appendChild(el('div', 'dso-note', '文件较大，仅显示开头部分。'))
        }
        var pre = el('pre', 'dso-viewer-pre')
        pre.textContent = d.content || '（空文件）'
        body.appendChild(pre)
        if (d.truncated) body.appendChild(el('div', 'dso-viewer-note', '仅展示开头部分；删除与备份会处理完整文件。'))
      }).catch(function (e) {
        if (!mask.parentNode) return
        clear(body)
        meta.textContent = '读取失败'
        body.appendChild(el('div', 'dso-errbox', '读取文件内容失败：' + String(e && e.message || e)))
      })
    }

    function openInExplorer(sessionId, targetPath, btn, action) {
      var oldText = btn ? btn.textContent : ''
      if (btn) { btn.disabled = true; btn.textContent = '正在打开…' }
      var body = { sessionId: sessionId, path: targetPath }
      if (action) body.action = action
      fetchJson('/open-path', {
        method: 'POST',
        body: JSON.stringify(body),
      }).then(function () {
        if (!btn) return
        btn.textContent = '已打开'
        setTimeout(function () { if (btn.parentNode) { btn.disabled = false; btn.textContent = oldText } }, 1200)
      }).catch(function (e) {
        if (btn) { btn.disabled = false; btn.textContent = oldText }
        try { window.alert('打开失败：' + String(e && e.message || e)) } catch (err) { /* ignore */ }
      })
    }

    function makeFolderActions(sessionId, folderPath, openLabel, allLabel) {
      var actions = el('div', 'dso-folder-actions')
      var openBtn = el('button', 'dso-btn', openLabel || '在资源管理器中打开')
      openBtn.type = 'button'
      openBtn.title = '直接打开真实的 Windows 文件夹，可看到里面的全部文件和子文件夹'
      openBtn.addEventListener('click', function () { openInExplorer(sessionId, folderPath, openBtn) })
      actions.appendChild(openBtn)
      var allBtn = el('button', 'dso-btn', allLabel || '查看文件夹全部内容')
      allBtn.type = 'button'
      allBtn.title = '按文件逐个展开内容，不用一个个点击；也支持打开真实文件夹'
      allBtn.addEventListener('click', function () { openFolderContentsViewer(sessionId, folderPath) })
      actions.appendChild(allBtn)
      return actions
    }

    function openFolderContentsViewer(sessionId, folderPath) {
      ensureStyle()
      var old = document.getElementById('dso-folder-viewer-mask')
      if (old && old.parentNode) old.parentNode.removeChild(old)
      var mask = el('div', 'dso-viewer-mask')
      mask.id = 'dso-folder-viewer-mask'
      applyPalette(mask)
      var box = el('div', 'dso-viewer')
      var head = el('div', 'dso-viewer-head')
      head.appendChild(el('div', 'dso-viewer-title', '全部内容 · ' + basename(folderPath)))
      var meta = el('div', 'dso-viewer-meta', '读取中…')
      head.appendChild(meta)
      var expBtn = el('button', 'dso-btn', '在资源管理器中打开')
      expBtn.type = 'button'
      expBtn.style.cssText = 'padding:4px 9px;font-size:11.5px'
      expBtn.addEventListener('click', function () { openInExplorer(sessionId, folderPath, expBtn) })
      head.appendChild(expBtn)
      var closeBtn = el('button', 'dso-viewer-close', '×')
      closeBtn.type = 'button'
      closeBtn.title = '关闭（Esc）'
      head.appendChild(closeBtn)
      box.appendChild(head)
      var pathBar = el('div', 'dso-viewer-path')
      pathBar.appendChild(el('div', 'dso-path', folderPath))
      box.appendChild(pathBar)
      var body = el('div', 'dso-viewer-body')
      var loading = el('div', 'dso-fullmsg')
      loading.style.padding = '28px'
      loading.appendChild(el('div', 'dso-spinner'))
      loading.appendChild(el('div', 'dso-note', '正在读取文件夹内的文件清单…'))
      body.appendChild(loading)
      box.appendChild(body)
      mask.appendChild(box)

      function close() {
        document.removeEventListener('keydown', onKey, true)
        if (mask.parentNode) mask.parentNode.removeChild(mask)
      }
      function onKey(e) {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        close()
      }
      closeBtn.addEventListener('click', close)
      mask.addEventListener('mousedown', function (e) { if (e.target === mask) close() })
      document.addEventListener('keydown', onKey, true)
      document.body.appendChild(mask)

      function appendTextView(fb, fd) {
        if (fd.kind === 'session-archive') {
          var bits = []
          if (fd.title) bits.push('标题：' + fd.title)
          if (fd.frameCount) bits.push('存档帧 ' + fd.frameCount + ' 个')
          if (fd.shownCount) bits.push('已展示 ' + fd.shownCount + ' 条记录')
          if (bits.length) fb.appendChild(el('div', 'dso-note', bits.join(' · ')))
        } else if (fd.truncated) {
          fb.appendChild(el('div', 'dso-note', '文件较大，仅显示开头部分。'))
        }
        var pre = el('pre', 'dso-viewer-pre')
        pre.textContent = fd.content || '（空文件）'
        fb.appendChild(pre)
        if (fd.truncated) fb.appendChild(el('div', 'dso-note', '仅展示开头部分；删除与备份会处理完整文件。'))
      }

      fetchJson('/folder-contents', {
        method: 'POST',
        body: JSON.stringify({ sessionId: sessionId, path: folderPath }),
      }).then(function (d) {
        if (!mask.parentNode) return
        clear(body)
        var items = d.items || []
        meta.textContent = '共 ' + (d.totalFiles || 0) + ' 个文件 · ' + formatSize(d.totalBytes || 0) + ' · 已列出 ' + items.length + ' 个'
        if (!items.length) {
          body.appendChild(el('div', 'dso-note', '（这个文件夹里没有文件）'))
          return
        }
        function catOf(it) {
          if (it.kind === 'text' || it.kind === 'session-archive') return 'text'
          if (it.kind === 'image') return 'image'
          if (it.kind === 'binary') return 'binary'
          return 'skipped'
        }
        var stats = { text: 0, image: 0, binary: 0, skipped: 0 }
        items.forEach(function (it) { stats[catOf(it)]++ })
        body.appendChild(el('div', 'dso-note', '文本/存档已内联 ' + (d.expandedFiles || 0) + ' 个 · 图片按需加载 ' + stats.image + ' 张 · 二进制 ' + stats.binary + ' 个 · 未展开 ' + stats.skipped + ' 个（可按需单独加载）'))
        if (d.truncated && (d.totalFiles || 0) > items.length) {
          body.appendChild(el('div', 'dso-warnbox', '这个文件夹里的文件很多，面板单次最多列出 500 个文件；超出的文件请点右上角「在资源管理器中打开」查看真实文件夹内的全部内容。'))
        }
        if (stats.skipped > 0) {
          body.appendChild(el('div', 'dso-note', '为加快打开速度，单次内联文本约 70 万字符封顶；超出部分不会丢失，点每个文件自己的「加载文本内容」即可单独读取。'))
        }
        if (d.directories && d.directories.length) {
          body.appendChild(el('div', 'dso-note', '子文件夹（' + d.directories.length + ' 个）：' + d.directories.slice(0, 80).join('、') + (d.directories.length > 80 ? ' …' : '')))
        }

        var toolbar = el('div', 'dso-viewer-toolbar')
        var activeCat = 'all'
        var chips = []
        var cats = [
          ['all', '全部 ' + items.length],
          ['text', '文本 ' + stats.text],
          ['image', '图片 ' + stats.image],
          ['binary', '二进制 ' + stats.binary],
          ['skipped', '未展开 ' + stats.skipped]
        ]
        cats.forEach(function (pair) {
          if (pair[0] !== 'all' && pair[0] !== 'skipped' && !stats[pair[0]]) return
          if (pair[0] === 'skipped' && !stats.skipped) return
          var chip = el('button', 'dso-chip' + (pair[0] === 'all' ? ' active' : ''), pair[1])
          chip.type = 'button'
          chip.addEventListener('click', function () {
            activeCat = pair[0]
            chips.forEach(function (c) { c.el.className = 'dso-chip' + (c.cat === activeCat ? ' active' : '') })
            applyFilter()
          })
          chips.push({ cat: pair[0], el: chip })
          toolbar.appendChild(chip)
        })
        var search = el('input', 'dso-viewer-search')
        search.type = 'search'
        search.placeholder = '筛选文件名 / 路径'
        toolbar.appendChild(search)
        var expandAllBtn = el('button', 'dso-btn', '全部收起')
        expandAllBtn.type = 'button'
        toolbar.appendChild(expandAllBtn)

        var listWrap = el('div', 'dso-allfiles')
        var emptyNote = el('div', 'dso-note', '没有匹配的文件。')
        emptyNote.style.display = 'none'
        var records = []

        function updateExpandLabel() {
          var anyCollapsed = records.some(function (r) { return r.visible && r.collapsed })
          expandAllBtn.textContent = anyCollapsed ? '全部展开' : '全部收起'
        }
        function applyFilter() {
          var q = String(search.value || '').trim().toLowerCase()
          var visibleCount = 0
          records.forEach(function (r) {
            var okCat = activeCat === 'all' || r.cat === activeCat
            var okQ = !q || String(r.it.rel || '').toLowerCase().indexOf(q) >= 0
            r.visible = okCat && okQ
            r.card.style.display = r.visible ? '' : 'none'
            if (r.visible) visibleCount++
          })
          emptyNote.style.display = visibleCount ? 'none' : ''
          updateExpandLabel()
        }
        search.addEventListener('input', applyFilter)
        expandAllBtn.addEventListener('click', function () {
          var anyCollapsed = records.some(function (r) { return r.visible && r.collapsed })
          var targetCollapsed = !anyCollapsed
          records.forEach(function (r) {
            if (!r.visible) return
            r.collapsed = targetCollapsed
            r.fbody.style.display = targetCollapsed ? 'none' : ''
            r.hd.querySelector('.dso-caret').textContent = targetCollapsed ? '▸' : '▾'
          })
          updateExpandLabel()
        })

        body.appendChild(toolbar)
        body.appendChild(listWrap)
        body.appendChild(emptyNote)

        function loadLazy(rec, btn) {
          btn.disabled = true
          btn.textContent = '读取中…'
          var it = rec.it
          fetchJson('/file', {
            method: 'POST',
            body: JSON.stringify({ sessionId: sessionId, path: it.path }),
          }).then(function (fd) {
            if (!rec.fbody.parentNode) return
            if (btn.parentNode) btn.parentNode.removeChild(btn)
            rec.loaded = true
            if (fd.kind === 'image' && fd.dataUrl) {
              var img = document.createElement('img')
              img.className = 'dso-viewer-img'
              img.src = fd.dataUrl
              img.alt = it.rel
              rec.fbody.appendChild(img)
              return
            }
            if (fd.kind === 'binary') {
              if (fd.headHex) rec.fbody.appendChild(el('div', 'dso-note', '文件头（hex）：' + fd.headHex))
              rec.fbody.appendChild(el('div', 'dso-warnbox', '无法在面板内直接展示该类型：' + (fd.note || '可用默认程序打开原文件。')))
              return
            }
            appendTextView(rec.fbody, fd)
          }).catch(function (e) {
            btn.disabled = false
            btn.textContent = '重新加载'
            rec.fbody.appendChild(el('div', 'dso-errbox', '读取失败：' + String(e && e.message || e)))
          })
        }

        items.forEach(function (it) {
          var cat = catOf(it)
          var card = el('div', 'dso-allfile')
          var hd = el('div', 'dso-allfile-head')
          var caret = el('span', 'dso-caret', '▾')
          hd.appendChild(caret)
          hd.appendChild(el('span', 'nm', it.rel))
          var tags = []
          if (it.kind === 'session-archive') tags.push('会话存档转可读对话')
          else if (it.kind === 'image') tags.push('图片 · 按需加载')
          else if (it.kind === 'binary') tags.push('二进制')
          else if (it.kind === 'skipped') tags.push('未展开 · 可单独加载')
          if (it.truncated) tags.push('仅显示开头部分')
          hd.appendChild(el('span', 'sz', formatSize(it.size || 0) + (tags.length ? ' · ' + tags.join(' · ') : '')))
          card.appendChild(hd)
          var fbody = el('div', 'dso-allfile-body')
          var rec = { it: it, cat: cat, card: card, hd: hd, fbody: fbody, collapsed: false, visible: true, loaded: false }
          hd.title = '点击折叠 / 展开这个文件'
          hd.addEventListener('click', function () {
            rec.collapsed = !rec.collapsed
            fbody.style.display = rec.collapsed ? 'none' : ''
            caret.textContent = rec.collapsed ? '▸' : '▾'
            updateExpandLabel()
          })

          var fbtns = el('div', 'dso-folder-actions')
          var nb = el('button', 'dso-btn', '用默认程序打开')
          nb.type = 'button'
          nb.title = '用系统默认程序打开原文件（任何文件类型都可以）'
          nb.addEventListener('click', function () { openInExplorer(sessionId, it.path, nb, 'open') })
          fbtns.appendChild(nb)
          var rb = el('button', 'dso-btn', '在资源管理器中定位')
          rb.type = 'button'
          rb.title = '打开所在文件夹并选中这个文件'
          rb.addEventListener('click', function () { openInExplorer(sessionId, it.path, rb, 'reveal') })
          fbtns.appendChild(rb)
          if (it.kind === 'image' && !it.dataUrl) {
            var ib = el('button', 'dso-btn primary', '加载图片预览（' + formatSize(it.size || 0) + '）')
            ib.type = 'button'
            ib.title = '按需读取这一张图片，不会一次性加载整个文件夹的图片'
            ib.addEventListener('click', function () { loadLazy(rec, ib) })
            fbtns.appendChild(ib)
          } else if (it.kind === 'skipped' && it.canLazyLoad) {
            var tb = el('button', 'dso-btn primary', '加载文本内容')
            tb.type = 'button'
            tb.title = '只读取这一个文件的内容'
            tb.addEventListener('click', function () { loadLazy(rec, tb) })
            fbtns.appendChild(tb)
          }
          fbody.appendChild(fbtns)

          if (it.kind === 'image') {
            if (it.dataUrl) {
              var img0 = document.createElement('img')
              img0.className = 'dso-viewer-img'
              img0.src = it.dataUrl
              img0.alt = it.rel
              fbody.appendChild(img0)
            } else {
              fbody.appendChild(el('div', 'dso-note', it.note || ('图片 ' + formatSize(it.size || 0) + '，点击「加载图片预览」按需读取。')))
            }
          } else if (it.kind === 'binary') {
            if (it.headHex) fbody.appendChild(el('div', 'dso-note', '文件头（hex）：' + it.headHex))
            fbody.appendChild(el('div', 'dso-note', it.note || '二进制文件，面板不内联展示内容；可用默认程序打开原文件。'))
          } else if (it.kind === 'skipped') {
            fbody.appendChild(el('div', 'dso-note', it.note || '未在本次内联加载；点击「加载文本内容」单独读取。'))
          } else {
            rec.loaded = true
            appendTextView(fbody, it)
          }
          card.appendChild(fbody)
          listWrap.appendChild(card)
          records.push(rec)
        })
        applyFilter()
      }).catch(function (e) {
        if (!mask.parentNode) return
        clear(body)
        meta.textContent = '读取失败'
        body.appendChild(el('div', 'dso-errbox', '读取文件夹内容失败：' + String(e && e.message || e)))
      })
    }

    function buildTree(entries, sessionId, basePath) {
      var wrap = el('div', 'dso-tree-wrap has-bar')
      var bar = el('div', 'dso-tree-bar')
      var allDirs = []
      function setAll(open) {
        allDirs.forEach(function (d) {
          d.body.style.display = open ? '' : 'none'
          d.arrow.textContent = open ? '▾' : '▸'
        })
      }
      var btnExpand = el('button', 'dso-mini-btn', '展开全部目录')
      btnExpand.type = 'button'
      btnExpand.addEventListener('click', function () { setAll(true) })
      var btnCollapse = el('button', 'dso-mini-btn', '收起全部目录')
      btnCollapse.type = 'button'
      btnCollapse.addEventListener('click', function () { setAll(false) })
      bar.appendChild(btnExpand); bar.appendChild(btnCollapse)
      wrap.appendChild(bar)

      var tree = el('div', 'dso-tree')
      var root = { dirs: {}, files: [] }
      function ensureNode(parts) {
        var cur = root
        var prefix = ''
        for (var i = 0; i < parts.length; i++) {
          var p = parts[i]
          prefix = prefix ? (prefix + '/' + p) : p
          if (!cur.dirs[p]) cur.dirs[p] = { name: p, rel: prefix, dirs: {}, files: [] }
          cur = cur.dirs[p]
        }
        return cur
      }
      entries.forEach(function (en) {
        var parts = String(en.rel || '').split('/').filter(Boolean)
        if (!parts.length) return
        if (en.type === 'dir') {
          ensureNode(parts)
        } else {
          var parent = ensureNode(parts.slice(0, -1))
          parent.files.push({ name: parts[parts.length - 1], rel: en.rel, size: en.size || 0, type: en.type || 'file' })
        }
      })
      function countFiles(node) {
        var c = node.files.length
        Object.keys(node.dirs).forEach(function (k) { c += countFiles(node.dirs[k]) })
        return c
      }
      function renderNode(node, container, depth) {
        Object.keys(node.dirs).sort(function (a, b) { return a.localeCompare(b, 'zh') }).forEach(function (k) {
          var d = node.dirs[k]
          var row = el('div', 'dso-entry dir')
          row.style.paddingLeft = (10 + depth * 15) + 'px'
          var arrow = el('span', 'arrow', '▸')
          row.appendChild(arrow)
          row.appendChild(el('span', 'nm', d.name + '/'))
          row.appendChild(el('span', 'cnt', '(' + countFiles(d) + ' 个文件)'))
          row.title = d.rel + '（点击展开/折叠目录）'
          container.appendChild(row)
          var body = el('div', 'dso-dir-body')
          body.style.display = 'none'
          renderNode(d, body, depth + 1)
          container.appendChild(body)
          allDirs.push({ body: body, arrow: arrow })
          row.addEventListener('click', function () {
            var open = body.style.display === 'none'
            body.style.display = open ? '' : 'none'
            arrow.textContent = open ? '▾' : '▸'
          })
        })
        node.files.sort(function (a, b) { return a.name.localeCompare(b.name, 'zh') }).forEach(function (f) {
          var row = el('div', 'dso-entry')
          row.style.paddingLeft = (10 + (depth + 1) * 15) + 'px'
          row.appendChild(el('span', 'ic', '·'))
          row.appendChild(el('span', 'nm', f.name))
          row.appendChild(el('span', 'sz', formatSize(f.size)))
          row.title = f.rel
          if (basePath) bindFileOpen(row, sessionId, joinFilePath(basePath, f.rel))
          container.appendChild(row)
        })
      }
      renderNode(root, tree, 0)
      wrap.appendChild(tree)
      return wrap
    }

    function previewTotalBytes(p) {
      var n = (p.folder && p.folder.bytes) || 0
      ;(p.dsh.sessionDirs || []).forEach(function (d) { n += d.bytes || 0 })
      ;(p.dsh.projCache || []).forEach(function (f) { n += f.size || 0 })
      return n
    }

    function renderSubagentSection(root, subs) {
      var bytes = 0
      var files = 0
      var dirs = 0
      var caches = 0
      subs.forEach(function (p) {
        bytes += previewTotalBytes(p)
        if (p.folder && p.folder.exists) files += p.folder.fileCount || 0
        ;(p.dsh.sessionDirs || []).forEach(function (d) { files += d.fileCount || 0; dirs += 1 })
        caches += (p.dsh.projCache || []).length
      })
      var card = el('div', 'dso-card')
      var hd = el('div', 'dso-card-head')
      hd.appendChild(el('span', '', '③ 子代理会话（' + subs.length + ' 个，随主会话一并清理）'))
      hd.appendChild(el('span', 'dso-count', files + ' 个文件 · ' + formatSize(bytes)))
      card.appendChild(hd)
      var b = el('div', 'dso-card-body')
      b.appendChild(el('div', 'dso-note', '这些子代理会话没有独立的专属文件夹；删除时会一并清理它们的 DSH 会话存档目录、标题缓存（projcache）与登记引用，并放进同一份备份，可一起回滚。'))
      b.appendChild(el('div', 'dso-note', '合计：会话存档目录 ' + dirs + ' 个，标题缓存 ' + caches + ' 个文件。'))
      var details = el('details', 'dso-sub-details')
      details.appendChild(el('summary', '', '展开查看 ' + subs.length + ' 个子代理会话的完整文件明细'))
      var list = el('div', 'dso-sub-list')
      subs.forEach(function (p) {
        var item = el('div', 'dso-sub-item')
        var name = el('div', 'dso-sub-name')
        name.appendChild(el('span', 'nm', p.title || p.subagentLabel || '（未命名子代理）'))
        name.appendChild(el('span', 'id', p.sessionId.replace(/^session-/, '').slice(0, 8)))
        item.appendChild(name)
        var meta = el('div', 'dso-sub-meta')
        var parts = []
        var sd = p.dsh.sessionDirs || []
        if (sd.length) {
          sd.forEach(function (d) {
            parts.push('存档 ' + (d.fileCount || 0) + ' 个文件 ' + formatSize(d.bytes || 0) + '：' + (d.path || ''))
          })
        } else {
          parts.push('无会话存档目录')
        }
        ;(p.dsh.projCache || []).forEach(function (f) {
          parts.push('缓存 ' + formatSize(f.size || 0) + '：' + f.path)
        })
        meta.textContent = parts.join(' ｜ ')
        item.appendChild(meta)
        var fileLinks = el('div', 'dso-sub-files')
        sd.forEach(function (d) {
          var ob = el('button', 'dso-filebtn', '打开 C 盘存档文件夹')
          ob.type = 'button'
          ob.title = d.path
          ob.addEventListener('click', function () { openInExplorer(p.sessionId, d.path, ob) })
          fileLinks.appendChild(ob)
          ;(d.entries || []).forEach(function (en) {
            if (en.type === 'dir') return
            var fb = el('button', 'dso-filebtn', '查看 ' + basename(en.rel) + '（' + formatSize(en.size) + '）')
            fb.type = 'button'
            fb.title = joinFilePath(d.path, en.rel)
            fb.addEventListener('click', function () { openFileViewer(p.sessionId, joinFilePath(d.path, en.rel)) })
            fileLinks.appendChild(fb)
          })
        })
        ;(p.dsh.projCache || []).forEach(function (f) {
          var fb = el('button', 'dso-filebtn', '查看 projcache')
          fb.type = 'button'
          fb.title = f.path
          fb.addEventListener('click', function () { openFileViewer(p.sessionId, f.path) })
          fileLinks.appendChild(fb)
        })
        if (fileLinks.childNodes.length) item.appendChild(fileLinks)
        item.title = p.sessionId
        list.appendChild(item)
      })
      details.appendChild(list)
      b.appendChild(details)
      card.appendChild(b)
      root.appendChild(card)
    }

    function renderBatchPreview(root, data, opts) {
      var items = data.items || []
      var sum = data.summary || {}
      var byId = {}
      items.forEach(function (it) { byId[it.sessionId] = it })
      var groups = (data.groups || []).filter(function (g) { return g.rootExists })
      var subCount = items.filter(function (it) { return it.isSubagent === true }).length
      var rootCount = groups.length || Math.max(0, items.length - subCount)

      // 汇总卡片（批量或含子代理时都展示）
      if (items.length > 1 || subCount > 0) {
        var sc = el('div', 'dso-card')
        var shd = el('div', 'dso-card-head')
        shd.appendChild(el('span', '', '所选会话总览'))
        shd.appendChild(el('span', 'dso-count', rootCount + ' 个会话' + (subCount ? '（含 ' + subCount + ' 个子代理）' : '') + ' · ' + formatSize(sum.totalBytes || 0)))
        sc.appendChild(shd)
        var sb = el('div', 'dso-card-body')
        if (subCount > 0) {
          sb.appendChild(el('div', 'dso-note', '清理目标共 ' + items.length + ' 个：主会话 ' + rootCount + ' 个 + 子代理会话 ' + subCount + ' 个；子代理随主会话整组清理、整组备份、可整组或按子集回滚。'))
        }
        sb.appendChild(el('div', 'dso-note', '① 会话专属文件夹合计：' + (sum.folderFiles || 0) + ' 个文件 · ' + formatSize(sum.folderBytes || 0)))
        sb.appendChild(el('div', 'dso-note', '② DSH 会话存档与标题缓存合计：' + formatSize(sum.dshBytes || 0)))
        if (sum.searchCache) {
          sb.appendChild(el('div', 'dso-note', '⑤ 会话搜索缓存：' + sum.searchCache.files.length + ' 个文件 · ' + formatSize(sum.searchCache.bytes) + '（共享索引，整批只清一次）'))
        }
        sc.appendChild(sb)
        root.appendChild(sc)
      }

      var shown = {}
      groups.forEach(function (g) {
        var rootItem = byId[g.rootId]
        var wrap = el('div', (groups.length > 1 || subCount > 0) ? 'dso-batch-item' : '')
        if (rootItem) {
          shown[rootItem.sessionId] = true
          if (groups.length > 1) {
            var hd = el('div', 'dso-batch-head')
            hd.appendChild(el('span', 'dso-batch-title', rootItem.title || '（未命名）'))
            hd.appendChild(el('span', 'dso-count', (rootItem.workspace || '（未登记）') + ' · ' + formatSize(previewTotalBytes(rootItem)) + (g.childCount ? ' · 含 ' + g.childCount + ' 个子代理' : '')))
            wrap.appendChild(hd)
            wrap.appendChild(el('div', 'dso-sel-id', rootItem.sessionId))
          }
          renderItemPreview(wrap, rootItem)
        }
        var subs = []
        ;(g.childIds || []).forEach(function (id) {
          var it = byId[id]
          if (it) { subs.push(it); shown[id] = true }
        })
        if (subs.length) renderSubagentSection(wrap, subs)
        if (wrap.childNodes.length) root.appendChild(wrap)
      })

      // 兜底：未归入任何组的条目按普通项渲染
      items.forEach(function (p) {
        if (shown[p.sessionId]) return
        var wrap = el('div', items.length > 1 ? 'dso-batch-item' : '')
        if (items.length > 1) {
          var hd = el('div', 'dso-batch-head')
          hd.appendChild(el('span', 'dso-batch-title', p.title || '（未命名）'))
          hd.appendChild(el('span', 'dso-count', (p.workspace || '（未登记）') + ' · ' + formatSize(previewTotalBytes(p))))
          wrap.appendChild(hd)
          wrap.appendChild(el('div', 'dso-sel-id', p.sessionId))
        }
        renderItemPreview(wrap, p)
        root.appendChild(wrap)
      })

      if (!(opts && opts.skipConfirm)) renderConfirmSection(root, items.length, rootCount, subCount)
    }

    function confirmCounts(data) {
      var items = (data && data.items) || []
      var groups = ((data && data.groups) || []).filter(function (g) { return g.rootExists })
      var subCount = items.filter(function (it) { return it.isSubagent === true }).length
      var rootCount = groups.length || Math.max(0, items.length - subCount)
      return { count: items.length, rootCount: rootCount, subCount: subCount }
    }

    function renderItemPreview(root, p) {
      // ---- 1) 真实文件：工作区文件夹 + 本会话专属子文件夹
      var card = el('div', 'dso-card')
      var hd = el('div', 'dso-card-head')
      var wf = p.workspaceFolder
      hd.appendChild(el('span', '', '① 会话文件夹（真实文件）'))
      if (wf && wf.exists) {
        hd.appendChild(el('span', 'dso-count', wf.fileCount + ' 个文件 · ' + wf.dirCount + ' 个目录 · ' + formatSize(wf.bytes)))
      } else if (p.folder && p.folder.exists) {
        hd.appendChild(el('span', 'dso-count', p.folder.fileCount + ' 个文件 · ' + p.folder.dirCount + ' 个目录 · ' + formatSize(p.folder.bytes)))
      } else {
        hd.appendChild(el('span', 'dso-count', '不存在'))
      }
      card.appendChild(hd)
      var b = el('div', 'dso-card-body')
      if (wf && wf.exists) {
        b.appendChild(el('div', 'dso-note', '工作区文件夹（本会话真实文件所在，优先打开这个）：'))
        b.appendChild(el('div', 'dso-path', wf.path))
        if (wf.canCleanup) {
          b.appendChild(el('div', 'dso-okbox', '该工作区文件夹只属于所选会话，且这一层没有未归属内容：可在底部「最终确认」勾选「同时清理整个工作区文件夹」。勾选后会先完整备份整夹，再连同这一层直接存放的产品文件一起删除；不勾选则只清理本会话专属子文件夹和 DSH 数据。'))
        } else if (wf.unownedCount > 0) {
          var unames = (wf.unownedEntries || []).slice(0, 6).join('、')
          var umore = (wf.unownedCount > 6) ? (' 等 ' + wf.unownedCount + ' 项') : ('（共 ' + wf.unownedCount + ' 项）')
          b.appendChild(el('div', 'dso-warnbox', '该工作区文件夹这一层存在未登记或未归属当前所选会话的内容：' + unames + umore + '。按保守策略不会整夹清理，只清理本会话专属子文件夹和 DSH 数据；这些未归属内容会原样保留。'))
        } else if (wf.otherSessions && wf.otherSessions.length) {
          var others = wf.otherSessions.map(function (o) { return o.title || o.id })
          b.appendChild(el('div', 'dso-warnbox', '该工作区文件夹还关联其他会话（' + others.slice(0, 4).join('、') + (others.length > 4 ? ' 等 ' + others.length + ' 个' : '') + '），为防误删不会整夹删除；只清理本会话专属子文件夹和 DSH 数据。'))
        } else {
          b.appendChild(el('div', 'dso-warnbox', '无法确认该工作区文件夹只属于所选会话，为防误删不会整夹删除；只清理本会话专属子文件夹和 DSH 数据。'))
        }
        b.appendChild(makeFolderActions(p.sessionId, wf.path))
        var wdet = el('details', 'dso-sub-details')
        wdet.open = true
        wdet.appendChild(el('summary', '', '工作区文件夹全部文件清单（' + wf.fileCount + ' 个文件 · ' + formatSize(wf.bytes) + '）'))
        if (wf.entries && wf.entries.length) {
          wdet.appendChild(el('div', 'dso-note', '点击文件行可看内容；行尾「打开原文件」用系统默认程序打开任意类型文件。'))
          wdet.appendChild(buildTree(wf.entries, p.sessionId, wf.path))
        } else {
          wdet.appendChild(el('div', 'dso-note', '（空文件夹）'))
        }
        if (wf.truncated) wdet.appendChild(el('div', 'dso-note', '文件很多，仅展示前 5000 项。'))
        b.appendChild(wdet)
      }
      if (p.folder && p.folder.path) {
        if (wf && wf.exists) b.appendChild(el('div', 'dso-note', '本会话专属子文件夹（清单/归档；删除时整夹清理）：'))
        b.appendChild(el('div', 'dso-path', p.folder.path))
        if (p.folder && p.folder.exists) {
          b.appendChild(makeFolderActions(p.sessionId, p.folder.path))
        }
        if (!p.folder || !p.folder.exists) {
          b.appendChild(el('div', 'dso-warnbox', '未找到该会话的专属文件夹。可能原因：会话建立于本插件启用之前、文件夹已被手动移走，或标题改名时尚未归档。删除仍会继续清理下面的 DSH 数据。'))
        } else if (!p.folder.entries.length) {
          b.appendChild(el('div', 'dso-note', '（空文件夹）'))
        } else {
          b.appendChild(el('div', 'dso-note', '点击文件行可查看内容；也可用上面的按钮打开整个文件夹。'))
          b.appendChild(buildTree(p.folder.entries, p.sessionId, p.folder.path))
          if (p.folder.truncated) b.appendChild(el('div', 'dso-note', '文件很多，仅展示前 5000 项；删除时会清理整个文件夹（上方合计为全部体积）。'))
        }
      }
      if (!(wf && wf.exists) && !(p.folder && p.folder.exists)) {
        b.appendChild(el('div', 'dso-warnbox', '未找到该会话的专属文件夹。删除仍会继续清理下面的 DSH 数据。'))
      }
      if (wf && wf.exists) {
        b.appendChild(el('div', 'dso-note', '说明：默认删除范围是上面的会话专属子文件夹 + 下方 DSH 数据；只有勾选底部「同时清理工作区文件夹」且该文件夹只属于所选会话时，才会连同整个工作区文件夹一起清理，并纳入备份。'))
      }
      if (p.aliasTrees && p.aliasTrees.length) {
        p.aliasTrees.forEach(function (at) {
          var aliasBox = el('details', 'dso-sub-details')
          aliasBox.appendChild(el('summary', '', '改名遗留的旧壳目录（会一并删除）：' + at.path + '（' + (at.fileCount || 0) + ' 个文件 · ' + formatSize(at.bytes || 0) + '）'))
          if (at.entries && at.entries.length) {
            aliasBox.appendChild(makeFolderActions(p.sessionId, at.path))
            aliasBox.appendChild(el('div', 'dso-note', '点击文件行可查看具体内容。'))
            aliasBox.appendChild(buildTree(at.entries, p.sessionId, at.path))
          } else {
            aliasBox.appendChild(el('div', 'dso-note', '（空目录）'))
          }
          b.appendChild(aliasBox)
        })
      } else if (p.aliases && p.aliases.length) {
        p.aliases.forEach(function (a) { b.appendChild(el('div', 'dso-note', '另有遗留的旧壳目录（会一并删除）：' + a)) })
      }
      card.appendChild(b)
      root.appendChild(card)

      // ---- 2) DSH 数据
      var dcard = el('div', 'dso-card')
      var dhd = el('div', 'dso-card-head', '② DSH 内部数据（C 盘程序存档，不是你的会话文件夹；删除时一并清理）')
      dcard.appendChild(dhd)
      var db = el('div', 'dso-card-body')

      var sec = function (title, rightText) {
        var line = el('div', '')
        line.style.cssText = 'display:flex;align-items:baseline;gap:8px;margin-top:8px;font-weight:600;font-size:12.5px'
        line.appendChild(el('span', '', title))
        if (rightText) {
          var r = el('span', 'dso-count', rightText)
          r.style.cssText = 'margin-left:auto;font-weight:400;color:var(--dso-muted);font-size:11.5px'
          line.appendChild(r)
        }
        db.appendChild(line)
      }

      sec('DSH 会话存档目录（C 盘内部文件）', p.dsh.sessionDirs.length ? p.dsh.sessionDirs.length + ' 个目录' : '未找到')
      if (p.dsh.sessionDirs.length) {
        p.dsh.sessionDirs.forEach(function (d) {
          db.appendChild(el('div', 'dso-path', d.path))
          db.appendChild(makeFolderActions(p.sessionId, d.path, '打开 C 盘内部存档', '查看 C 盘内部存档内容'))
          db.appendChild(el('div', 'dso-note', d.fileCount + ' 个文件 · ' + formatSize(d.bytes) + (d.truncated ? ' · 仅列前 200 项' : '') + (d.entries && d.entries.some(function (en) { return en.type !== 'dir' }) ? ' · 可点击文件行查看内容' : '')))
          if (d.entries && d.entries.length) {
            db.appendChild(buildTree(d.entries, p.sessionId, d.path))
          }
        })
      } else {
        db.appendChild(el('div', 'dso-note', '磁盘上没有找到该会话的存档目录。'))
      }

      sec('标题 / 投影缓存', p.dsh.projCache.length ? p.dsh.projCache.length + ' 个文件' : '未找到')
      if (p.dsh.projCache.length) {
        p.dsh.projCache.forEach(function (f) {
          var line = el('div', 'dso-path')
          var fb = el('button', 'dso-filebtn', f.path)
          fb.type = 'button'
          fb.title = '点击查看内容'
          fb.addEventListener('click', function () { openFileViewer(p.sessionId, f.path) })
          line.appendChild(fb)
          line.appendChild(document.createTextNode('  (' + formatSize(f.size) + ') '))
          var locBtn = el('button', 'dso-mini-btn', '在资源管理器中定位')
          locBtn.type = 'button'
          locBtn.title = '打开所在文件夹并选中这个文件'
          locBtn.addEventListener('click', function () { openInExplorer(p.sessionId, f.path, locBtn) })
          line.appendChild(locBtn)
          db.appendChild(line)
        })
      }

      sec('侧栏工作区登记（workspace.json）')
      if (p.dsh.workspace && p.dsh.workspace.found) {
        var tags = []
        if (p.dsh.workspace.archived) tags.push('已归档')
        if (p.dsh.workspace.pinned) tags.push('置顶')
        db.appendChild(el('div', 'dso-note', '所属工作区：' + p.dsh.workspace.workspaceTitle + (tags.length ? '（' + tags.join(' / ') + '）' : '') + '，删除后从侧栏彻底消失。'))
      } else {
        db.appendChild(el('div', 'dso-note', '未在 workspace.json 中登记（可能是残留的孤立会话数据）。'))
      }

      sec('会话搜索缓存', p.dsh.searchCache.exists ? p.dsh.searchCache.files.length + ' 个文件 · ' + formatSize(p.dsh.searchCache.bytes) : '无')
      db.appendChild(el('div', 'dso-note', '路径：' + p.dsh.searchCache.dir))
      db.appendChild(el('div', 'dso-note', '为避免索引里残留已删会话的文本，删除时会清空该缓存目录；DSH 下次启动会自动重建索引。'))

      sec('本插件注册表（.registry.json）')
      db.appendChild(el('div', 'dso-note', p.dsh.registry.found ? ('已登记，清理后从注册表和 _index.md 移除：' + p.dsh.registry.path) : '未登记（_index.md 无此会话）'))

      dcard.appendChild(db)
      root.appendChild(dcard)
    }

    function renderConfirmSection(root, count, rootCount, subCount) {
      var st = dlg.state
      var many = count > 1
      var hasSubs = Number(subCount || 0) > 0
      var roots = Number(rootCount) || count
      var subject = hasSubs
        ? (roots === 1 ? ('1 个会话（含 ' + subCount + ' 个子代理）') : (roots + ' 个会话（含 ' + subCount + ' 个子代理）'))
        : (many ? (count + ' 个会话') : '')
      var items = (st.preview && st.preview.items) || []
      var wfHasAny = false
      var wfMap = {}
      var unownedWf = null
      items.forEach(function (it) {
        var w = it.workspaceFolder
        if (!w || !w.exists) return
        wfHasAny = true
        if (w.canCleanup) wfMap[String(w.path).toLowerCase()] = { path: w.path, bytes: w.bytes || 0, fileCount: w.fileCount || 0 }
        else if (!unownedWf && (w.unownedCount || 0) > 0) unownedWf = w
      })
      var eligibleWfs = Object.keys(wfMap).map(function (k) { return wfMap[k] })
      if (!eligibleWfs.length) st.cleanWorkspaceFolder = false
      var cleanOn = st.cleanWorkspaceFolder === true && eligibleWfs.length > 0

      // ---- 可选：同时清理整个工作区文件夹（仅当只属于所选会话，且这一层没有未归属内容）
      if (wfHasAny) {
        var wfLabel = el('label', 'dso-backup-opt dso-wf-opt')
        if (!eligibleWfs.length) wfLabel.style.opacity = '.62'
        var wcb = document.createElement('input')
        wcb.type = 'checkbox'
        wcb.checked = cleanOn
        wcb.disabled = st.busy || !eligibleWfs.length
        wfLabel.appendChild(wcb)
        var wtx = el('div', '')
        wtx.appendChild(el('div', '', eligibleWfs.length
          ? '同时清理并备份整个工作区文件夹（整夹删除，仅当只属于所选会话）'
          : (unownedWf ? '同时清理工作区文件夹（不可用：工作区这一层含未归属内容）' : '同时清理工作区文件夹（不可用：与其他会话共享或未确认独占）')))
        var wnote = el('div', 'dso-note')
        if (eligibleWfs.length) {
          wnote.textContent = '将连同整个工作区文件夹一起备份并删除：' + eligibleWfs.map(function (w) {
            return w.path + '（' + w.fileCount + ' 个文件 · ' + formatSize(w.bytes) + '）'
          }).join('；') + '。不勾选则只清理会话专属子文件夹和 DSH 数据，保留工作区文件夹里的其他真实文件。'
        } else if (unownedWf) {
          var uwnames = (unownedWf.unownedEntries || []).slice(0, 6).join('、')
          var uwmore = (unownedWf.unownedCount > 6) ? (' 等 ' + unownedWf.unownedCount + ' 项') : ''
          wnote.textContent = '当前工作区文件夹这一层存在未登记或未归属内容：' + uwnames + uwmore + '。按保守策略禁止整夹清理，只清理所选会话专属子文件夹和 DSH 数据，这些未归属内容会原样保留。'
        } else {
          wnote.textContent = '当前所选会话的工作区文件夹包含其他会话的文件，或无法确认只属于所选会话；为防误删不会整夹删除，只清理本会话专属子文件夹和 DSH 数据。'
        }
        wtx.appendChild(wnote)
        wfLabel.appendChild(wtx)
        wcb.addEventListener('change', function () {
          st.cleanWorkspaceFolder = wcb.checked
          render()
        })
        root.appendChild(wfLabel)
      }

      // ---- 可选备份
      var backupLabel = el('label', 'dso-backup-opt')
      var cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = st.backup
      cb.disabled = st.busy
      backupLabel.appendChild(cb)
      var btxt = el('div', '')
      btxt.appendChild(el('div', '', many ? ('删除前创建备份（整批一份；' + (hasSubs ? '主会话与子代理一起备份，' : '') + '可勾选其中几个回滚）') : '删除前创建备份（可选；勾选后若误删可回滚）'))
      var bnote = el('div', 'dso-note')
      bnote.textContent = '备份内容：' + (cleanOn ? '整个工作区文件夹全部文件 + ' : '') + (many ? ('这 ' + count + ' 个清理目标（' + subject + '）的') : '该会话的') + '专属文件夹全部文件 + DSH 会话存档 + 标题缓存 + 注册表/工作区快照。' +
        '存放位置：~/.dsh/session-delete-backup-<时间>\\。不勾选则直接彻底删除，无法回滚。'
      btxt.appendChild(bnote)
      backupLabel.appendChild(btxt)
      cb.addEventListener('change', function () {
        st.backup = cb.checked
        var warn = root.querySelector('.dso-backup-warn')
        if (warn) warn.style.display = st.backup ? 'none' : ''
      })
      root.appendChild(backupLabel)
      var bw = el('div', 'dso-warnbox dso-backup-warn', many ? ('当前未勾选备份：确认删除这 ' + count + ' 个清理目标后将无法恢复。') : '当前未勾选备份：确认删除后将无法恢复。')
      if (st.backup) bw.style.display = 'none'
      root.appendChild(bw)

      // ---- 危险确认区
      var dz = el('div', 'dso-danger-zone')
      dz.appendChild(el('div', 'dso-danger-title', subject ? ('最终确认（' + subject + '）') : '最终确认'))
      var dangerDesc = many
        ? ('确认后会先自动退出 DSH，在 DSH 完全退出后离线删除这 ' + count + ' 个清理目标的全部内容（主会话及其全部子代理会话），再自动重启 DSH（约 15–25 秒）。')
        : '确认后会先自动退出 DSH，在 DSH 完全退出后离线删除以上全部内容，再自动重启 DSH（约 10–20 秒）。'
      if (cleanOn) dangerDesc += ' 同时会整夹删除所选工作区文件夹的全部内容（只属于所选会话' + (st.backup ? '，已纳入备份' : '，未勾选备份，删除后不可恢复') + '）。'
      dz.appendChild(el('div', 'dso-danger-desc', dangerDesc))
      var row = el('div', 'dso-confirm-row')
      var input = el('input', 'dso-confirm-input')
      input.type = 'text'
      input.placeholder = '在此输入 DELETE'
      input.autocomplete = 'off'
      input.autocapitalize = 'characters'
      input.spellcheck = false
      input.value = st.confirmText
      var confirmBtn = el('button', 'dso-btn danger', many ? ('确认删除（共 ' + count + ' 个清理目标）') : '确认删除')
      confirmBtn.type = 'button'
      confirmBtn.disabled = st.busy || st.confirmText !== 'DELETE'
      input.addEventListener('input', function () {
        st.confirmText = input.value
        confirmBtn.disabled = st.busy || st.confirmText !== 'DELETE'
      })
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !confirmBtn.disabled) confirmBtn.click()
      })
      confirmBtn.addEventListener('click', executeDelete)
      row.appendChild(input); row.appendChild(confirmBtn)
      dz.appendChild(row)
      dz.appendChild(el('div', 'dso-confirm-hint', '必须输入纯英文大写 DELETE（区分大小写，不能有空格），确认按钮才会解锁。'))
      if (st.busy) dz.appendChild(el('div', 'dso-note', '正在派发删除任务…'))
      root.appendChild(dz)
    }

    // ------------------------------------------------------------------ 备份与回滚页
    function renderBackupsTab() {
      var st = dlg.state
      var wrap = el('div', 'dso-backups-tab')
      dlg.body.appendChild(wrap)

      // 最近一次操作
      var title1 = el('div', 'dso-section-title', '最近一次操作')
      wrap.appendChild(title1)
      if (st.lastRun) {
        var r = st.lastRun
        var card = el('div', 'dso-backup-card')
        var top = el('div', 'top')
        var badge = el('span', 'dso-badge ' + (r.ok ? 'ok' : (r.partial ? 'warn' : 'danger')), r.ok ? '成功' : (r.partial ? '部分完成' : '失败'))
        top.appendChild(badge)
        var subject = lastRunSubject(r).replace(/^「|」$/g, '')
        top.appendChild(el('span', 'ttl', (r.mode === 'rollback' ? '回滚' : '删除') + '：' + (subject || '')))
        card.appendChild(top)
        var meta = el('div', 'meta')
        meta.appendChild(el('span', '', '时间：' + formatTime(r.finishedAt)))
        if (r.backupDir) meta.appendChild(el('span', '', '备份：' + basename(r.backupDir)))
        if (r.restoredFrom) meta.appendChild(el('span', '', '来自备份：' + basename(r.restoredFrom)))
        card.appendChild(meta)
        if (r.errors && r.errors.length) {
          card.appendChild(el('div', 'dso-errbox', '错误：\n' + r.errors.join('\n')))
        }
        if (r.warnings && r.warnings.length) {
          card.appendChild(el('div', 'dso-warnbox', '警告（未完成或已安全跳过）：\n' + r.warnings.join('\n')))
        }
        if (r.lines && r.lines.length) {
          card.appendChild(el('pre', 'dso-pre', r.lines.join('\n')))
        }
        wrap.appendChild(card)
      } else {
        wrap.appendChild(el('div', 'dso-note', '暂无操作记录。'))
      }

      // 备份列表
      var title2 = el('div', 'dso-section-title')
      title2.appendChild(el('span', '', '可用备份（可回滚）'))
      var refresh = el('button', 'dso-btn', '刷新')
      refresh.type = 'button'
      refresh.style.marginLeft = 'auto'
      refresh.disabled = st.backupsLoading || st.busy
      refresh.addEventListener('click', function () { loadBackups() })
      title2.appendChild(refresh)
      wrap.appendChild(title2)

      if (st.rollbackError) wrap.appendChild(el('div', 'dso-errbox', st.rollbackError))
      if (st.backupsError) wrap.appendChild(el('div', 'dso-errbox', '加载备份失败：' + st.backupsError))
      if (st.backupsLoading || (st.backups === null && !st.backupsError)) {
        var ld = el('div', 'dso-empty', '正在读取备份列表…')
        wrap.appendChild(ld)
        return
      }
      if (!st.backups || !st.backups.length) {
        wrap.appendChild(el('div', 'dso-note', '还没有备份。在「删除会话」页勾选「删除前创建备份」后再确认删除，备份会出现在这里，可一键回滚。'))
        return
      }
      st.backups.forEach(function (bk) {
        var items = (bk.items && bk.items.length) ? bk.items : [{
          sessionId: bk.sessionId,
          title: bk.title || '（未命名会话）',
          workspaceTitle: bk.workspaceTitle || '',
          sessionDirCount: bk.sessionDirCount || 0,
          hasFolder: Boolean(bk.hasFolder),
          restoredAt: bk.restoredAt || null
        }]
        if (!st.rollbackPicks[bk.id]) {
          st.rollbackPicks[bk.id] = {}
          items.forEach(function (it) {
            if (it.sessionId && !it.restoredAt) st.rollbackPicks[bk.id][it.sessionId] = true
          })
        }
        var picks = st.rollbackPicks[bk.id]
        var pickedIds = items.filter(function (it) { return picks[it.sessionId] === true && !it.restoredAt }).map(function (it) { return it.sessionId })
        var doneCount = items.filter(function (it) { return Boolean(it.restoredAt) }).length

        var c = el('div', 'dso-backup-card')
        var top = el('div', 'top')
        top.appendChild(el('span', 'ttl', bk.title || '（未命名会话）'))
        if (doneCount === items.length) {
          top.appendChild(el('span', 'dso-badge ok', '全部已回滚 · ' + formatTime(bk.restoredAt || items[items.length - 1].restoredAt)))
        } else if (doneCount > 0) {
          top.appendChild(el('span', 'dso-badge ok', '已回滚 ' + doneCount + '/' + items.length))
        }
        c.appendChild(top)
        var meta = el('div', 'meta')
        meta.appendChild(el('span', '', '备份时间：' + formatTime(bk.createdAt)))
        meta.appendChild(el('span', '', '大小：' + formatSize(bk.bytes)))
        meta.appendChild(el('span', '', '会话数：' + items.length))
        meta.appendChild(el('span', '', '会话存档：' + bk.sessionDirCount + ' 份'))
        meta.appendChild(el('span', '', bk.hasFolder ? '含会话文件夹' : '无会话文件夹'))
        if (bk.hasWorkspaceFolder) meta.appendChild(el('span', '', '含整个工作区文件夹快照'))
        c.appendChild(meta)
        var ids = el('div', 'dso-path')
        ids.textContent = (items.length === 1 ? items[0].sessionId : (items.length + ' 个会话')) + '  ·  ' + bk.id
        c.appendChild(ids)

        var bkList = el('div', 'dso-bk-items')
        items.forEach(function (it) {
          var line = el('div', 'dso-bk-item')
          var icb = document.createElement('input')
          icb.type = 'checkbox'
          icb.checked = Boolean(it.restoredAt) || picks[it.sessionId] === true
          icb.disabled = st.busy || Boolean(it.restoredAt)
          icb.addEventListener('change', function () {
            if (icb.checked) picks[it.sessionId] = true
            else delete picks[it.sessionId]
            render()
          })
          line.appendChild(icb)
          var nm = el('span', 'nm', (it.isSubagent ? '↳ ' : '') + (it.title || '（未命名会话）') + ' · ' + (it.workspaceTitle || (it.isSubagent ? '子代理' : '（未登记）')))
          nm.title = it.sessionId
          line.appendChild(nm)
          var mtxt = (it.restoredAt ? '已回滚 · ' : '') + (it.hasFolder ? '含文件夹' : '无文件夹') + ' · 存档 ' + (it.sessionDirCount || 0)
          line.appendChild(el('span', 'meta', mtxt))
          bkList.appendChild(line)
        })
        c.appendChild(bkList)

        if (st.rollbackConfirm === bk.id) {
          var confirmBox = el('div', 'dso-warnbox')
          confirmBox.style.marginTop = '9px'
          confirmBox.appendChild(el('div', '', '确认回滚所选 ' + pickedIds.length + ' 个会话？回滚会先退出并重启 DSH（约 10–20 秒）：恢复所选会话的文件夹、DSH 会话存档、标题缓存，并把这些会话合并放回原工作区。不会覆盖其他会话的新改动。' + (bk.hasWorkspaceFolder ? '该备份还包含整个工作区文件夹快照，会先恢复工作区文件夹（目标位置已有内容时保留不覆盖）。' : '')))
          var actions = el('div', 'actions')
          var okBtn = el('button', 'dso-btn primary', st.busy ? '正在派发…' : ('确认回滚（' + pickedIds.length + ' 个）'))
          okBtn.type = 'button'
          okBtn.disabled = st.busy || !pickedIds.length
          okBtn.addEventListener('click', function () { executeRollback(bk.id) })
          var cancelBtn = el('button', 'dso-btn', '取消')
          cancelBtn.type = 'button'
          cancelBtn.disabled = st.busy
          cancelBtn.addEventListener('click', function () { st.rollbackConfirm = null; render() })
          actions.appendChild(okBtn); actions.appendChild(cancelBtn)
          confirmBox.appendChild(actions)
          c.appendChild(confirmBox)
        } else {
          var actions2 = el('div', 'actions')
          var rb = el('button', 'dso-btn', '回滚所选（' + pickedIds.length + ' 个）…')
          rb.type = 'button'
          rb.disabled = st.busy || !pickedIds.length
          rb.addEventListener('click', function () {
            st.rollbackConfirm = bk.id
            st.rollbackError = ''
            render()
          })
          actions2.appendChild(rb)
          var pathSpan = el('span', 'dso-path', bk.dir)
          pathSpan.style.flex = '1'
          actions2.appendChild(pathSpan)
          c.appendChild(actions2)
        }
        wrap.appendChild(c)
      })
    }

    // ------------------------------------------------------------------ React 插槽组件
    var ICON_TRASH = function (props) {
      var size = (props && props.size) || 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M3 6h18' }),
        h('path', { d: 'M8 6V4h8v2' }),
        h('path', { d: 'M19 6l-1 14H6L5 6' }),
        h('path', { d: 'M10 11v6M14 11v6' })
      )
    }

    function SessionMenuItem(props) {
      var sessionId = props && props.sessionId
      var menuState
      try { menuState = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null } catch (e) { menuState = null }
      var setMenuOpen = menuState && menuState[1]
      var onSelect = function () {
        try { if (typeof setMenuOpen === 'function') setMenuOpen(false) } catch (e) { /* 菜单可能已关闭 */ }
        openDialog(sessionId)
      }
      var MenuItemButton = null
      try {
        var prim = require('@deepseek-ai/dsh-client-ui-primitives')
        if (prim && prim.MenuItemButton) MenuItemButton = prim.MenuItemButton
      } catch (e) { MenuItemButton = null }
      if (MenuItemButton) {
        return h(MenuItemButton, { separatorBefore: true, onSelect: onSelect }, '彻底删除会话…')
      }
      return h('button', { type: 'button', role: 'menuitem', className: 'dso-menu-item', onClick: onSelect }, '彻底删除会话…')
    }

    function PanelIcon(props) {
      var size = (props && props.size) || 16
      return ICON_TRASH({ size: size })
    }

    function PanelPage() {
      React.useEffect(function () {
        var t = setTimeout(function () { openDialog() }, 40)
        return function () { clearTimeout(t) }
      }, [])
      return h('div', { className: 'dso-panel-page' },
        h('div', { className: 'dso-panel-card' },
          h('h2', null, '会话清理'),
          h('p', null, '勾选一个或多个会话 → 预览所选会话文件夹与 DSH 数据的全部内容 → 可选整批备份 → 输入 DELETE 确认 → 离线整批彻底清理并重启 DSH。'),
          h('button', { type: 'button', className: 'dso-btn primary', onClick: function () { openDialog() } }, '打开「彻底删除会话」面板')
        )
      )
    }

    // ------------------------------------------------------------------ 入口
    function apply(ctx) {
      try {
        ctx.slots.inject('sidebar.workspaces.session.menu.item', function () {
          return ctx.slots.register({
            name: 'sidebar.workspaces.session.menu.item',
            id: 'dsh-session-organizer.purge-session',
            order: 500
          }, SessionMenuItem)
        })
      } catch (e) { /* 槽位不存在时忽略 */ }
      try {
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 46,
            label: '会话清理'
          }, PanelIcon)
        })
        ctx.slots.inject('main', function () {
          return ctx.slots.register({
            name: 'main',
            key: PANEL_ID
          }, PanelPage)
        })
      } catch (e) { /* 槽位不存在时忽略 */ }
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  }
})
