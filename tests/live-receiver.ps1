# Run only on an idle, paired Windows installation with Device524 installed on Box.
param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Scope)
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName "WiCi-ComfyUI-AutoSave-$Scope"
if ($task.State -ne 'Running') { throw 'Start Infer first' }
$node = Join-Path $task.Actions.WorkingDirectory 'node.exe'
$base = Join-Path $HOME '.ssh\wici-comfy'
$profile = Get-Content -Raw (Join-Path $base "$Scope.json") | ConvertFrom-Json
$root = (Get-Content -Raw (Join-Path $base 'storage.json') | ConvertFrom-Json).root
$url = "http://127.0.0.1:$($profile.port)"
$prefix = 'pair-' + [guid]::NewGuid().ToString('N')
$work = (Resolve-Path "$PSScriptRoot\..").Path
if (!(Test-Path $node) -or !(Test-Path "$work\windows\receiver.cjs")) { throw 'Receiver missing' }
try {
    Stop-ScheduledTask -InputObject $task
    Start-Sleep 3
    $proc = Start-Process -FilePath $node -ArgumentList 'windows\receiver.cjs',$Scope,'--managed' -WorkingDirectory $work -PassThru -NoNewWindow
    for ($i=0; $i -lt 30; $i++) {
        Start-Sleep 1
        if ($proc.HasExited) { throw 'Receiver exited early' }
        try { $marker = (Invoke-RestMethod "$url/wici/transfer/instance" -TimeoutSec 5).instance } catch { continue }
        if ($marker -ne $profile.instance) { throw 'Wrong pairing' }
        break
    }
    if (!$marker) { throw 'No connection' }
    $body = @{prompt=@{
        '1'=@{class_type='Device524';inputs=@{seed=(Get-Random -Maximum 1000000);duration=1}}
        '2'=@{class_type='SaveImage';inputs=@{images=@('1',0);filename_prefix=$prefix}}
    }} | ConvertTo-Json -Depth 8
    $job = Invoke-RestMethod "$url/api/prompt" -Method Post -ContentType 'application/json' -Headers @{Origin=$url;'Sec-Fetch-Site'='same-origin'} -Body $body
    Write-Output $job.prompt_id
    for ($i=0; $i -lt 100; $i++) {
        Start-Sleep 2
        $result = Get-ChildItem -LiteralPath (Join-Path $root 'output\images') -Filter "*$prefix*.png"
        if ($result) {
            Write-Output (Get-FileHash -LiteralPath $result.FullName).Hash
            return
        }
    }
    throw 'No PNG received'
} finally {
    if ($proc -and !$proc.HasExited) { taskkill.exe /PID $proc.Id /T /F | Out-Null }
    Start-ScheduledTask -InputObject $task
}
