import 'dotenv/config';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Interpretation, ObserverContext } from '../src/modules/interpreter.js';
import { interpret, validateCodexAccess } from '../src/modules/interpreter.js';

interface ExpectedAction {
  evidenceMessageIds: string[];
  action: 'new' | 'update';
  demandId?: number;
  demandRelation: 'same_existing' | 'new_independent' | 'related_uncertain';
  contextMustNotMention?: string[];
  progressNoteMustContain?: string;
  requirementsMustNotMention?: string[];
  requirementsToRemove?: string[];
}

interface EvalCase {
  name: string;
  context: ObserverContext;
  expected: ExpectedAction[];
}

interface EvalResult {
  name: string;
  expected: string;
  obtained: string;
  passed: boolean;
}

function parseRuns(args: string[]): number {
  const index = args.indexOf('--runs');
  if (index < 0) return 1;
  const runs = Number(args[index + 1]);
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 20) {
    throw new Error('--runs deve ser um inteiro entre 1 e 20');
  }
  return runs;
}

function summarizeActions(actions: Interpretation['actions']): string {
  const actionable = actions.filter((action) => action.action === 'new' || action.action === 'update' || action.action === 'cancel');
  if (!actionable.length) return 'nenhuma demanda';
  return actionable.map((action) => {
    const target = action.action === 'new' ? `nova/${action.demandRelation}`
      : action.action === 'update' ? `update #${action.demandId}` : `cancel #${action.demandId}`;
    const note = action.progressNote ? `; andamento: ${action.progressNote}` : '';
    const removed = action.requirementsToRemove.length ? `; remove ${action.requirementsToRemove.join(',')}` : '';
    return `${target} [${action.evidenceMessageIds.join(',')}]${removed}${note}`;
  }).join(' | ');
}

function evaluate(testCase: EvalCase, result: Interpretation): EvalResult {
  const actionable = result.actions.filter((action) => action.action === 'new' || action.action === 'update' || action.action === 'cancel');
  const used = new Set<number>();
  let passed = true;
  for (const expected of testCase.expected) {
    const index = actionable.findIndex((action, candidateIndex) => !used.has(candidateIndex) &&
      expected.evidenceMessageIds.some((id) => action.evidenceMessageIds.includes(id)));
    if (index < 0) {
      passed = false;
      continue;
    }
    used.add(index);
    const action = actionable[index]!;
    if (action.action !== expected.action || action.demandRelation !== expected.demandRelation ||
        (expected.demandId !== undefined && action.demandId !== expected.demandId) ||
        (expected.contextMustNotMention ?? []).some((value) => action.demandContext.toLocaleLowerCase().includes(value.toLocaleLowerCase())) ||
        (expected.requirementsMustNotMention ?? []).some((value) => [...action.requirements, ...action.requirementsToAdd].join(' ').toLocaleLowerCase().includes(value.toLocaleLowerCase())) ||
        (expected.requirementsToRemove !== undefined &&
          JSON.stringify(action.requirementsToRemove.map((id) => id.trim().toUpperCase()).sort()) !==
          JSON.stringify([...expected.requirementsToRemove].sort())) ||
        (expected.progressNoteMustContain !== undefined &&
          !action.progressNote.toLocaleLowerCase().includes(expected.progressNoteMustContain.toLocaleLowerCase()))) {
      passed = false;
    }
  }
  if (used.size !== actionable.length) passed = false;
  const expectedText = testCase.expected.map((action) =>
    `${action.action}/${action.demandRelation}${action.demandId === undefined ? '' : ` #${action.demandId}`}`
  ).join(' | ');
  return { name: testCase.name, expected: expectedText, obtained: summarizeActions(result.actions), passed };
}

function pad(value: string, width: number): string {
  const short = value.length > width ? `${value.slice(0, width - 1)}…` : value;
  return short.padEnd(width);
}

async function main(): Promise<void> {
  const runs = parseRuns(process.argv.slice(2));
  const identityOnly = process.argv.includes('--identity-only');
  const caseDirectory = path.resolve(process.cwd(), 'scripts/eval-cases');
  const files = (await readdir(caseDirectory)).filter((file) => file.endsWith('.json')).sort();
  let cases = await Promise.all(files.map(async (file) =>
    JSON.parse(await readFile(path.join(caseDirectory, file), 'utf8')) as EvalCase
  ));
  if (identityOnly) cases = cases.filter((item) => item.name.toLocaleLowerCase().includes('mesmo módulo'));
  const caseIndex = process.argv.indexOf('--case');
  const caseFilter = caseIndex >= 0 ? process.argv[caseIndex + 1]?.toLocaleLowerCase() : undefined;
  if (caseFilter) cases = cases.filter((item) => item.name.toLocaleLowerCase().includes(caseFilter));
  if (!cases.length) throw new Error('Nenhum caso de avaliação foi encontrado');

  const status = await validateCodexAccess();
  if (status.state !== 'available') throw new Error(`Codex CLI indisponível (${status.state}): ${status.detail}`);
  console.log(`Modelo: ${status.model} | Casos: ${cases.length} | Execuções: ${runs}`);
  console.log(`${pad('Caso', 36)} ${pad('Esperado', 45)} ${pad('Obtido', 70)} Resultado`);
  console.log('-'.repeat(165));

  const results: EvalResult[] = [];
  for (let run = 1; run <= runs; run += 1) {
    for (const testCase of cases) {
      const result = await interpret(testCase.context);
      const evaluated = evaluate(testCase, result);
      results.push(evaluated);
      console.log(`${pad(`${testCase.name} (${run}/${runs})`, 36)} ${pad(evaluated.expected, 45)} ${pad(evaluated.obtained, 70)} ${evaluated.passed ? 'PASSOU' : 'FALHOU'}`);
    }
  }
  const passed = results.filter((result) => result.passed).length;
  const accuracy = results.length ? (passed / results.length) * 100 : 0;
  console.log(`\nAcurácia: ${passed}/${results.length} (${accuracy.toFixed(1)}%)`);
  if (passed !== results.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[eval:luna] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
