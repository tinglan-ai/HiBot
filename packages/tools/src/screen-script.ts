/**
 * 读屏与操作界面用的那段 PowerShell（ADR-0009 的 CU-1 与 CU-2 共用一份）。
 *
 * 为什么是内联字符串而不是 `.ps1` 文件：脚本要随包发到用户机器上，asar 里放 ps1
 * 得额外配 asarUnpack，而内联的脚本内容就是 JS 字面量，跟着 bundle 走。
 *
 * **三条硬约束，改这个字符串时别违反**：
 *
 * 1. **不许出现双引号**。它经 `-Command` 传进 powershell.exe，命令行转义会把引号吃掉
 *    （实测：C# 内联代码的 `[DllImport("user32.dll")]` 变成 `[DllImport('user32.dll')]`，
 *    Add-Type 报「字符文本中的字符太多」）。所以"前台窗口"不走 P/Invoke 的
 *    `GetForegroundWindow`，而是拿 UIA 的 `FocusedElement` 一路向父级回溯到桌面的
 *    直接子元素——语义一样（有焦点的那个应用），代价是零原生调用。
 *    这也是为什么"点击"只做语义操作（Invoke/Select/Toggle），不做坐标点击：
 *    后者非要 `mouse_event` 不可。
 *
 * 2. **面向模型的文案一律不写在这里**。脚本只吐数据（JSON），"哪类窗口不能看"、
 *    "`invoke` 失败该怎么解释"那些判断都在 TypeScript 侧——那里能直接在 node 里单测，
 *    而一段 PowerShell 要起 Windows、开应用才跑得起来。
 *
 * 3. **不用 `-File`**。Windows PowerShell 5.1 按 ANSI 读 `.ps1`，UTF-8 无 BOM 的脚本里
 *    只要有一个中文就整段乱码（实测 `'计算器'` 变成 `'璁＄畻鍣?'`，报的是一堆
 *    "字符串缺少终止符"的假错误）。`-Command` 走的是 UTF-16 命令行参数，没有这个问题。
 *
 * ## 四个模式（都靠环境变量传参，不走命令行——标题里可能有引号、空格、中文）
 *
 * | `HIBOT_SCREEN_MODE` | 参数 | 输出 |
 * | --- | --- | --- |
 * | `list` | 无 | 窗口数组：`name/proc/pid/x/y/w/h` |
 * | `read` | `TITLE` `DEPTH` `MAX` | `{title, proc, nodes[]}` |
 * | `act` | `TITLE` `NAME` `TYPE` `ACTION` `TEXT` | `{ok, window, element, action, pattern, after}` |
 * | 其它 | — | `{}` |
 *
 * `act` 的 `ACTION` 是 `invoke` / `select` / `toggle` / `expand` / `collapse` / `setvalue`。
 * 失败一律是 `{ok:false, reason: nowindow|noelement|ambiguous|nopattern|failed}`——
 * 让调用方去决定怎么说人话，脚本不写面向用户的话。
 */
