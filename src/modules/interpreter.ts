import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { codexEnvironment, runCaptured } from './codex.js';
import { commandCodeEnvironment } from './commandcode-runtime.js';
import { interpretWithCommandCode } from './commandcode.js';
import type { CommandCodeRunDiagnostics } from './commandcode.js';

import { interpretationPrompt, interpretationSchema, validateInterpretation } from './interpreter-contract.js';
import type { Interpretation, ObserverContext, InterpreterStatus } from './interpreter-contract.js';
export * from './interpreter-contract.js';

let commandCodeStatus: InterpreterStatus = { state: 'checking', model: config.commandCodeModel, checkedAt: null,
  detail: 'Aguardando validação da autenticação do Command Code.' };

export function interpreterStatus(): InterpreterStatus {
  return { ...(config.aiProvider === 'codex' ? codexStatus : commandCodeStatus) };
}

export async function validateInterpreterAccess(): Promise<InterpreterStatus> {
  if (config.aiProvider === 'codex') return validateCodexAccess();
  commandCodeStatus = { state: 'checking', model: config.commandCodeModel, checkedAt: new Date().toISOString(), detail: 'Validando Command Code.' };
  try {
    await runCaptured(config.commandCodeCli, ['status'], { timeoutMs: 20_000, env: commandCodeEnvironment(), outputLimit: 20_000 });
    await runCaptured(config.aiSandboxCli, ['--ro-bind', '/', '/', '--', '/bin/true'], { timeoutMs: 10_000, outputLimit: 20_000 });
    commandCodeStatus.state = 'available';
    commandCodeStatus.detail = `Command Code autenticado; ${config.commandCodeModel}, effort ${config.commandCodeEffort}, sem fallback. Sandbox disponível.`;
  } catch (error) {
    commandCodeStatus.state = 'unavailable';
    commandCodeStatus.detail = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
  }
  return interpreterStatus();
}

export async function interpret(context: ObserverContext, imagePaths: string[] = []): Promise<Interpretation> {
  if (config.aiProvider === 'codex') return interpretWithCodex(context, imagePaths);
  if (commandCodeStatus.state !== 'available') throw new Error('Command Code não autenticado ou sandbox indisponível; lote preservado para retry');
  let run: CommandCodeRunDiagnostics | undefined;
  try {
    return await interpretWithCommandCode(context, { command: config.commandCodeCli, env: commandCodeEnvironment(),
      effort: config.commandCodeEffort, recovery: true, imagePaths, capture: (value) => { run = value; } });
  } finally {
    if (run && run.stage !== 'direct') {
      const repaired = [...new Set(run.attempts.flatMap((attempt) => attempt.diagnostics?.normalizedFields ?? [])
        .map((field) => field.replace(/\[\d+\]/g, '[]')))];
      const rejected = run.attempts.filter((attempt) => attempt.error).map((attempt) => `${attempt.failureKind}: ${attempt.error!.slice(0, 200)}`);
      console.warn(`[ai:interpreter] ${run.stage}; tentativas ${run.attempts.length}` +
        `${repaired.length ? `; normalizado ${repaired.join(', ')}` : ''}${rejected.length ? `; rejeitado ${rejected.join(' | ')}` : ''}`);
    }
  }
}
let codexStatus: InterpreterStatus = {
  state: 'checking',
  model: config.codexModel,
  checkedAt: null,
  detail: 'Aguardando validação da autenticação do Codex CLI.'
};

function legacyCodexStatus(): InterpreterStatus {
  return { ...codexStatus };
}

export async function validateCodexAccess(): Promise<InterpreterStatus> {
  codexStatus = {
    state: 'checking',
    model: config.codexModel,
    checkedAt: new Date().toISOString(),
    detail: 'Validando a autenticação do Codex CLI.'
  };

  try {
    await runCaptured(config.codexCli, ['login', 'status'], {
      timeoutMs: 10_000,
      outputLimit: 20_000,
      env: codexEnvironment()
    });
    codexStatus = {
      state: 'available',
      model: config.codexModel,
      checkedAt: new Date().toISOString(),
      detail: `Codex CLI autenticado. A interpretação usa ${config.codexModel} explicitamente, sem fallback; o acesso será confirmado na primeira execução.`
    };
  } catch (error) {
    codexStatus = {
      state: 'unavailable',
      model: config.codexModel,
      checkedAt: new Date().toISOString(),
      detail: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500)
    };
  }
  return legacyCodexStatus();
}

export async function interpretWithCodex(context: ObserverContext, imagePaths: string[] = []): Promise<Interpretation> {
  if (codexStatus.state !== 'available') {
    throw new Error(`Codex CLI não autenticado (${codexStatus.state}); lote preservado para retry`);
  }

  const directory = await mkdtemp(path.join(tmpdir(), 'whatsapp-observer-interpret-'));
  const schemaPath = path.join(directory, 'interpretation.schema.json');
  const outputPath = path.join(directory, 'interpretation.json');
  await writeFile(schemaPath, JSON.stringify(interpretationSchema), { mode: 0o600 });
  const prompt = interpretationPrompt(context, imagePaths.length > 0);

  try {
    const args = [
      'exec', '--model', config.codexModel,
      '--sandbox', 'read-only',
      '--ephemeral', '--ignore-user-config', '--skip-git-repo-check',
      '--output-schema', schemaPath,
      '--output-last-message', outputPath,
      ...imagePaths.flatMap((imagePath) => ['--image', imagePath]),
      '-'
    ];
    const { stdout, stderr } = await runCaptured(config.codexCli, args, {
      cwd: directory,
      timeoutMs: config.codexInterpretationTimeoutMs,
      input: prompt,
      outputLimit: 200_000,
      env: codexEnvironment()
    });
    const log = `${stdout}\n${stderr}`;
    if (!new RegExp(`model:\\s*${config.codexModel.replaceAll('-', '\\-')}`).test(log)) {
      throw new Error(`Codex CLI não confirmou o modelo ${config.codexModel}; nenhum fallback será usado`);
    }
    const outputText = (await readFile(outputPath, 'utf8')).trim();
    if (!outputText) throw new Error('Codex CLI concluiu sem JSON de interpretação');
    return validateInterpretation(JSON.parse(outputText) as unknown);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
