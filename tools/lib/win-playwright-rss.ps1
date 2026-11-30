# Prints "pid,type,workingSetMB" for every Chromium process whose executable lives under ms-playwright
# (the browsers perf tools launch; the owner's own Chrome is never listed). Used by perf-profile-full.ts.
Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '*ms-playwright*' } | ForEach-Object {
  $ty = 'browser'
  if ($_.CommandLine -match '--type=([a-z-]+)') { $ty = $Matches[1] }
  "$($_.ProcessId),$ty,$([math]::Round($_.WorkingSetSize / 1MB))"
}
