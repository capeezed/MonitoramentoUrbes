# Monitoramento de Serviços da Urbes

Painel web interno que mostra à TI quais equipamentos respondem a ping (ICMP) e quando deixaram de responder.
É um projeto independente: tem pasta, processo, porta e banco SQLite próprios, e não altera a aplicação, o banco, a porta nem a configuração do HelpDesk.

- Um único processo Node.js serve o painel e executa os pings em segundo plano.
- Cada equipamento recebe um ping logo após o cadastro e depois a cada 60 s, com timeout de 3 s.
- O painel se atualiza **em tempo real**, sem precisar de F5:
  - O servidor avisa o navegador por Server-Sent Events (`/api/stream`) a cada resultado de ping ou alteração de cadastro.
  - O indicador **Tempo real** no topo mostra que a conexão está ativa.
  - Se a conexão cair, o painel continua se atualizando a cada 30 s e reconecta sozinho.
- Mudanças de status ficam gravadas em SQLite (`data/monitor.db`).

## Requisitos

- **Node.js 22.13 ou mais recente.** O banco usa o módulo `node:sqlite`, que já vem no Node, então não é preciso compilar nada.
- Comando `ping` do sistema: o Windows já tem. No Linux, instale `iputils-ping`. O monitor detecta o sistema e usa os parâmetros certos:
  - Windows: `-n 1 -w 3000`
  - Linux: `-c 1 -W 3`
- Uma porta livre na VM (padrão `3001`).

## Instalação local (desenvolvimento)

```powershell
cd monitor-ping
npm install
npm start
```

Abra `http://localhost:3001`. O banco é criado automaticamente em `data/monitor.db` na primeira execução.
Ele é local à máquina onde o monitor roda: o banco de desenvolvimento **não** deve ser copiado para a VM.

### Configuração (variáveis de ambiente)

| Variável | Padrão | Uso |
|---|---|---|
| `PORT` | `3001` | Porta do painel |
| `HOST` | `0.0.0.0` | Interface de escuta. Use `127.0.0.1` se o painel for publicado por um proxy reverso |
| `DB_PATH` | `./data/monitor.db` | Arquivo SQLite do monitor |
| `ALLOWED_NETWORKS` | redes privadas e loopback | Redes (CIDR, separadas por vírgula) que a TI autoriza monitorar, ex.: `172.16.0.0/12,8.8.8.8/32`. `*` desativa a restrição |
| `PANEL_PASSWORD` | *(vazio)* | Senha da tela de login. Com ela, ver o painel, a lista de IPs e o histórico exige entrar com a senha. Sem ela, o painel fica aberto. **Defina na VM.** O nome antigo `ADMIN_TOKEN` continua aceito |
| `PING_INTERVAL_MS` | `60000` | Intervalo entre pings de cada alvo |
| `PING_TIMEOUT_MS` | `3000` | Tempo limite do ping e da porta TCP |
| `HTTP_TIMEOUT_MS` | `10000` | Tempo limite da verificação de URL |
| `STALE_AFTER_MS` | `120000` | Sem resultado novo por esse tempo, o alvo ativo volta a **Sem dados** |
| `FAIL_THRESHOLD` | `3` | Falhas seguidas para confirmar **Sem resposta** |
| `CHECK_RETENTION_DAYS` | `30` | Por quantos dias guardar o resultado de cada ping. `0` guarda para sempre. Os eventos de mudança de status nunca são apagados |
| `PANEL_REFRESH_MS` | `30000` | Atualização de reserva do painel. O normal é o tempo real |

Exemplo no PowerShell:

```powershell
$env:PORT = "3001"; $env:ALLOWED_NETWORKS = "172.16.0.0/12"; $env:PANEL_PASSWORD = "troque-esta-senha"; npm start
```

## Cadastro de equipamentos pelo painel

1. Clique em **Adicionar equipamento**.
2. Informe **Nome** (ex.: *Gateway*, *Servidor de arquivos*, *Switch da recepção*) e **IP ou hostname**. Cada registro aceita um único endereço.
3. Se quiser, escolha o **Tipo**: Servidor, Equipamento de rede ou Outro.
4. Clique em **Salvar**. O equipamento aparece na hora como **Sem dados**, recebe o primeiro ping e o resultado aparece em alguns segundos.

O servidor valida cada cadastro e mostra uma mensagem clara quando:

