import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { runCommandCode } from './commandcode-runtime.js';
import { interpretationPrompt, interpretationSchema, validateInterpretation } from './interpreter-contract.js';
import type { Interpretation, ObserverContext } from './interpreter-contract.js';


export function commandCodeAnalysisText(stdout: string): string {
  const frames = stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  const results = frames.filter((frame) => frame.type === 'result');
  const exits = frames.filter((frame) => frame.type === 'process_exit');
  const events = frames.filter((frame) => frame.type === 'event').map((frame) => frame.event as Record<string, unknown>);
  const models = events.filter((event) => event.type === 'model_request_start').map((event) => event.model);
  if (exits.length !== 1 || exits[0]!.code !== 0 || results.length !== 1 || results[0]!.subtype !== 'success') {
    throw new Error(`Command Code não concluiu a análise: ${String(exits[0]?.stderr ?? results[0]?.error ?? 'resultado inválido').slice(0, 1500)}`);
  }
  if (!models.length || models.some((model) => model !== config.commandCodeModel)) throw new Error('Command Code não confirmou o modelo da análise');
  const allowed = new Set(['observer_read_file', 'observer_list_files', 'observer_search']);
  if (events.some((event) => event.type === 'mod_error' || String(event.type).startsWith('tool_') &&
      !allowed.has(String(event.toolName)))) throw new Error('A análise tentou usar ferramenta fora do snapshot');
  const text = results[0]!.finalText;
  if (typeof text !== 'string' || !text.trim() || text.length > 30_000) throw new Error('Command Code retornou uma análise vazia ou longa demais');
  return text.trim();
}

export interface CommandCodeAttempt {
  attempt: number;
  durationMs: number;
  inputSha256: string;
  diagnostics?: CommandCodeOutputDiagnostics;
  response?: Interpretation;
  error?: string;
  failureKind?: string;
}

export interface CommandCodeOutputDiagnostics {
  finalText: unknown;
  wrappedInMarkdown: boolean;
  usage: unknown;
  durationMs: unknown;
  models: unknown[];
  subtype: unknown;
  stopReason: unknown;
  events: Record<string, unknown>[];
  exitCode: unknown;
  stderr: unknown;
  strictResponse?: Interpretation;
  strictError?: string;
  normalizedFields: string[];
  validationIssues: string[];
}

export interface CommandCodeRunDiagnostics {
  stage: 'direct' | 'normalization' | 'retry' | 'failed';
  attempts: CommandCodeAttempt[];
}

class OutputError extends Error {
  constructor(message: string, readonly kind: string, readonly retryable = true) { super(message); }
}

// Localize feedback using the application's schema, without consulting the eval oracle.
export function schemaFeedback(value: unknown, schema: unknown = interpretationSchema, location = '$'): string[] {
  const spec = schema as Record<string, unknown>;
  if (Array.isArray(spec.anyOf)) {
    return spec.anyOf.some((branch) => schemaFeedback(value, branch, location).length === 0)
      ? [] : [`${location}: valor incompatível com os tipos permitidos`];
  }
  const type = spec.type;
  const matches = type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : type === 'array' ? Array.isArray(value)
    : type === 'integer' ? Number.isInteger(value)
    : type === 'null' ? value === null : typeof value === type;
  if (!matches) return [`${location}: esperado ${String(type)}, recebido ${value === null ? 'null' : typeof value}`];
  const issues: string[] = [];
  if (Array.isArray(spec.enum) && !spec.enum.includes(value)) issues.push(`${location}: valor fora do enum ${JSON.stringify(spec.enum)}`);
  if (typeof value === 'string' && typeof spec.maxLength === 'number' && value.length > spec.maxLength) issues.push(`${location}: máximo ${spec.maxLength} caracteres`);
  if (typeof value === 'number' && ((typeof spec.minimum === 'number' && value < spec.minimum) || (typeof spec.maximum === 'number' && value > spec.maximum))) issues.push(`${location}: número fora do intervalo permitido`);
  if (Array.isArray(value)) {
    if (typeof spec.maxItems === 'number' && value.length > spec.maxItems) issues.push(`${location}: máximo ${spec.maxItems} itens`);
    value.forEach((item, index) => { issues.push(...schemaFeedback(item, spec.items, `${location}[${index}]`)); });
  } else if (type === 'object') {
    const object = value as Record<string, unknown>;
    const properties = spec.properties as Record<string, unknown>;
    for (const key of (spec.required as string[] | undefined) ?? []) if (!(key in object)) issues.push(`${location}.${key}: campo obrigatório ausente`);
    for (const [key, item] of Object.entries(object)) {
      if (properties[key]) issues.push(...schemaFeedback(item, properties[key], `${location}.${key}`));
      else if (spec.additionalProperties === false) issues.push(`${location}.${key}: campo não permitido`);
    }
  }
  return issues;
}

