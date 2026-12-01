param([Parameter(Mandatory=$true)][string]$OutputDirectory)
$ErrorActionPreference='Stop'
$workspaceDirectory=(Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$outputPath=[IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $outputPath -Force | Out-Null
$files=@(Get-ChildItem (Join-Path $workspaceDirectory 'src-tauri/src'),(Join-Path $workspaceDirectory 'src-tauri/migrations') -Recurse -File; Get-Item (Join-Path $workspaceDirectory 'src-tauri/Cargo.toml'),(Join-Path $workspaceDirectory 'src-tauri/Cargo.lock')) | Sort-Object FullName
$before=@($files | Get-FileHash -Algorithm SHA256 | Select-Object Path,Hash) | ConvertTo-Json -Compress
$before | Set-Content -LiteralPath (Join-Path $outputPath 'source-manifest.json') -Encoding utf8
$binary=Get-ChildItem -LiteralPath (Join-Path $workspaceDirectory 'src-tauri/target/debug/deps') -Filter 'wechat_creator_workbench-*.exe' | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
if (-not $binary) {throw 'Build the native test binary before measuring'}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WcbClientIo {
 [StructLayout(LayoutKind.Sequential)] public struct Counters {
  public ulong ReadOperations,WriteOperations,OtherOperations,ReadBytes,WriteBytes,OtherBytes;
 }
 [DllImport("kernel32.dll",SetLastError=true)]
 [return:MarshalAs(UnmanagedType.Bool)]
 public static extern bool GetProcessIoCounters(IntPtr process,out Counters counters);
}
'@
$started=Get-Date
$process=Start-Process -FilePath $binary.FullName -ArgumentList @('sync::contents::image_gc::client_plan::tests::client_planner_resource_budget_and_idle_cache','--exact','--ignored','--nocapture') -WindowStyle Hidden -WorkingDirectory $workspaceDirectory -PassThru -RedirectStandardOutput (Join-Path $outputPath 'native.stdout.log') -RedirectStandardError (Join-Path $outputPath 'native.stderr.log')
$handle=$process.Handle
$peak=0L
try {
 while (-not $process.HasExited) {
  $process.Refresh()
  $peak=[Math]::Max($peak,$process.PeakWorkingSet64)
  Start-Sleep -Milliseconds 20
 }
 $process.WaitForExit()
 $io=[WcbClientIo+Counters]::new()
 if (-not [WcbClientIo]::GetProcessIoCounters($handle,[ref]$io)) {throw 'Native I/O counters were not available'}
 $after=@($files | Get-FileHash -Algorithm SHA256 | Select-Object Path,Hash) | ConvertTo-Json -Compress
 if ($after -ne $before) {throw 'Native source changed during measurement'}
 $result=[pscustomobject]@{
  StartedUtc=$started.ToUniversalTime().ToString('o');EndedUtc=(Get-Date).ToUniversalTime().ToString('o')
  WallSeconds=((Get-Date)-$started).TotalSeconds;CpuSeconds=$process.TotalProcessorTime.TotalSeconds
  PeakObservedRssBytes=$peak;Io=$io;ExitCode=$process.ExitCode
  BinarySha256=(Get-FileHash -LiteralPath $binary.FullName -Algorithm SHA256).Hash
  CpuBudgetSeconds=5;ObservedRssBudgetBytes=268435456
  Scope='Windows native Rust test process only; includes fixture creation, two image catalogs, warm cache, membership and backup invalidation; no GUI or network. CPU/I/O read after exit using retained handle; RSS sampled every 20ms.'
 }
 $result | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $outputPath 'native-process-resources.json') -Encoding utf8
 $result | ConvertTo-Json -Depth 5
 if ($result.ExitCode -ne 0 -or $peak -eq 0 -or $peak -gt 268435456 -or $result.CpuSeconds -gt 5) {throw 'Native client resource budget failed'}
} finally {
 if (-not $process.HasExited) {$process.Kill();$process.WaitForExit()}
 $process.Dispose()
}