- o endereço é inválido ou tem mais de um destino;
- inclui `http://`, uma porta ou uma máscara;
- já está cadastrado;
- o hostname não resolve a partir do monitor;
- o destino está fora de `ALLOWED_NETWORKS`.

### Login

Com `PANEL_PASSWORD` definido, quem abre o painel vê só a tela **Entrar** e precisa da senha do monitor. Sem a senha, ninguém vê os equipamentos, os IPs nem o histórico.

- **Sessão:** depois de entrar, a sessão dura 12 horas. Ela fica em um cookie HttpOnly e continua valendo se o monitor reiniciar.
- **Sair:** o botão **Sair** no topo encerra a sessão.
- **Trocar a senha:** derruba todas as sessões abertas.
- **Tentativas:** depois de 5 senhas erradas seguidas, o mesmo computador fica bloqueado por 1 minuto.
- **Automação:** scripts podem usar a API enviando a senha no cabeçalho `X-Admin-Token`.
- **HTTP sem criptografia:** a senha trafega sem criptografia na rede interna. Se o painel for publicado por um proxy reverso com HTTPS, ela passa a ir protegida.

### Monitorar destinos externos (ex.: DNS do Google)

Por padrão, o cadastro só aceita destinos de `ALLOWED_NETWORKS`. Para monitorar o DNS do Google:

1. Inclua o IP na variável, por exemplo `ALLOWED_NETWORKS=172.16.0.0/12,8.8.8.8/32,8.8.4.4/32`. O script de instalação do Windows usa `*` (qualquer destino) por padrão; passe `-AllowedNetworks` para restringir.
2. Cadastre **8.8.8.8** no painel, com o nome "DNS Google".

O ping para 8.8.8.8 mostra se a VM consegue chegar à internet. Confirme antes, na VM, que o firewall e o proxy da rede permitem a saída de ICMP:

```powershell
ping -n 1 8.8.8.8
```

### Painel em blocos

Cada serviço aparece como um bloco, até 6 por fileira em telas largas (4, 3, 2 ou 1 em telas menores). Clique num contador do topo (Respondendo, Sem resposta, Sem dados, Pausados) para mostrar só os serviços com aquele status; clique de novo ou em "Mostrar todos" para ver tudo. Os que estão com problema aparecem primeiro: **Sem resposta**, depois **Sem dados**, **Respondendo** e **Pausado**. Cada bloco mostra:

- status e tipo de verificação;
- nome e endereço;
- latência atual e horário do último teste;
- um minigráfico da latência na última hora;
- a situação, quando há algo a notar (ex.: "Falha recente (1 de 3)", "Sem resposta desde 12:48").

**Clique num bloco para ver o detalhe do serviço:**

- **Informações:** endereço, verificação, latência atual, média e máxima no período, disponibilidade (% de testes OK e número de falhas), última verificação e último sucesso.
- **Gráfico de latência:** escolha o período (15 min, 1 h, 6 h ou 24 h). Passe o mouse para ler o valor de cada ponto, ou use as setas do teclado com o gráfico em foco. As falhas aparecem como marcas vermelhas na base do gráfico.
- **Histórico só desse serviço:** com ou sem cada teste.
- **Botões:** Editar e Pausar/Reativar.

O gráfico é desenhado pelo próprio painel, sem bibliotecas externas, então funciona mesmo sem internet na VM. No período de 24 h, os testes são agrupados em intervalos (média por intervalo), e os dados vêm do histórico de testes guardado por `CHECK_RETENTION_DAYS`.

Ações no detalhe de cada equipamento:

- **Editar**: altera nome, endereço ou tipo. Ao trocar o endereço, a contagem reinicia e o status fica **Sem dados** até o novo destino ser testado.
- **Pausar / Reativar**: o equipamento pausado aparece como **Pausado**, sai da rotina de ping e mantém o histórico. Ao reativar, recebe um teste novo.
- **Histórico**: filtra o histórico de mudanças desse equipamento.

### Grupos

Botão **Grupos**, no topo do painel:

- **Criar grupo:** digite o nome (ex.: Links, Servidores, PABX, Sistemas) e clique em **Criar grupo**. A lista de serviços já abre para você marcar quem fica no grupo.
- **Serviços:** marque os serviços do grupo e clique em **Salvar serviços do grupo**. Cada serviço fica em um grupo só; marcar aqui tira ele do grupo anterior.
- **Renomear:** edite o nome e tecle Enter.
- **Ordem:** as setas ↑ ↓ mudam a ordem dos grupos no painel.
- **Excluir:** os serviços do grupo ficam em "Sem grupo"; nada é apagado.

