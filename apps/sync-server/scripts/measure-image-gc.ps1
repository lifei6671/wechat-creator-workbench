param([Parameter(Mandatory = $true)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$serverDirectory = Split-Path $PSScriptRoot -Parent
$outputPath = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $outputPath -Force | Out-Null
$sourceFiles = @(
    Get-ChildItem (Join-Path $serverDirectory 'src'), (Join-Path $serverDirectory 'migrations'), (Join-Path $serverDirectory 'dist') -Recurse -File
    Get-Item (Join-Path $serverDirectory 'tests/image-gc-performance.test.mjs'), (Join-Path $serverDirectory 'tests/image-gc-worker.ts'), (Join-Path $serverDirectory 'package.json'), (Join-Path $serverDirectory 'package-lock.json')
) | Sort-Object FullName
$sourceBefore = @($sourceFiles | Get-FileHash -Algorithm SHA256 | Select-Object Path, Hash) | ConvertTo-Json -Compress
$sourceBefore | Set-Content -LiteralPath (Join-Path $outputPath 'source-manifest.json') -Encoding utf8
$started = Get-Date
$runner = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @('--test', 'tests/image-gc-performance.test.mjs') `
    -WorkingDirectory $serverDirectory -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $outputPath 'load.stdout.log') -RedirectStandardError (Join-Path $outputPath 'load.stderr.log')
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
                        $workers[$childId] = @{ Process = $process; CpuSeconds = 0.0; PeakObservedRss = 0L; FinalCpuRead = $false }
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
                $record.PeakObservedRss = [Math]::Max($record.PeakObservedRss, $process.PeakWorkingSet64)
                $currentRss += $process.WorkingSet64
            } else { $record.FinalCpuRead = $true }
        }
        $peakConcurrentRss = [Math]::Max($peakConcurrentRss, $currentRss)
        Start-Sleep -Milliseconds 250
        $runner.Refresh()
    }
    $runner.WaitForExit()
    $sourceAfter = @($sourceFiles | Get-FileHash -Algorithm SHA256 | Select-Object Path, Hash) | ConvertTo-Json -Compress
    if ($sourceAfter -ne $sourceBefore) { throw 'Source changed during the resource load; rerun against the frozen version' }
    foreach ($record in $workers.Values) {
        $record.CpuSeconds = $record.Process.TotalProcessorTime.TotalSeconds
        $record.FinalCpuRead = $record.Process.HasExited
    }
    $measurements = @($workers.GetEnumerator() | ForEach-Object {
        [pscustomobject]@{ ProcessId = $_.Key; CpuSeconds = $_.Value.CpuSeconds
            PeakObservedRssBytes = $_.Value.PeakObservedRss; FinalCpuRead = $_.Value.FinalCpuRead }
    })
    $cpuSeconds = ($measurements | Measure-Object CpuSeconds -Sum).Sum
    $rssBytes = ($measurements | Measure-Object PeakObservedRssBytes -Sum).Sum
    $largestProcessRss = ($measurements | Measure-Object PeakObservedRssBytes -Maximum).Maximum
    $result = [pscustomobject]@{
        StartedUtc = $started.ToUniversalTime().ToString('o'); EndedUtc = (Get-Date).ToUniversalTime().ToString('o')
        WallSeconds = ((Get-Date) - $started).TotalSeconds; ExitCode = $runner.ExitCode; Workers = $measurements
        WorkerdCpuSeconds = $cpuSeconds; SumOfObservedPeakRssBytes = $rssBytes; PeakConcurrentObservedRssBytes = $peakConcurrentRss
        LargestProcessObservedRssBytes = $largestProcessRss
        CpuBudgetSeconds = 60; PerProcessObservedRssBudgetBytes = 536870912; ConcurrentObservedRssBudgetBytes = 805306368
        Scope = 'Only workerd descendants of this isolated test runner; includes local D1/R2 and startup, excludes the Node driver and other applications. RSS budget uses simultaneous observed working sets, not summed sequential peaks or Cloudflare isolate memory.'
    }
    $result | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $outputPath 'process-resources.json') -Encoding utf8
    $result | ConvertTo-Json -Depth 5
    if ($runner.ExitCode -ne 0) { throw "Local performance tests failed: $($runner.ExitCode)" }
    if ($measurements.Count -eq 0 -or @($measurements | Where-Object { -not $_.FinalCpuRead }).Count -gt 0) { throw 'Incomplete workerd process measurements' }
    if ($cpuSeconds -gt 60 -or $largestProcessRss -gt 536870912 -or $peakConcurrentRss -gt 805306368) { throw 'Local workerd CPU or observed RSS exceeded its budget' }
} finally {
    if (-not $runner.HasExited) { $runner.Kill($true); $runner.WaitForExit() }
    foreach ($process in $descendants.Values) { if ($process.Id -ne $runner.Id) { $process.Dispose() } }
    $runner.Dispose()
}
