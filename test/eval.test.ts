import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { interpretWithCommandCode, parseCommandCodeOutput } from '../scripts/eval-commandcode.js';
import type { CommandCodeOutputDiagnostics, CommandCodeRunDiagnostics } from '../scripts/eval-commandcode.js';
import { evaluate } from '../scripts/eval-support.js';
import type { EvalCase } from '../scripts/eval-support.js';
import type { Interpretation } from '../src/modules/interpreter.js';
import { compareReports } from '../scripts/eval-compare.js';
import { config } from '../src/config.js';
import { fakeSandbox } from './helpers/fake-sandbox.js';

let sandboxDirectory: string;
const originalSandbox = config.aiSandboxCli;
before(async () => {
  sandboxDirectory = await mkdtemp(path.join(tmpdir(), 'observer-sandbox-fixture-'));
  config.aiSandboxCli = await fakeSandbox(sandboxDirectory);
});
after(async () => {
  config.aiSandboxCli = originalSandbox;
  await rm(sandboxDirectory, { recursive: true, force: true });
});

const response: Interpretation = {
  conversationSummary: 'O cliente pediu para remover o filtro por data.',
  actions: [{
    action: 'update', demandId: 70, demandVersion: 3, demandRelation: 'same_existing', relatedDemandId: null,
    matchReason: 'O cliente refere-se explicitamente à exportação de vendas do card 70.',
    projectId: 1, projectRelevance: 'direct', title: 'Exportar vendas em Excel', summary: 'Exportar o mês inteiro.',
    demandContext: '', type: 'feature', requirements: [], requirementsToAdd: [], requirementsToRemove: ['R2'],
    openQuestions: [], openQuestionsToAdd: [], openQuestionsToResolve: [], progressNote: '',
    ready: true, confidence: 0.95, decision: '', evidenceMessageIds: ['7001']
  }]
};

function stream(finalText: string, model = 'z-ai/glm-5.3-flash', extraEvents: unknown[] = []): string {
  return [
    { type: 'event', event: { type: 'notice', level: 'info', message: 'observer:ready:interpretation:0' } },
    { type: 'event', event: { type: 'model_request_start', model } },
    ...extraEvents.map((event) => ({ type: 'event', event })),
    { type: 'result', subtype: 'success', finalText, usage: { inputTokens: 100, outputTokens: 50 } }
  ].map((frame) => JSON.stringify(frame)).join('\n');
}