**Arrastar e soltar:** no painel, arraste um bloco para outra posição ou para outro grupo (ou "Sem grupo") e solte. Enquanto você arrasta, o espaço onde ele vai entrar se abre e os vizinhos deslizam. Ao soltar, o bloco entra ali com animação e a nova ordem fica salva (vale para todos que abrirem o painel).
- Com o mouse, basta segurar e arrastar; um clique simples continua abrindo o detalhe.
- No celular, segure o bloco por meio segundo antes de arrastar.
- Para cancelar, tecle **Esc** ou solte fora de um grupo.
- Perto da borda da tela, a página rola sozinha. Durante o arraste, aparecem também os grupos vazios e o "Sem grupo".
- Soltando no título de um grupo recolhido, o serviço entra no fim desse grupo.

Os blocos ficam na ordem que você definir: um serviço novo, ou que mudou de grupo pelo formulário, entra no fim. Quem caiu continua fácil de achar: o bloco fica vermelho, o nome do grupo também, e o contador **Sem resposta** do topo filtra só esses.

Também dá para escolher o grupo ao adicionar ou editar um serviço. No painel, cada grupo mostra quantos serviços tem e quantos estão sem resposta, e fica com o nome em vermelho quando algum caiu. Clique no nome do grupo para recolher ou mostrar os blocos (o navegador lembra). Sem nenhum grupo criado, o painel fica como antes.

### Alarme sonoro no computador

Quando um serviço fica **Sem resposta por 1 minuto ou mais** (contado a partir da confirmação da queda), o painel mostra uma faixa vermelha piscando com o nome do serviço e, se o som estiver ligado, toca uma sirene curta a cada 4 segundos.

- **Som ligado/desligado:** botão no topo do painel. A escolha fica salva naquele navegador. Ligue no computador que fica com o painel aberto.
- **Testar alarme:** toca a sirene na hora, mesmo com o som desligado, para conferir volume e caixa de som.
- **Silenciar:** para o som e esconde a faixa para os serviços que estão fora agora. Se outro serviço cair, ou o mesmo voltar e cair de novo, o alarme toca outra vez.
- O navegador só libera áudio depois de um clique na página. Se o painel for reaberto (ex.: após reiniciar o PC), o botão mostra **"Clique para ativar o som"** até alguém clicar em qualquer lugar da página.
- Serviços pausados não disparam o alarme. Sem contato com o servidor do monitor, o alarme não toca (a faixa de "Sem contato" já avisa).
- O som só toca com o painel aberto (pode ficar em segundo plano ou minimizado, mas o computador não pode estar com o volume no mudo).

### Alertas (Telegram, Teams ou webhook)

Botão **Alertas**, no topo do painel. O monitor manda mensagem quando um serviço fica **Sem resposta** e, se marcado, quando ele volta (com o tempo que ficou fora). Preencha um ou mais canais:

- **Telegram:** crie um bot com o @BotFather, adicione o bot ao grupo da equipe e informe o token e o Chat ID do grupo (número negativo, ex.: `-1001234567890`).
- **Microsoft Teams:** no canal, `⋯ › Workflows › "Postar em um canal quando uma solicitação de webhook for recebida"`, e cole a URL gerada.
- **Webhook genérico:** Slack, Google Chat, Discord, Mattermost ou outro sistema. Recebe um POST em JSON com `text` (e `content`, `event`, `service`).

Regras:

- **Só alertar se continuar sem resposta por N min:** evita alerta de serviço que oscila e volta logo. Se voltar antes, não sai mensagem nenhuma.
- **Avisar quando o monitor iniciar:** manda uma mensagem quando o monitor sobe, com o horário do último teste antes de parar. Assim dá para saber que ele caiu e por quanto tempo.

Use **Enviar teste** para conferir. O resultado do último envio aparece na própria janela, e falhas também vão para `data\monitor.log`. Por segurança, o painel nunca mostra de volta o token nem as URLs salvas: para trocar, cole um novo valor; para manter, deixe o campo em branco.

