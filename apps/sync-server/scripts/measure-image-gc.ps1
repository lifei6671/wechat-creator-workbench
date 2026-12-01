param([Parameter(Mandatory = $true)][string]$OutputDirectory, [switch]$DailyIdleReplay)
$ErrorActionPreference = 'Stop'
$serverDirectory = Split-Path $PSScriptRoot -Parent
$outputPath = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $outputPath -Force | Out-Null
function Get-LoadSourceManifest {
 $sourceFiles = @(
    Get-ChildItem (Join-Path $serverDirectory 'src'), (Join-Path $serverDirectory 'migrations'), (Join-Path $serverDirectory 'dist') -Recurse -File
    Get-ChildItem (Join-Path $serverDirectory 'tests'), (Join-Path $serverDirectory 'scripts') -Recurse -File
    Get-Item (Join-Path $serverDirectory '../../src-tauri/migrations/0042_client_sync_planning.sql'), (Join-Path $serverDirectory 'package.json'), (Join-Path $serverDirectory 'package-lock.json'), (Join-Path $serverDirectory 'wrangler.jsonc')
    Get-Item (Join-Path $serverDirectory 'node_modules/wrangler/package.json'), (Join-Path $serverDirectory 'node_modules/miniflare/package.json'), (Join-Path $serverDirectory 'node_modules/workerd/package.json')
    Get-ChildItem (Join-Path $serverDirectory 'node_modules/@cloudflare/workerd-windows-64') -Recurse -File -Filter 'workerd.exe'
 ) | Sort-Object FullName
 @($sourceFiles | Get-FileHash -Algorithm SHA256 | Select-Object Path, Hash) | ConvertTo-Json -Compress
}
$sourceBefore = Get-LoadSourceManifest
$sourceBefore | Set-Content -LiteralPath (Join-Path $outputPath 'source-manifest.json') -Encoding utf8
if (-not ('WcbWorkerdMemory' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WcbWorkerdMemory {
    [StructLayout(LayoutKind.Sequential)]
    public struct Counters {
        public uint Size, PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage,
            QuotaPagedPoolUsage, QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage,
            PagefileUsage, PeakPagefileUsage, PrivateUsage;
    }
    [DllImport("psapi.dll", SetLastError = true)]
    public static extern bool GetProcessMemoryInfo(IntPtr process, out Counters counters, uint size);
}
'@
}
$started = Get-Date
# Heap samples are verified separately. This run attaches no sampling client;
# Wrangler may still start its own internal dev inspector infrastructure.
$previousInspectorSetting=$env:WCB_GC_HEAP_INSPECTOR
$previousPhaseFile=$env:WCB_GC_PHASE_FILE
$previousDailyReplay=$env:WCB_GC_DAILY_IDLE_REPLAY
$previousRuntimeManifest=$env:WCB_LOCAL_RUNTIME_MANIFEST
$phaseFile=Join-Path $outputPath 'current-phase.txt'
$runtimeManifest=Join-Path $outputPath 'runtime-environment.json'
$cpuBudget=if ($DailyIdleReplay) { 230.4 } else { 60 }
try {
    $env:WCB_GC_HEAP_INSPECTOR='0'
    $env:WCB_GC_PHASE_FILE=$phaseFile
    $env:WCB_GC_DAILY_IDLE_REPLAY=if ($DailyIdleReplay) { '1' } else { '0' }
    $env:WCB_LOCAL_RUNTIME_MANIFEST=$runtimeManifest
$runner = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @('--import', './scripts/local-runtime.mjs', '--test', 'tests/image-gc-performance.test.mjs') `
    -WorkingDirectory $serverDirectory -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $outputPath 'load.stdout.log') -RedirectStandardError (Join-Path $outputPath 'load.stderr.log')
} finally {
    $env:WCB_GC_HEAP_INSPECTOR=$previousInspectorSetting; $env:WCB_GC_PHASE_FILE=$previousPhaseFile
    $env:WCB_GC_DAILY_IDLE_REPLAY=$previousDailyReplay; $env:WCB_LOCAL_RUNTIME_MANIFEST=$previousRuntimeManifest
}
$runner.Id | Set-Content -LiteralPath (Join-Path $outputPath 'runner-id.txt')
$descendants = @{}
$descendants[$runner.Id] = $runner
$workers = @{}
$peakConcurrentRss = 0L
try {
    while (-not $runner.HasExited) {
        foreach ($parent in @($descendants.Values)) {
            if ($parent.HasExited) { continue }
            $parentId = $parent.Id
            $children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$parentId" -Property ProcessId, Name
            foreach ($child in $children) {
                if ($parent.HasExited) { continue }
                $childId = [int]$child.ProcessId
                if (-not $descendants.ContainsKey($childId)) {
                    try { $process = [Diagnostics.Process]::GetProcessById($childId) }
                    catch [ArgumentException] { continue } # The migration helper can exit between discovery and sampling.
                    if ($process.HasExited) { $process.Dispose(); continue }
                    # Hold the handle so final CPU time remains readable after exit.
                    $null = $process.Handle
                    $descendants[$childId] = $process
                    if ($child.Name -eq 'workerd.exe') {
                        $workers[$childId] = @{ Process = $process; CpuSeconds = 0.0; PeakObservedRss = 0L; FinalCpuRead = $false; PeakPhase = 'startup' }
                    }
                }
            }
        }
        $currentRss = 0L
        foreach ($record in $workers.Values) {
            $process = $record.Process
            $record.CpuSeconds = $process.TotalProcessorTime.TotalSeconds
            if (-not $process.HasExited) {
                $process.Refresh()
                if ($process.PeakWorkingSet64 -gt $record.PeakObservedRss) {
                    $record.PeakObservedRss=$process.PeakWorkingSet64
                    $record.PeakPhase=if(Test-Path -LiteralPath $phaseFile){Get-Content -LiteralPath $phaseFile -Raw}else{'startup'}
                }
                $currentRss += $process.WorkingSet64
            } else { $record.FinalCpuRead = $true }
        }
        $peakConcurrentRss = [Math]::Max($peakConcurrentRss, $currentRss)
        Start-Sleep -Milliseconds 250
        $runner.Refresh()
    }
    $runner.WaitForExit()
    $sourceAfter = Get-LoadSourceManifest
    if ($sourceAfter -ne $sourceBefore) { throw 'Source changed during the resource load; rerun against the frozen version' }
    # Compare the effective composed policy, not only the inherited raw env.
    $runtimeBefore=Get-Content -LiteralPath $runtimeManifest -Raw
    try {
        $env:WCB_LOCAL_RUNTIME_MANIFEST=Join-Path $outputPath 'runtime-environment-after.json'
        $preloadUrl=([Uri]::new((Join-Path $serverDirectory 'scripts/local-runtime.mjs'))).AbsoluteUri
        & node --import $preloadUrl --eval '0'
        if ($LASTEXITCODE -ne 0) { throw 'Local runtime policy verification failed' }
        $runtimeAfter=Get-Content -LiteralPath $env:WCB_LOCAL_RUNTIME_MANIFEST -Raw
    } finally { $env:WCB_LOCAL_RUNTIME_MANIFEST=$previousRuntimeManifest }
    if ($runtimeAfter -cne $runtimeBefore) { throw 'Effective local runtime policy changed during the resource load' }
    foreach ($record in $workers.Values) {
        $record.CpuSeconds = $record.Process.TotalProcessorTime.TotalSeconds
        $record.FinalCpuRead = $record.Process.HasExited
        # The final attachment burst can finish between polls. Retain the process
        # handle and read Windows' lifetime peak even after the process exits.
        $memory = [WcbWorkerdMemory+Counters]::new()
        if (-not [WcbWorkerdMemory]::GetProcessMemoryInfo($record.Process.Handle, [ref]$memory, [Runtime.InteropServices.Marshal]::SizeOf($memory))) {
            throw "Final workerd memory counters were unavailable: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
        }
        $record.SampledPeakRss = $record.PeakObservedRss
        $record.PeakObservedRss = [Math]::Max($record.PeakObservedRss, [long]$memory.PeakWorkingSetSize.ToUInt64())
        $record.FinalMemoryRead = $true
    }
    $measurements = @($workers.GetEnumerator() | ForEach-Object {
        [pscustomobject]@{ ProcessId = $_.Key; CpuSeconds = $_.Value.CpuSeconds
            PeakObservedRssBytes = $_.Value.PeakObservedRss; FinalCpuRead = $_.Value.FinalCpuRead; FinalMemoryRead = $_.Value.FinalMemoryRead
            SampledPeakRssBytes = $_.Value.SampledPeakRss; PeakPhase=$_.Value.PeakPhase }
    })
    $cpuSeconds = ($measurements | Measure-Object CpuSeconds -Sum).Sum
    $rssBytes = ($measurements | Measure-Object PeakObservedRssBytes -Sum).Sum
    $largestProcessRss = ($measurements | Measure-Object PeakObservedRssBytes -Maximum).Maximum
    $result = [pscustomobject]@{
        StartedUtc = $started.ToUniversalTime().ToString('o'); EndedUtc = (Get-Date).ToUniversalTime().ToString('o')
        WallSeconds = ((Get-Date) - $started).TotalSeconds; ExitCode = $runner.ExitCode; Workers = $measurements
        WorkerdCpuSeconds = $cpuSeconds; SumOfObservedPeakRssBytes = $rssBytes; PeakConcurrentObservedRssBytes = $peakConcurrentRss
        LargestProcessObservedRssBytes = $largestProcessRss
        CpuBudgetSeconds = $cpuBudget; PerProcessObservedRssBudgetBytes = 536870912; ConcurrentObservedRssBudgetBytes = 805306368
        DailyIdleReplay = [bool]$DailyIdleReplay
        DailyReplayCpuBudgetBasis = 'Additional 23040 device cycles / 46080 HTTP calls: 10 ms combined workerd CPU per cycle, including fixture and maximum attachment paths; fixed profile keeps its 60 second budget.'
        LocalRuntime = $runtimeBefore | ConvertFrom-Json
        HeapMeasurement = 'Separate inspector heap sampling run; this process profile has no external sampling client. Wrangler internal dev inspector remains enabled.'
        Scope = 'Only workerd descendants of this isolated test runner; includes local D1/R2 and startup, excludes the Node driver and other applications. Per-process RSS uses the Windows lifetime peak read after exit; concurrent RSS is sampled, not summed sequential peaks or Cloudflare isolate memory. PeakPhase labels the sampled peak only.'
    }
    $result | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $outputPath 'process-resources.json') -Encoding utf8
    $result | ConvertTo-Json -Depth 5
    if ($runner.ExitCode -ne 0) { throw "Local performance tests failed: $($runner.ExitCode)" }
    if ($measurements.Count -eq 0 -or @($measurements | Where-Object { -not $_.FinalCpuRead -or -not $_.FinalMemoryRead }).Count -gt 0) { throw 'Incomplete workerd process measurements' }
    if ($cpuSeconds -gt $cpuBudget -or $largestProcessRss -gt 536870912 -or $peakConcurrentRss -gt 805306368) { throw 'Local workerd CPU or observed RSS exceeded its budget' }
} finally {
    if (-not $runner.HasExited) { $runner.Kill($true); $runner.WaitForExit() }
    foreach ($process in $descendants.Values) { if ($process.Id -ne $runner.Id) { $process.Dispose() } }
    $runner.Dispose()
}