test('Command Code parses NDJSON finalText and preserves diagnostics before validation', () => {
  assert.deepEqual(parseCommandCodeOutput(stream(JSON.stringify(response))), response);
  const wrapped = `\`\`\`json\n${JSON.stringify(response)}\n\`\`\``;
  assert.deepEqual(parseCommandCodeOutput(stream(wrapped)), response);
  let diagnostics: unknown;
  assert.throws(() => parseCommandCodeOutput(stream('```json\n{invalid}\n```'), (value) => { diagnostics = value; }), /JSON|position/);
  assert.match(JSON.stringify(diagnostics), /```json/);
  assert.throws(() => parseCommandCodeOutput(stream(`Aqui está o JSON: ${wrapped}`)), /JSON|Unexpected/);
  assert.throws(() => parseCommandCodeOutput(stream('{"actions":[]}')), /validação/);
});

test('Command Code refuses model substitution, tool execution, and incomplete or duplicate results', () => {
  const text = JSON.stringify(response);
  assert.throws(() => parseCommandCodeOutput(stream(text, 'another-model')), /não confirmou/);
  assert.throws(() => parseCommandCodeOutput(stream(text, undefined, [{ type: 'tool_running' }])), /sem ferramentas/);
  assert.throws(() => parseCommandCodeOutput(stream(text, undefined, [{ type: 'mod_error' }])), /erros de mods/);
  assert.throws(() => parseCommandCodeOutput('{"type":"result","subtype":"max_turns"}'), /resultado de sucesso/);
  assert.throws(() => parseCommandCodeOutput(`${stream(text)}\n{"type":"result","subtype":"success"}`), /resultado de sucesso/);
});

test('evaluation counts the whole case and reports wrong removals, missing evidence and extra actions', () => {
  const testCase = { name: 'Remoção', expected: [{ evidenceMessageIds: ['7001'], action: 'update',
    demandId: 70, demandRelation: 'same_existing', requirementsToRemove: ['R2'] }] } as EvalCase;
  assert.equal(evaluate(testCase, response).passed, true);
  const incorrect = structuredClone(response);
  incorrect.actions[0]!.requirementsToRemove = ['R1'];
  assert.match(evaluate(testCase, incorrect).failures.join(' '), /remoções/);
  incorrect.actions[0]!.evidenceMessageIds = ['9999'];
  assert.match(evaluate(testCase, incorrect).failures.join(' '), /Sem ação.*extra/);
  const extra = structuredClone(response);
  extra.actions.push(structuredClone(extra.actions[0]!));
  assert.match(evaluate(testCase, extra).failures.join(' '), /extra/);
});

test('Command Code transport isolates each invocation and passes the application prompt and schema through stdin', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'observer-eval-test-'));
  const command = path.join(directory, 'fake-commandcode');
  const logPath = path.join(directory, 'invocation.json');
  try {
    const testCase = JSON.parse(await readFile('scripts/eval-cases/remocao-por-id.json', 'utf8')) as EvalCase;
    await writeFile(command, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input: fs.readFileSync(0, 'utf8') }));
for (let i = 0; i < 3000; i++) process.stdout.write(JSON.stringify({type: 'event', event: {type: 'message_update', text: 'x'.repeat(1024)}}) + '\\n');
process.stdout.write(${JSON.stringify(stream(JSON.stringify(response)))});
`, { mode: 0o700 });
    assert.deepEqual(await interpretWithCommandCode(testCase.context, { command, env: { PATH: process.env.PATH } }), response);
    const invocation = JSON.parse(await readFile(logPath, 'utf8')) as { args: string[]; cwd: string; input: string };
    assert.ok(invocation.args.includes('--no-session') && invocation.args.includes('--mod'));
    assert.equal(invocation.args[invocation.args.indexOf('--model') + 1], 'z-ai/glm-5.3-flash');
    assert.equal(invocation.args[invocation.args.indexOf('--effort') + 1], 'high');
    assert.equal(invocation.args[invocation.args.indexOf('--permission-mode') + 1], 'plan');
    assert.ok(!invocation.args.includes('--yolo'));
    assert.match(invocation.input, /<contexto_json>/);
    assert.match(invocation.input, /"requirementsToRemove"/);
    assert.match(invocation.input, /"7001"/);
    assert.notEqual(invocation.cwd, process.cwd());
    await assert.rejects(access(invocation.cwd));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('comparison checks matching inputs and complete repetitions before computing accuracy and latency', () => {
  const baseline = {
    provider: 'codex', model: 'gpt-6-luna', completedAt: '2026-12-02T12:00:00Z', runs: 3, schemaSha256: 'schema',
    cases: [{ name: 'case', expected: [], contextSha256: 'context', promptSha256: 'prompt' }],
    results: [1, 2, 3].map((run) => ({ name: 'case', run, passed: true, durationMs: run * 1000, failures: [] as string[] }))
  };
  const candidate = structuredClone(baseline);
  candidate.model = 'z-ai/glm-5.3-flash';
  candidate.results[0]!.passed = false;
  candidate.results.forEach((result) => { result.durationMs /= 2; });
  const comparison = compareReports(baseline, candidate);
  assert.equal(comparison.baseline.passed, 3);
  assert.equal(comparison.candidate.passed, 2);
  assert.equal(comparison.meanSpeedup, 2);
  assert.equal(comparison.candidate.medianDurationMs, 1000);
  const changedPrompt = structuredClone(candidate);
  changedPrompt.cases[0]!.promptSha256 = 'another prompt';
  assert.throws(() => compareReports(baseline, changedPrompt), /mesmos casos/);
  const duplicate = structuredClone(candidate);
  duplicate.results[1]!.run = 1;
  assert.throws(() => compareReports(baseline, duplicate), /ausentes ou duplicados/);
  assert.throws(() => compareReports(baseline, { ...candidate, completedAt: null }), /concluídas/);
});

test('normalization is limited to inactive decision fields and never rewrites demand relationships', () => {
  const withNull = structuredClone(response) as unknown as { actions: Array<Record<string, unknown>> };
  withNull.actions[0]!.decision = null;
  let diagnostics: CommandCodeOutputDiagnostics | undefined;
  assert.throws(() => parseCommandCodeOutput(stream(JSON.stringify(withNull))), /ação inválida/);
  assert.deepEqual(parseCommandCodeOutput(stream(JSON.stringify(withNull)), (value) => { diagnostics = value; }, true), response);
  assert.deepEqual(diagnostics?.normalizedFields, ['$.actions[0].decision']);
  assert.ok(diagnostics?.strictError);
  withNull.actions[0]!.action = 'decision';
  assert.throws(() => parseCommandCodeOutput(stream(JSON.stringify(withNull)), undefined, true));
  // An extra link on an independent card is dropped; the relation chosen by the model is kept.
  const inconsistent = structuredClone(response);
  Object.assign(inconsistent.actions[0]!, { action: 'new', demandId: null, demandVersion: null, demandRelation: 'new_independent',
    relatedDemandId: 70, requirements: ['Exportar o mês inteiro'], requirementsToRemove: [] });
  assert.throws(() => parseCommandCodeOutput(stream(JSON.stringify(inconsistent))), /independente/);
  const repaired = parseCommandCodeOutput(stream(JSON.stringify(inconsistent)), (value) => { diagnostics = value; }, true);
  assert.equal(repaired.actions[0]!.demandRelation, 'new_independent');
  assert.equal(repaired.actions[0]!.relatedDemandId, null);
  assert.deepEqual(diagnostics?.normalizedFields, ['$.actions[0].relatedDemandId']);
  // A related card without the related ID is a semantic gap: never guessed.
  Object.assign(inconsistent.actions[0]!, { demandRelation: 'related_uncertain', relatedDemandId: null });
  assert.throws(() => parseCommandCodeOutput(stream(JSON.stringify(inconsistent)), undefined, true), /independente/);
});

test('lenient parsing extracts JSON from surrounding prose only during recovery', () => {
  let diagnostics: CommandCodeOutputDiagnostics | undefined;
  const json = JSON.stringify(response);
  for (const text of [`Aqui está o JSON:\n\`\`\`json\n${json}\n\`\`\`\nPronto.`, `Resultado: ${json} (fim)`]) {
    assert.throws(() => parseCommandCodeOutput(stream(text)));
    assert.deepEqual(parseCommandCodeOutput(stream(text), (value) => { diagnostics = value; }, true), response);
    assert.deepEqual(diagnostics?.normalizedFields, ['$ (texto fora do JSON)']);
  }
  // Two candidate blocks are ambiguous and are not guessed.
  assert.throws(() => parseCommandCodeOutput(stream(`\`\`\`json\n${json}\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``), undefined, true));
});

test('shape normalization repairs nulls, "null" strings, string IDs and fields that do not apply to the action', () => {
  let diagnostics: CommandCodeOutputDiagnostics | undefined;
  const messy = structuredClone(response) as unknown as { actions: Array<Record<string, unknown>> };
  Object.assign(messy.actions[0]!, { demandId: '70', demandVersion: 3, relatedDemandId: 'null', decision: 'null',
    demandContext: null, openQuestionsToAdd: null, evidenceMessageIds: [7001] });
  assert.deepEqual(parseCommandCodeOutput(stream(JSON.stringify(messy)), (value) => { diagnostics = value; }, true), response);
  assert.deepEqual(diagnostics?.normalizedFields.sort(), ['$.actions[0].decision', '$.actions[0].demandContext', '$.actions[0].demandId',
    '$.actions[0].evidenceMessageIds', '$.actions[0].openQuestionsToAdd', '$.actions[0].relatedDemandId']);

  const created = structuredClone(response);
  Object.assign(created.actions[0]!, { action: 'new', demandId: null, demandVersion: null, demandRelation: 'new_independent',
    requirementsToAdd: ['Exportar o mês inteiro'], requirementsToRemove: ['R2'], progressNote: 'Cliente pediu hoje' });
  const fixedNew = parseCommandCodeOutput(stream(JSON.stringify(created)), (value) => { diagnostics = value; }, true).actions[0]!;
  assert.deepEqual([fixedNew.requirements, fixedNew.requirementsToAdd, fixedNew.requirementsToRemove, fixedNew.progressNote],
    [['Exportar o mês inteiro'], [], [], '']);

  const ignored = structuredClone(response);
  Object.assign(ignored.actions[0]!, { action: 'ignore', demandRelation: 'same_existing', projectId: null });
  const fixedIgnore = parseCommandCodeOutput(stream(JSON.stringify(ignored)), undefined, true).actions[0]!;
  assert.deepEqual([fixedIgnore.demandId, fixedIgnore.demandRelation, fixedIgnore.matchReason, fixedIgnore.requirementsToRemove],
    [null, 'not_applicable', '', []]);

  // A missing justification is retried first and only filled on the last attempt.
  Object.assign(created.actions[0]!, { requirements: ['Exportar o mês inteiro'], requirementsToAdd: [], requirementsToRemove: [], progressNote: '', matchReason: '' });
  assert.throws(() => parseCommandCodeOutput(stream(JSON.stringify(created)), undefined, true, false), /independente/);
  assert.match(parseCommandCodeOutput(stream(JSON.stringify(created)), undefined, true, true).actions[0]!.matchReason, /sem justificativa/);
});

test('recovery retries invalid responses once with validator feedback and retains both attempts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'observer-eval-retry-test-'));
  const command = path.join(directory, 'fake-commandcode');
  const logPath = path.join(directory, 'calls.json');
  try {
    const testCase = JSON.parse(await readFile('scripts/eval-cases/remocao-por-id.json', 'utf8')) as EvalCase;
    const invalid = structuredClone(response);
    invalid.actions[0]!.confidence = 9;
    await writeFile(command, `#!/usr/bin/env node
const fs = require('node:fs');
const calls = fs.existsSync(${JSON.stringify(logPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(logPath)}, 'utf8')) : [];
calls.push(fs.readFileSync(0, 'utf8'));
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(calls));
process.stdout.write(calls.length === 1 ? ${JSON.stringify(stream(JSON.stringify(invalid)))} : ${JSON.stringify(stream(JSON.stringify(response)))});
`, { mode: 0o700 });
    let diagnostics: CommandCodeRunDiagnostics | undefined;
    const result = await interpretWithCommandCode(testCase.context, { command, env: { PATH: process.env.PATH }, recovery: true,
      capture: (value) => { diagnostics = value; } });
    assert.deepEqual(result, response);
    assert.equal(diagnostics?.stage, 'retry');
    assert.equal(diagnostics?.attempts.length, 2);
    assert.equal(diagnostics?.attempts[0]?.failureKind, 'validation');
    const calls = JSON.parse(await readFile(logPath, 'utf8')) as string[];
    assert.match(calls[1]!, /actions\[0\]\.confidence/);
    assert.match(calls[1]!, /<resposta_anterior>/);
    assert.doesNotMatch(calls[1]!, /requirementsToRemove.*esperad/);
    // A schema-valid empty result must be scored, without a retry based on the oracle.
    await writeFile(command, `#!/usr/bin/env node
require('node:fs').readFileSync(0, 'utf8');
process.stdout.write(${JSON.stringify(stream('{"conversationSummary":"","actions":[]}'))});
`, { mode: 0o700 });
    const empty = await interpretWithCommandCode(testCase.context, { command, env: { PATH: process.env.PATH }, recovery: true,
      capture: (value) => { diagnostics = value; } });
    assert.equal(empty.actions.length, 0);
    assert.equal(diagnostics?.attempts.length, 1);
    // An invalid second answer must terminate; no unbounded recovery loop.
    await writeFile(command, `#!/usr/bin/env node
require('node:fs').readFileSync(0, 'utf8');
process.stdout.write(${JSON.stringify(stream(JSON.stringify(invalid)))});
`, { mode: 0o700 });
    await assert.rejects(interpretWithCommandCode(testCase.context, { command, env: { PATH: process.env.PATH }, recovery: true,
      capture: (value) => { diagnostics = value; } }));
    assert.equal(diagnostics?.attempts.length, 2);
    assert.equal(diagnostics?.stage, 'failed');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('nonzero CLI results preserve stderr, raw finalText and tool events for attribution', () => {
  const output = `${stream('partial', undefined, [{ type: 'tool_queued', toolName: 'read_file' }])}\n${JSON.stringify({ type: 'process_exit', code: 8, stderr: 'Reached maximum conversation turns' })}`;
  let diagnostics: CommandCodeOutputDiagnostics | undefined;
  assert.throws(() => parseCommandCodeOutput(output, (value) => { diagnostics = value; }), /código 8/);
  assert.equal(diagnostics?.exitCode, 8);
  assert.equal(diagnostics?.finalText, 'partial');
  assert.match(String(diagnostics?.stderr), /maximum/);
  assert.ok(diagnostics?.events.some((event) => event.toolName === 'read_file'));
  // Exit 9 (model produced no response) is transient like exit 8, so recovery may retry it.
  const silent = `${stream('')}\n${JSON.stringify({ type: 'process_exit', code: 9, stderr: 'The model produced no response' })}`;
  assert.throws(() => parseCommandCodeOutput(silent), (error: Error & { retryable?: boolean }) => error.retryable === true);
});
