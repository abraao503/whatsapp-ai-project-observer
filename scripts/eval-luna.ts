import 'dotenv/config';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { config } from '../src/config.js';
import { codexEnvironment, runCaptured } from '../src/modules/codex.js';
import type { Interpretation } from '../src/modules/interpreter.js';
import { interpretWithCodex, interpretationPrompt, interpretationSchema, validateCodexAccess } from '../src/modules/interpreter.js';

import { evaluate, pad, parseRuns } from './eval-support.js';
import type { EvalCase, EvalResult } from './eval-support.js';
import type { CommandCodeRunDiagnostics } from './eval-commandcode.js';
import { commandCodeEnvironment } from '../src/modules/commandcode-runtime.js';

async function main(): Promise<void> {
  const runs = parseRuns(process.argv.slice(2));
  const providerIndex = process.argv.indexOf('--provider');
  const provider = providerIndex < 0 ? config.aiProvider : process.argv[providerIndex + 1];
  if (provider !== 'codex' && provider !== 'commandcode') throw new Error('--provider deve ser codex ou commandcode');
  const recovery = process.argv.includes('--recovery') || providerIndex < 0 && provider === 'commandcode';
  if (recovery && provider !== 'commandcode') throw new Error('--recovery está disponível apenas no eval Command Code');
  const effortIndex = process.argv.indexOf('--effort');
  if (effortIndex >= 0 && provider === 'codex') throw new Error('--effort está disponível apenas no eval Command Code');
  const effort = provider === 'commandcode' ? (effortIndex < 0 ? config.commandCodeEffort : process.argv[effortIndex + 1]) : 'cli-default';
  if (provider === 'commandcode' && !['low', 'high', 'max'].includes(effort ?? '')) throw new Error('--effort deve ser low, high ou max');
  const identityOnly = process.argv.includes('--identity-only');
  const caseDirectory = path.resolve(process.cwd(), 'scripts/eval-cases');
  const files = (await readdir(caseDirectory)).filter((file) => file.endsWith('.json')).sort();
  let cases = await Promise.all(files.map(async (file) =>
    JSON.parse(await readFile(path.join(caseDirectory, file), 'utf8')) as EvalCase
  ));
  if (identityOnly) cases = cases.filter((item) => item.name.toLocaleLowerCase().includes('mesmo módulo'));
  const caseIndex = process.argv.indexOf('--case');
  const caseFilter = caseIndex >= 0 ? process.argv[caseIndex + 1]?.toLocaleLowerCase() : undefined;
  if (caseIndex >= 0 && (!caseFilter || caseFilter.startsWith('--'))) throw new Error('--case exige um texto');
  if (caseFilter) cases = cases.filter((item) => caseFilter.split('|').some((part) => item.name.toLocaleLowerCase().includes(part.trim())));
  if (!cases.length) throw new Error('Nenhum caso de avaliação foi encontrado');

  const command = provider === 'codex' ? config.codexCli : process.env.COMMAND_CODE_CLI ?? 'cmd';
  const model = provider === 'codex' ? config.codexModel : config.commandCodeModel;
  const env = provider === 'codex' ? codexEnvironment() : commandCodeEnvironment();
  if (provider === 'codex') {
    const status = await validateCodexAccess();
    if (status.state !== 'available') throw new Error(`Codex CLI indisponível: ${status.detail}`);
  } else {
    await runCaptured(command, ['status'], { timeoutMs: 20_000, env });
  }
  const { stdout: cliVersion } = await runCaptured(command, ['--version'], { timeoutMs: 10_000, env });
  const startedAt = new Date().toISOString();
  const outputIndex = process.argv.indexOf('--output');
  const outputArgument = outputIndex < 0 ? `eval-results/${startedAt.replaceAll(':', '-')}-${provider}.json` : process.argv[outputIndex + 1];
  if (!outputArgument || outputArgument.startsWith('--')) throw new Error('--output exige um caminho');
  const output = path.resolve(outputArgument);
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const results: Array<EvalResult & { run: number; durationMs: number; response?: Interpretation; error?: string;
    initialPassed?: boolean; firstAttemptPassed?: boolean; recoveryStage?: string; attemptCount?: number; diagnostics?: CommandCodeRunDiagnostics }> = [];
  const report = {
    provider, model, effort, cliVersion: cliVersion.trim(), startedAt, completedAt: null as string | null,
    runs, timeoutMs: config.codexInterpretationTimeoutMs,
    protocol: { recovery, normalization: recovery ? 'decision-null-for-non-decision' : 'none', maxAttempts: recovery ? 2 : 1, maxTurnsPerAttempt: provider === 'commandcode' ? 1 : null,
      retryUsesExpectedActions: false, schemaFeedback: provider === 'commandcode' },
    schemaSha256: hash(JSON.stringify(interpretationSchema)),
    cases: cases.map((item) => ({ name: item.name, expected: item.expected, contextSha256: hash(JSON.stringify(item.context)), promptSha256: hash(interpretationPrompt(item.context)) })),
    results,
    summary: {} as Record<string, number>
  };
  await mkdir(path.dirname(output), { recursive: true });
  const save = async () => {
    const passed = results.filter((item) => item.passed).length;
    const durations = results.map((item) => item.durationMs).sort((a, b) => a - b);
    report.summary = {
      planned: cases.length * runs, completed: results.length, passed,
      strictPassed: results.filter((item) => item.passed && !item.warnings.length).length,
      relationWarnings: results.filter((item) => item.warnings.length).length,
      errors: results.filter((item) => item.error).length,
      initialPassed: results.filter((item) => item.initialPassed).length,
      firstAttemptPassed: results.filter((item) => item.firstAttemptPassed).length,
      normalizedRecovered: results.filter((item) => item.passed && item.recoveryStage === 'normalization').length,
      retryRecovered: results.filter((item) => item.passed && item.recoveryStage === 'retry').length,
      retriedCases: results.filter((item) => (item.attemptCount ?? 1) > 1).length,
      totalAttempts: results.reduce((total, item) => total + (item.attemptCount ?? 1), 0),
      accuracyPercent: results.length ? passed / results.length * 100 : 0,
      totalDurationMs: durations.reduce((a, b) => a + b, 0),
      meanDurationMs: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0,
      medianDurationMs: durations.length ? (durations[Math.floor((durations.length - 1) / 2)]! + durations[Math.floor(durations.length / 2)]!) / 2 : 0
    };
    await writeFile(`${output}.tmp`, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    await rename(`${output}.tmp`, output);
  };
  await save();
  console.log(`Modelo: ${model} | Effort: ${effort} | CLI: ${cliVersion.trim()} | Casos: ${cases.length} | Execuções: ${runs}`);
  console.log(`Relatório: ${output}`);
  for (let run = 1; run <= runs; run += 1) {
    for (const testCase of cases) {
      console.log(`Executando ${testCase.name} (${run}/${runs})…`);
      const start = performance.now();
      let diagnostics: CommandCodeRunDiagnostics | undefined;
      try {
        const response = provider === 'codex' ? await interpretWithCodex(testCase.context)
          : await (await import('./eval-commandcode.js')).interpretWithCommandCode(testCase.context, {
            command, env, effort: effort!, recovery, capture: (value) => { diagnostics = value; }
          });
        const evaluated = evaluate(testCase, response);
        results.push({ ...evaluated, run, durationMs: Math.round(performance.now() - start), response, ...(diagnostics === undefined ? {} : { diagnostics }) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ name: testCase.name, expected: JSON.stringify(testCase.expected), obtained: 'ERRO', passed: false,
          failures: [message], warnings: [], error: message, run, durationMs: Math.round(performance.now() - start), ...(diagnostics === undefined ? {} : { diagnostics }) });
      }
      const saved = results.at(-1)!;
      const first = diagnostics?.attempts[0];
      saved.initialPassed = first?.diagnostics?.strictResponse ? evaluate(testCase, first.diagnostics.strictResponse).passed : provider === 'codex' && saved.passed;
      saved.firstAttemptPassed = first?.response ? evaluate(testCase, first.response).passed : provider === 'codex' && saved.passed;
      saved.recoveryStage = diagnostics?.stage ?? 'direct';
      saved.attemptCount = diagnostics?.attempts.length ?? 1;
      await save();
      const result = results.at(-1)!;
      console.log(`${pad(testCase.name, 55)} ${result.passed ? 'PASSOU' : 'FALHOU'} ${(result.durationMs / 1000).toFixed(1)}s`);
      for (const failure of result.failures) console.log(`  ${failure}`);
      for (const warning of result.warnings) console.log(`  aviso: ${warning}`);
    }
  }
  report.completedAt = new Date().toISOString();
  await save();
  console.log(`\nAcurácia: ${report.summary.passed}/${results.length} (${report.summary.accuracyPercent!.toFixed(1)}%) | Sem aviso de relação: ${report.summary.strictPassed}/${results.length} | Média: ${(report.summary.meanDurationMs! / 1000).toFixed(1)}s`);
  if (recovery) console.log(`Direto: ${report.summary.initialPassed} | Normalização: +${report.summary.normalizedRecovered} | Retry: +${report.summary.retryRecovered} | Tentativas: ${report.summary.totalAttempts}`);
  if (report.summary.passed !== results.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[eval] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
