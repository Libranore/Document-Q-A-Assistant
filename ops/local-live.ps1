param([ValidateSet('init','up','stop','status','accounts','root')][string]$Action='status')
$ErrorActionPreference='Stop'
$state=Join-Path $env:LOCALAPPDATA 'DeliveryAssistant\live'
$store=Join-Path $state 'credentials.xml'
$bin=Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\resources\bin'
if(Test-Path -LiteralPath $bin){$env:Path="$bin;$env:Path"}

function New-LiveSecret {
    $bytes=New-Object byte[] 32
    $rng=[Security.Cryptography.RandomNumberGenerator]::Create()
    try {$rng.GetBytes($bytes)} finally {$rng.Dispose()}
    ConvertTo-SecureString ([Convert]::ToBase64String($bytes)) -AsPlainText -Force
}
if($Action -eq 'init' -and !(Test-Path -LiteralPath $store)){
    $volumes=docker volume ls --filter 'label=com.docker.compose.project=delivery-live' -q
    if($LASTEXITCODE -ne 0 -or $volumes){throw 'Check existing delivery-live volumes before creating new keys.'}
    New-Item -ItemType Directory -Force -Path $state | Out-Null
    $keys=@{}
    foreach($name in 'db','token','root','assistant','author','reviewer'){$keys[$name]=New-LiveSecret}
    $keys | Export-Clixml -LiteralPath $store -NoClobber
}
if(!(Test-Path -LiteralPath $store)){throw 'Missing local keys. Use init only for a new installation.'}
$keys=Import-Clixml -LiteralPath $store
function Read-LiveSecret([string]$name) {
    [System.Net.NetworkCredential]::new('local',$keys[$name]).Password
}
if($Action -eq 'accounts'){
    Write-Output ('Assistant http://127.0.0.1:8088/projects.html    demo    '+(Read-LiveSecret assistant))
    Write-Output ('GitLab    http://127.0.0.1:18890    lab-author    '+(Read-LiveSecret author))
    Write-Output ('GitLab    http://127.0.0.1:18890    lab-reviewer  '+(Read-LiveSecret reviewer))
    return
}
if($Action -eq 'root'){Write-Output (Read-LiveSecret root);return}
$env:LOCAL_GITLAB_IMAGE='gitlab/gitlab-ce@sha256:1479c25f46fd57b3aee2f4075180b8d12545f4675c160f5f2d30ca07f8e027ed'
$env:DELIVERY_IMAGE='delivery-assistant:live-local-v1'
$env:LOCAL_GITLAB_INITIAL_PASSWORD=Read-LiveSecret root
$env:DELIVERY_TOKEN_KEY=Read-LiveSecret token
$env:DELIVERY_DB_PASSWORD=Read-LiveSecret db
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    $compose=@('compose','-p','delivery-live','-f','compose.yaml','-f','ops/local-live.compose.yaml')
    switch($Action){
        'status' {docker @compose ps}
        'stop' {docker @compose stop}
        default {docker @compose up -d}
    }
    if($LASTEXITCODE -ne 0){throw "Compose operation failed: $Action"}
} finally {
    Pop-Location
    $env:LOCAL_GITLAB_INITIAL_PASSWORD=$null
    $env:DELIVERY_TOKEN_KEY=$null
    $env:DELIVERY_DB_PASSWORD=$null
}