const nullableIntegerFields = ['demandId', 'demandVersion', 'relatedDemandId', 'projectId'];
const stringFields = ['title', 'summary', 'demandContext', 'progressNote', 'matchReason', 'decision'];
const listFields = ['requirements', 'requirementsToAdd', 'requirementsToRemove', 'openQuestions',
  'openQuestionsToAdd', 'openQuestionsToResolve', 'evidenceMessageIds'];
const incrementalFields = ['requirementsToAdd', 'requirementsToRemove', 'openQuestionsToAdd', 'openQuestionsToResolve'];

/**
 * Locate the JSON answer. Strict mode accepts the whole text or a text that is one fenced block;
 * lenient mode also accepts prose around a single fenced block or around one top-level object.
 */
function extractJsonText(text: string, lenient: boolean): { json: string; surrounded: boolean } {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  if (fenced) return { json: fenced[1]!, surrounded: false };
  if (!lenient || text.startsWith('{')) return { json: text, surrounded: false };
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/gi)];
  if (blocks.length === 1) return { json: blocks[0]![1]!, surrounded: true };
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (blocks.length === 0 && start >= 0 && end > start) return { json: text.slice(start, end + 1), surrounded: true };
  return { json: text, surrounded: false };
}

/**
 * Repair shapes that weak models emit but that carry no decision of their own: nulls or "null" where the
 * schema wants an empty value, numeric IDs as strings, and fields that do not apply to the chosen action.
 * Semantic choices (action, relation, target demand) are never changed here. Returns the repaired paths.
 */
export function normalizeInterpretationShape(value: unknown, options: { finalAttempt: boolean }): string[] {
  const fixed: string[] = [];
  if (!value || typeof value !== 'object' || !Array.isArray((value as Record<string, unknown>).actions)) return fixed;
  const root = value as Record<string, unknown>;
  if (root.conversationSummary === null) { root.conversationSummary = ''; fixed.push('$.conversationSummary'); }
  (root.actions as unknown[]).forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const action = item as Record<string, unknown>;
    const at = (field: string) => fixed.push(`$.actions[${index}].${field}`);
    for (const field of nullableIntegerFields) {
      const current = action[field];
      if (typeof current === 'string' && /^\s*null\s*$/i.test(current)) { action[field] = null; at(field); }
      else if (typeof current === 'string' && /^\s*\d{1,15}\s*$/.test(current)) { action[field] = Number(current); at(field); }
    }
    for (const field of stringFields) {
      if (action[field] === null || (field === 'decision' && action.action !== 'decision' &&
          typeof action[field] === 'string' && /^\s*null\s*$/i.test(action[field] as string))) {
        action[field] = ''; at(field);
      }
    }
    for (const field of listFields) if (action[field] === null) { action[field] = []; at(field); }
    if (Array.isArray(action.evidenceMessageIds) && action.evidenceMessageIds.some((id) => typeof id === 'number')) {
      action.evidenceMessageIds = action.evidenceMessageIds.map((id) => typeof id === 'number' ? String(id) : id);
      at('evidenceMessageIds');
    }
    if (action.action === 'new' && action.demandRelation === 'new_independent' && action.relatedDemandId !== null) {
      action.relatedDemandId = null; at('relatedDemandId');
    }
    if (action.action === 'new') {
      for (const [from, to] of [['requirementsToAdd', 'requirements'], ['openQuestionsToAdd', 'openQuestions']] as const) {
        if (Array.isArray(action[from]) && (action[from] as unknown[]).length &&
            Array.isArray(action[to]) && !(action[to] as unknown[]).length) {
          action[to] = action[from]; action[from] = []; at(from);
        }
      }
      for (const field of ['requirementsToRemove', 'openQuestionsToResolve']) {
        if (Array.isArray(action[field]) && (action[field] as unknown[]).length) { action[field] = []; at(field); }
      }
      if (typeof action.progressNote === 'string' && action.progressNote) { action.progressNote = ''; at('progressNote'); }
    }
    if (action.action === 'ignore') {
      if (action.demandRelation !== 'not_applicable') { action.demandRelation = 'not_applicable'; at('demandRelation'); }
      for (const field of ['demandId', 'demandVersion', 'relatedDemandId']) if (action[field] !== null) { action[field] = null; at(field); }
      if (action.matchReason) { action.matchReason = ''; at('matchReason'); }
      for (const field of incrementalFields) if (Array.isArray(action[field]) && (action[field] as unknown[]).length) { action[field] = []; at(field); }
      if (action.progressNote) { action.progressNote = ''; at('progressNote'); }
    }
    // The justification of an independent card is not stored anywhere; after the retry it must not block the batch.
    if (options.finalAttempt && action.action === 'new' && action.demandRelation === 'new_independent' &&
        typeof action.matchReason === 'string' && action.matchReason.trim().length < 10) {
      action.matchReason = 'Demanda nova sem justificativa detalhada do modelo.'; at('matchReason');
    }
  });
  return fixed;
}

