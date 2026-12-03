# WhatsApp AI Project Observer

Backend único em Node.js/TypeScript para observar conversas permitidas, persistir as mensagens no PostgreSQL, agrupá-las com debounce e manter demandas sincronizadas com Linear. A análise do repositório é um job separado executado pelo Command Code em um snapshot somente de leitura.

O serviço nunca envia mensagens pelo WhatsApp. Mensagens do operador entram no mesmo lote das mensagens do contato. Um lote tem visão fixa; mensagens recebidas durante o processamento ficam em outro lote.

## Ambiente de deploy

A aplicação roda como um único processo Node.js/TypeScript, gerenciado por PM2. Configure `DATABASE_URL` para um banco PostgreSQL exclusivo da aplicação, de preferência acessível apenas localmente. Um Nginx existente pode encaminhar tráfego HTTPS para a porta local do backend. O projeto não exige container nem Docker Compose para a aplicação.

Reutilize os serviços já disponíveis no host. Confira os caminhos, portas e nomes efetivos no momento do deploy; não exponha publicamente a porta do banco.

## Desenvolvimento local

Requisitos: Linux, Bubblewrap (`bwrap` no PATH), Node.js 22 ou mais recente e um PostgreSQL de desenvolvimento. As dependências são Fastify, `pg`, `dotenv` e TypeScript/tsx.

```sh
npm ci
cp .env.example .env
```

Preencha `.env`, configure um `DATABASE_URL` local, credenciais administrativas fortes, o webhook e as integrações disponíveis. `OPENAI_API_KEY` é necessária para áudio e vídeo. `REPOSITORY_ROOTS` deve conter apenas diretórios autorizados para análise.

```sh
npm run dev
```

O servidor aplica o schema idempotente na inicialização. O worker fica no mesmo processo. A interpretação das conversas e a análise dos repositórios usam o Command Code autenticado, fixado em `z-ai/glm-5.3-flash` com effort `high`. O processo verifica a autenticação e a disponibilidade do Bubblewrap antes de liberar lotes. Não há fallback automático de provedor ou modelo. A transcrição de áudios usa a API da OpenAI com `gpt-transcribe`; configure `OPENAI_API_KEY` no painel ou no `.env`. Os arquivos de áudio são enviados à OpenAI para transcrição em português.

Comandos de verificação local:

```sh
npm run typecheck
npm test
npm run build
```

Os testes locais cobrem cálculo de debounce, limite do lote, backoff, normalização de eventos Evolution/WAHA, mensagens próprias e de grupos, áudio e vídeo, HMAC, criação/edição e reconciliação de issue via Linear mockado, além da execução read-only dos jobs de análise contra CLIs de teste e rejeição de symlink para fora do repositório.

### Validar o fluxo local com PostgreSQL

Os testes de fluxo usam um PostgreSQL local real, CLIs de fixture de Command Code e Codex e o endpoint GraphQL do Linear mockado. O fluxo valida criação/edição do card, webhook duplicado, mensagem própria durante uma interpretação em andamento e recuperação de lote após reinício. Os testes adicionais cobrem debounce, duplicatas que não prolongam o lote, isolamento entre conversas, mensagens fora de ordem, limite máximo de espera, abertura do próximo lote ao atingir a capacidade, preservação de mídia após falha e retry de vídeo sem repetir uma transcrição já persistida.

Use um banco local exclusivo. Se já existir PostgreSQL local, crie nele um banco de teste separado e use a URL abaixo ajustada. Se não houver, este container descartável é opcional e restrito ao loopback:

```sh
docker run --name whatsapp-ai-project-observer-local-postgres --detach \
  --publish 127.0.0.1:55432:5432 \
  --env POSTGRES_DB=observer_test \
  --env POSTGRES_USER=observer_test \
  --env POSTGRES_PASSWORD="$OBSERVER_TEST_PASSWORD" \
  postgres:16-alpine
```

Gere uma senha local e defina a URL do banco de teste antes de iniciar o container:

```sh
export OBSERVER_TEST_PASSWORD="$(openssl rand -hex 24)"
export TEST_DATABASE_URL="postgresql://observer_test:${OBSERVER_TEST_PASSWORD}@127.0.0.1:55432/observer_test"
```

Rode o container e os testes, mantendo o banco local disponível para próximos testes:

```sh
# Execute o comando docker run acima depois de definir a senha.
TEST_DATABASE_URL="$TEST_DATABASE_URL" npm run test:flow
```