A VM precisa conseguir acessar `api.telegram.org` (Telegram) ou o endereço do Workflow (Teams) pela internet.

### Relatório de disponibilidade

Botão **Relatório**, no topo do painel. Escolha o período (este mês, mês passado, últimos 7 ou 30 dias, ou datas personalizadas). Para cada serviço, agrupado pelos grupos do painel, o relatório mostra:

- **Disponibilidade:** tempo no ar ÷ tempo monitorado. Não conta o tempo pausado nem o anterior ao cadastro.
- **Quedas, tempo fora e maior queda:** uma queda vai de **Sem resposta** confirmado até o serviço voltar.
- **Latência média e testes (falhas):** só existem para os dias guardados (`CHECK_RETENTION_DAYS`, padrão 30).

**Por grupo:** no campo **Grupo**, escolha **Geral** ou um grupo específico.
- **Geral:** traz o resumo de tudo, a tabela **Comparativo por grupo** (disponibilidade, quedas, tempo fora e o pior serviço de cada grupo) e a lista de todos os serviços, separada por grupo.
- **Um grupo:** o resumo e a lista ficam só com os serviços dele. Clicar no nome de um grupo no comparativo também abre esse relatório.
- O endereço da página guarda o grupo escolhido (ex.: `relatorio.html?grupo=2`), então dá para salvar nos favoritos ou mandar o link.
- A planilha e a impressão saem com o que estiver na tela (o geral ou só o grupo).

A ordem dos serviços segue a do painel. Disponibilidade e quedas vêm dos eventos, que ficam guardados para sempre, então dá para tirar relatório de meses anteriores. **Exportar planilha (CSV)** gera um arquivo que abre direto no Excel em português. **Imprimir / PDF** usa a impressão do navegador.

### Aviso quando o monitor sai do ar