export const SCREEN_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
  "Add-Type -AssemblyName UIAutomationClient",
  "Add-Type -AssemblyName UIAutomationTypes",
  "$AE=[System.Windows.Automation.AutomationElement]",
  "$TS=[System.Windows.Automation.TreeScope]",
  "$walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker",
  "$truecond=[System.Windows.Automation.Condition]::TrueCondition",
  "function EmitJson($obj) { ConvertTo-Json -InputObject $obj -Depth 4 -Compress }",
  "function WindowInfo($e) {",
  "  try { $c=$e.Current } catch { return [PSCustomObject]@{title='';proc='';pid=0} }",
  "  $pn=''",
  "  try { $pn=(Get-Process -Id $c.ProcessId -ErrorAction Stop).ProcessName } catch { $pn='' }",
  "  return [PSCustomObject]@{title=$c.Name;proc=$pn;pid=$c.ProcessId}",
  "}",
  "function ElementInfo($e) {",
  "  try { $c=$e.Current } catch { return [PSCustomObject]@{type='';name=''} }",
  "  return [PSCustomObject]@{type=$c.ControlType.ProgrammaticName.Replace('ControlType.','');name=$c.Name}",
  "}",
  "function FindWindow($needle) {",
  "  if ([string]::IsNullOrEmpty($needle)) {",
  "    try { $cur=$AE::FocusedElement } catch { return $null }",
  "    if ($null -eq $cur) { return $null }",
  "    while ($true) {",
  "      $parent=$null",
  "      try { $parent=$walker.GetParent($cur) } catch { break }",
  "      if ($null -eq $parent) { break }",
  "      $isDesktop=$false",
  "      try { $isDesktop = ($parent.Current.ControlType.ProgrammaticName -eq 'ControlType.Desktop') } catch { break }",
  "      if ($isDesktop) { break }",
  "      $cur=$parent",
  "    }",
  "    return $cur",
  "  }",
  "  $low=$needle.ToLower()",
  "  foreach ($k in $AE::RootElement.FindAll($TS::Children,$truecond)) {",
  "    try { if ($k.Current.Name.ToLower().Contains($low)) { return $k } } catch { continue }",
  "  }",
  "  return $null",
  "}",
  "$script:rows=New-Object System.Collections.ArrayList",
  "function WalkTree($e,$d,$maxDepth,$limit) {",
  "  try {",
  "    if ($script:rows.Count -ge $limit) { return }",
  "    if ($d -gt $maxDepth) { return }",
  "    $c=$e.Current",
  "    $r=$c.BoundingRectangle",
  "    $val=''",
  "    $editable=$false",
  "    $p=$null",
  "    if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$p)) {",
  "      try { $val=$p.Current.Value; $editable=(-not $p.Current.IsReadOnly) } catch { $val=''; $editable=$false }",
  "    }",
  "    $clickable=$false",
  "    if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$p)) { $clickable=$true }",
  "    elseif ($e.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$p)) { $clickable=$true }",
  "    elseif ($e.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern,[ref]$p)) { $clickable=$true }",
  "    [void]$script:rows.Add([PSCustomObject]@{t=$c.ControlType.ProgrammaticName.Replace('ControlType.','');n=$c.Name;v=$val;x=[int]$r.X;y=[int]$r.Y;w=[int]$r.Width;h=[int]$r.Height;d=$d;k=$clickable;e=$editable;o=$c.IsOffscreen;dis=(-not $c.IsEnabled)})",
  "    $ch=$walker.GetFirstChild($e)",
  "    while ($null -ne $ch) { WalkTree $ch ($d+1) $maxDepth $limit; $ch=$walker.GetNextSibling($ch) }",
  "  } catch { return }",
  "}",
  "$script:hits=New-Object System.Collections.ArrayList",
  "function CollectByName($e,[string]$name,[string]$wantType,[int]$d,[int]$maxDepth) {",
  "  try {",
  "    if ($script:hits.Count -ge 20) { return }",
  "    if ($d -gt $maxDepth) { return }",
  "    $c=$e.Current",
  "    $typeOk=$true",
  "    if (-not [string]::IsNullOrEmpty($wantType)) { $typeOk = ($c.ControlType.ProgrammaticName.Replace('ControlType.','') -eq $wantType) }",
  "    if ($typeOk -and $c.Name -eq $name) { [void]$script:hits.Add($e); return }",
  "    $ch=$walker.GetFirstChild($e)",
  "    while ($null -ne $ch) { CollectByName $ch $name $wantType ($d+1) $maxDepth; $ch=$walker.GetNextSibling($ch) }",
  "  } catch { return }",
  "}",
  "$mode=$env:HIBOT_SCREEN_MODE",
  "if ($mode -eq 'list') {",
  "  $out=@()",
  "  foreach ($k in $AE::RootElement.FindAll($TS::Children,$truecond)) {",
  "    try { $c=$k.Current } catch { continue }",
  "    if ([string]::IsNullOrEmpty($c.Name)) { continue }",
  "    $r=$c.BoundingRectangle",
  "    if ($r.Width -lt 80 -or $r.Height -lt 60) { continue }",
  "    $pn=''",
  "    try { $pn=(Get-Process -Id $c.ProcessId -ErrorAction Stop).ProcessName } catch { $pn='' }",
  "    $out+=[PSCustomObject]@{name=$c.Name;proc=$pn;pid=$c.ProcessId;x=[int]$r.X;y=[int]$r.Y;w=[int]$r.Width;h=[int]$r.Height}",
  "  }",
  "  EmitJson @($out)",
  "  exit 0",
  "}",
  "$win=FindWindow $env:HIBOT_SCREEN_TITLE",
  "if ($null -eq $win) { EmitJson ([PSCustomObject]@{ok=$false;reason='nowindow'}); exit 0 }",
  "if ($mode -eq 'read') {",
  "  $script:rows=New-Object System.Collections.ArrayList",
  "  WalkTree $win 0 ([int]$env:HIBOT_SCREEN_DEPTH) ([int]$env:HIBOT_SCREEN_MAX)",
  "  EmitJson ([PSCustomObject]@{ok=$true;title=$win.Current.Name;proc=(WindowInfo $win).proc;nodes=@($script:rows)})",
  "  exit 0",
  "}",
  "if ($mode -eq 'act') {",
  "  $name=$env:HIBOT_SCREEN_NAME",
  "  $wantType=$env:HIBOT_SCREEN_TYPE",
  "  $action=$env:HIBOT_SCREEN_ACTION",
  "  $script:hits=New-Object System.Collections.ArrayList",
  "  CollectByName $win $name $wantType 0 16",
  "  if ($script:hits.Count -eq 0) { EmitJson ([PSCustomObject]@{ok=$false;reason='noelement';window=(WindowInfo $win);name=$name}); exit 0 }",
  "  if ($script:hits.Count -gt 1) {",
  "    $seen=@()",
  "    foreach ($h in $script:hits) { try { $t=(ElementInfo $h).type; if ($seen -notcontains $t) { $seen+=$t } } catch {} }",
  "    EmitJson ([PSCustomObject]@{ok=$false;reason='ambiguous';count=$script:hits.Count;types=$seen;window=(WindowInfo $win);name=$name})",
  "    exit 0",
  "  }",
  "  $el=$script:hits[0]",
  "  if ($env:HIBOT_SCREEN_DRY -eq '1') { EmitJson ([PSCustomObject]@{ok=$true;dry=$true;window=(WindowInfo $win);element=(ElementInfo $el)}); exit 0 }",
  "  $p=$null",
  "  $done=$false",
  "  $pattern=''",
  "  $after=''",
  "  try {",
  "    if ($action -eq 'invoke') {",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$p)) { $p.Invoke(); $done=$true; $pattern='Invoke' }",
  "    } elseif ($action -eq 'select') {",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$p)) { $p.Select(); $done=$true; $pattern='SelectionItem' }",
  "    } elseif ($action -eq 'toggle') {",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern,[ref]$p)) { $p.Toggle(); $done=$true; $pattern='Toggle' }",
  "    } elseif ($action -eq 'expand') {",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$p)) { $p.Expand(); $done=$true; $pattern='ExpandCollapse' }",
  "    } elseif ($action -eq 'collapse') {",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$p)) { $p.Collapse(); $done=$true; $pattern='ExpandCollapse' }",
  "    } elseif ($action -eq 'setvalue') {",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$p)) {",
  "        if ($p.Current.IsReadOnly) { $done=$false; $pattern='ValueReadOnly' } else { $p.SetValue($env:HIBOT_SCREEN_TEXT); $done=$true; $pattern='Value' }",
  "      }",
  "    } else {",
  "      if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$p)) { $p.Invoke(); $done=$true; $pattern='Invoke' }",
  "      elseif ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$p)) { $p.Select(); $done=$true; $pattern='SelectionItem' }",
  "      elseif ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern,[ref]$p)) { $p.Toggle(); $done=$true; $pattern='Toggle' }",
  "      elseif ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$p)) { $p.Expand(); $done=$true; $pattern='ExpandCollapse' }",
  "    }",
  "    Start-Sleep -Milliseconds 250",
  "    if ($done -and $pattern -eq 'Value') { try { $after=$p.Current.Value } catch { $after='' } }",
  "    if ($done -and $pattern -eq 'SelectionItem') { try { $after=$p.Current.IsSelected.ToString() } catch { $after='' } }",
  "    if ($done -and $pattern -eq 'Toggle') { try { $after=$p.Current.ToggleState.ToString() } catch { $after='' } }",
  "  } catch {",
  "    EmitJson ([PSCustomObject]@{ok=$false;reason='failed';detail=$_.Exception.Message;window=(WindowInfo $win);element=(ElementInfo $el);action=$action})",
  "    exit 0",
  "  }",
  "  if (-not $done) { EmitJson ([PSCustomObject]@{ok=$false;reason='nopattern';pattern=$pattern;action=$action;window=(WindowInfo $win);element=(ElementInfo $el)}); exit 0 }",
  "  EmitJson ([PSCustomObject]@{ok=$true;window=(WindowInfo $win);element=(ElementInfo $el);action=$action;pattern=$pattern;after=$after})",
  "  exit 0",
  "}",
  "'{}'",
].join("\n");