Os testes removem os registros temporários que criam. O container não publica a porta fora do loopback; mantenha-o ativo para próximos testes.

### Avaliação comportamental com Luna e GLM 5.3 Flash

O comando `npm run eval` usa o provedor padrão do backend: Command Code com GLM 5.3 Flash, normalização limitada e uma nova tentativa. `eval:luna` seleciona explicitamente o caminho Codex Luna para comparação, sem usar chave OpenAI API. O eval GLM usa o Command Code autenticado (`cmd login` ou `COMMAND_CODE_API_KEY`) com `z-ai/glm-5.3-flash`. Os sete casos JSON em `scripts/eval-cases/` cobrem tópicos independentes, origem da conversa, cards concluídos, identidade de demandas e separação entre andamento e requisitos. Os exemplos são sintéticos e não fazem chamadas ao WhatsApp, ao banco nem ao Linear.

```sh
npm run eval
npm run eval:luna
npm run eval:luna -- --runs 3
npm run eval:luna -- --case "remoção"
npm run eval:luna -- --runs 3 --output eval-results/luna-reaffirmation.json
npm run eval:glm -- --effort high --recovery --runs 3 --output eval-results/glm-reaffirmation-high.json
npm run eval:compare -- eval-results/luna-reaffirmation.json eval-results/glm-reaffirmation-high.json eval-results/comparison-reaffirmation.json
```

Cada comando consome o uso do respectivo provedor autenticado. Os modelos são passados explicitamente, sem fallback. O eval GLM fixa `--effort high` por padrão, sem herdar o effort pessoal do CLI; `--effort low|high|max` permite outra medição e o relatório registra a escolha. O Luna mantém o effort padrão do Codex com `--ignore-user-config`. O GLM roda em um diretório temporário, com HOME temporário e autenticação copiada apenas para aquela execução, sem persistir sessão, sem skills ou mods pessoais. Um mod próprio remove todas as ferramentas da interpretação e anexa os quadros diretamente ao pedido. O Bubblewrap torna o filesystem read-only, exceto o diretório temporário de execução. Cada tentativa de interpretação tem uma única rodada. Uma execução que use ferramentas ou não confirme o modelo esperado é reprovada. `COMMAND_CODE_CLI` permite configurar outro caminho para `cmd`.

Os dois caminhos compartilham as instruções do interpretador, o contexto dos casos, a validação da aplicação e as regras de aprovação. No Luna, o schema é enviado pela opção de saída estruturada do Codex; no GLM, ele é incluído no prompt, pois `--output-format json` do Command Code é um envelope NDJSON e o JSON da interpretação vem em `finalText`. O adaptador GLM aceita JSON direto ou um único bloco Markdown JSON completo, sem texto adicional, e registra esse formato junto do texto bruto. Sem `--recovery`, respostas inválidas são reprovadas sem reparo nem nova tentativa. Assim, a comparação mede modelo e CLI juntos, incluindo essa diferença de formato. O backend usa esse mesmo adaptador Command Code com recuperação habilitada. O eval comportamental cobre texto; vídeo e análise de repositório têm testes separados.

A saída mostra o resultado e o tempo de cada caso, os motivos de falha e a taxa de acerto agregada. `--runs` repete todos os casos, entre 1 e 20 vezes. `--case` roda só os casos cujo nome contém o texto informado. Cada caso vale um ponto e só passa quando cumpre todas as suas verificações; ações extras de criação/edição/cancelamento também reprovam o caso. Uma falha ou erro de execução retorna código 1, mas os casos seguintes continuam.

Com `--recovery`, o GLM valida primeiro e normaliza somente `decision: null` para string vazia em ações `new`, `update`, `cancel` ou `ignore`. Não altera IDs, relações, requisitos nem ações. Se a resposta continuar inválida, permite uma única chamada adicional ao mesmo modelo e effort, com contexto original, resposta anterior e erros do validador. O gabarito do eval não entra nesse feedback; uma resposta válida que erre a decisão esperada é reprovada sem retry. Falhas de formato/protocolo e código 8 (limite de rodadas) admitem essa tentativa; autenticação, modelo incorreto e outros erros de execução encerram o caso. Cada chamada mantém o limite de uma rodada; o retry é outra chamada, sem sessão compartilhada. Assim, o orçamento máximo é duas chamadas por caso.

