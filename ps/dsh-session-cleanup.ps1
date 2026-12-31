#requires -Version 5.1
<#
.SYNOPSIS
  dsh-session-organizer 离线删除/回滚 helper。

.DESCRIPTION
  由插件面板（经计划任务）派发：先让 DSH 优雅退出，再在 DSH 完全退出后执行，最后重新拉起 DSH。
  彻底删除一个会话涉及：
    1) DSH 会话存档目录   %USERPROFILE%\.dsh\sessions\<slug>\<session-id>\
    2) 标题/投影缓存       %USERPROFILE%\.dsh\storages\session_projcache\sessions\<session-id>.json
    3) 侧栏工作区登记      %USERPROFILE%\.dsh\storages\workspace.json（sessionIds / archived / pinned）
    4) 会话搜索缓存        %USERPROFILE%\.dsh\cache\session-search\*（sqlite，下次启动自动重建）
    5) 插件注册表          <OrganizerRoot>\.registry.json
    6) 会话专属文件夹      <OrganizerRoot>\<工作区>\<会话文件夹>（以及登记过的别名旧壳）
    7) 可选 -CleanWorkspaceFolder：仅当工作区文件夹只属于所选会话、且这一层没有未归属内容时，整夹清理该工作区文件夹
  可选 -Backup：先把 1、2、5、6、7 及 workspace.json 快照复制到
    %USERPROFILE%\.dsh\session-delete-backup-<时间>\
  之后可用 -Rollback <备份目录> 回滚（合并式恢复，不覆盖其他会话的新改动）。