/** Parse the CLI envelope before validating/normalizing the model answer. */
export function parseCommandCodeOutput(stdout: string, capture: (value: CommandCodeOutputDiagnostics) => void = () => {}, normalize = false,
  finalAttempt = true): Interpretation {
  let frames: Record<string, unknown>[];
  try { frames = stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>); }
  catch { throw new OutputError('Command Code emitiu um envelope NDJSON inválido', 'protocol'); }
  const exits = frames.filter((frame) => frame.type === 'process_exit');
  const content = frames.filter((frame) => frame.type !== 'process_exit');
  const results = content.filter((frame) => frame.type === 'result');
  const result = results[0];
  const events = content.filter((frame) => frame.type === 'event').map((frame) => frame.event as Record<string, unknown>);
  const models = events.filter((event) => event.type === 'model_request_start').map((event) => event.model);
  const finalText = typeof result?.finalText === 'string' ? result.finalText.trim() : '';
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(finalText);
  const diagnostics: CommandCodeOutputDiagnostics = {
    finalText: result?.finalText, wrappedInMarkdown: Boolean(fenced), usage: result?.usage, durationMs: result?.durationMs,
    models, subtype: result?.subtype, stopReason: result?.stopReason, events,
    exitCode: exits[0]?.code ?? null, stderr: exits[0]?.stderr ?? '', normalizedFields: [], validationIssues: []
  };
  try {
    if (exits.length > 1 || exits.length === 1 && frames.at(-1) !== exits[0]) throw new OutputError('Envelope com saídas de processo inconsistentes', 'protocol');
    if (exits.length && exits[0]!.code !== 0) {
      // 8: turn budget reached; 9: the model produced no response. Both are transient.
      throw new OutputError(`Command Code saiu com código ${String(exits[0]!.code)}: ${String(exits[0]!.stderr).slice(0, 2000)}`, 'execution', exits[0]!.code === 8 || exits[0]!.code === 9);
    }
    if (results.length !== 1 || content.at(-1) !== result || result?.subtype !== 'success') throw new OutputError('Command Code não concluiu com um único resultado de sucesso', 'protocol');
    if (models.length !== 1 || models[0] !== config.commandCodeModel) throw new OutputError(`Command Code não confirmou uma única chamada ao modelo ${config.commandCodeModel}: ${JSON.stringify(models)}`, 'protocol', false);
    if (events.some((event) => ['tool_queued', 'tool_running', 'tool_completed', 'tool_errored', 'mod_error'].includes(String(event.type)))) throw new OutputError('A avaliação exige interpretação sem ferramentas e sem erros de mods', 'protocol');
    if (!finalText) throw new OutputError('Command Code não retornou texto final', 'json');
    const extracted = extractJsonText(finalText, normalize);
    let value: unknown;
    try { value = JSON.parse(extracted.json) as unknown; }
    catch (error) { throw new OutputError(error instanceof Error ? error.message : String(error), 'json'); }
    if (extracted.surrounded) diagnostics.normalizedFields.push('$ (texto fora do JSON)');
    try {
      const strict = validateInterpretation(value);
      diagnostics.strictResponse = strict;
      if (!extracted.surrounded) return strict;
    } catch (error) {
      diagnostics.strictError = error instanceof Error ? error.message : String(error);
    }
    if (normalize) diagnostics.normalizedFields.push(...normalizeInterpretationShape(value, { finalAttempt }));
    diagnostics.validationIssues = schemaFeedback(value);
    if (value && typeof value === 'object' && Array.isArray((value as Record<string, unknown>).actions)) {
      ((value as { actions: unknown[] }).actions).forEach((item, index) => {
        const action = item as Record<string, unknown> | null;
        if (action?.action === 'new' && action.demandRelation === 'new_independent' && action.relatedDemandId !== null) {
          diagnostics.validationIssues.push(`$.actions[${index}].relatedDemandId: deve ser null quando demandRelation é new_independent`);
        }
      });
    }
    try {
      return validateInterpretation(value);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!diagnostics.validationIssues.includes(message)) diagnostics.validationIssues.push(message);
      throw new OutputError(message, diagnostics.validationIssues.some((issue) => issue.includes('relatedDemandId')) ? 'business' : 'validation');
    }
  } finally { capture(diagnostics); }
}