O relatório JSON é salvo após cada caso em `eval-results/` (ou no caminho passado com `--output`), com horários, versão do CLI, hashes do contexto/prompt base/schema, respostas validadas, erros, motivos de reprovação e tempos por chamada. Os tempos incluem a inicialização do CLI e eventuais retries; não representam apenas geração do modelo. Para o GLM, `diagnostics.attempts` guarda a resposta bruta, stderr, código de saída, eventos relevantes, uso, erro, campos normalizados e hash do prompt de cada tentativa, inclusive quando o CLI sai com erro. A pontuação distingue aprovação direta, recuperação por normalização e recuperação por retry. Compare execuções completas com os mesmos hashes e repetições, observando também `protocol` e quantidade de chamadas; sete casos são uma amostra pequena de regressão comportamental.

O controle diagnóstico histórico em `eval-results/glm-policy-control.json` repetiu três vezes o cenário de quatro assuntos com a regra de reafirmação explicitada. Depois desse controle, a regra foi incorporada ao prompt compartilhado: uma reafirmação de demanda ativa com identidade confirmada gera `update` para vincular a evidência atual, mesmo sem requisito novo. Não duplica requisitos nem reabre cards encerrados. Novas medições da suíte completa ficam em `luna-reaffirmation.json` e `glm-reaffirmation-high.json`; compare esses relatórios entre si, pois o hash do prompt mudou em relação às medições anteriores.

## Banco PostgreSQL

No deploy, conecte ao PostgreSQL já disponível no host e crie uma role e um banco exclusivos para a aplicação, com senha própria. Por exemplo, em uma sessão administrativa do `psql`:

```sql
CREATE ROLE whatsapp_observer LOGIN PASSWORD 'substitua-por-uma-senha-forte';
CREATE DATABASE whatsapp_observer OWNER whatsapp_observer;
```

Não rode o SQL se a role ou banco já existirem; confira o estado primeiro. Configure `DATABASE_URL` com o endereço local e a porta corretos do serviço PostgreSQL existente. Não altere os mapeamentos de porta de outros projetos.

## Configuração de integrações

### WhatsApp

Cadastre explicitamente cada conversa autorizada no painel `/admin`. Depois de conectar a conta WAHA, carregue os contatos/grupos, escolha a conversa e selecione um ou mais projetos relacionados; o JID continua editável para entrada manual e para Evolution. Vínculos existentes podem ser editados pela lista de conversas. A seleção no painel apenas concede monitoramento após salvar; eventos de outras conversas são descartados. O webhook só persiste a mensagem e agenda o lote; não chama o modelo durante a requisição.

- Evolution: configure `EVOLUTION_WEBHOOK_TOKEN` e envie os eventos `MESSAGES_UPSERT` e `SEND_MESSAGE` para `/webhooks/evolution/<token>`. Para mídia, configure a integração para incluir base64 (`webhookBase64`) ou forneça `EVOLUTION_API_URL` e chave de API compatíveis com um endpoint `/api/files/...`.
- WAHA: o projeto usa uma instância própria em `127.0.0.1:3201`. O painel inicia a sessão `observer`, configura `message.any` com assinatura HMAC e mostra o QR/status. O Observer acessa a API pelo loopback e usa chave; mantenha a porta 3201 bloqueada para conexões externas no firewall. Mensagens não monitoradas são descartadas pelo Observer. Para baixar áudio ou vídeo sem base64, o processo usa a API local autenticada.

Para conectar um número, abra `/admin`, selecione **Conectar número do WhatsApp** e escaneie o QR em WhatsApp → Dispositivos conectados. O estado da conexão e o nome/número da conta são atualizados pelo painel. A sessão fica persistida no volume `/home/ubuntu/.local/share/whatsapp-observer/waha-sessions`, inclusive após reiniciar o container. A sessão habilita o armazenamento NOWEB com sincronização histórica limitada; isso é necessário para listar contatos e grupos e não deve ser alterado depois do pareamento.

Na VPS ARM64, a instância usa `devlikeapro/waha:noweb-arm-2026.10.1`, uma versão fixada do engine NOWEB. Ela roda em container Docker separado, com `--network host`, mas o servidor WAHA está configurado para escutar somente em `127.0.0.1:3201`; não publique a porta na Internet nem altere o container WAHA de outros projetos. A API key de WAHA fica hasheada no arquivo de ambiente do container; o Observer guarda a chave correspondente em `.env`, com permissões restritas.

