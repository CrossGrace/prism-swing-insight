# Capture scheduler metadata and allowlisted GitHub job counters. No task execution.
$ErrorActionPreference = 'Stop'
$repo = 'CrossGrace/prism-swing-insight'
function Format-PipelineTime($time) {
    if ($time -and $time.Year -ge 2020) {
        [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([datetime]$time, 'Korea Standard Time').ToString('yyyy-MM-ddTHH:mm:ss')
    }
}
$tasks = @{}
$names = @{runtime='LocalRuntime'; collect='Reference-collect'; verify='Reference-verify'; decision='Reference-decision'; penny='Penny-034830-20261222'}
foreach ($key in $names.Keys) {
    $task = Get-ScheduledTask -TaskName ("PRISM-WSL-" + $names[$key]) -ErrorAction SilentlyContinue
    if ($task) {
        $info = $task | Get-ScheduledTaskInfo
        $tasks[$key] = @{state=[string]$task.State; last=Format-PipelineTime $info.LastRunTime
            next=Format-PipelineTime $info.NextRunTime; code=[long]$info.LastTaskResult}
    }
}
$cloud = @()
if (Get-Command gh -ErrorAction SilentlyContinue) {
    $runs = gh run list -R $repo --workflow supabase-minute-ingest.yml --event schedule --limit 60 --json databaseId,createdAt,conclusion | ConvertFrom-Json
    foreach ($run in $runs) {
        $stamp = [datetimeoffset]$run.createdAt
        if ($stamp -lt [datetimeoffset]::Now.AddDays(-7)) { continue }
        $item = @{at=$stamp.ToOffset([timespan]::FromHours(9)).ToString('yyyy-MM-ddTHH:mm:ss')
            id=[long]$run.databaseId; result=if ($run.conclusion) {$run.conclusion} else {'pending'}}
        if ($cloud.Count -eq 0 -and $item.result -eq 'success') {
            gh run view $item.id -R $repo --log | ForEach-Object {
                if ($_ -match 'Store the validated dataset.*"sessions":(\d+),"bars":(\d+)') {
                    $item.sessions = [int]$Matches[1]
                    $item.bars = [int]$Matches[2]
                }
            }
        }
        $cloud += $item
    }
}
$report = @{at=Format-PipelineTime (Get-Date); tasks=$tasks; cloud=$cloud} | ConvertTo-Json -Depth 6 -Compress
$report | wsl.exe -d Ubuntu-24.04 -u lucki --exec bash -c 'set -e; umask 077; cd ~/.local/state; mkdir -p prism-pipeline; cd prism-pipeline; tmp=$(mktemp ./sources.XXXXXXXX); cat > $tmp; mv $tmp sources.json'
if ($LASTEXITCODE) { throw 'Snapshot write failed' }
