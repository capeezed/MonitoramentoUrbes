# Vigia do Monitoramento de Serviços
#
# Roda em OUTRO computador (não na VM do monitor) e avisa pelo Telegram / Teams / webhook
# quando o monitor para de responder, e de novo quando ele volta.
#
# Instalar (PowerShell como administrador, na pasta deste arquivo):
#   powershell -ExecutionPolicy Bypass -File .\vigia-monitor.ps1 -Instalar -Url http://172.16.8.18:3001/api/health -TelegramToken "TOKEN" -TelegramChatId "-100..."
#   (use -TeamsUrl "..." e/ou -WebhookUrl "..." no lugar ou junto do Telegram)
# Testar o envio depois de instalar:
#   powershell -ExecutionPolicy Bypass -File "$env:ProgramData\VigiaMonitor\vigia-monitor.ps1" -Testar
# Remover:
#   Unregister-ScheduledTask -TaskName VigiaMonitor -Confirm:$false
param(
  [switch]$Instalar,
  [switch]$Testar,
  [string]$Url = "http://172.16.8.18:3001/api/health",
  [string]$TelegramToken = "",
  [string]$TelegramChatId = "",
  [string]$TeamsUrl = "",
  [string]$WebhookUrl = "",
  [int]$Falhas = 2,          # verificações seguidas com erro antes de alertar
  [int]$IntervaloMinutos = 2,
  [string]$Pasta = (Join-Path $env:ProgramData "VigiaMonitor")  # onde ficam configuração, estado e log
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$dir = $Pasta
$configPath = Join-Path $dir "config.json"
$statePath = Join-Path $dir "estado.json"
$logPath = Join-Path $dir "vigia.log"

function Write-Log($msg) {
  $line = "$(Get-Date -Format 'dd/MM/yyyy HH:mm:ss') $msg"
  Add-Content -Path $logPath -Value $line -Encoding UTF8
  Write-Host $line
}

function Send-Json($uri, $obj) {
  $json = $obj | ConvertTo-Json -Depth 10 -Compress
  # PowerShell 5.1 envia texto como ISO-8859-1; mandar bytes UTF-8 preserva acentos e emojis.
  Invoke-RestMethod -Method Post -Uri $uri -ContentType "application/json; charset=utf-8" `
    -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 15 | Out-Null
}

function Send-Alerta($cfg, $titulo, $linhas) {
  $texto = (@($titulo) + $linhas) -join "`n"
  $enviados = 0
  if ($cfg.TelegramToken -and $cfg.TelegramChatId) {
    try {
      Send-Json "https://api.telegram.org/bot$($cfg.TelegramToken)/sendMessage" @{ chat_id = $cfg.TelegramChatId; text = $texto }
      $enviados++
    } catch { Write-Log "Falha ao enviar para o Telegram: $($_.Exception.Message.Replace($cfg.TelegramToken, '***'))" }
  }
  if ($cfg.TeamsUrl) {
    try {
      $facts = @($linhas | ForEach-Object { $p = $_ -split ': ', 2; @{ title = $p[0]; value = $(if ($p.Count -gt 1) { $p[1] } else { '' }) } })
      Send-Json $cfg.TeamsUrl @{
        type = "message"
        attachments = @(@{
          contentType = "application/vnd.microsoft.card.adaptive"
          content = @{
            '$schema' = "http://adaptivecards.io/schemas/adaptive-card.json"; type = "AdaptiveCard"; version = "1.4"
            body = @(
              @{ type = "TextBlock"; text = $titulo; weight = "Bolder"; size = "Medium"; wrap = $true },
              @{ type = "FactSet"; facts = $facts }
            )
          }
        })
      }
      $enviados++
    } catch { Write-Log "Falha ao enviar para o Teams: $($_.Exception.Message)" }
  }
  if ($cfg.WebhookUrl) {
    try {
      Send-Json $cfg.WebhookUrl @{ text = $texto; content = $texto; event = "vigia" }
      $enviados++
    } catch { Write-Log "Falha ao enviar para o webhook: $($_.Exception.Message)" }
  }
  return $enviados
}

# ---------- Instalação ----------
if ($Instalar) {
  if (-not ($TelegramToken -and $TelegramChatId) -and -not $TeamsUrl -and -not $WebhookUrl) {
    throw "Informe pelo menos um canal: -TelegramToken e -TelegramChatId, -TeamsUrl ou -WebhookUrl."
  }
  New-Item -ItemType Directory -Force $dir | Out-Null
  # Só administradores e SYSTEM leem a pasta (o arquivo de configuração tem o token).
  icacls $dir /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" | Out-Null
  @{
    Url = $Url; TelegramToken = $TelegramToken; TelegramChatId = $TelegramChatId
    TeamsUrl = $TeamsUrl; WebhookUrl = $WebhookUrl; Falhas = $Falhas
  } | ConvertTo-Json | Set-Content -Path $configPath -Encoding UTF8
  Copy-Item -Path $PSCommandPath -Destination (Join-Path $dir "vigia-monitor.ps1") -Force

  $script = Join-Path $dir "vigia-monitor.ps1"
  $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$script`""
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $IntervaloMinutos)
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 1)
  $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName "VigiaMonitor" -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Write-Host "Vigia instalado: confere $Url a cada $IntervaloMinutos min e alerta depois de $Falhas falhas seguidas."
  Write-Host "Para testar o envio: powershell -ExecutionPolicy Bypass -File `"$script`" -Testar"
  Write-Host "Log: $logPath"
  exit 0
}

# ---------- Verificação (rodada pela tarefa agendada) ----------
if (-not (Test-Path $configPath)) { throw "Vigia não instalado. Rode com -Instalar primeiro." }
$cfg = Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json

if ($Testar) {
  $n = Send-Alerta $cfg "✅ Teste do vigia do Monitoramento de Serviços" @("Computador: $env:COMPUTERNAME", "Vigiando: $($cfg.Url)")
  Write-Log "Teste enviado para $n canal(is)."
  exit 0
}

$state = @{ falhas = 0; alertado = $false; desde = $null }
if (Test-Path $statePath) {
  $s = Get-Content $statePath -Raw | ConvertFrom-Json
  $state = @{ falhas = [int]$s.falhas; alertado = [bool]$s.alertado; desde = $s.desde }
}

$ok = $false
$erro = ""
try {
  $r = Invoke-WebRequest -Uri $cfg.Url -UseBasicParsing -TimeoutSec 10
  $ok = ($r.StatusCode -eq 200)
  if (-not $ok) { $erro = "HTTP $($r.StatusCode)" }
} catch {
  $erro = $_.Exception.Message
  if ($_.Exception.Response) {
    $code = [int]$_.Exception.Response.StatusCode
    if ($code -eq 503) { $erro = "o monitor está no ar, mas os testes pararam de rodar (HTTP 503)" }
  }
}

if ($ok) {
  if ($state.alertado) {
    $fora = ""
    if ($state.desde) { $fora = [math]::Round(((Get-Date) - [datetime]$state.desde).TotalMinutes) }
    Send-Alerta $cfg "🟢 Monitoramento de Serviços voltou a responder" @("Endereço: $($cfg.Url)", "Ficou fora: cerca de $fora min") | Out-Null
    Write-Log "Monitor voltou a responder."
  }
  $state = @{ falhas = 0; alertado = $false; desde = $null }
} else {
  if ($state.falhas -eq 0) { $state.desde = (Get-Date).ToString("o") }
  $state.falhas++
  Write-Log "Falha $($state.falhas): $erro"
  if ($state.falhas -ge [int]$cfg.Falhas -and -not $state.alertado) {
    $n = Send-Alerta $cfg "🔴 Monitoramento de Serviços FORA DO AR" @(
      "Endereço: $($cfg.Url)",
      "Desde: $(([datetime]$state.desde).ToString('dd/MM/yyyy HH:mm'))",
      "Erro: $erro",
      "Verificado por: $env:COMPUTERNAME"
    )
    if ($n -gt 0) { $state.alertado = $true }
  }
}
$state | ConvertTo-Json | Set-Content -Path $statePath -Encoding UTF8