Áudio e vídeo sem base64 ficam preservados como mídia pendente/falha e o lote não é apagado.

### Interpretação com Command Code e GLM

Instale o Command Code (`npm i -g command-code`) e autentique com `cmd login` no mesmo usuário do PM2, ou configure `COMMAND_CODE_API_KEY` no ambiente privado do processo. Instale também Bubblewrap e confirme `bwrap --version`. Configure `COMMAND_CODE_CLI` se o CLI não estiver no PATH do usuário do serviço.

O padrão é `AI_PROVIDER=commandcode`, `COMMAND_CODE_MODEL=z-ai/glm-5.3-flash` e `COMMAND_CODE_EFFORT=high`. A aplicação verifica `cmd status` e executa o CLI em modo não interativo, com HOME temporário, sem sessões, ferramentas de interpretação ou configurações pessoais. O filesystem fica read-only por Bubblewrap; arquivos temporários e credenciais copiadas são apagados ao concluir. O resultado precisa confirmar o modelo esperado e passar pela validação da aplicação. Não há fallback automático.

A saída aceita JSON direto ou um único bloco Markdown JSON. Quando necessário, normaliza apenas `decision: null` para string vazia em ações que não sejam `decision`. Uma resposta inválida pode ser refeita uma única vez com feedback do validador; o gabarito do eval não participa e IDs/relações não são reescritos pelo adaptador. Falhas preservam o lote para retry pelo worker.

`AI_INTERPRETATION_TIMEOUT_MS` limita cada tentativa (padrão: 240 segundos). `AI_ANALYSIS_TIMEOUT_MS`, `AI_ANALYSIS_MAX_ATTEMPTS` e `AI_ANALYSIS_CONCURRENCY` controlam os jobs de análise. Os antigos nomes `CODEX_*` de timeout/fila são aceitos como compatibilidade. Para selecionar Luna deliberadamente, use `AI_PROVIDER=codex`, instale/autentique o Codex e configure `CODEX_CLI` e `CODEX_MODEL=gpt-6-luna`. Os comandos `eval:luna` e `eval:glm` permitem comparação explícita entre caminhos.

Defina `OPERATOR_NAME` com o nome real do Operador, como aparece nas conversas, para o interpretador não atribuir a ele pedidos do Cliente; nos cards ele é sempre chamado de Operador. A chave OpenAI é usada somente para transcrição e não é passada ao Command Code.

### Transcrição de áudio pela OpenAI

Configure `OPENAI_API_KEY` no painel, em **Transcrição de áudio com OpenAI**, ou no `.env`. O modelo padrão é `gpt-transcribe` (`OPENAI_TRANSCRIPTION_MODEL`), com dica de idioma português (`pt`). Áudios compatíveis são enviados como recebidos; formatos não aceitos pela API são convertidos para WAV com `ffmpeg`. Se faltar a chave ou a transcrição falhar, o lote registra erro e mantém o áudio armazenado para retry. O limite é controlado por `MAX_AUDIO_BYTES` e o timeout por `OPENAI_TRANSCRIPTION_TIMEOUT_MS`.

### Análise de vídeo

Vídeos passam pelo mesmo worker assíncrono: `ffprobe` verifica faixa e duração; `ffmpeg` extrai a faixa de áudio para transcrição pela OpenAI e amostra quadros em intervalos regulares; o Command Code recebe a transcrição e as imagens com seus timestamps junto do contexto do lote. O GLM analisa quadros estáticos, não o arquivo de vídeo bruto. A amostragem é limitada para controlar tempo e custo, então movimentos muito rápidos entre quadros podem não aparecer na análise.

Os limites padrão são 50 MB por vídeo, 180 segundos, até 6 quadros por vídeo e 12 quadros por lote. Ajuste `MAX_VIDEO_BYTES`, `VIDEO_MAX_DURATION_SECONDS`, `VIDEO_MAX_FRAMES_PER_MESSAGE`, `VIDEO_MAX_FRAMES_PER_BATCH` e `VIDEO_PROCESSING_TIMEOUT_MS` conforme a capacidade da máquina. `ffprobe` vem no pacote `ffmpeg`; se o executável tiver outro caminho, configure `FFPROBE_CLI`. Legenda, fala transcrita e quadros visuais são enviados juntos ao `z-ai/glm-5.3-flash` pelo Command Code. Os quadros temporários são apagados após a interpretação. O vídeo bruto fica no PostgreSQL até os cards vinculados receberem sua evidência; mensagens sem demanda vinculada são limpas ao concluir o lote.

