process.env.AI_PROVIDER = process.env.OBSERVER_FLOW_PROVIDER ?? 'commandcode';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fakeSandbox } from './helpers/fake-sandbox.js';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

test('mocked WhatsApp webhook persists a demand, creates a Linear card, then edits that card after a refinement', {
  skip: !testDatabaseUrl && 'Configure TEST_DATABASE_URL para habilitar o teste PostgreSQL de fluxo.'
}, async () => {
  if (!testDatabaseUrl) return;

  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = testDatabaseUrl;
  process.env.ADMIN_USER = 'test-admin';
  process.env.ADMIN_PASSWORD = 'test-password';
  process.env.EVOLUTION_WEBHOOK_TOKEN = 'test-webhook-token';
  process.env.CODEX_MODEL = 'gpt-6-luna';
  process.env.LINEAR_API_KEY = 'mock-linear-key';
  process.env.REPOSITORY_ROOTS = '/tmp';
  process.env.BATCH_IDLE_MS = '50';
  process.env.BATCH_MAX_WAIT_MS = '120';
  process.env.WORKER_POLL_MS = '25';
  process.env.BATCH_MAX_ATTEMPTS = '1';
  process.env.MAX_PARALLEL_BATCHES = '1';
  process.env.CODEX_CONCURRENCY = '1';
  process.env.CODEX_MAX_ATTEMPTS = '1';
  const originalCodexCli = process.env.CODEX_CLI;
  const originalCodexHome = process.env.CODEX_HOME;
  const fixtureDirectory = await mkdtemp(path.join(tmpdir(), 'observer-flow-codex-'));
  const fakeCodex = path.join(fixtureDirectory, 'codex');
  const releaseFirst = path.join(fixtureDirectory, 'release-first');
  const inputLog = path.join(fixtureDirectory, 'inputs.jsonl');
  await writeFile(fakeCodex, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex test-fixture'); process.exit(0); }
if (args[0] === 'status') { console.log('Authenticated'); process.exit(0); }
const commandMode = args[0] === '-p';
if (commandMode) args.push('--output-schema','fixture','--output-last-message',path.join(process.env.TMPDIR,'result.json'));
if (args[0] === 'login' && args[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }
if ((!commandMode && args[0] !== 'exec') || !args.includes('--output-schema')) {
  console.error('synthetic repository analysis failure'); process.exit(1);
}
if (process.env.OPENAI_API_KEY) { console.error('OPENAI_API_KEY must not reach Codex'); process.exit(2); }
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', async () => {
  try {
    const match = prompt.match(/<contexto_json>\\s*([\\s\\S]*?)\\s*<\\/contexto_json>/);
    if (!match) throw new Error('context JSON absent');
    const context = JSON.parse(match[1]);
    const project = context.projects[0];
    const prior = project.demands[0];
    const filtersDemand = project.demands.find((item) => item.title === 'Exportar relatórios em Excel com filtros') ?? prior;
    const messages = context.batchMessages;
    const update = Boolean(prior && messages.some((item) => item.text.includes('Inclua filtros por data')));
    const makeAction = (message, title, summary, demandContext, requirements, existing = false) => ({
      action: existing ? 'update' : 'new',
      demandId: existing ? prior.id : null,
      demandVersion: existing ? prior.version : null,
      demandRelation: existing ? 'same_existing' : 'new_independent',
      relatedDemandId: null,
      matchReason: existing
        ? 'O pedido continua a mesma exportação e acrescenta filtros confirmados pelo cliente.'
        : 'O relato descreve um problema acionável independente das demandas anteriores.',
      projectId: project.id, projectRelevance: 'direct',
      title, summary, demandContext, type: 'feature',
      requirements: existing ? [] : requirements,
      requirementsToAdd: existing ? requirements.filter((item) => !prior.requirements.some((current) => current.text === item)) : [],
      requirementsToRemove: [],
      openQuestions: [], openQuestionsToAdd: [], openQuestionsToResolve: [], progressNote: '',
      ready: true, confidence: 0.96, decision: '', evidenceMessageIds: [message.id]
    });
    const relationCase = messages.some((item) => item.text.includes('CASE_RELATION'));
    const progressNoteCase = messages.some((item) => item.text.includes('CASE_PROGRESS'));
    const forceClosedUpdate = messages.some((item) => item.text.includes('CASE_FORCE_CLOSED'));
    const duplicateTargetActions = messages.some((item) => item.text.includes('CASE_DUPLICATE_ACTION'));
    const removeByIdCase = messages.some((item) => item.text.includes('CASE_REMOVE_BY_ID'));
    const panelDemand = project.demands.find((item) => item.title === 'Painel de clientes por região');
    const alertsDemand = project.demands.find((item) => item.title === 'Avisar sobre pedidos parados');
    const removalUpdate = (demand, message, requirementsToRemove) => ({
      action: 'update', demandId: demand.id, demandVersion: demand.version,
      demandRelation: 'same_existing', relatedDemandId: null,
      matchReason: 'O cliente retirou um requisito já registrado nesta mesma demanda.',
      projectId: project.id, projectRelevance: 'direct', title: '', summary: '', demandContext: '', type: demand.type,
      requirements: [], requirementsToAdd: [], requirementsToRemove,
      openQuestions: [], openQuestionsToAdd: [], openQuestionsToResolve: [], progressNote: '',
      ready: true, confidence: 0.96, decision: '', evidenceMessageIds: [message.id]
    });
    // codexEnvironment() strips custom variables, so the closed-card target comes from a file in CODEX_HOME.
    const forcedClosed = forceClosedUpdate
      ? JSON.parse(fs.readFileSync(path.join(${JSON.stringify(fixtureDirectory)}, 'closed-target.json'), 'utf8'))
      : { id: 0, version: 1 };
    const forcedClosedId = forcedClosed.id;
    const forcedClosedVersion = forcedClosed.version;
    const separateDemands = messages.some((item) => item.text.includes('CASE_DEMANDA_DUPLICADA'));
    const result = removeByIdCase ? {
      conversationSummary: 'O cliente retirou o filtro por data e citou um requisito inexistente no painel.',
      actions: [
        // Identifiers are matched without regard to case or surrounding spaces.
        removalUpdate(filtersDemand, messages[0], [' r2 ']),
        removalUpdate(panelDemand, messages[1], ['R7']),
        // The alerts card has 1 requirement; adding 8 exceeds the limit by one.
        { ...removalUpdate(alertsDemand, messages[2], []),
          requirementsToAdd: Array.from({ length: 8 }, (_, index) => 'Alerta adicional ' + (index + 1)) }
      ]
    } : forceClosedUpdate ? {
      conversationSummary: 'Tentativa simulada de atualizar card concluído.',
      actions: [{
        action: 'update', demandId: forcedClosedId, demandVersion: forcedClosedVersion,
        demandRelation: 'same_existing', relatedDemandId: null,
        matchReason: 'A fixture tenta atualizar diretamente um card que deve estar fora dos candidatos atuais.',
        projectId: project.id, projectRelevance: 'direct', title: 'Atualização indevida do card encerrado',
        summary: 'Esta ação não deve ser aplicada porque o card está concluído.', demandContext: '', type: 'bug',
        requirements: [], requirementsToAdd: ['Requisito que não pode ser aplicado'], requirementsToRemove: [],
        openQuestions: [], openQuestionsToAdd: [], openQuestionsToResolve: [], progressNote: '',
        ready: true, confidence: 0.96, decision: '', evidenceMessageIds: [messages[0].id]
      }]
    } : duplicateTargetActions ? {
      conversationSummary: 'Duas atualizações apontaram para a mesma demanda no lote.',
      actions: [
        makeAction(messages[0], prior.title, prior.summary, '', ['Novo requisito de teste'], true),
        makeAction(messages[1], prior.title, prior.summary, '', ['Outro requisito de teste'], true)
      ]
    } : relationCase ? {
      conversationSummary: 'Um problema novo pode estar ligado a um card existente.',
      actions: [{
        action: 'new', demandId: null, demandVersion: null, demandRelation: 'related_uncertain',
        relatedDemandId: prior.id,
        matchReason: 'O mesmo callback aparece nos relatos, mas não há evidência suficiente de que o gatilho seja idêntico.',
        projectId: project.id, projectRelevance: 'direct', title: 'Corrigir falha de entrega no callback',
        summary: 'O callback falha quando a mensagem não pode ser entregue.', demandContext: '', type: 'bug',
        requirements: ['Finalizar o atendimento quando a entrega falhar'], requirementsToAdd: [], requirementsToRemove: [],
        openQuestions: [], openQuestionsToAdd: [], openQuestionsToResolve: [], progressNote: '',
        ready: true, confidence: 0.96, decision: '', evidenceMessageIds: [messages[0].id]
      }]
    } : progressNoteCase ? {
      conversationSummary: 'O operador informou que a correção dos filtros foi publicada.',
      actions: [{
        action: 'update', demandId: filtersDemand.id, demandVersion: filtersDemand.version,
        demandRelation: 'same_existing', relatedDemandId: null,
        matchReason: 'A nota se refere aos filtros de planilha que já fazem parte da demanda apontada.',
        projectId: project.id, projectRelevance: 'direct', title: '', summary: '', demandContext: '', type: filtersDemand.type,
        requirements: [], requirementsToAdd: [], requirementsToRemove: [],
        openQuestions: [], openQuestionsToAdd: [], openQuestionsToResolve: [],
        progressNote: 'Correção publicada para validar os filtros.',
        ready: true, confidence: 0.96, decision: '', evidenceMessageIds: [messages[0].id]
      }]
    } : separateDemands ? {
      conversationSummary: 'Resumo do lote: planilhas, painel de clientes e alertas de pedidos parados.',
      actions: [
        makeAction(messages[0], 'Exportar relatórios em Excel', 'Gerar relatórios em Excel para acompanhamento mensal.', 'A equipe precisa das planilhas para fechar o mês.', ['Exportar relatórios em Excel']),
        makeAction(messages[1], 'Painel de clientes por região', 'Exibir clientes agrupados por região.', 'O time comercial compara a distribuição de clientes entre regiões.', ['Agrupar clientes por região']),
        makeAction(messages[2], 'Avisar sobre pedidos parados', 'Avisar quando um pedido permanecer sem movimentação.', '', ['Identificar pedidos sem movimentação'])
      ]
    } : {
      conversationSummary: update ? 'Cliente pediu exportação em Excel e confirmou filtros por data e funcionário.' : 'Cliente pediu exportação de relatórios em Excel.',
      actions: [makeAction(
        messages[0],
        update ? 'Exportar relatórios em Excel com filtros' : 'Exportar relatórios em Excel',
        update ? 'Exportar os relatórios em Excel, com filtros por data e funcionário.' : 'Permitir exportar os relatórios para uma planilha Excel.',
        update ? '' : 'A equipe precisa das planilhas para acompanhar os relatórios mensais.',
        update ? ['Exportar relatórios em Excel', 'Filtrar por data', 'Filtrar por funcionário'] : ['Exportar relatórios em Excel'],
        update
      )]
    };
    fs.appendFileSync(${JSON.stringify(inputLog)}, JSON.stringify({ model: args[args.indexOf('--model') + 1], context }) + '\\n');
    const output = args[args.indexOf('--output-last-message') + 1];
    fs.writeFileSync(output, JSON.stringify(result));
    if (commandMode) {
      console.log(JSON.stringify({type:'event',event:{type:'notice',level:'info',message:'observer:ready:interpretation:0'}}));
      console.log(JSON.stringify({type:'event',event:{type:'model_request_start',model:args[args.indexOf('--model')+1]}}));
      console.log(JSON.stringify({type:'result',subtype:'success',finalText:JSON.stringify(result)}));
    } else console.log('model: ' + args[args.indexOf('--model') + 1]);
    if (fs.readFileSync(${JSON.stringify(inputLog)}, 'utf8').trim().split('\\n').length === 1) {
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(${JSON.stringify(releaseFirst)}) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } catch (error) { console.error(error); process.exitCode = 1; }
});
`, { mode: 0o700 });
  await chmod(fakeCodex, 0o700);
  process.env.COMMAND_CODE_CLI = fakeCodex;
  process.env.AI_SANDBOX_CLI = await fakeSandbox(fixtureDirectory);
  process.env.CODEX_CLI = fakeCodex;
  process.env.CODEX_HOME = fixtureDirectory;

  const calls: Array<{ service: 'linear'; operation: string; body: Record<string, unknown> }> = [];
  const linearLabels: Array<{ id: string; name: string; color: string }> = [];
  const linearIssues = new Map<string, { id: string; identifier: string; url: string; title: string; state: { type: string } }>();
  let issueSequence = 42;
  let issueLabels: Array<{ id: string; name: string; color: string }> = [];
  const originalFetch = globalThis.fetch;
  let worker: { stop: () => void } | undefined;
  let app: import('fastify').FastifyInstance | undefined;
  let projectId: number | undefined;
  let conversationId: number | undefined;
  let otherConversationId: number | undefined;
  let otherDemandId: number | undefined;
  let recoveryConversationId: number | undefined;
  let errorBaseline: number | undefined;
  let previousWebhookState: unknown;
  let hadWebhookState = false;

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (url === 'https://api.linear.app/graphql') {
      const query = String(body.query);
      if (query.includes('query ObserverTeamLabels')) {
        return new Response(JSON.stringify({ data: { issueLabels: { nodes: linearLabels } } }), { status: 200 });
      }
      if (query.includes('mutation CreateObserverLabel')) {
        const input = (body.variables as { input: { name: string; color: string } }).input;
        const label = { id: `label-${linearLabels.length + 1}`, name: input.name, color: input.color };
        linearLabels.push(label);
        return new Response(JSON.stringify({ data: { issueLabelCreate: { success: true, issueLabel: label } } }), { status: 200 });
      }
      if (query.includes('query ObserverIssueLabels')) {
        return new Response(JSON.stringify({ data: { issue: { labels: { nodes: issueLabels } } } }), { status: 200 });
      }
      if (query.includes('query ObserverIssueStates')) {
        // Linear's IssueFilter.id.in expects [ID!]; [String!] is rejected by the real API.
        assert.match(query, /\$ids: \[ID!\]!/);
        const ids = (body.variables as { ids: string[] }).ids;
        return new Response(JSON.stringify({ data: { issues: { nodes: ids.flatMap((id) => {
          const issue = linearIssues.get(id);
          return issue ? [{ id, state: issue.state }] : [];
        }) } } }), { status: 200 });
      }
      if (query.includes('query ObserverRelationCandidates')) {
        // Linear's IssueFilter.id.in expects [ID!]; [String!] is rejected by the real API.
        assert.match(query, /\$ids: \[ID!\]!/);
        const ids = (body.variables as { ids: string[] }).ids;
        return new Response(JSON.stringify({ data: { issues: { nodes: ids.filter((id) => linearIssues.has(id)).map((id) => ({ id })) } } }), { status: 200 });
      }
      if (query.includes('mutation CreateObserverRelatedIssue')) {
        calls.push({ service: 'linear', operation: 'related', body });
        return new Response(JSON.stringify({ data: { issueRelationCreate: {
          success: true, issueRelation: { id: 'local-relation-1' }
        } } }), { status: 200 });
      }
      if (query.includes('mutation UpdateObserverIssueLabels')) {
        const input = (body.variables as { input: { labelIds: string[] } }).input;
        issueLabels = linearLabels.filter((label) => input.labelIds.includes(label.id));
        calls.push({ service: 'linear', operation: 'labels-update', body });
        return new Response(JSON.stringify({ data: { issueUpdate: { success: true } } }), { status: 200 });
      }
      if (query.includes('query FindObserverIssue')) {
        calls.push({ service: 'linear', operation: 'find', body });
        return new Response(JSON.stringify({ data: { issues: { nodes: [] } } }), { status: 200 });
      }
      if (query.includes('query ObserverBacklogWorkflowState')) {
        return new Response(JSON.stringify({ data: { workflowStates: { nodes: [
          { id: 'state-backlog', name: 'Backlog', type: 'backlog' }
        ] } } }), { status: 200 });
      }
      if (query.includes('mutation CreateObserverIssue')) {
        calls.push({ service: 'linear', operation: 'create', body });
        const input = body.variables as { input: { title: string; labelIds: string[] } };
        issueLabels = linearLabels.filter((label) => input.input.labelIds.includes(label.id));
        const id = `local-issue-${issueSequence}`;
        const issue = {
          id, identifier: `OBS-${issueSequence}`, url: `https://linear.local/OBS-${issueSequence}`,
          title: input.input.title, state: { type: 'backlog' }
        };
        issueSequence += 1;
        linearIssues.set(id, issue);
        return new Response(JSON.stringify({ data: { issueCreate: { success: true, issue: {
          ...issue
        } } } }), { status: 200 });
      }
      if (query.includes('mutation UpdateObserverIssue')) {
        calls.push({ service: 'linear', operation: 'update', body });
        const variables = body.variables as { id: string; input: { title: string; description: string } };
        const issue = linearIssues.get(variables.id)!;
        issue.title = variables.input.title;
        return new Response(JSON.stringify({ data: { issueUpdate: { success: true, issue: {
          ...issue
        } } } }), { status: 200 });
      }
    }
    throw new Error(`Chamada externa inesperada no teste: ${url}`);
  };

  const waitFor = async <T>(read: () => Promise<T>, ready: (value: T) => boolean, label: string): Promise<T> => {
    const deadline = Date.now() + 10_000;
    let value = await read();
    while (!ready(value) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      value = await read();
    }
    assert.ok(ready(value), `Timeout aguardando ${label}`);
    return value;
  };

  let db: typeof import('../src/db/index.js') | undefined;
  try {
    db = await import('../src/db/index.js');
    await db.initializeDatabase();
    const errors = await db.pool.query<{ id: number }>('SELECT COALESCE(MAX(id), 0) AS id FROM app_errors');
    errorBaseline = errors.rows[0]!.id;
    const webhookState = await db.pool.query<{ value: unknown }>(
      "SELECT value FROM app_state WHERE key = 'last_webhook:evolution'"
    );
    hadWebhookState = webhookState.rowCount !== 0;
    previousWebhookState = webhookState.rows[0]?.value;
    const recoveryConversation = await db.pool.query<{ id: number }>(
      `INSERT INTO conversations(provider, instance, remote_jid, monitored)
       VALUES ('evolution', 'recovery-test', $1, FALSE) RETURNING id`,
      [`recovery-${Date.now()}@s.whatsapp.net`]
    );
    recoveryConversationId = recoveryConversation.rows[0]!.id;
    const interruptedBatch = await db.pool.query<{ id: number }>(
      `INSERT INTO batches(conversation_id, first_received_at, last_received_at, process_after, status)
       VALUES ($1, now(), now(), now(), 'processing') RETURNING id`,
      [recoveryConversationId]
    );
    await db.pool.query('UPDATE conversations SET processing_batch_id = $2 WHERE id = $1', [
      recoveryConversationId, interruptedBatch.rows[0]!.id
    ]);
    await db.initializeDatabase();
    const recovered = await db.pool.query<{ batch_status: string; processing_batch_id: number | null }>(
      `SELECT b.status AS batch_status, c.processing_batch_id FROM batches b
       JOIN conversations c ON c.id = b.conversation_id WHERE b.id = $1`,
      [interruptedBatch.rows[0]!.id]
    );
    assert.equal(recovered.rows[0]?.batch_status, 'pending');
    assert.equal(recovered.rows[0]?.processing_batch_id, null);
    await db.pool.query('DELETE FROM conversations WHERE id = $1', [recoveryConversationId]);
    recoveryConversationId = undefined;

    const projectName = `Fluxo de teste ${Date.now()}`;
    const projects = await db.pool.query<{ id: number }>(
      `INSERT INTO projects(name, description, repository_path, reference_branch, linear_team_id, linear_project_id)
       VALUES ($1, $2, '/tmp/observer-test-repository-does-not-exist', 'main', 'team-local', 'project-local')
       RETURNING id`,
      [projectName, 'Projeto temporário de validação']
    );
    projectId = projects.rows[0]!.id;
    const conversations = await db.pool.query<{ id: number }>(
      `INSERT INTO conversations(provider, instance, remote_jid, display_name)
       VALUES ('evolution', 'local-mock', $1, 'Contato simulado') RETURNING id`,
      [`551199999${Date.now().toString().slice(-4)}@s.whatsapp.net`]
    );
    conversationId = conversations.rows[0]!.id;
    await db.pool.query(
      'INSERT INTO project_conversations(project_id, conversation_id) VALUES ($1,$2)',
      [projectId, conversationId]
    );
    const otherConversation = await db.pool.query<{ id: number }>(
      `INSERT INTO conversations(provider, instance, remote_jid, display_name)
       VALUES ('evolution', 'other-mock', $1, 'Outro contato simulado') RETURNING id`,
      [`551188888${Date.now().toString().slice(-4)}@s.whatsapp.net`]
    );
    otherConversationId = otherConversation.rows[0]!.id;
    await db.pool.query(
      'INSERT INTO project_conversations(project_id, conversation_id) VALUES ($1,$2)',
      [projectId, otherConversationId]
    );
    const otherDemand = await db.pool.query<{ id: number }>(
      `INSERT INTO demands(
         project_id, title, summary, demand_type, status, requirements, open_questions,
         origin_conversation_id, linear_issue_id, linear_issue_identifier, linear_state_type,
         linear_sync_status, linear_sync_revision, linear_synced_revision
       ) VALUES ($1, 'Demanda de outra conversa', 'Demanda sintética para comparar origem e ordem dos candidatos.',
         'feature', 'ready', '["Solicitação da outra conversa"]'::jsonb, '[]'::jsonb,
         $2, 'other-linear-issue', 'OBS-99', 'started', 'synced', 1, 1) RETURNING id`,
      [projectId, otherConversationId]
    );
    otherDemandId = otherDemand.rows[0]!.id;
    const otherMessage = await db.pool.query<{ id: number }>(
      `INSERT INTO messages(conversation_id, external_message_id, sent_at, sender_name, text)
       VALUES ($1, 'other-evidence', now() - interval '2 hours', 'Cliente secundário',
         'A solicitação sintética desta conversa separada.') RETURNING id`,
      [otherConversationId]
    );
    await db.pool.query('INSERT INTO demand_messages(demand_id, message_id) VALUES ($1,$2)', [otherDemandId, otherMessage.rows[0]!.id]);
    linearIssues.set('other-linear-issue', {
      id: 'other-linear-issue', identifier: 'OBS-99', url: 'https://linear.local/OBS-99',
      title: 'Demanda de outra conversa', state: { type: 'started' }
    });

    const { validateInterpreterAccess } = await import('../src/modules/interpreter.js');
    const model = await validateInterpreterAccess();
    assert.equal(model.state, 'available');
    const { createApp } = await import('../src/server.js');
    app = createApp();
    await app.ready();
    const { startWorker } = await import('../src/jobs/worker.js');
    worker = startWorker();

    const initialEvent = {
      event: 'messages.upsert',
      instance: 'local-mock',
      data: {
        key: { remoteJid: conversations.rows[0]!.id.toString() + '@s.whatsapp.net', id: 'mock-customer-1', fromMe: false },
        pushName: 'Contato simulado',
        messageTimestamp: '2026-10-31T10:00:00.000Z',
        message: { conversation: 'Precisamos exportar os relatórios para Excel.' }
      }
    };
    initialEvent.data.key.remoteJid = (await db.pool.query<{ remote_jid: string }>(
      'SELECT remote_jid FROM conversations WHERE id = $1', [conversationId]
    )).rows[0]!.remote_jid;

    const firstWebhook = await app.inject({
      method: 'POST',
      url: '/webhooks/evolution/test-webhook-token',
      payload: initialEvent
    });
    assert.equal(firstWebhook.statusCode, 202, firstWebhook.body);
    assert.deepEqual(JSON.parse(firstWebhook.body), { received: true, stored: 1, duplicates: 0, ignored: 0 });

    await waitFor(
      async () => readFile(inputLog, 'utf8').catch(() => ''),
      (log) => Boolean(log.trim()),
      'início da primeira interpretação pelo Codex CLI'
    );

    const duplicateWebhook = await app.inject({
      method: 'POST',
      url: '/webhooks/evolution/test-webhook-token',
      payload: initialEvent
    });
    assert.equal(JSON.parse(duplicateWebhook.body).duplicates, 1);

    const refinement = await app.inject({
      method: 'POST',
      url: '/webhooks/evolution/test-webhook-token/send.message',
      payload: {
        instance: 'local-mock',
        data: {
          key: { remoteJid: initialEvent.data.key.remoteJid, id: 'mock-operator-2', fromMe: true },
          messageTimestamp: '2026-10-31T10:02:00.000Z',
          message: { conversation: 'Inclua filtros por data e por funcionário.' }
        }
      }
    });
    assert.equal(refinement.statusCode, 202, refinement.body);
    assert.deepEqual(JSON.parse(refinement.body), { received: true, stored: 1, duplicates: 0, ignored: 0 });
    await db.pool.query('UPDATE demands SET updated_at = now() + interval \'1 hour\' WHERE id = $1', [otherDemandId]);
    await writeFile(releaseFirst, 'continue');

    const firstDemand = await waitFor(async () => {
      const result = await db!.pool.query<{
        id: number; version: number; linear_issue_id: string | null; linear_sync_status: string;
      }>(
        'SELECT id, version, linear_issue_id, linear_sync_status FROM demands WHERE project_id = $1 AND id <> $2 ORDER BY id DESC LIMIT 1',
        [projectId, otherDemandId]
      );
      return result.rows[0];
    }, (demand) => Boolean(demand?.linear_issue_id && demand.version === 2 && demand.linear_sync_status === 'synced'), 'criação e atualização da issue Linear');
    assert.ok(firstDemand);
    assert.equal(firstDemand.version, 2);
    assert.ok(calls.some((call) => call.service === 'linear' && call.operation === 'create'));
    assert.deepEqual(issueLabels.map((label) => label.name), ['Tipo: Funcionalidade']);

    const updatedDemand = await waitFor(async () => {
      const result = await db!.pool.query<{
        id: number; version: number; title: string; requirements: string[]; linear_issue_id: string | null;
        linear_sync_status: string;
      }>(
        'SELECT id, version, title, requirements, linear_issue_id, linear_sync_status FROM demands WHERE project_id = $1 AND id = $2',
        [projectId, firstDemand.id]
      );
      return result.rows[0];
    }, (demand) => Boolean(demand && demand.version === 2 && demand.linear_sync_status === 'synced'), 'atualização da issue Linear');
    assert.ok(updatedDemand);
    assert.equal(updatedDemand.id, firstDemand.id);
    assert.equal(updatedDemand.linear_issue_id, 'local-issue-42');
    assert.deepEqual(updatedDemand.requirements, [
      'Exportar relatórios em Excel', 'Filtrar por data', 'Filtrar por funcionário'
    ]);
    const linearWrites = calls.filter((call) => call.service === 'linear' && ['create', 'update'].includes(call.operation));
    assert.deepEqual(linearWrites.map((call) => call.operation), ['create', 'update']);
    const updateVariables = linearWrites[1]!.body.variables as { id: string; input: { title: string; description: string } };
    assert.equal(updateVariables.id, 'local-issue-42');
    assert.equal(updateVariables.input.title, 'Exportar relatórios em Excel com filtros');
    assert.match(updateVariables.input.description, /Filtrar por data/);
    const interpretationContexts = (await readFile(inputLog, 'utf8'))
      .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as {
        model: string;
        context: {
          recentMessages: Array<{ id: string; sentAt: string; text: string }>;
          batchMessages: Array<{ id: string; text: string; fromMe: boolean }>;
          projects: Array<{ id: number; demands: Array<{
            id: number; version: number; origin: string; linearIdentifier: string | null;
            createdAt: string; updatedAt: string; evidenceExcerpts: Array<{ sentAt: string; sender: string; text: string }>;
          }> }>;
        };
      });
    assert.equal(interpretationContexts.length, 2, 'o webhook duplicado não gerou outra interpretação');
    assert.ok(interpretationContexts.every((item) => item.model === (process.env.AI_PROVIDER === 'codex' ? 'gpt-6-luna' : 'z-ai/glm-5.3-flash')));
    assert.equal(interpretationContexts[0]?.context.batchMessages.length, 1, 'o primeiro lote é uma visão fixa');
    assert.equal(interpretationContexts[0]?.context.batchMessages[0]?.fromMe, false);
    assert.equal(interpretationContexts[1]?.context.batchMessages.length, 1, 'a mensagem durante a análise ficou no lote seguinte');
    assert.equal(interpretationContexts[1]?.context.batchMessages[0]?.fromMe, true);
    const candidateContext = interpretationContexts[1]!.context;
    assert.equal(candidateContext.projects[0]?.demands[0]?.id, firstDemand.id, 'a demanda da conversa atual tem prioridade sobre uma demanda mais recente de outra conversa');
    assert.equal(candidateContext.projects[0]?.demands[0]?.origin, 'this_conversation');
    assert.equal(candidateContext.projects[0]?.demands[1]?.id, otherDemandId);
    assert.equal(candidateContext.projects[0]?.demands[1]?.origin, 'other_conversation');
    assert.equal(candidateContext.projects[0]?.demands[1]?.linearIdentifier, 'OBS-99');
    assert.ok(candidateContext.projects[0]?.demands[0]?.createdAt);
    assert.ok(candidateContext.projects[0]?.demands[0]?.updatedAt);
    assert.match(candidateContext.projects[0]?.demands[0]?.evidenceExcerpts[0]?.text ?? '', /Precisamos exportar/);
    assert.match(candidateContext.projects[0]?.demands[1]?.evidenceExcerpts[0]?.text ?? '', /conversa separada/);
    assert.equal(candidateContext.recentMessages.length, 0, 'mensagens antigas ficam fora da janela recente');
    await db.pool.query('DELETE FROM demands WHERE id = $1', [otherDemandId]);
    await db.pool.query('DELETE FROM conversations WHERE id = $1', [otherConversationId]);
    otherDemandId = undefined;
    otherConversationId = undefined;

    const codexFinished = await waitFor(async () => {
      const result = await db!.pool.query<{ status: string }>(
        'SELECT status FROM codex_jobs WHERE demand_id = $1 ORDER BY demand_version DESC LIMIT 1', [firstDemand.id]
      );
      return result.rows[0]?.status;
    }, (status) => status === 'failed', 'falha controlada do Codex de teste');
    assert.equal(codexFinished, 'failed');
    assert.equal(updatedDemand.linear_issue_id, 'local-issue-42', 'falha Codex preserva o card criado');

    const separateBatch = await app.inject({
      method: 'POST',
      url: '/webhooks/evolution/test-webhook-token',
      payload: {
        event: 'messages.upsert',
        instance: 'local-mock',
        data: ['CASE_DEMANDA_DUPLICADA: Exportar relatórios em Excel.', 'CASE_PAINEL: Painel de clientes por região.', 'CASE_SEM_CONTEXTO: Avisar sobre pedidos parados.']
          .map((text, index) => ({
            key: { remoteJid: initialEvent.data.key.remoteJid, id: `mock-separate-${index}`, fromMe: false },
            pushName: 'Contato simulado',
            messageTimestamp: `2026-10-31T10:0${5 + index}:00.000Z`,
            message: { conversation: text }
          }))
      }
    });
    assert.equal(separateBatch.statusCode, 202, separateBatch.body);
    assert.equal(JSON.parse(separateBatch.body).stored, 3);

    const allDemands = await waitFor(async () => {
      const result = await db!.pool.query<{
        id: number; title: string; conversation_context: string; linear_issue_id: string | null; linear_sync_status: string;
      }>(
        'SELECT id, title, conversation_context, linear_issue_id, linear_sync_status FROM demands WHERE project_id = $1 ORDER BY id',
        [projectId]
      );
      return result.rows;
    }, (rows) => rows.length === 4 && rows.every((demand) => demand.linear_issue_id && demand.linear_sync_status === 'synced'), 'três novas demands sincronizadas no Linear');
    const duplicateTitles = allDemands.filter((demand) => demand.title.startsWith('Exportar relatórios em Excel'));
    assert.equal(duplicateTitles.length, 2, 'uma ação new com título igual deve criar uma demanda independente');
    const duplicateDemand = duplicateTitles.find((demand) => demand.id !== firstDemand.id);
    assert.equal(duplicateDemand?.conversation_context, 'A equipe precisa das planilhas para fechar o mês.');
    assert.equal(allDemands.find((demand) => demand.title === 'Painel de clientes por região')?.conversation_context,
      'O time comercial compara a distribuição de clientes entre regiões.');
    assert.equal(allDemands.find((demand) => demand.title === 'Avisar sobre pedidos parados')?.conversation_context, '');

    const createdDescriptions = calls.filter((call) => call.service === 'linear' && call.operation === 'create')
      .map((call) => (call.body.variables as { input: { description: string } }).input.description);
    assert.ok(createdDescriptions.some((description) => description.includes('A equipe precisa das planilhas para fechar o mês.')));
    assert.ok(createdDescriptions.some((description) => description.includes('O time comercial compara a distribuição de clientes entre regiões.')));
    const noContextDemand = allDemands.find((demand) => demand.title === 'Avisar sobre pedidos parados')!;
    const noContextDescription = createdDescriptions.find((description) => description.includes(`demand:${noContextDemand.id} -->`));
    assert.ok(noContextDescription);
    assert.doesNotMatch(noContextDescription, /### Contexto e decisões|Resumo do lote/);
    assert.equal(calls.filter((call) => call.service === 'linear' && call.operation === 'create').length, 4);

    const progressWebhook = await app.inject({
      method: 'POST',
      url: '/webhooks/evolution/test-webhook-token/send.message',
      payload: {
        instance: 'local-mock',
        data: {
          key: { remoteJid: initialEvent.data.key.remoteJid, id: 'mock-progress-1', fromMe: true },
          messageTimestamp: '2026-10-31T10:19:00.000Z',
          message: { conversation: 'CASE_PROGRESS: Publiquei a correção dos filtros da planilha.' }
        }
      }
    });
    assert.equal(progressWebhook.statusCode, 202, progressWebhook.body);
    const progressedDemand = await waitFor(async () => {
      const result = await db!.pool.query<{
        version: number; requirements: string[]; progress_notes: Array<{ text: string; sentAt: string }>;
        linear_sync_status: string;
      }>('SELECT version, requirements, progress_notes, linear_sync_status FROM demands WHERE id = $1', [firstDemand.id]);
      return result.rows[0];
    }, (demand) => Boolean(demand && demand.progress_notes.some((note) => note.text.includes('Correção publicada')) &&
      demand.linear_sync_status === 'synced'), 'persistência do andamento sem alterar requisitos');
    assert.ok(progressedDemand);
    assert.deepEqual(progressedDemand.requirements, [
      'Exportar relatórios em Excel', 'Filtrar por data', 'Filtrar por funcionário'
    ]);
    const progressDescription = (calls.filter((call) => call.service === 'linear' && call.operation === 'update').at(-1)!
      .body.variables as { input: { description: string } }).input.description;
    assert.match(progressDescription, /### Andamento[\s\S]*Correção publicada/);

    const panelBeforeRemoval = await db.pool.query<{ id: number; version: number; requirements: string[] }>(
      `SELECT id, version, requirements FROM demands WHERE project_id = $1 AND title = 'Painel de clientes por região'`,
      [projectId]
    );
    const removalWebhook = await app.inject({
      method: 'POST',
      url: '/webhooks/evolution/test-webhook-token',
      payload: {
        event: 'messages.upsert',
        instance: 'local-mock',
        data: ['CASE_REMOVE_BY_ID: não precisa mais filtrar por data.', 'CASE_REMOVE_BY_ID: sobre o painel.', 'CASE_REMOVE_BY_ID: mais alertas.']
          .map((text, index) => ({
            key: { remoteJid: initialEvent.data.key.remoteJid, id: `mock-remove-by-id-${index}`, fromMe: false },
            pushName: 'Contato simulado',
            messageTimestamp: `2026-10-31T10:1${index}:30.000Z`,
            message: { conversation: text }
          }))
      }
    });
    assert.equal(removalWebhook.statusCode, 202, removalWebhook.body);
    const removalBatch = await waitFor(async () => {
      const result = await db!.pool.query<{ status: string; last_error: string | null }>(
        `SELECT b.status, b.last_error FROM batches b JOIN batch_messages bm ON bm.batch_id = b.id
         JOIN messages m ON m.id = bm.message_id WHERE m.external_message_id = 'mock-remove-by-id-0'`
      );
      return result.rows[0];
    }, (batch) => Boolean(batch && ['done', 'failed'].includes(batch.status)), 'lote com uma remoção válida e outra inválida');
    assert.equal(removalBatch?.status, 'done', removalBatch?.last_error ?? undefined);
    const afterRemoval = await waitFor(async () => (await db!.pool.query<{ requirements: string[]; linear_sync_status: string }>(
      'SELECT requirements, linear_sync_status FROM demands WHERE id = $1', [firstDemand.id]
    )), (result) => result.rows[0]?.requirements.length === 2 && result.rows[0]?.linear_sync_status === 'synced',
    'remoção sincronizada no Linear');
    assert.deepEqual(afterRemoval.rows[0]?.requirements, ['Exportar relatórios em Excel', 'Filtrar por funcionário'],
      'R2 removido pelo identificador, sem depender do texto');
    const panelAfterRemoval = await db.pool.query<{ version: number; requirements: string[] }>(
      'SELECT version, requirements FROM demands WHERE id = $1', [panelBeforeRemoval.rows[0]!.id]
    );
    assert.equal(panelAfterRemoval.rows[0]?.version, panelBeforeRemoval.rows[0]?.version, 'a ação inválida não altera o card');
    assert.deepEqual(panelAfterRemoval.rows[0]?.requirements, panelBeforeRemoval.rows[0]?.requirements);
    const removalSkip = await db.pool.query<{ message: string }>(
      `SELECT message FROM app_errors WHERE subsystem = 'interpretation' AND message LIKE '%R7%' AND created_at > now() - interval '2 minutes'`
    );
    assert.match(removalSkip.rows[0]?.message ?? '', /descartada: o requisito R7 não existe na demanda/);
    const alertsAfter = await db.pool.query<{ requirements: string[] }>(
      `SELECT requirements FROM demands WHERE project_id = $1 AND title = 'Avisar sobre pedidos parados'`, [projectId]
    );
    assert.equal(alertsAfter.rows[0]?.requirements.length, 8, 'o limite é respeitado sem derrubar o lote');
    assert.ok(alertsAfter.rows[0]?.requirements.includes('Alerta adicional 7'));
    const overflowNotice = await db.pool.query<{ message: string }>(
      `SELECT message FROM app_errors WHERE subsystem = 'interpretation' AND message LIKE '%limite de 8 requisitos%'
       AND created_at > now() - interval '2 minutes'`
    );
    assert.match(overflowNotice.rows[0]?.message ?? '', /aplicada parcialmente: .*não incluídos: Alerta adicional 8/);

    const relationWebhook = await app.inject({
      method: 'POST',
      url: '/webhooks/evolution/test-webhook-token',
      payload: {
        event: 'messages.upsert',
        instance: 'local-mock',
        data: [{
          key: { remoteJid: initialEvent.data.key.remoteJid, id: 'mock-related-1', fromMe: false },
          pushName: 'Contato simulado',
          messageTimestamp: '2026-10-31T10:20:00.000Z',
          message: { conversation: 'CASE_RELATION: Tenho uma falha no callback de entrega, talvez ligada ao card existente, mas não sei se é o mesmo gatilho.' }
        }]
      }
    });
    assert.equal(relationWebhook.statusCode, 202, relationWebhook.body);
    const storedRelation = await waitFor(async () => {
      const result = await db!.pool.query<{
        demand_id: number; related_demand_id: number; reason: string; status: string; linear_issue_id: string | null;
      }>(
        `SELECT dr.demand_id, dr.related_demand_id, dr.reason, dr.status, d.linear_issue_id
         FROM demand_relations dr JOIN demands d ON d.id = dr.demand_id
         WHERE dr.reason LIKE 'O mesmo callback aparece%' ORDER BY dr.created_at DESC LIMIT 1`
      );
      return result.rows[0];
    }, (relation) => Boolean(relation?.linear_issue_id && relation.status === 'linked'), 'criação e sincronização da relação Linear');
    assert.ok(storedRelation);
    assert.notEqual(storedRelation.demand_id, storedRelation.related_demand_id);
    assert.ok(storedRelation.reason.length >= 20);
    assert.equal(calls.filter((call) => call.service === 'linear' && call.operation === 'related').length, 1);
    const relatedInput = calls.find((call) => call.service === 'linear' && call.operation === 'related')!.body.variables as {
      input: { issueId: string; relatedIssueId: string; type: string };
    };
    assert.deepEqual(relatedInput.input, {
      issueId: storedRelation.linear_issue_id,
      relatedIssueId: (await db.pool.query<{ linear_issue_id: string }>(
        'SELECT linear_issue_id FROM demands WHERE id = $1', [storedRelation.related_demand_id]
      )).rows[0]!.linear_issue_id,
      type: 'related'
    });

    const completedDemandBeforeAttempt = await db.pool.query<{ version: number; requirements: string[] }>(
      'SELECT version, requirements FROM demands WHERE id = $1', [firstDemand.id]
    );
    const completedDemandVersion = completedDemandBeforeAttempt.rows[0]!.version;
    const closedIssueUpdates = () => calls.filter((call) => call.service === 'linear' && call.operation === 'update' &&
      (call.body.variables as { id?: string }).id === firstDemand.linear_issue_id).length;
    const closedIssueUpdatesBefore = closedIssueUpdates();
    await writeFile(path.join(fixtureDirectory, 'closed-target.json'),
      JSON.stringify({ id: firstDemand.id, version: completedDemandVersion }));
    await db.pool.query(
      "UPDATE demands SET linear_state_type = 'completed', linear_state_checked_at = now() WHERE id = $1",
      [firstDemand.id]
    );
    const closedCardWebhook = await app.inject({
      method: 'POST',
      url: '/webhooks/evolution/test-webhook-token',
      payload: {
        event: 'messages.upsert',
        instance: 'local-mock',
        data: [{
          key: { remoteJid: initialEvent.data.key.remoteJid, id: 'mock-closed-card-1', fromMe: false },
          pushName: 'Contato simulado',
          messageTimestamp: '2026-10-31T10:21:00.000Z',
          message: { conversation: 'CASE_FORCE_CLOSED: A fixture tenta atualizar uma demanda concluída.' }
        }]
      }
    });
    assert.equal(closedCardWebhook.statusCode, 202, closedCardWebhook.body);
    const closedBatch = await waitFor(async () => {
      const result = await db!.pool.query<{ status: string; last_error: string | null }>(
        `SELECT b.status, b.last_error FROM batches b JOIN batch_messages bm ON bm.batch_id = b.id
         JOIN messages m ON m.id = bm.message_id WHERE m.external_message_id = 'mock-closed-card-1'`
      );
      return result.rows[0];
    }, (batch) => Boolean(batch && ['done', 'failed'].includes(batch.status)), 'rejeição da atualização de card concluído');
    assert.ok(closedBatch);
    assert.equal(closedBatch.status, 'done', closedBatch.last_error ?? undefined);
    const closedContext = JSON.parse((await readFile(inputLog, 'utf8')).trim().split('\n').at(-1)!) as {
      context: { projects: Array<{ demands: Array<{ id: number }> }> };
    };
    assert.ok(!closedContext.context.projects[0]?.demands.some((demand) => demand.id === firstDemand.id));
    const unchangedClosedDemand = await db.pool.query<{ version: number; requirements: string[] }>(
      'SELECT version, requirements FROM demands WHERE id = $1', [firstDemand.id]
    );
    assert.equal(unchangedClosedDemand.rows[0]?.version, completedDemandVersion);
    assert.deepEqual(unchangedClosedDemand.rows[0]?.requirements, completedDemandBeforeAttempt.rows[0]?.requirements);
    assert.equal(closedIssueUpdates(), closedIssueUpdatesBefore, 'a tentativa de atualizar o card concluído não chegou ao Linear');
    const reopened = await waitFor(async () => (await db!.pool.query<{
      id: number; title: string; requirements: string[]; reason: string; linear_issue_id: string | null;
    }>(
      `SELECT d.id, d.title, d.requirements, dr.reason, d.linear_issue_id
       FROM demand_relations dr JOIN demands d ON d.id = dr.demand_id
       WHERE dr.related_demand_id = $1 AND dr.reason LIKE '%já estava encerrado%'`, [firstDemand.id]
    )).rows[0], (row) => Boolean(row?.linear_issue_id), 'card novo relacionado ao card concluído');
    assert.ok(reopened);
    assert.notEqual(reopened.id, firstDemand.id);
    assert.equal(reopened.title, 'Atualização indevida do card encerrado');
    assert.deepEqual(reopened.requirements, ['Requisito que não pode ser aplicado']);
    assert.match(reopened.reason, /OBS-42 já estava encerrado no Linear \(completed\)/);

    const duplicateActionWebhook = await app.inject({
      method: 'POST',
      url: '/webhooks/evolution/test-webhook-token',
      payload: {
        event: 'messages.upsert',
        instance: 'local-mock',
        data: ['CASE_DUPLICATE_ACTION: primeiro refinamento.', 'CASE_DUPLICATE_ACTION: segundo refinamento.']
          .map((text, index) => ({
            key: { remoteJid: initialEvent.data.key.remoteJid, id: `mock-duplicate-action-${index}`, fromMe: false },
            pushName: 'Contato simulado',
            messageTimestamp: `2026-10-31T10:3${index}:00.000Z`,
            message: { conversation: text }
          }))
      }
    });
    assert.equal(duplicateActionWebhook.statusCode, 202, duplicateActionWebhook.body);
    const duplicateBatch = await waitFor(async () => {
      const result = await db!.pool.query<{ status: string; last_error: string | null }>(
        `SELECT b.status, b.last_error FROM batches b JOIN batch_messages bm ON bm.batch_id = b.id
         JOIN messages m ON m.id = bm.message_id WHERE m.external_message_id = 'mock-duplicate-action-0'`
      );
      return result.rows[0];
    }, (batch) => Boolean(batch && ['done', 'failed'].includes(batch.status)), 'duas ações para a mesma demanda no lote');
    assert.equal(duplicateBatch?.status, 'done', duplicateBatch?.last_error ?? undefined);
    const duplicateContext = JSON.parse((await readFile(inputLog, 'utf8')).trim().split('\n').at(-1)!) as {
      context: { projects: Array<{ demands: Array<{ id: number }> }> };
    };
    const duplicateTargetId = duplicateContext.context.projects[0]!.demands[0]!.id;
    const combined = await db.pool.query<{ requirements: string[] }>('SELECT requirements FROM demands WHERE id = $1', [duplicateTargetId]);
    assert.ok(combined.rows[0]?.requirements.includes('Novo requisito de teste'), 'a primeira ação foi aplicada');
    assert.ok(combined.rows[0]?.requirements.includes('Outro requisito de teste'), 'a segunda ação foi combinada, não descartada');
  } finally {
    worker?.stop();
    if (app) await app.close();
    if (db) {
      if (projectId) await db.pool.query('DELETE FROM projects WHERE id = $1', [projectId]);
      if (conversationId) await db.pool.query('DELETE FROM conversations WHERE id = $1', [conversationId]);
      if (recoveryConversationId) await db.pool.query('DELETE FROM conversations WHERE id = $1', [recoveryConversationId]);
      if (errorBaseline !== undefined) await db.pool.query('DELETE FROM app_errors WHERE id > $1', [errorBaseline]);
      if (hadWebhookState) {
        await db.pool.query(
          `UPDATE app_state SET value = $1::jsonb, updated_at = now() WHERE key = 'last_webhook:evolution'`,
          [JSON.stringify(previousWebhookState)]
        );
      } else {
        await db.pool.query("DELETE FROM app_state WHERE key = 'last_webhook:evolution'");
      }
      await db.pool.end();
    }
    globalThis.fetch = originalFetch;
    await rm(fixtureDirectory, { recursive: true, force: true });
    if (originalCodexCli === undefined) delete process.env.CODEX_CLI;
    else process.env.CODEX_CLI = originalCodexCli;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
  }
});
