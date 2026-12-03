import type { Interpretation, ObserverContext } from '../src/modules/interpreter.js';

export interface ExpectedAction {
  evidenceMessageIds: string[];
  action: 'new' | 'update';
  demandId?: number;
  demandRelation: 'same_existing' | 'new_independent' | 'related_uncertain';
  contextMustNotMention?: string[];
  progressNoteMustContain?: string;
  requirementsMustNotMention?: string[];
  requirementsToRemove?: string[];
}

export interface EvalCase {
  name: string;
  context: ObserverContext;
  expected: ExpectedAction[];
}

export interface EvalResult {
  name: string;
  expected: string;
  obtained: string;
  passed: boolean;
  failures: string[];
  /** Divergences that do not change what is written: new_independent and related_uncertain both create a new card. */
  warnings: string[];
}

export function parseRuns(args: string[]): number {
  const index = args.indexOf('--runs');
  if (index < 0) return 1;
  const runs = Number(args[index + 1]);
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 20) {
    throw new Error('--runs deve ser um inteiro entre 1 e 20');
  }
  return runs;
}

export function summarizeActions(actions: Interpretation['actions']): string {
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

export function evaluate(testCase: EvalCase, result: Interpretation): EvalResult {
  const actionable = result.actions.filter((action) => action.action === 'new' || action.action === 'update' || action.action === 'cancel');
  const used = new Set<number>();
  const failures: string[] = [];
  const warnings: string[] = [];
  for (const expected of testCase.expected) {
    const index = actionable.findIndex((action, candidateIndex) => !used.has(candidateIndex) &&
      expected.evidenceMessageIds.some((id) => action.evidenceMessageIds.includes(id)));
    if (index < 0) {
      failures.push(`Sem ação para as evidências ${expected.evidenceMessageIds.join(", ")}`);
      continue;
    }
    used.add(index);
    const action = actionable[index]!;
    const label = `Evidências ${expected.evidenceMessageIds.join(', ')}`;
    if (action.action !== expected.action) failures.push(`${label}: ação ${action.action}, esperada ${expected.action}`);
    if (action.demandRelation !== expected.demandRelation) {
      const soft = action.action === 'new' && expected.action === 'new' &&
        [action.demandRelation, expected.demandRelation].every((relation) => relation === 'new_independent' || relation === 'related_uncertain');
      (soft ? warnings : failures).push(`${label}: relação ${action.demandRelation}, esperada ${expected.demandRelation}`);
    }
    if (expected.demandId !== undefined && action.demandId !== expected.demandId) failures.push(`${label}: demanda ${action.demandId}, esperada ${expected.demandId}`);
    for (const value of expected.contextMustNotMention ?? []) {
      if (action.demandContext.toLocaleLowerCase().includes(value.toLocaleLowerCase())) failures.push(`${label}: contexto contém "${value}"`);
    }
    for (const value of expected.requirementsMustNotMention ?? []) {
      if ([...action.requirements, ...action.requirementsToAdd].join(' ').toLocaleLowerCase().includes(value.toLocaleLowerCase())) failures.push(`${label}: requisitos contêm "${value}"`);
    }
    if (expected.requirementsToRemove !== undefined &&
        JSON.stringify(action.requirementsToRemove.map((id) => id.trim().toUpperCase()).sort()) !== JSON.stringify([...expected.requirementsToRemove].sort())) {
      failures.push(`${label}: remoções ${JSON.stringify(action.requirementsToRemove)}, esperadas ${JSON.stringify(expected.requirementsToRemove)}`);
    }
    if (expected.progressNoteMustContain !== undefined && !action.progressNote.toLocaleLowerCase().includes(expected.progressNoteMustContain.toLocaleLowerCase())) {
      failures.push(`${label}: andamento não contém "${expected.progressNoteMustContain}"`);
    }
  }
  if (used.size !== actionable.length) failures.push(`${actionable.length - used.size} ação(ões) extra(s)`);
  const expectedText = testCase.expected.map((action) =>
    `${action.action}/${action.demandRelation}${action.demandId === undefined ? '' : ` #${action.demandId}`}`
  ).join(' | ');
  return { name: testCase.name, expected: expectedText, obtained: summarizeActions(result.actions), passed: failures.length === 0, failures, warnings };
}

export function pad(value: string, width: number): string {
  const short = value.length > width ? `${value.slice(0, width - 1)}…` : value;
  return short.padEnd(width);
}