### Evidências de mídia nos cards

Áudios, vídeos, imagens e documentos citados como evidência de uma demanda são enviados ao armazenamento privado do Linear e anexados ao card como recursos. O vínculo entre demanda e mensagem é persistido; falhas são retentadas junto da sincronização Linear e não criam anexos duplicados. Os bytes originais são removidos do PostgreSQL depois que todos os cards vinculados confirmam o anexo. Se o envio não for concluído dentro de `MESSAGE_RETENTION_DAYS`, os bytes são removidos pela política de retenção e o registro fica marcado como expirado. Limites padrão: 25 MB para áudio e mídia genérica, 50 MB para vídeo; configure com `MAX_AUDIO_BYTES`, `MAX_MEDIA_BYTES` e `MAX_VIDEO_BYTES`. No WAHA, habilite o download de mídia para os eventos (`WAHA_EVENTS_DOWNLOAD_MEDIA=true`). Se usar armazenamento S3 no WAHA, configure `WAHA_S3_PROXY_FILES=true` para que os arquivos sejam baixados pela API autenticada configurada em `WAHA_API_URL`.

### Linear

Configure ou troque `LINEAR_API_KEY` diretamente no painel, em **Configuração do Linear**. A chave é gravada no `.env` com modo privado, nunca é exibida novamente e o processo PM2 reinicia após salvar. No desenvolvimento local, reinicie o processo manualmente depois de alterar a chave. Para cada projeto, preencha `linear_team_id` e, quando desejado, `linear_project_id` no cadastro/edição de projeto. A issue inclui um marcador interno determinístico usado na reconciliação após timeout; atualizações e retries mantêm o mesmo vínculo.

Issues novas são criadas explicitamente em **Backlog**. Atualizações de refinamento preservam a coluna escolhida no Linear; a descrição não repete um status interno, então a coluna do Linear é a única fonte do status de trabalho.

Demandas aparecem no Linear assim que identificadas, mesmo quando ainda faltam detalhes. Esses cards recebem a label `Aguardando contexto` e listam as dúvidas pendentes; quando a conversa esclarece o suficiente, o mesmo card é atualizado e a label é removida. A análise técnica continua aguardando a demanda ficar pronta. Antes de aplicar cada ação, o interpretador também precisa confirmar relação direta entre o assunto e o projeto; o vínculo da conversa, sozinho, não define o projeto do assunto.

Ao sincronizar uma demanda, o serviço aplica as labels `Tipo: Funcionalidade`, `Tipo: Bug`, `Tipo: Melhoria` ou `Tipo: Alteração`, além de `Aguardando contexto` quando a demanda ainda precisa de detalhes. O card é associado ao projeto do Linear configurado, sem criar uma label de projeto. Em refinamentos, o serviço remove antigas labels `Projeto: ...` criadas por versões anteriores e preserva as demais labels adicionadas manualmente.

Os cards usam um modelo editorial curto: objetivo/escopo, requisitos confirmados, dúvidas pendentes, contexto/decisões e, quando houver, andamento recente. Atualizações alteram requisitos e dúvidas por adição ou remoção explícita; o interpretador recebe cada item com um identificador (R1, R2… e Q1, Q2…) e remove pelo identificador, não pelo texto; as últimas três notas de andamento ficam em seção própria. Relações incertas criam um card separado, registram uma relação `related` no Linear quando os dois cards existem e incluem o motivo no card novo. Seções opcionais sem conteúdo são omitidas. O agente registra pedidos e decisões sem propor soluções de implementação nem criar critérios de aceite. O sistema limita o título a 140 caracteres, o resumo a 1.800, os requisitos a 8 e as dúvidas a 4. A análise técnica é factual: descreve o estado atual comprovado no repositório, arquivos envolvidos, evidências observadas e lacunas ou riscos existentes, sem recomendações, plano ou testes propostos.

O worker consulta os estados dos cards do Linear a cada `LINEAR_STATE_SYNC_INTERVAL_MS` (padrão de 10 minutos). Cards concluídos, cancelados, duplicados ou removidos no Linear não entram nos candidatos para atualização. Se o interpretador ainda assim apontar um card encerrado e trouxer um pedido novo, o Observer cria outro card com relação `related` ao encerrado.

