# Registra o Monitoramento de Serviços como tarefa agendada que inicia junto com o Windows (conta SYSTEM).
# Execute em um PowerShell como Administrador, a partir da pasta do projeto na VM:
#   powershell -ExecutionPolicy Bypass -File .\deploy\instalar-tarefa-windows.ps1 -Port 3001 -Senha "SENHA"
# -AdminToken (ou -Senha) é a senha da tela de login do painel.
param(
  [int]$Port = 3001,
  # "*" libera qualquer destino; para restringir, passe redes CIDR, ex.: "172.16.0.0/12,8.8.8.8/32"
  [string]$AllowedNetworks = "*",
  [Alias("Senha")][string]$AdminToken = "",
  [string]$TaskName = "MonitorPing"
)
$ErrorActionPreference = "Stop"

$appDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$node = (Get-Command node).Source
$dataDir = Join-Path $appDir "data"
New-Item -ItemType Directory -Force $dataDir | Out-Null

# Script de inicialização com as variáveis de ambiente; a saída vai para data\monitor.log
$startCmd = Join-Path $appDir "deploy\iniciar.cmd"
$lines = @(
  "@echo off",
  "cd /d `"$appDir`"",
  "set PORT=$Port",
  "set HOST=0.0.0.0",
  "set DB_PATH=$dataDir\monitor.db",
  "set ALLOWED_NETWORKS=$AllowedNetworks"
)
if ($AdminToken) {
  # set "VAR=valor" protege & | < > ; o % precisa ser dobrado dentro de um .cmd
  $lines += "set `"PANEL_PASSWORD=$($AdminToken.Replace('%', '%%'))`""
} else {
  Write-Warning "Sem -AdminToken: o painel fica aberto, sem tela de login."
}
# Se o Node cair por qualquer motivo, registra no log e sobe de novo em 10 s.
$lines += ":inicio"
$lines += "`"$node`" src\index.js >> `"$dataDir\monitor.log`" 2>&1"
$lines += "echo %date% %time% [monitor-ping] processo encerrou (codigo %errorlevel%), reiniciando em 10 s >> `"$dataDir\monitor.log`""
$lines += "ping -n 11 127.0.0.1 > nul"
$lines += "goto inicio"
Set-Content -Path $startCmd -Value $lines -Encoding ASCII

$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$startCmd`"" -WorkingDirectory $appDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Force | Out-Null
Write-Host "Tarefa '$TaskName' registrada. Para iniciar agora: Start-ScheduledTask -TaskName $TaskName"
Write-Host "Libere a porta no firewall apenas para a rede da TI, por exemplo:"
Write-Host "  New-NetFirewallRule -DisplayName 'Monitoramento de Servicos' -Direction Inbound -Protocol TCP -LocalPort $Port -RemoteAddress 172.16.0.0/12 -Action Allow"