export async function interpretWithCommandCode(context: ObserverContext, options: {
  command: string;
  env: NodeJS.ProcessEnv;
  effort?: string;
  recovery?: boolean;
  additionalInstructions?: string;
  imagePaths?: string[];
  capture?: (value: CommandCodeRunDiagnostics) => void;
}): Promise<Interpretation> {
  const effort = options.effort ?? 'high';
  if (!['low', 'high', 'max'].includes(effort)) throw new Error('Effort GLM inválido');
  const attempts: CommandCodeAttempt[] = [];
  let stage: CommandCodeRunDiagnostics['stage'] = 'failed';
  let prompt = `${interpretationPrompt(context, Boolean(options.imagePaths?.length))}\n\nSchema JSON obrigatório da resposta (todos os campos são obrigatórios):\n${JSON.stringify(interpretationSchema)}\n\nUse exatamente os nomes de campos e os valores de enum do schema, em inglês, e os literais JSON null, true e false. null só é aceito em demandId, demandVersion, relatedDemandId e projectId; campos de texto que não se aplicam (como decision fora de action=decision) recebem "" e listas vazias recebem []. Só os textos livres (resumos, títulos, requisitos, justificativas) ficam no idioma da conversa.`;
  if (options.additionalInstructions) prompt += `\n\n<instrucoes_adicionais_do_experimento>\n${options.additionalInstructions}\n</instrucoes_adicionais_do_experimento>`;
  const originalPrompt = prompt;
  for (let attempt = 1; attempt <= (options.recovery ? 2 : 1); attempt++) {
    const start = performance.now();
    const entry: CommandCodeAttempt = { attempt, durationMs: 0, inputSha256: createHash('sha256').update(prompt).digest('hex') };
    attempts.push(entry);
    try {
      const stdout = await runCommandCode(prompt, { command: options.command, env: options.env, effort,
        timeoutMs: config.codexInterpretationTimeoutMs, ...(options.imagePaths ? { imagePaths: options.imagePaths } : {}) });
      const response = parseCommandCodeOutput(stdout, (value) => { entry.diagnostics = value; }, options.recovery,
        !options.recovery || attempt === 2);
      entry.response = response;
      stage = attempt > 1 ? 'retry' : entry.diagnostics!.normalizedFields.length ? 'normalization' : 'direct';
      return response;
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
      entry.failureKind = error instanceof OutputError ? error.kind : 'execution';
      if (!options.recovery || attempt === 2 || !(error instanceof OutputError) || !error.retryable) throw error;
      const previous = typeof entry.diagnostics?.finalText === 'string' ? entry.diagnostics.finalText.slice(0, 80_000) : '(sem resposta final)';
      prompt = `${originalPrompt}\n\nA tentativa anterior foi rejeitada. Produza novamente a interpretação completa, corrigindo os erros abaixo. Não use ferramentas. Não altere identificadores ou relações apenas para satisfazer um formato; decida-os a partir do contexto original.\n<resposta_anterior>${previous}</resposta_anterior>\n<erros_de_validacao>${JSON.stringify(entry.diagnostics?.validationIssues.length ? entry.diagnostics.validationIssues : [entry.error])}</erros_de_validacao>\nRetorne somente o JSON completo conforme o schema.`;
    } finally {
      entry.durationMs = Math.round(performance.now() - start);
      options.capture?.({ stage, attempts });
    }
  }
  throw new Error('Nenhuma tentativa foi executada');

}