Cada ação do interpretador é aplicada separadamente. Uma ação que não pode ser aplicada (identificador inexistente, confiança baixa, projeto ou card fora do contexto, sem evidência) é descartada e registrada em **Erros** no painel, com o lote e o card; as demais ações do lote continuam. Quando um card atinge o limite de 8 requisitos ou 4 dúvidas, os itens que não couberam também aparecem nesse registro. Duas ações para o mesmo card no mesmo lote são aplicadas em sequência. A interpretação prioriza até 25 demandas da conversa atual e considera até 10 de outras conversas do mesmo projeto; para comparar identidade, cada candidata pode incluir até três trechos recentes. Mensagens de contexto são limitadas por `RECENT_CONTEXT_HOURS` (padrão de 24 horas).

### Análise estática dos repositórios

O worker verifica atualizações no GitHub a cada `REPOSITORY_SYNC_INTERVAL_MS` (padrão: 5 minutos) e antes de cada análise. Só aplica fast-forward na branch configurada quando o clone está limpo; alterações locais, divergências ou falhas de acesso ficam registradas e não são sobrescritas. Quando o caminho contém vários repositórios Git em pastas diretas, cria um snapshot separado de cada um via `git archive` e registra os commits considerados. `REPOSITORY_ROOTS` é obrigatório para cadastrar repositórios.

O Command Code recebe somente ferramentas próprias para listar arquivos, ler trechos e buscar texto literal dentro do snapshot. Não recebe shell nem ferramentas de escrita; as ferramentas rejeitam caminhos fora da lista autorizada e o Bubblewrap protege o filesystem contra gravação. Symlinks que saiam do snapshot são rejeitados antes da execução. A leitura limita cada arquivo a 512 KiB, cada trecho a 400 linhas e cada busca a 100 resultados; snapshots têm até 30 mil arquivos. A análise permite até 30 rodadas de leitura e registra lacunas quando não consegue confirmar algo. O modelo continua fixo em GLM 5.3 Flash com effort high.

### WAHA próprio na VPS

Use uma instância separada daquelas pertencentes a outros projetos. Esta VPS usa host networking para que o webhook WAHA alcance o backend em `127.0.0.1:3105`; a API WAHA escuta em wildcard nesta imagem, portanto a firewall do host precisa rejeitar conexões de entrada na porta 3201. Não adicione uma regra de liberação nem exponha a porta por Nginx. Exemplo para a imagem ARM64 usada nesta VPS, sem Docker Compose:

O WAHA remove arquivos locais após 180 segundos por padrão. O Observer baixa mídias em jobs persistidos assim que as recebe; mantenha uma janela de 24 horas no WAHA para sobreviver a reinícios ou indisponibilidade temporária do worker. O volume abaixo preserva a mídia se o container WAHA reiniciar, e o próprio WAHA limpa os arquivos ao fim do prazo.

```sh
docker run --detach --name whatsapp-observer-waha \
  --restart unless-stopped --network host --memory 2g --cpus 1 \
  --env WHATSAPP_FILES_LIFETIME=86400 \
  --env-file /home/ubuntu/.config/whatsapp-observer/waha.env \
  --volume /home/ubuntu/.local/share/whatsapp-observer/waha-sessions:/app/.sessions \
  --volume /home/ubuntu/.local/share/whatsapp-observer/waha-media:/tmp/whatsapp-files \
  devlikeapro/waha:noweb-arm-2026.10.1
```

O arquivo privado `waha.env` define a URL-base local, `WHATSAPP_API_PORT=3201`, `WHATSAPP_DEFAULT_ENGINE=NOWEB`, uma `WAHA_API_KEY` em formato SHA-512, desativa Dashboard/Swagger e mantém o QR fora dos logs. `WHATSAPP_API_HOSTNAME` compõe URLs do WAHA, mas nesta imagem não restringe o endereço de bind do servidor. No `.env` do Observer, configure `WAHA_API_URL=http://127.0.0.1:3201`, a chave original em `WAHA_API_KEY`, `WAHA_HMAC_KEY` e `WAHA_SESSION=observer`. O painel cria/atualiza a sessão e a assinatura do webhook ao iniciar o pareamento.

## Debounce, sequência e recuperação

Padrões iniciais configuráveis no `.env`:

- Silêncio: `BATCH_IDLE_MS=90000`.
- Espera máxima desde a primeira mensagem: `BATCH_MAX_WAIT_MS=300000`.
- Limite: `BATCH_MAX_MESSAGES=30`.
- Concorrência entre conversas: `MAX_PARALLEL_BATCHES=2`.