- **No painel:** se o painel perder contato com o servidor, aparece uma faixa vermelha no topo ("Sem contato com o servidor do monitor desde HH:MM") e os blocos ficam esmaecidos. A faixa some sozinha quando o servidor volta.
- **Ao reiniciar:** com a opção **Avisar quando o monitor iniciar**, chega uma mensagem pelos canais de alerta.
- **Vigia externo (recomendado):** se a VM inteira cair, ela não consegue avisar ninguém. O script `deploy\vigia-monitor.ps1` roda em **outro computador** Windows, confere o monitor a cada 2 minutos e alerta pelo Telegram, Teams ou webhook quando ele para (e quando volta). Ele também acusa quando o monitor está no ar mas os testes pararam de rodar. Veja como instalar em [Vigia externo](#vigia-externo-outro-computador).

### Tipos de verificação

Cada cadastro escolhe como será testado:

| Verificação | Quando usar | Conta como OK |
|---|---|---|
| **Ping (ICMP)** | Equipamentos da rede: gateway, switches, servidores, VPN | O host respondeu ao ping |
| **Porta TCP** | Serviços sem página web, como um autorizador, um banco de dados ou RDP. Informe o IP e a porta | A porta aceitou a conexão |
| **URL HTTP/HTTPS** | Sistemas web e APIs. Informe a URL completa | A aplicação respondeu com status abaixo de 500 |

Na verificação de URL:

- Contam como OK o status 200, um redirecionamento para login, 401, 403 e 404, porque a aplicação respondeu. Um erro 5xx, um tempo esgotado ou uma conexão recusada contam como falha.
- O certificado HTTPS não é validado, porque muitos sistemas usam HTTPS direto no IP.

Use a verificação certa para cada caso. O ping só diz que a máquina está ligada: com a API fora do ar, ele continua respondendo. Vários serviços na mesma máquina (portas ou URLs diferentes) podem ser cadastrados separadamente.

Exemplo de cadastro:

| Nome | Verificação | Endereço |
|---|---|---|
| API de Recarga | URL | `https://191.242.202.33:6029/server-sigom/` |
| Autorizador de Transações | Porta TCP | `201.48.152.98`, porta `50063` |
| VPN | Ping | `191.242.203.38` |

### Histórico de pings

O monitor grava o resultado de cada teste no SQLite (horário, OK ou falha, latência ou motivo da falha). O histórico fica no detalhe de cada serviço (clique no bloco), misturado aos eventos.

- A opção **Incluir testes** liga e desliga a exibição dos testes. Desligada, o histórico mostra só as mudanças de status e as ações dos responsáveis.
- O detalhe mostra os 150 registros mais recentes daquele serviço.
- Por padrão, o monitor guarda 30 dias de pings (`CHECK_RETENTION_DAYS`) e apaga os mais antigos automaticamente.
- Volume esperado: com 10 equipamentos, são cerca de 14 mil registros por dia, ou uns 430 mil em 30 dias. Isso dá algumas dezenas de MB no banco.

## Regras de status

| Status | Quando aparece |
|---|---|
| **Respondendo** | O último ping teve resposta. Mostra a latência do último sucesso e o horário da verificação. |
| **Sem resposta** | Três pings consecutivos falharam. Mostra desde quando a falha foi confirmada. |
| **Sem dados** | O alvo aguarda um teste após cadastro, troca de endereço, reativação ou início da aplicação; ou ficou mais de 2 minutos sem resultado. |
| **Pausado** | Fora da rotina de ping. |

- Uma ou duas falhas seguidas mantêm o estado anterior. A falha aparece em **Última verificação**, com a contagem (ex.: “Falha recente (1 de 3)”).
- O monitor registra um evento ao entrar em **Sem resposta** e outro ao **voltar a responder**, sem repetir eventos enquanto o estado não muda.
- O histórico também registra cadastro, edição, pausa e reativação.
- Ao reiniciar, todos os alvos aparecem como **Sem dados** até o próximo teste.
  - Um alvo que já estava em **Sem resposta** antes do reinício e continua sem responder não gera um novo evento de queda: o horário original é mantido.
  - Se ele voltar a responder, o monitor registra o retorno.

## Teste de funcionamento

Testes automatizados das regras de status, da validação e da API:

```powershell
npm test
```

Roteiro manual de validação:

1. **Cadastro.** Cadastre `127.0.0.1` (ou o gateway). Ele aparece como **Sem dados** e passa a **Respondendo** em poucos segundos, com latência e horário.
2. **Validação.**
   - Tente cadastrar o mesmo endereço de novo: aparece o erro *já está cadastrado*.
   - Tente `10.0.0.1, 10.0.0.2` ou `999.1.1.1`: aparece o erro de endereço inválido.
3. **Queda.** Cadastre um IP autorizado que não responde, como um endereço livre da rede.
   - A 1ª e a 2ª falha aparecem em **Última verificação** e o status não muda.
   - Na 3ª falha (cerca de 2 minutos), o status passa a **Sem resposta** e o histórico ganha **um** evento.
   - Para acelerar em desenvolvimento, use `$env:PING_INTERVAL_MS = "5000"`.
4. **Retorno.** Edite esse equipamento para um IP que responde. O status volta a **Sem dados** e depois mostra **Respondendo**. O retorno após uma falha confirmada no mesmo endereço gera **um** evento *Voltou a responder*.
5. **Pausa.** Pause um equipamento: o horário da última verificação para de avançar e o histórico continua visível. Reative: um teste novo é feito.
6. **Reinício.** Pare o processo (Ctrl+C) e inicie de novo. Os cadastros e o histórico continuam, e todos aparecem como **Sem dados** até o novo teste.

Antes do piloto, confirme **a partir da VM** que os destinos aceitam ICMP:

```powershell
ping -n 1 -w 3000 172.16.8.1
```

## Implantação na VM do HelpDesk (etapa manual)

O deploy é manual. Antes, levante:

- o sistema operacional da VM;
- a versão do Node.js (`node -v`, precisa ser ≥ 22.13);
- o gerenciador de processos em uso;
- uma porta livre (ex.: `3001`).

Teste o ping, a partir da VM, para dois ou três destinos autorizados. Use pasta, porta e banco próprios: não reaproveite nada do HelpDesk.

1. Copie a pasta do projeto **sem** `node_modules` e **sem** `data/`. Destinos sugeridos:
   - Linux: `/opt/monitor-ping`
   - Windows: `C:\monitor-ping`
2. Na pasta da VM, instale as dependências: `npm install --omit=dev`.
3. Configure `PORT`, `ALLOWED_NETWORKS` e `PANEL_PASSWORD`. O banco será criado na VM na primeira execução.
4. Configure a inicialização automática.

### Linux (systemd)

```bash
sudo useradd --system --home /opt/monitor-ping monitorping
sudo chown -R monitorping: /opt/monitor-ping
sudo cp deploy/monitor-ping.service /etc/systemd/system/
echo 'PANEL_PASSWORD=troque-esta-senha' | sudo tee /etc/monitor-ping.env && sudo chmod 600 /etc/monitor-ping.env
sudo systemctl daemon-reload
sudo systemctl enable --now monitor-ping
sudo systemctl status monitor-ping
journalctl -u monitor-ping -f
```

Ajuste no `.service` o caminho do `node` (`which node`), a porta e `ALLOWED_NETWORKS`. Se usar PM2, o equivalente é:

```bash
pm2 start src/index.js --name monitor-ping
pm2 save
pm2 startup
```

### Windows (tarefa agendada na inicialização)

Em um PowerShell **como Administrador**, na pasta do projeto:

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\instalar-tarefa-windows.ps1 -Port 3001 -Senha "troque-esta-senha"
```

```powershell
Start-ScheduledTask -TaskName MonitorPing
```

O log fica em `data\monitor.log`. Libere a porta no firewall apenas para a rede da TI. O script mostra o comando `New-NetFirewallRule` sugerido.

### Vigia externo (outro computador)

Em um computador Windows que fique ligado (não a VM do monitor), copie `deploy\vigia-monitor.ps1` e rode em um PowerShell **como Administrador**:

```powershell
powershell -ExecutionPolicy Bypass -File .\vigia-monitor.ps1 -Instalar -Url http://172.16.8.18:3001/api/health -TelegramToken "TOKEN-DO-BOT" -TelegramChatId "-1001234567890"
```

No lugar do Telegram, ou junto com ele, use `-TeamsUrl "..."` e/ou `-WebhookUrl "..."`. Opcionais: `-Falhas 2` (verificações seguidas com erro antes de alertar) e `-IntervaloMinutos 2`.

O script cria a tarefa agendada **VigiaMonitor** (conta SYSTEM) e guarda a configuração em `C:\ProgramData\VigiaMonitor`, pasta que só administradores leem. Para testar o envio:

```powershell
powershell -ExecutionPolicy Bypass -File "$env:ProgramData\VigiaMonitor\vigia-monitor.ps1" -Testar
```

O log fica em `C:\ProgramData\VigiaMonitor\vigia.log`. Para remover: `Unregister-ScheduledTask -TaskName VigiaMonitor -Confirm:$false`.

### Proxy reverso (opcional)

Se a VM já publica o HelpDesk por um proxy reverso, você pode publicar o painel por ele, em um caminho ou nome próprio. Nesse caso, mantenha o monitor local com `HOST=127.0.0.1`. Não altere as regras existentes do HelpDesk.

Para o tempo real funcionar através do proxy, a rota `/api/stream` não pode ter buffer:

- **nginx:** use `proxy_buffering off;` e `proxy_read_timeout 1h;` (o monitor já envia `X-Accel-Buffering: no`).
- **IIS/ARR:** defina `responseBufferLimit="0"`.

### Validar a recuperação

1. Reinicie o processo (`systemctl restart monitor-ping` ou `Stop-ScheduledTask` seguido de `Start-ScheduledTask`).
2. Confira que o painel volta, que o cadastro e o histórico continuam, e que os alvos passam de **Sem dados** ao status atual.
3. Reinicie a VM em uma janela de manutenção e confirme que o monitor sobe sozinho.

## Limitações e próximos passos

- Se a VM parar, o painel e as verificações também param. Use o [vigia externo](#vigia-externo-outro-computador) em outro computador para ser avisado.
- O tempo em que o próprio monitor ficou parado não aparece como queda dos serviços no relatório.
- Alertas por e-mail ainda não existem (só Telegram, Teams e webhook).

## Estrutura

```
src/index.js       inicialização (config, banco, agendador, HTTP)
src/monitor.js     regras de status e agendador de pings
src/pinger.js      execução do ping do sistema operacional
src/validation.js  validação de endereço e redes autorizadas
src/checks.js      verificações por porta TCP e URL HTTP(S)
src/alerts.js      alertas (Telegram, Teams, webhook)
src/report.js      cálculo de disponibilidade do relatório
src/server.js      API e arquivos do painel
src/db.js          esquema e acesso ao SQLite
public/            painel web (HTML, CSS, JS sem dependências)
deploy/            unidade systemd, tarefa agendada no Windows e vigia externo
test/              testes automatizados (node --test)
```