#>
param(
    [string] $SessionId,
    [string] $SessionIds,
    [switch] $Execute,
    [switch] $Backup,
    [switch] $CleanWorkspaceFolder,
    [string] $Rollback,
    [switch] $AutoRestart,
    [switch] $HelperStage,
    [string] $HelperLog,
    [string] $HelperTaskName,
    [int] $QuitDelaySec = 8,
    [int] $WaitTimeoutSec = 180,
    [string] $DshHome,
    [string] $OrganizerRoot,
    [string] $RestartExe,
    [string] $DshProcessName = 'DeepSeek Harness',
    [switch] $SkipRestart,
    [switch] $AllowRunningDsh,
    [switch] $Json
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if (-not $DshHome) {
    $DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
}
if (-not $OrganizerRoot) {
    $OrganizerRoot = if ($env:DSH_SESSION_ORGANIZER_ROOT) { $env:DSH_SESSION_ORGANIZER_ROOT } else { 'E:\DSH-工作区' }
}
$DshHome = [IO.Path]::GetFullPath($DshHome)
$OrganizerRoot = [IO.Path]::GetFullPath($OrganizerRoot).TrimEnd('\')

$script:Lines = New-Object System.Collections.ArrayList
$script:Errors = New-Object System.Collections.ArrayList
$script:Warnings = New-Object System.Collections.ArrayList

function Log {
    param([string] $Msg = '')
    [void]$script:Lines.Add($Msg)
    if (-not $Json) { try { Write-Host $Msg } catch { } }
}
function LogErr {
    param([string] $Msg)
    [void]$script:Errors.Add($Msg)
    Log ("[错误] " + $Msg)
}
function LogWarn {
    param([string] $Msg)
    [void]$script:Warnings.Add($Msg)
    Log ("[警告] " + $Msg)
}
function Write-HelperLog {
    param([string] $Msg)
    if ($HelperLog) {
        try { Add-Content -LiteralPath $HelperLog -Value ("{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Msg) -Encoding UTF8 } catch { }
    }
}

function Write-TextFileAtomic {
    param([string] $Path, [string] $Text)
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $tmp = $Path + '.dso-tmp-' + [guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($tmp, $Text, (New-Object System.Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $Path) {
        try { [IO.File]::Replace($tmp, $Path, $null) }
        catch { Copy-Item -LiteralPath $tmp -Destination $Path -Force; Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    } else {
        Move-Item -LiteralPath $tmp -Destination $Path -Force
    }
}

function Read-JsonFile {
    param([string] $Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $text = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    if (-not $text.Trim()) { return $null }
    return ($text | ConvertFrom-Json)
}

function Write-JsonFile {
    param([string] $Path, $Object)
    $json = ConvertTo-Json -InputObject $Object -Depth 100
    Write-TextFileAtomic -Path $Path -Text $json
}

function Test-SameId {
    param($Value, [string[]] $Ids)
    if ($Value -is [string]) { return ($Ids -contains $Value) }
    return $false
}

# 把 JSON 树里等于目标会话 id 的数组元素 / 对象键去掉（用于 workspace.json 精准摘除）
function Remove-IdRefs {
    param($Node, [string[]] $Ids)
    if ($null -eq $Node) { return $null }
    if ($Node -is [string]) { return $Node }
    if ($Node -is [System.Collections.IDictionary]) {
        $out = [ordered]@{}
        foreach ($k in @($Node.Keys)) {
            if ($Ids -contains [string]$k) { continue }
            $out[[string]$k] = Remove-IdRefs -Node $Node[$k] -Ids $Ids
        }
        return $out
    }
    if ($Node -is [System.Management.Automation.PSCustomObject]) {
        $out = [ordered]@{}
        foreach ($p in $Node.PSObject.Properties) {
            if ($Ids -contains [string]$p.Name) { continue }
            $out[$p.Name] = Remove-IdRefs -Node $p.Value -Ids $Ids
        }
        return $out
    }
    if ($Node -is [System.Collections.IEnumerable]) {
        $list = New-Object System.Collections.ArrayList
        foreach ($item in $Node) {
            if ($item -is [string] -and ($Ids -contains $item)) { continue }
            [void]$list.Add((Remove-IdRefs -Node $item -Ids $Ids))
        }
        return ,$list
    }
    return $Node
}

function Test-IdRefs {
    param($Node, [string[]] $Ids)
    if ($null -eq $Node) { return $false }
    if ($Node -is [string]) { return ($Ids -contains $Node) }
    if ($Node -is [System.Collections.IDictionary]) {
        foreach ($k in @($Node.Keys)) {
            if ($Ids -contains [string]$k) { return $true }
            if (Test-IdRefs -Node $Node[$k] -Ids $Ids) { return $true }
        }
        return $false
    }
    if ($Node -is [System.Management.Automation.PSCustomObject]) {
        foreach ($p in $Node.PSObject.Properties) {
            if ($Ids -contains [string]$p.Name) { return $true }
            if (Test-IdRefs -Node $p.Value -Ids $Ids) { return $true }
        }
        return $false
    }
    if ($Node -is [System.Collections.IEnumerable]) {
        foreach ($item in $Node) {
            if ($item -is [string] -and ($Ids -contains $item)) { return $true }
            if (Test-IdRefs -Node $item -Ids $Ids) { return $true }
        }
        return $false
    }
    return $false
}

function Format-Size {
    param([long] $Bytes)
    if ($Bytes -ge 1GB) { return ('{0:N2} GB' -f ($Bytes / 1GB)) }
    if ($Bytes -ge 1MB) { return ('{0:N1} MB' -f ($Bytes / 1MB)) }
    if ($Bytes -ge 1KB) { return ('{0:N1} KB' -f ($Bytes / 1KB)) }
    return "$Bytes B"
}

function Get-DirSize {
    param([string] $Dir)
    if (-not (Test-Path -LiteralPath $Dir)) { return 0 }
    $sum = (Get-ChildItem -LiteralPath $Dir -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
    if ($null -eq $sum) { return 0 }
    return [long]$sum
}

function Get-DirFileCount {
    param([string] $Dir)
    if (-not (Test-Path -LiteralPath $Dir)) { return 0 }
    return [int]@(Get-ChildItem -LiteralPath $Dir -Recurse -File -Force -ErrorAction SilentlyContinue).Count
}

function Copy-DirContents {
    param([string] $Source, [string] $Dest)
    if (-not (Test-Path -LiteralPath $Source)) { throw "源目录不存在：$Source" }
    if (-not (Test-Path -LiteralPath $Dest)) { New-Item -ItemType Directory -Path $Dest -Force | Out-Null }
    foreach ($item in @(Get-ChildItem -LiteralPath $Source -Force)) {
        Copy-Item -LiteralPath $item.FullName -Destination $Dest -Recurse -Force
    }
}

function Test-PathUnderRoot {
    param([string] $PathToCheck)
    if (-not $PathToCheck) { return $false }
    try { $full = [IO.Path]::GetFullPath($PathToCheck) } catch { return $false }
    $rootPrefix = $OrganizerRoot.TrimEnd('\') + '\'
    if ($full.TrimEnd('\') -ieq $OrganizerRoot.TrimEnd('\')) { return $false }
    return $full.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)
}

function Test-SessionIdValid {
    param([string] $Sid)
    return ($Sid -match '^session-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
}

function Get-RequestedSids {
    $ids = @()
    if ($SessionIds) {
        foreach ($part in ($SessionIds -split ',')) {
            $s = $part.Trim()
            if ($s) { $ids += $s }
        }
    } elseif ($SessionId) {
        $ids += $SessionId
    }
    $out = @()
    $seen = @{}
    foreach ($s in $ids) {
        $k = $s.ToLowerInvariant()
        if (-not $seen.ContainsKey($k)) { $seen[$k] = $true; $out += $s }
    }
    return $out
}

# ---------------------------------------------------------------- DSH 进程

function Get-DshProcesses {
    @(Get-Process -Name $DshProcessName -ErrorAction SilentlyContinue)
}
function Get-DshMainInstances {
    try {
        return @(Get-DshProcesses | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like '*DeepSeek Harness*' })
    } catch {
        return @()
    }
}
function Get-DshMainProcess {
    $mains = @(Get-DshMainInstances)
    if ($mains.Count -gt 0) { return $mains[0] }
    $ps = Get-DshProcesses
    $withWin = @($ps | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -notmatch 'powershell|cmd\.exe|命令提示符' })
    if ($withWin.Count -gt 0) { return $withWin[0] }
    return $null
}
function Find-DshExe {
    if ($RestartExe -and (Test-Path -LiteralPath $RestartExe)) { return $RestartExe }
    if ($env:DSH_HARNESS_EXE -and (Test-Path -LiteralPath $env:DSH_HARNESS_EXE)) { return $env:DSH_HARNESS_EXE }
    $live = @(Get-DshProcesses | Where-Object { $_.Path } | Select-Object -First 1)
    if ($live.Count -gt 0 -and (Test-Path -LiteralPath $live[0].Path)) { return $live[0].Path }
    $cands = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\@deepseek-ai\dsh-desktop\DeepSeek Harness.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\dsh-desktop\DeepSeek Harness.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'),
        (Join-Path ${env:ProgramFiles} 'DeepSeek Harness\DeepSeek Harness.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'DeepSeek Harness\DeepSeek Harness.exe')
    )
    foreach ($c in $cands) { if ($c -and (Test-Path -LiteralPath $c)) { return (Resolve-Path -LiteralPath $c).Path } }
    $root = Join-Path $env:LOCALAPPDATA 'Programs'
    if (Test-Path -LiteralPath $root) {
        $hit = @(Get-ChildItem -Path $root -Filter 'DeepSeek Harness.exe' -Recurse -Depth 3 -File -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($hit.Count -gt 0) { return $hit[0].FullName }
    }
    return $null
}
function Send-DshQuit {
    try {
        if (-not ('DsoWin32' -as [type])) {
            Add-Type -Namespace '' -Name 'DsoWin32' -MemberDefinition @'
[DllImport("user32.dll", SetLastError=true)]
public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
'@ -ErrorAction Stop
        }
        $m = Get-DshMainProcess
        if (-not $m) { return $false }
        # WM_ENDSESSION(1)：Electron 的优雅退出路径，会走 before-quit 正常落盘
        return [DsoWin32]::PostMessage($m.MainWindowHandle, 0x0016, [IntPtr]1, [IntPtr]::Zero)
    } catch { return $false }
}

function Write-LastRun {
    param($Result)
    try {
        $file = Join-Path $DshHome 'session-organizer-last-run.json'
        Write-JsonFile -Path $file -Object $Result
    } catch { }
}

function Unregister-HelperTask {
    if ($HelperTaskName) {
        try { Unregister-ScheduledTask -TaskName $HelperTaskName -Confirm:$false -ErrorAction Stop } catch { }
    }
}

# ---------------------------------------------------------------- 删除 / 回滚 核心

function Resolve-Target {
    param([string] $Sid)
    $uuid = $Sid -replace '^session-', ''
    $wsPath = Join-Path $DshHome 'storages\workspace.json'
    $wsObj = Read-JsonFile $wsPath
    $wsId = $null; $wsTitle = $null; $wasArchived = $false; $wasPinned = $false
    if ($wsObj) {
        $tables = $wsObj.tables
        if ($tables -and $tables.workspaces) {
            foreach ($p in $tables.workspaces.PSObject.Properties) {
                $w = $p.Value
                if (@($w.sessionIds) -contains $Sid) { $wsId = $p.Name; $wsTitle = [string]$w.title; break }
            }
        }
        if ($wsObj.global) {
            if (@($wsObj.global.archivedSessionIds) -contains $Sid) { $wasArchived = $true }
            if (@($wsObj.global.pinnedSessionIds) -contains $Sid) { $wasPinned = $true }
        }
    }

    $regPath = Join-Path $OrganizerRoot '.registry.json'
    $regObj = Read-JsonFile $regPath
    $entry = $null
    if ($regObj -and $regObj.sessions -and ($regObj.sessions.PSObject.Properties.Name -contains $Sid)) {
        $entry = $regObj.sessions.$Sid
    }
    $folder = $null; $aliases = @(); $title = ''
    if ($entry) {
        if ($entry.folder) { $folder = [string]$entry.folder }
        if ($entry.aliases) { $aliases = @($entry.aliases | ForEach-Object { [string]$_ }) }
        if ($entry.title) { $title = [string]$entry.title }
    }

    $sessionDirs = @()
    $sessRoot = Join-Path $DshHome 'sessions'
    if (Test-Path -LiteralPath $sessRoot) {
        foreach ($slug in @(Get-ChildItem -LiteralPath $sessRoot -Directory -ErrorAction SilentlyContinue)) {
            foreach ($leaf in @($Sid, $uuid)) {
                $cand = Join-Path $slug.FullName $leaf
                if (Test-Path -LiteralPath $cand) {
                    if (@($sessionDirs | Where-Object { $_ -ieq $cand }).Count -eq 0) { $sessionDirs += $cand }
                }
            }
        }
    }

    $projFiles = @()
    $pcDir = Join-Path $DshHome 'storages\session_projcache\sessions'
    foreach ($leaf in @($Sid, $uuid)) {
        $cand = Join-Path $pcDir ($leaf + '.json')
        if (Test-Path -LiteralPath $cand) { if (@($projFiles | Where-Object { $_ -ieq $cand }).Count -eq 0) { $projFiles += $cand } }
    }

    $workspaceFolder = $null
    if ($folder) {
        try {
            $fFull = [IO.Path]::GetFullPath($folder)
            $p = Split-Path -Parent $fFull
            if ($p -and (Test-PathUnderRoot $p)) { $workspaceFolder = $p.TrimEnd('\') }
        } catch { $workspaceFolder = $null }
    }

    return [pscustomobject]@{
        Sid = $Sid; Uuid = $uuid; Title = $title
        Folder = $folder; Aliases = $aliases
        WorkspaceFolder = $workspaceFolder
        SessionDirs = $sessionDirs; ProjFiles = $projFiles
        WorkspaceId = $wsId; WorkspaceTitle = $wsTitle
        WasArchived = $wasArchived; WasPinned = $wasPinned
        WsPath = $wsPath; RegPath = $regPath; RegistryExists = [bool](Test-Path -LiteralPath $regPath)
    }
}

# 保守策略：工作区文件夹要么为空，要么这一层的每个顶层条目都必须正好是所选会话登记过的专属文件夹/旧壳。
# 只要混入未登记文件、直接放在工作区层的产物、未登记目录或其他会话，就返回不可整夹清理。
function Get-WorkspaceFolderExclusiveDetail {
    param([string] $WfPath, [string[]] $TargetSids)
    $res = [pscustomobject]@{ Ok = $false; Reason = ''; Unowned = @() }
    if (-not $WfPath) { $res.Reason = 'no-path'; return $res }
    try { $wf = [IO.Path]::GetFullPath($WfPath).TrimEnd('\') } catch { $res.Reason = 'bad-path'; return $res }
    if (-not (Test-PathUnderRoot $wf)) { $res.Reason = 'outside-root'; return $res }
    $reg = Read-JsonFile (Join-Path $OrganizerRoot '.registry.json')
    if (-not $reg -or -not $reg.sessions) { $res.Reason = 'no-registry'; return $res }
    $prefix = $wf + '\'
    $allowed = @{}
    $foundSelf = $false
    $hasOther = $false
    foreach ($p in $reg.sessions.PSObject.Properties) {
        $paths = @()
        if ($p.Value.folder) { $paths += [string]$p.Value.folder }
        if ($p.Value.aliases) { foreach ($a in @($p.Value.aliases)) { if ($a) { $paths += [string]$a } } }
        $isTarget = $false
        foreach ($s in $TargetSids) { if ($s -ieq [string]$p.Name) { $isTarget = $true; break } }
        foreach ($fo in $paths) {
            try { $full = [IO.Path]::GetFullPath($fo).TrimEnd('\') } catch { continue }
            if (($full -ieq $wf) -or $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
                if (-not $isTarget) {
                    $hasOther = $true
                } else {
                    $foundSelf = $true
                    $par = Split-Path -Parent $full
                    if ($par -and ($par.TrimEnd('\') -ieq $wf)) {
                        $allowed[$full.ToLowerInvariant()] = $true
                    }
                }
            }
        }
    }
    if ($hasOther) { $res.Reason = 'other-sessions'; return $res }
    if (-not $foundSelf) { $res.Reason = 'no-owner'; return $res }
    $unowned = @()
    foreach ($ch in @(Get-ChildItem -LiteralPath $wf -Force -ErrorAction SilentlyContinue)) {
        try { $cf = [IO.Path]::GetFullPath($ch.FullName).TrimEnd('\') } catch { $unowned += [string]$ch.Name; continue }
        if (-not $allowed.ContainsKey($cf.ToLowerInvariant())) { $unowned += [string]$ch.Name }
    }
    if ($unowned.Count -gt 0) {
        $res.Reason = 'unowned-entries'
        $res.Unowned = @($unowned)
        return $res
    }
    $res.Ok = $true
    $res.Reason = 'ok'
    return $res
}

function Test-WorkspaceFolderExclusive {
    param([string] $WfPath, [string[]] $TargetSids)
    return [bool](Get-WorkspaceFolderExclusiveDetail -WfPath $WfPath -TargetSids $TargetSids).Ok
}

function New-Backup {
    param([object[]] $Targets, [object[]] $WorkspaceFolders = @())
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backupDir = Join-Path $DshHome ("session-delete-backup-" + $stamp)
    $n = 2
    while (Test-Path -LiteralPath $backupDir) { $backupDir = Join-Path $DshHome ("session-delete-backup-" + $stamp + "-" + $n); $n++ }
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

    $manifest = [ordered]@{
        version = 3
        kind = 'dsh-session-organizer-backup'
        createdAt = (Get-Date).ToString('o')
        batch = ($Targets.Count -gt 1)
        organizerRoot = $OrganizerRoot
        dshHome = $DshHome
        items = @()
        workspaceFolders = @()
    }

    $idx = 0
    foreach ($Target in $Targets) {
        $idx++
        $baseRel = "sessions\item-$idx"
        $itemBase = Join-Path $backupDir $baseRel
        New-Item -ItemType Directory -Path $itemBase -Force | Out-Null
        $item = [ordered]@{
            index = $idx
            backupBase = $baseRel
            sessionId = $Target.Sid
            uuid = $Target.Uuid
            title = $Target.Title
            folderPath = $Target.Folder
            workspaceFolderPath = $Target.WorkspaceFolder
            aliases = @($Target.Aliases)
            workspaceId = $Target.WorkspaceId
            workspaceTitle = $Target.WorkspaceTitle
            wasArchived = [bool]$Target.WasArchived
            wasPinned = [bool]$Target.WasPinned
            sessionDirs = @()
            projCacheFiles = @()
            folder = $null
            aliasFolders = @()
        }

        $i = 0
        foreach ($d in $Target.SessionDirs) {
            $i++
            $bn = "session-dirs\dir-$i"
            Copy-DirContents -Source $d -Dest (Join-Path $itemBase $bn)
            $item.sessionDirs += [ordered]@{ originalPath = $d; backupName = $bn }
        }
        foreach ($f in $Target.ProjFiles) {
            $leaf = Split-Path -Leaf $f
            $bn = "projcache\" + $leaf
            $dest = Join-Path $itemBase $bn
            $parent = Split-Path -Parent $dest
            if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
            Copy-Item -LiteralPath $f -Destination $dest -Force
            $item.projCacheFiles += [ordered]@{ originalPath = $f; backupName = $bn }
        }
        if ($Target.Folder -and (Test-Path -LiteralPath $Target.Folder)) {
            if (-not (Test-PathUnderRoot $Target.Folder)) {
                LogWarn ("会话文件夹不在归档根目录内，跳过备份：" + $Target.Folder)
            } else {
                $bn = 'session-folder\folder'
                Copy-DirContents -Source $Target.Folder -Dest (Join-Path $itemBase $bn)
                $item.folder = [ordered]@{
                    originalPath = $Target.Folder
                    backupName = $bn
                    bytes = (Get-DirSize $Target.Folder)
                    fileCount = (Get-DirFileCount $Target.Folder)
                }
            }
        }
        # 别名旧壳（标题重命名后可能残留内容）也纳入备份，保证回滚能恢复到删除前的全部文件
        $aliasBackups = @()
        $seenAlias = @{}
        if ($Target.Folder) {
            try { $seenAlias[([IO.Path]::GetFullPath([string]$Target.Folder)).ToLowerInvariant()] = $true } catch { }
        }
        $ai = 0
        foreach ($a in @($Target.Aliases)) {
            if (-not $a) { continue }
            try {
                $afull = [IO.Path]::GetFullPath([string]$a)
                $akey = $afull.ToLowerInvariant()
                if ($seenAlias.ContainsKey($akey)) { continue }
                $seenAlias[$akey] = $true
                if (-not (Test-PathUnderRoot $afull)) { continue }
                if (-not (Test-Path -LiteralPath $afull -PathType Container)) { continue }
                $ai++
                $abn = "session-folder\alias-$ai"
                Copy-DirContents -Source $afull -Dest (Join-Path $itemBase $abn)
                $aliasBackups += [ordered]@{
                    originalPath = $afull
                    backupName = $abn
                    bytes = (Get-DirSize $afull)
                    fileCount = (Get-DirFileCount $afull)
                }
            } catch { LogErr ("备份别名文件夹失败 " + $a + "：" + $_.Exception.Message) }
        }
        $item['aliasFolders'] = @($aliasBackups)
        $manifest.items += $item
    }
    # 可选：整个工作区文件夹快照（仅在用户勾选且该文件夹只属于所选会话时才会传进来）
    $wi = 0
    foreach ($wf in @($WorkspaceFolders)) {
        if (-not $wf) { continue }
        $wfPath = [string]$wf.Path
        if (-not $wfPath) { continue }
        if (-not (Test-PathUnderRoot $wfPath)) {
            LogWarn ("工作区文件夹不在归档根目录内，跳过备份：" + $wfPath)
            continue
        }
        if (-not (Test-Path -LiteralPath $wfPath -PathType Container)) { continue }
        $wi++
        $wbn = "workspace-folders\ws-$wi"
        Copy-DirContents -Source $wfPath -Dest (Join-Path $backupDir $wbn)
        $manifest.workspaceFolders += [ordered]@{
            originalPath = $wfPath
            backupName = $wbn
            bytes = (Get-DirSize $wfPath)
            fileCount = (Get-DirFileCount $wfPath)
        }
    }
    if (Test-Path -LiteralPath (Join-Path $DshHome 'storages\workspace.json')) {
        Copy-Item -LiteralPath (Join-Path $DshHome 'storages\workspace.json') -Destination (Join-Path $backupDir 'workspace.json.bak') -Force
    }
    $regPath = Join-Path $OrganizerRoot '.registry.json'
    if (Test-Path -LiteralPath $regPath) {
        Copy-Item -LiteralPath $regPath -Destination (Join-Path $backupDir 'organizer-registry.bak') -Force
    }
    Write-JsonFile -Path (Join-Path $backupDir 'manifest.json') -Object $manifest
    $bytes = Get-DirSize $backupDir
    Log ("备份完成（" + $Targets.Count + " 个会话" + $(if ($wi -gt 0) { " + " + $wi + " 个工作区文件夹" } else { '' }) + "，" + (Format-Size $bytes) + "）-> " + $backupDir)
    return $backupDir
}

function Clear-SearchCache {
    # 会话搜索缓存（全局 sqlite 索引，整批删除只清一次，下次启动自动重建）
    $remaining = @()
    $searchDir = Join-Path $DshHome 'cache\session-search'
    if (-not (Test-Path -LiteralPath $searchDir)) { return $remaining }
    $files = @(Get-ChildItem -LiteralPath $searchDir -File -Force -ErrorAction SilentlyContinue)
    foreach ($f in $files) {
        try {
            Remove-Item -LiteralPath $f.FullName -Force
            Log ("  [已删] 搜索缓存 " + $f.Name)
        } catch { LogErr ("删除搜索缓存失败 " + $f.FullName + "：" + $_.Exception.Message) }
    }
    $left = @(Get-ChildItem -LiteralPath $searchDir -File -Force -ErrorAction SilentlyContinue)
    if ($left.Count -eq 0) { Log '  [已清] 会话搜索缓存已清空（下次启动自动重建）' }
    else { foreach ($f in $left) { $remaining += $f.FullName } }
    return $remaining
}

function Invoke-DeleteCore {
    param($Target)
    Log ("删除目标：" + $Target.Sid + "  " + $Target.Title)

    # 1) 会话存档目录
    foreach ($d in $Target.SessionDirs) {
        try {
            Remove-Item -LiteralPath $d -Recurse -Force
            if (Test-Path -LiteralPath $d) { LogErr ("会话存档目录仍存在：" + $d) } else { Log ("  [已删] 会话存档 " + $d) }
        } catch { LogErr ("删除会话存档失败 " + $d + "：" + $_.Exception.Message) }
    }
    if ($Target.SessionDirs.Count -eq 0) { Log '  [跳过] 未找到会话存档目录' }

    # 2) 标题/投影缓存
    foreach ($f in $Target.ProjFiles) {
        try {
            Remove-Item -LiteralPath $f -Force
            if (Test-Path -LiteralPath $f) { LogErr ("标题缓存仍存在：" + $f) } else { Log ("  [已删] 标题缓存 " + $f) }
        } catch { LogErr ("删除标题缓存失败 " + $f + "：" + $_.Exception.Message) }
    }
    if ($Target.ProjFiles.Count -eq 0) { Log '  [跳过] 未找到标题缓存' }

    # 3) 会话专属文件夹（含别名旧壳），只允许在归档根目录下
    $foldersToRemove = @()
    if ($Target.Folder) { $foldersToRemove += $Target.Folder }
    foreach ($a in $Target.Aliases) { if ($a) { $foldersToRemove += $a } }
    $seen = @{}
    foreach ($fo in $foldersToRemove) {
        try {
            $full = [IO.Path]::GetFullPath($fo)
            if ($seen.ContainsKey($full.ToLowerInvariant())) { continue }
            $seen[$full.ToLowerInvariant()] = $true
            if (-not (Test-PathUnderRoot $full)) { LogWarn ("不在归档根目录内，已跳过未删除：" + $full); continue }
            if (-not (Test-Path -LiteralPath $full)) { Log ("  [跳过] 文件夹不存在：" + $full); continue }
            Remove-Item -LiteralPath $full -Recurse -Force
            if (Test-Path -LiteralPath $full) { LogErr ("会话文件夹仍存在：" + $full) } else { Log ("  [已删] 会话文件夹 " + $full) }
        } catch { LogErr ("删除会话文件夹失败 " + $fo + "：" + $_.Exception.Message) }
    }

    # 4) workspace.json：摘除该会话在所有数组/键中的引用
    if (Test-Path -LiteralPath $Target.WsPath) {
        try {
            $rawBefore = [IO.File]::ReadAllText($Target.WsPath, [Text.Encoding]::UTF8)
            $wsObj = $rawBefore | ConvertFrom-Json
            $ids = @($Target.Sid, $Target.Uuid)
            $cleaned = Remove-IdRefs -Node $wsObj -Ids $ids
            if (Test-IdRefs -Node $cleaned -Ids $ids) { throw '摘除后仍检测到会话 ID 引用，拒绝写回' }
            Write-JsonFile -Path $Target.WsPath -Object $cleaned
            $check = Read-JsonFile $Target.WsPath
            if (Test-IdRefs -Node $check -Ids $ids) { LogErr 'workspace.json 回读仍含该会话引用' }
            else { Log '  [已改] workspace.json 已移除该会话（sessionIds / archived / pinned）' }
        } catch { LogErr ("更新 workspace.json 失败：" + $_.Exception.Message) }
    } else { Log '  [跳过] workspace.json 不存在' }

    # 6) 插件注册表
    if ($Target.RegistryExists) {
        try {
            $reg = Read-JsonFile $Target.RegPath
            if ($reg -and $reg.sessions -and ($reg.sessions.PSObject.Properties.Name -contains $Target.Sid)) {
                $reg.sessions.PSObject.Properties.Remove($Target.Sid)
                Write-JsonFile -Path $Target.RegPath -Object $reg
                $regCheck = Read-JsonFile $Target.RegPath
                if ($regCheck -and $regCheck.sessions -and ($regCheck.sessions.PSObject.Properties.Name -contains $Target.Sid)) {
                    LogErr '.registry.json 回读仍含该会话'
                } else { Log '  [已改] .registry.json 已移除该会话（_index.md 将在 DSH 重启后自动重写）' }
            } else { Log '  [跳过] .registry.json 无该会话记录' }
        } catch { LogErr ("更新 .registry.json 失败：" + $_.Exception.Message) }
    }

    # 7) 删除后复核
    $remaining = @()
    foreach ($d in $Target.SessionDirs) { if (Test-Path -LiteralPath $d) { $remaining += $d } }
    foreach ($f in $Target.ProjFiles) { if (Test-Path -LiteralPath $f) { $remaining += $f } }
    foreach ($fo in $foldersToRemove) {
        if ($fo -and (Test-PathUnderRoot $fo) -and (Test-Path -LiteralPath $fo)) { $remaining += $fo }
    }
    if (Test-Path -LiteralPath $Target.WsPath) {
        try {
            $check2 = Read-JsonFile $Target.WsPath
            if (Test-IdRefs -Node $check2 -Ids @($Target.Sid, $Target.Uuid)) { $remaining += ($Target.WsPath + ' 仍含引用') }
        } catch { $remaining += ($Target.WsPath + ' 无法回读') }
    }
    if ($Target.RegistryExists) {
        try {
            $regCheck2 = Read-JsonFile $Target.RegPath
            if ($regCheck2 -and $regCheck2.sessions -and ($regCheck2.sessions.PSObject.Properties.Name -contains $Target.Sid)) { $remaining += ($Target.RegPath + ' 仍含记录') }
        } catch { $remaining += ($Target.RegPath + ' 无法回读') }
    }
    if ($remaining.Count -eq 0) { Log '删除复核通过：未发现残留。' }
    else { foreach ($r in $remaining) { LogErr ("仍存在：" + $r) } }
    return $remaining
}

function Invoke-RollbackItem {
    param($Item, [string] $ItemBase, [bool] $Legacy, [string] $BackupDir)

    $sid = [string]$Item.sessionId
    $title = [string]$Item.title
    $remaining = @()
    Log ("---- 回滚会话：" + $sid + "  " + $title + " ----")

    # 1) 会话存档目录
    foreach ($d in @($Item.sessionDirs)) {
        if (-not $d) { continue }
        $bn = [string]$d.backupName
        $src = if ($Legacy) { Join-Path $BackupDir ("session-dirs\" + $bn) } else { Join-Path $ItemBase $bn }
        if (-not (Test-Path -LiteralPath $src)) { LogErr ("备份中缺少会话存档：" + $src); continue }
        $dest = [string]$d.originalPath
        try {
            if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
            $parent = Split-Path -Parent $dest
            if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
            Copy-DirContents -Source $src -Dest $dest
            if (Test-Path -LiteralPath $dest) { Log ("  [已恢复] 会话存档 " + $dest) }
            else { LogErr ("会话存档恢复后不存在：" + $dest); $remaining += $dest }
        } catch { LogErr ("恢复会话存档失败 " + $dest + "：" + $_.Exception.Message) }
    }

    # 2) 标题缓存
    foreach ($f in @($Item.projCacheFiles)) {
        if (-not $f) { continue }
        $bn = [string]$f.backupName
        $src = if ($Legacy) { Join-Path $BackupDir $bn } else { Join-Path $ItemBase $bn }
        if (-not (Test-Path -LiteralPath $src)) { LogErr ("备份中缺少标题缓存：" + $src); continue }
        $dest = [string]$f.originalPath
        try {
            $parent = Split-Path -Parent $dest
            if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
            Copy-Item -LiteralPath $src -Destination $dest -Force
            if (Test-Path -LiteralPath $dest) { Log ("  [已恢复] 标题缓存 " + $dest) }
            else { LogErr ("标题缓存恢复后不存在：" + $dest); $remaining += $dest }
        } catch { LogErr ("恢复标题缓存失败 " + $dest + "：" + $_.Exception.Message) }
    }

    # 3) 会话专属文件夹（目标位置已有内容则不覆盖，避免盖掉新版本）
    if ($Item.folder -and $Item.folder.backupName) {
        $bn = [string]$Item.folder.backupName
        $src = if ($Legacy) { Join-Path $BackupDir $bn } else { Join-Path $ItemBase $bn }
        $dest = [string]$Item.folder.originalPath
        if (-not (Test-Path -LiteralPath $src)) {
            Log '  [跳过] 备份中没有会话文件夹副本'
        } elseif (-not (Test-PathUnderRoot $dest)) {
            LogErr ("会话文件夹不在归档根目录内，拒绝回滚写入：" + $dest)
        } else {
            try {
                if (Test-Path -LiteralPath $dest) {
                    $cnt = @(Get-ChildItem -LiteralPath $dest -Force -ErrorAction SilentlyContinue).Count
                    if ($cnt -gt 0) {
                        Log ("  [保留] 目标文件夹已有内容，未覆盖：" + $dest)
                    } else {
                        Remove-Item -LiteralPath $dest -Force
                        Copy-DirContents -Source $src -Dest $dest
                        Log ("  [已恢复] 会话文件夹 " + $dest)
                    }
                } else {
                    $parent = Split-Path -Parent $dest
                    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
                    Copy-DirContents -Source $src -Dest $dest
                    Log ("  [已恢复] 会话文件夹 " + $dest)
                }
            } catch { LogErr ("恢复会话文件夹失败 " + $dest + "：" + $_.Exception.Message) }
        }
    }

    # 3b) 别名旧壳文件夹（新版备份才包含；旧备份无此字段则跳过）
    $aliasRestores = @()
    if ($Item.PSObject.Properties.Name -contains 'aliasFolders' -and $Item.aliasFolders) {
        $aliasRestores = @($Item.aliasFolders)
    }
    foreach ($af in $aliasRestores) {
        if (-not $af) { continue }
        $abn = [string]$af.backupName
        $adest = [string]$af.originalPath
        if (-not $abn -or -not $adest) { continue }
        $asrc = if ($Legacy) { Join-Path $BackupDir $abn } else { Join-Path $ItemBase $abn }
        if (-not (Test-Path -LiteralPath $asrc)) {
            Log ('  [跳过] 备份中没有别名文件夹副本：' + $adest)
        } elseif (-not (Test-PathUnderRoot $adest)) {
            LogErr ("别名文件夹不在归档根目录内，拒绝回滚写入：" + $adest)
        } else {
            try {
                if (Test-Path -LiteralPath $adest) {
                    $cnt = @(Get-ChildItem -LiteralPath $adest -Force -ErrorAction SilentlyContinue).Count
                    if ($cnt -gt 0) {
                        Log ("  [保留] 别名文件夹已有内容，未覆盖：" + $adest)
                    } else {
                        Remove-Item -LiteralPath $adest -Force
                        Copy-DirContents -Source $asrc -Dest $adest
                        Log ("  [已恢复] 别名文件夹 " + $adest)
                    }
                } else {
                    $aparent = Split-Path -Parent $adest
                    if ($aparent -and -not (Test-Path -LiteralPath $aparent)) { New-Item -ItemType Directory -Path $aparent -Force | Out-Null }
                    Copy-DirContents -Source $asrc -Dest $adest
                    Log ("  [已恢复] 别名文件夹 " + $adest)
                }
            } catch { LogErr ("恢复别名文件夹失败 " + $adest + "：" + $_.Exception.Message) }
        }
    }

    # 4) workspace.json：合并式恢复（加入原工作区，恢复归档/置顶标记）
    $wsPath = Join-Path $DshHome 'storages\workspace.json'
    try {
        $wsObj = Read-JsonFile $wsPath
        if (-not $wsObj) { throw 'workspace.json 不存在或无法解析' }
        $wsId = [string]$Item.workspaceId
        if ($wsId -and $wsObj.tables -and $wsObj.tables.workspaces -and ($wsObj.tables.workspaces.PSObject.Properties.Name -contains $wsId)) {
            $w = $wsObj.tables.workspaces.$wsId
            $ids = @($w.sessionIds)
            if ($ids -notcontains $sid) {
                $w.sessionIds = @($sid) + $ids
                Log ("  [已改] workspace.json 已把会话放回工作区「" + [string]$w.title + "」")
            } else { Log '  [跳过] workspace.json 已包含该会话' }
        } else {
            Log ("  [提示] 原工作区已不存在（" + $wsId + "），会话保持未登记，可从磁盘恢复的存档找回")
        }
        if ($Item.wasArchived) {
            $arr = @($wsObj.global.archivedSessionIds)
            if ($arr -notcontains $sid) { $wsObj.global.archivedSessionIds = @($sid) + $arr; Log '  [已改] 恢复归档标记' }
        }
        if ($Item.wasPinned) {
            $arr = @($wsObj.global.pinnedSessionIds)
            if ($arr -notcontains $sid) { $wsObj.global.pinnedSessionIds = @($sid) + $arr; Log '  [已改] 恢复置顶标记' }
        }
        Write-JsonFile -Path $wsPath -Object $wsObj
        Log '  [已改] workspace.json 已写回'
    } catch { LogErr ("恢复 workspace.json 失败：" + $_.Exception.Message) }

    # 5) 插件注册表：把备份里的这一条合并回现状
    $regPath = Join-Path $OrganizerRoot '.registry.json'
    $regBak = Join-Path $BackupDir 'organizer-registry.bak'
    if (Test-Path -LiteralPath $regBak) {
        try {
            $bak = Read-JsonFile $regBak
            $cur = Read-JsonFile $regPath
            if (-not $cur) { $cur = [pscustomobject]@{ workspaces = [pscustomobject]@{}; sessions = [pscustomobject]@{} } }
            if (-not $cur.sessions) { $cur | Add-Member -NotePropertyName sessions -NotePropertyValue ([pscustomobject]@{}) -Force }
            if (-not $cur.workspaces) { $cur | Add-Member -NotePropertyName workspaces -NotePropertyValue ([pscustomobject]@{}) -Force }
            if ($bak -and $bak.sessions -and ($bak.sessions.PSObject.Properties.Name -contains $sid)) {
                if ($cur.sessions.PSObject.Properties.Name -contains $sid) {
                    $cur.sessions.$sid = $bak.sessions.$sid
                } else {
                    $cur.sessions | Add-Member -NotePropertyName $sid -NotePropertyValue $bak.sessions.$sid -Force
                }
            }
            if ($bak.workspaces) {
                foreach ($p in $bak.workspaces.PSObject.Properties) {
                    if (-not ($cur.workspaces.PSObject.Properties.Name -contains $p.Name)) {
                        $cur.workspaces | Add-Member -NotePropertyName $p.Name -NotePropertyValue $p.Value -Force
                    }
                }
            }
            Write-JsonFile -Path $regPath -Object $cur
            Log '  [已改] .registry.json 已合并恢复该会话记录（_index.md 重启后重写）'
        } catch { LogErr ("恢复 .registry.json 失败：" + $_.Exception.Message) }
    }

    return $remaining
}

function Restore-WorkspaceFolderBackup {
    param($WfBackup, [string] $BackupDir)
    $orig = [string]$WfBackup.originalPath
    $bn = [string]$WfBackup.backupName
    if (-not $orig -or -not $bn) { return }
    $src = Join-Path $BackupDir $bn
    if (-not (Test-Path -LiteralPath $src)) { LogErr ("备份中缺少工作区文件夹：" + $src); return }
    if (-not (Test-PathUnderRoot $orig)) { LogErr ("工作区文件夹不在归档根目录内，拒绝回滚写入：" + $orig); return }
    try {
        if (Test-Path -LiteralPath $orig) {
            $cnt = @(Get-ChildItem -LiteralPath $orig -Force -ErrorAction SilentlyContinue).Count
            if ($cnt -gt 0) {
                Log ("  [保留] 工作区文件夹已有内容，未覆盖：" + $orig)
                return
            }
            Remove-Item -LiteralPath $orig -Force
            Copy-DirContents -Source $src -Dest $orig
            Log ("  [已恢复] 工作区文件夹 " + $orig)
        } else {
            $parent = Split-Path -Parent $orig
            if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
            Copy-DirContents -Source $src -Dest $orig
            Log ("  [已恢复] 工作区文件夹 " + $orig)
        }
    } catch { LogErr ("恢复工作区文件夹失败 " + $orig + "：" + $_.Exception.Message) }
}

function Invoke-RollbackCore {
    param([string] $BackupDir, [string[]] $OnlySids)
    $remaining = @()
    $manPath = Join-Path $BackupDir 'manifest.json'
    if (-not (Test-Path -LiteralPath $manPath)) { LogErr ("备份缺少 manifest.json：" + $BackupDir); return @('manifest.json 缺失') }
    $man = Read-JsonFile $manPath
    if (-not $man -or $man.kind -ne 'dsh-session-organizer-backup') { LogErr '不是本插件生成的备份，拒绝回滚'; return @('备份类型不符') }
    Log ("回滚备份：" + $BackupDir)

    $legacy = $false
    $allItems = @()
    if ($man.PSObject.Properties.Name -contains 'items' -and @($man.items).Count -gt 0) {
        $allItems = @($man.items)
    } elseif ($man.sessionId) {
        $legacy = $true
        $allItems = @([pscustomobject]@{
            sessionId = $man.sessionId
            uuid = $man.uuid
            title = $man.title
            folderPath = $man.folderPath
            aliases = @($man.aliases)
            workspaceId = $man.workspaceId
            workspaceTitle = $man.workspaceTitle
            wasArchived = [bool]$man.wasArchived
            wasPinned = [bool]$man.wasPinned
            sessionDirs = @($man.sessionDirs)
            projCacheFiles = @($man.projCacheFiles)
            folder = $man.folder
            backupBase = ''
        })
    } else {
        LogErr '备份 manifest 里没有任何会话记录'; return @('manifest 无会话记录')
    }

    $selected = @()
    foreach ($it in $allItems) {
        if ($OnlySids -and $OnlySids.Count -gt 0) {
            $hit = $false
            foreach ($s in $OnlySids) { if ($s -ieq [string]$it.sessionId) { $hit = $true; break } }
            if (-not $hit) { continue }
        }
        $selected += $it
    }
    if ($OnlySids -and $OnlySids.Count -gt 0 -and $selected.Count -eq 0) {
        LogErr '所选的会话不在该备份中，拒绝回滚'; return @('所选会话不在备份中')
    }
    Log ("本次回滚会话数：" + $selected.Count)

    # 若备份包含整个工作区文件夹快照，且所选会话属于这些工作区，先整体恢复工作区文件夹（目标已有内容则不覆盖）
    if ($man.PSObject.Properties.Name -contains 'workspaceFolders' -and @($man.workspaceFolders).Count -gt 0) {
        $selWfPaths = @()
        foreach ($it in $selected) {
            if ($it.PSObject.Properties.Name -contains 'workspaceFolderPath' -and $it.workspaceFolderPath) {
                $wp = [string]$it.workspaceFolderPath
                if (@($selWfPaths | Where-Object { $_ -ieq $wp }).Count -eq 0) { $selWfPaths += $wp }
            }
        }
        foreach ($wfBak in @($man.workspaceFolders)) {
            $orig = [string]$wfBak.originalPath
            if (-not $orig) { continue }
            if (@($selWfPaths | Where-Object { $_ -ieq $orig }).Count -eq 0) { continue }
            Log ("回滚工作区文件夹：" + $orig)
            Restore-WorkspaceFolderBackup -WfBackup $wfBak -BackupDir $BackupDir
        }
    }

    $now = (Get-Date).ToString('o')
    foreach ($it in $selected) {
        $itemBase = $BackupDir
        if (-not $legacy) {
            $bb = [string]$it.backupBase
            if (-not $bb -and $it.PSObject.Properties.Name -contains 'index') { $bb = "sessions\item-" + [string]$it.index }
            $itemBase = Join-Path $BackupDir $bb
        }
        $rem = @(Invoke-RollbackItem -Item $it -ItemBase $itemBase -Legacy $legacy -BackupDir $BackupDir)
        foreach ($r in $rem) { $remaining += $r }
        if ($it -is [System.Management.Automation.PSCustomObject]) {
            $it | Add-Member -NotePropertyName restoredAt -NotePropertyValue $now -Force
        }
    }

    # 在备份 manifest 上标记已回滚（v2 标记到每个 item；全部已回滚时同时标记顶层）
    try {
        if ($legacy) {
            $man | Add-Member -NotePropertyName restoredAt -NotePropertyValue $now -Force
        } else {
            $allDone = $true
            foreach ($it in @($man.items)) {
                if (-not ($it.PSObject.Properties.Name -contains 'restoredAt') -or -not $it.restoredAt) { $allDone = $false; break }
            }
            if ($allDone) { $man | Add-Member -NotePropertyName restoredAt -NotePropertyValue $now -Force }
        }
        Write-JsonFile -Path $manPath -Object $man
    } catch { }

    return $remaining
}

# ---------------------------------------------------------------- 派发 helper / 自身执行

function Get-ArgList {
    param([string[]] $Extra)
    $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
    $a += $Extra
    $a += @('-DshHome', $DshHome, '-OrganizerRoot', $OrganizerRoot, '-DshProcessName', $DshProcessName)
    if ($Backup) { $a += '-Backup' }
    if ($CleanWorkspaceFolder) { $a += '-CleanWorkspaceFolder' }
    if ($SkipRestart) { $a += '-SkipRestart' }
    if ($DshProcessName) { }
    return $a
}

function Dispatch-Helper {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $mainInstances = @(Get-DshMainInstances)
    if ($mainInstances.Count -gt 1) {
        $detail = "检测到 $($mainInstances.Count) 个 DSH 主进程正在运行；同时操作同一 profile 可能导致 workspace.json 后写覆盖先写。请先关闭多余的 DSH 窗口，只保留当前一个后再试。"
        LogErr $detail
        if ($Json) { [pscustomobject]@{ ok = $false; error = 'multiple-dsh'; detail = $detail; count = $mainInstances.Count } | ConvertTo-Json -Depth 4 }
        exit 1
    }
    if (-not $HelperLog) { $HelperLog = Join-Path $DshHome ("session-organizer-helper-" + $stamp + ".log") }
    $dshExe = Find-DshExe
    $extra = @()
    if ($Rollback) {
        $extra += @('-Rollback', $Rollback)
        if ($SessionIds) { $extra += @('-SessionIds', $SessionIds) }
    } else {
        if ($SessionId) { $extra += @('-SessionId', $SessionId) }
        if ($SessionIds) { $extra += @('-SessionIds', $SessionIds) }
    }
    $extra += @('-Execute', '-HelperStage', '-WaitTimeoutSec', [string]$WaitTimeoutSec, '-QuitDelaySec', [string]$QuitDelaySec)
    if ($dshExe) { $extra += @('-RestartExe', $dshExe) }
    $argList = Get-ArgList -Extra $extra
    $taskName = "DshSessionOrganizerHelper-$stamp-" + ([guid]::NewGuid().ToString('N').Substring(0, 6))
    $taskArgs = ($argList | ForEach-Object {
        $s = [string] $_
        if ($s -match '\s' -or $s -eq '') { '"' + $s.Replace('"', '\"') + '"' } else { $s }
    }) -join ' '
    $taskArgs += " -HelperLog `"$HelperLog`" -HelperTaskName `"$taskName`" -Json"

    try {
        $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $taskArgs
        $trg = New-ScheduledTaskTrigger -Once -At (Get-Date).AddYears(1)
        $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2) -StartWhenAvailable
        Register-ScheduledTask -TaskName $taskName -Action $act -Trigger $trg -Settings $set -Force -ErrorAction Stop | Out-Null
        Start-ScheduledTask -TaskName $taskName -ErrorAction Stop
    } catch {
        LogErr ("无法通过任务计划程序派发 helper：" + $_.Exception.Message)
        Unregister-HelperTask
        if ($Json) { [pscustomobject]@{ ok = $false; error = 'dispatch-failed'; detail = $_.Exception.Message } | ConvertTo-Json -Depth 6 }
        exit 1
    }

    # 等 helper 写出第一行日志，确认它真的活着
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.Elapsed.TotalSeconds -lt 15) {
        if ((Test-Path -LiteralPath $HelperLog) -and ((Get-Item -LiteralPath $HelperLog).Length -gt 0)) { break }
        Start-Sleep -Milliseconds 300
    }
    if (-not (Test-Path -LiteralPath $HelperLog) -or (Get-Item -LiteralPath $HelperLog).Length -eq 0) {
        try { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue } catch { }
        if ($Json) { [pscustomobject]@{ ok = $false; error = 'helper-not-started'; helperTask = $taskName; helperLog = $HelperLog } | ConvertTo-Json -Depth 6 }
        exit 1
    }
    if ($Json) {
        [pscustomobject]@{
            ok = $true
            dispatched = $true
            helperTask = $taskName
            helperLog = $HelperLog
            restartExe = $dshExe
            quitIn = $QuitDelaySec
            backup = [bool]$Backup
            cleanWorkspaceFolder = [bool]$CleanWorkspaceFolder
            mode = $(if ($Rollback) { 'rollback' } else { 'delete' })
            sessionId = $SessionId
            sessionIds = @($requestedSids)
        } | ConvertTo-Json -Depth 6
    }
    exit 0
}

# ---------------------------------------------------------------- 入口

$mode = if ($Rollback) { 'rollback' } else { 'delete' }
$requestedSids = @(Get-RequestedSids)

if ($mode -eq 'delete') {
    if ($requestedSids.Count -eq 0) {
        if ($Json) { [pscustomobject]@{ ok = $false; error = 'missing-session-id' } | ConvertTo-Json } else { Write-Host '缺少 -SessionId / -SessionIds' }
        exit 1
    }
    if ($requestedSids.Count -gt 500) {
        if ($Json) { [pscustomobject]@{ ok = $false; error = 'too-many-sessions' } | ConvertTo-Json } else { Write-Host '一次最多处理 500 个会话' }
        exit 1
    }
    foreach ($s in $requestedSids) {
        if (-not (Test-SessionIdValid $s)) {
            if ($Json) { [pscustomobject]@{ ok = $false; error = 'bad-session-id'; sessionId = $s } | ConvertTo-Json } else { Write-Host ('会话 id 不合法：' + $s) }
            exit 1
        }
    }
} elseif ($SessionIds) {
    foreach ($s in $requestedSids) {
        if (-not (Test-SessionIdValid $s)) {
            if ($Json) { [pscustomobject]@{ ok = $false; error = 'bad-session-id'; sessionId = $s } | ConvertTo-Json } else { Write-Host ('会话 id 不合法：' + $s) }
            exit 1
        }
    }
}

if ($AutoRestart -and -not $HelperStage) {
    if (-not (Test-Path -LiteralPath (Join-Path $DshHome 'sessions'))) {
        # 仍然允许：DSH 数据目录可能为空，但派发逻辑不变
    }
    Dispatch-Helper
    exit 0
}

# 以下是 helper 阶段（-HelperStage）或手动离线执行
if ($HelperStage) {
    Write-HelperLog ("helper 启动 pid=" + $PID + " mode=" + $mode + " sessions=" + ($requestedSids -join ','))
    Log ("==== 后台 helper（PID " + $PID + "，模式 " + $mode + "，会话数 " + $requestedSids.Count + "）====")
    if ($QuitDelaySec -gt 0) {
        Write-HelperLog ("将在 " + $QuitDelaySec + " 秒后自动关闭 DSH")
        Start-Sleep -Seconds $QuitDelaySec
        if (Send-DshQuit) { Write-HelperLog '已发送退出请求（WM_ENDSESSION）' }
        else { Write-HelperLog '未找到 DSH 主窗口，等待其自行退出或超时' }
    }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.Elapsed.TotalSeconds -lt $WaitTimeoutSec) {
        if ((Get-DshProcesses).Count -eq 0) { break }
        Start-Sleep -Milliseconds 500
    }
    $still = @(Get-DshProcesses)
    if ($still.Count -gt 0) {
        $msg = "等待 " + [int]$sw.Elapsed.TotalSeconds + " 秒后仍有 " + $still.Count + " 个 DSH 进程，放弃操作（未改动任何文件）"
        Write-HelperLog $msg
        Log $msg
        $res = [ordered]@{
            mode = $mode; ok = $false; error = 'dsh-still-running'; sessionId = $SessionId
            finishedAt = (Get-Date).ToString('o'); lines = @($script:Lines); errors = @($script:Errors)
        }
        Write-LastRun $res
        Unregister-HelperTask
        exit 3
    }
    Write-HelperLog ("DSH 已完全退出（等待 " + [math]::Round($sw.Elapsed.TotalSeconds, 1) + " 秒），开始执行")
} else {
    if ($Execute -and (Get-DshProcesses).Count -gt 0 -and -not $AllowRunningDsh) {
        $msg = '检测到 DSH 仍在运行。请完全退出 DSH 后再直接执行，或加 -AutoRestart 让 helper 代你退出并重启。'
        if ($Json) { [pscustomobject]@{ ok = $false; error = 'dsh-running'; detail = $msg } | ConvertTo-Json -Depth 4 }
        else { Write-Host $msg }
        exit 2
    }
}

$firstSid = if ($requestedSids.Count -gt 0) { [string]$requestedSids[0] } else { $SessionId }
$result = [ordered]@{
    mode = $mode
    ok = $false
    sessionId = $firstSid
    sessionIds = @($requestedSids)
    title = ''
    backupDir = $null
    backupRequested = [bool]$Backup
    cleanWorkspaceFolderRequested = [bool]$CleanWorkspaceFolder
    workspaceFolders = @()
    restoredFrom = $Rollback
    finishedAt = $null
    helperLog = $HelperLog
    lines = @()
    errors = @()
    warnings = @()
    partial = $false
    remaining = @()
    items = @()
}

try {
    if ($mode -eq 'rollback') {
        $bak = $Rollback
        if (-not (Test-Path -LiteralPath $bak)) { throw ("备份目录不存在：" + $bak) }
        $onlySids = @()
        if ($SessionIds) { $onlySids = @($requestedSids) }
        $remaining = @(Invoke-RollbackCore -BackupDir $bak -OnlySids $onlySids)
        $result.restoredFrom = $bak
        $result.remaining = @($remaining)
        $result.ok = ($script:Errors.Count -eq 0 -and $remaining.Count -eq 0)
    } else {
        $targets = @()
        foreach ($s in $requestedSids) { $targets += (Resolve-Target -Sid $s) }
        $targetSidList = @($targets | ForEach-Object { [string]$_.Sid })

        # 可选：连同「只属于所选会话的工作区文件夹」一起清理（helper 独立复核，不信任前端）
        $cleanWsList = @()
        if ($CleanWorkspaceFolder) {
            $seenWf = @{}
            foreach ($t in $targets) {
                $wf = [string]$t.WorkspaceFolder
                if (-not $wf) { continue }
                try { $wfFull = [IO.Path]::GetFullPath($wf).TrimEnd('\') } catch { continue }
                $key = $wfFull.ToLowerInvariant()
                if ($seenWf.ContainsKey($key)) { continue }
                $seenWf[$key] = $true
                $wfCheck = Get-WorkspaceFolderExclusiveDetail -WfPath $wfFull -TargetSids $targetSidList
                if (-not $wfCheck.Ok) {
                    if ($wfCheck.Reason -eq 'unowned-entries') {
                        $ulist = @($wfCheck.Unowned)
                        $usample = (@($ulist | Select-Object -First 8) -join '、')
                        if ($ulist.Count -gt 8) { $usample += ' 等 ' + $ulist.Count + ' 项' }
                        LogWarn ("工作区文件夹内存在未归属/未登记内容（" + $usample + "），按保守策略已跳过整夹清理：" + $wfFull)
                    } elseif ($wfCheck.Reason -eq 'other-sessions') {
                        LogWarn ("工作区文件夹还关联其他会话，并非只属于所选会话，已跳过整夹清理：" + $wfFull)
                    } else {
                        LogWarn ("无法确认工作区文件夹只属于所选会话（" + $wfCheck.Reason + "），已跳过整夹清理：" + $wfFull)
                    }
                    continue
                }
                if (-not (Test-PathUnderRoot $wfFull)) {
                    LogWarn ("工作区文件夹不在归档根目录内，已跳过整夹清理：" + $wfFull)
                    continue
                }
                if (-not (Test-Path -LiteralPath $wfFull -PathType Container)) {
                    Log ("  [跳过] 工作区文件夹不存在：" + $wfFull)
                    continue
                }
                $cleanWsList += [pscustomobject]@{
                    Path = $wfFull
                    Bytes = (Get-DirSize $wfFull)
                    FileCount = (Get-DirFileCount $wfFull)
                }
            }
            $result.workspaceFolders = @($cleanWsList | ForEach-Object { $_.Path })
        }

        if ($Backup) {
            $backupDir = New-Backup -Targets $targets -WorkspaceFolders @($cleanWsList)
            $result.backupDir = $backupDir
        } else {
            Log ('未勾选备份：本次不做备份副本（共 ' + $targets.Count + ' 个会话）。')
        }

        $itemResults = @()
        $allRemaining = @()
        $n = 0
        foreach ($t in $targets) {
            $n++
            Log ("======== 会话 " + $n + "/" + $targets.Count + " ========")
            $errBefore = $script:Errors.Count
            $warnBefore = $script:Warnings.Count
            $rem = @(Invoke-DeleteCore -Target $t)
            foreach ($r in $rem) { $allRemaining += $r }
            $itemErrors = @()
            for ($k = $errBefore; $k -lt $script:Errors.Count; $k++) { $itemErrors += [string]$script:Errors[$k] }
            $itemWarnings = @()
            for ($k = $warnBefore; $k -lt $script:Warnings.Count; $k++) { $itemWarnings += [string]$script:Warnings[$k] }
            $itemResults += [ordered]@{
                sessionId = $t.Sid
                title = $t.Title
                ok = ($itemErrors.Count -eq 0 -and $rem.Count -eq 0 -and $itemWarnings.Count -eq 0)
                errors = @($itemErrors)
                warnings = @($itemWarnings)
                remaining = @($rem)
            }
        }

        # 可选：删除整个工作区文件夹（放在会话专属文件夹删完之后，整夹只删一次）
        foreach ($wf in @($cleanWsList)) {
            Log ("======== 清理工作区文件夹 " + $wf.Path + " ========")
            try {
                Remove-Item -LiteralPath $wf.Path -Recurse -Force
                if (Test-Path -LiteralPath $wf.Path) {
                    LogErr ("工作区文件夹仍存在：" + $wf.Path)
                    $allRemaining += $wf.Path
                } else {
                    Log ("  [已删] 工作区文件夹 " + $wf.Path + "（" + (Format-Size $wf.Bytes) + " · " + $wf.FileCount + " 个文件）")
                }
            } catch {
                LogErr ("删除工作区文件夹失败 " + $wf.Path + "：" + $_.Exception.Message)
                $allRemaining += $wf.Path
            }
        }

        # 搜索缓存是全局共享索引，整批删除完成后只清一次
        if ($targets.Count -gt 0) {
            Log '======== 清理会话搜索缓存 ========'
            $cacheRem = @(Clear-SearchCache)
            foreach ($r in $cacheRem) { $allRemaining += $r }
        }

        $remaining = @($allRemaining)
        $result.remaining = @($remaining)
        $result.items = @($itemResults)
        if ($targets.Count -eq 1) { $result.title = [string]$targets[0].Title }
        else { $result.title = ([string]$targets.Count + ' 个会话') }
        $result.sessionIds = @($targets | ForEach-Object { $_.Sid })
        $result.sessionId = [string]$result.sessionIds[0]
        $result.ok = ($script:Errors.Count -eq 0 -and $remaining.Count -eq 0 -and $script:Warnings.Count -eq 0)
    }
} catch {
    LogErr ("执行异常：" + $_.Exception.Message)
    $result.ok = $false
}

$result.errors = @($script:Errors)
$result.warnings = @($script:Warnings)
$result.partial = ($result.ok -eq $false -and $script:Errors.Count -eq 0 -and $remaining.Count -eq 0 -and $script:Warnings.Count -gt 0)
$result.lines = @($script:Lines)
$result.finishedAt = (Get-Date).ToString('o')
Write-LastRun $result
Write-HelperLog ("执行结束 ok=" + $result.ok + " errors=" + $script:Errors.Count + " remaining=" + $remaining.Count)

# 重新拉起 DSH
if (-not $SkipRestart) {
    $exe = Find-DshExe
    if ($exe) {
        try {
            Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) | Out-Null
            Write-HelperLog ("已重启 DSH：" + $exe)
            Log ("已重启 DSH：" + $exe)
        } catch { Write-HelperLog ("重启 DSH 失败：" + $_.Exception.Message) }
    } else {
        Write-HelperLog '找不到 DSH 可执行文件，未能自动重启'
    }
}

Unregister-HelperTask

if ($Json) {
    [pscustomobject]@{
        ok = [bool]$result.ok
        partial = [bool]$result.partial
        mode = $mode
        sessionId = $result.sessionId
        sessionIds = @($result.sessionIds)
        title = $result.title
        backupDir = $result.backupDir
        cleanWorkspaceFolderRequested = [bool]$result.cleanWorkspaceFolderRequested
        workspaceFolders = @($result.workspaceFolders)
        restoredFrom = $result.restoredFrom
        remaining = @($remaining)
        errors = @($script:Errors)
        warnings = @($script:Warnings)
        items = @($result.items)
    } | ConvertTo-Json -Depth 8
}
if ($result.ok) { exit 0 } else { exit 4 }