O lote pendente, suas mensagens, datas, estado, tentativas, erros e agendamento ficam no PostgreSQL. Cada conversa tem apenas um lote em execução. Uma nova mensagem durante a análise fica no próximo lote; processos podem executar em paralelo para conversas diferentes. Lotes falhos em estado terminal ficam visíveis, mas não bloqueiam os posteriores. Um retry manual é recusado quando um lote posterior já foi processado, para não inverter a sequência.

Mídias com URL são enfileiradas para download assim que o webhook é persistido. O worker salva os bytes no PostgreSQL antes da interpretação e recupera downloads interrompidos após reiniciar. O prazo máximo do lote também é respeitado quando a fila atrasa.

`MESSAGE_RETENTION_DAYS` controla o conteúdo bruto. Mensagens antigas sem vínculo a demandas são excluídas; mensagens citadas por demandas mantêm seus IDs de evidência, mas texto, transcrição, mídia e dados do remetente são apagados. Demandas consolidadas, resumos e issues do Linear permanecem para acompanhar o trabalho.

## Deploy manual na VPS

1. Clone o projeto em um diretório dedicado, por exemplo `/home/ubuntu/whatsapp-ai-project-observer`; não coloque `.env` no Git.
2. Carregue NVM no shell, instale deps, preencha `.env`, compile e crie a pasta de logs:

   ```sh
   source ~/.nvm/nvm.sh
   npm ci
   cp .env.example .env
   # editar .env com credenciais e caminhos reais
   npm run build
   mkdir -p logs
   ```

3. Verifique `pm2 status` e os serviços atuais. Inicie apenas este ecosystem:

   ```sh
   pm2 start ecosystem.config.cjs
   pm2 status
   pm2 logs whatsapp-observer
   pm2 restart whatsapp-observer
   ```

   `pm2 save` persiste a lista inteira de processos do PM2 daquele usuário. Antes de executá-lo, confirme que os processos existentes que devem voltar após reboot estão presentes na lista; ele não salva somente este app.

4. Configure Nginx como reverse proxy para `127.0.0.1:3105`, TLS HTTPS e limite de corpo adequado ao maior valor entre `MAX_AUDIO_BYTES`, `MAX_VIDEO_BYTES` e `MAX_MEDIA_BYTES`. Proteja `/admin` com a autenticação do app. O token Evolution faz parte do caminho e deve ser excluído dos access logs Nginx (ou troque a validação para header em um ajuste futuro); não encaminhe a porta da API diretamente à Internet.

Exemplo de configuração de proxy para adaptar ao server block TLS já existente:

```nginx
location /webhooks/evolution/ {
    access_log off;
    client_max_body_size 80m;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_pass http://127.0.0.1:3105;
}

location / {
    client_max_body_size 80m;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_pass http://127.0.0.1:3105;
}
```

Valide o Nginx com o usuário administrativo que pode ler os certificados e recarregue somente depois da validação; não substitua o arquivo nem reinicie aplicações existentes sem revisar o server block efetivo.

## Painel e endpoints

- `/admin`: interface autenticada para projetos, conversas, demandas, lotes, erros e retries.
- `/health`: disponibilidade básica do processo/banco e estado da validação do modelo.
- `/webhooks/evolution/:token` e `/webhooks/evolution/:token/:event`.
- `/webhooks/waha` com HMAC-SHA512 do corpo bruto.

Projetos e contatos são configurados no painel. Ao salvar um projeto, o caminho é resolvido e validado dentro de `REPOSITORY_ROOTS`; isso impede cadastrar caminhos que saiam das raízes permitidas.

## Limitações que dependem de credenciais/ambiente de deploy

- O Linear, as credenciais do provedor WhatsApp e os projetos/conversas observados precisam ser configurados no ambiente de deploy. O painel e `/health` mostram o status do provedor de IA; o acesso ao GLM é confirmado na primeira interpretação real, sem fallback.
- Configure o provedor WhatsApp e os eventos que sua instalação envia; Evolution e WAHA têm parsers próprios.
- O download de áudio/vídeo de uma URL do provedor só aceita o caminho `/api/files/...` e exige que o processo alcance a API configurada.
- Os testes de fluxo com PostgreSQL exigem `TEST_DATABASE_URL`; as avaliações Luna e GLM usam sete cenários sintéticos e a conta autenticada do respectivo CLI.
