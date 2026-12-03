import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import { codexEnvironment } from '../src/modules/codex.js';
import { interpretWithCommandCode } from './eval-commandcode.js';
import type { CommandCodeRunDiagnostics } from './eval-commandcode.js';
import { evaluate } from './eval-support.js';
import type { EvalCase } from './eval-support.js';

async function main() {
  const testCase = JSON.parse(await readFile('scripts/eval-cases/instagram-api-date-layout.json', 'utf8')) as EvalCase;
  const instruction = 'Quando uma mensagem reafirmar explicitamente uma demanda existente, registre action=update para associar a nova evidência à demanda, mesmo sem requisito novo. Preserve a identidade de cada assunto. Não duplique requisitos: deixe requirementsToAdd vazio quando não houver novidade e mantenha os demais campos incrementais vazios quando não se aplicarem.';
  const env = { ...codexEnvironment(), ...(process.env.COMMAND_CODE_API_KEY ? { COMMAND_CODE_API_KEY: process.env.COMMAND_CODE_API_KEY } : {}) };
  const report = { kind: 'diagnostic-policy-control', startedAt: new Date().toISOString(), completedAt: null as string | null,
    model: 'z-ai/glm-5.3-flash', effort: 'high', case: testCase.name, instruction,
    warning: 'Controle com regra de domínio explicitada após observar uma ambiguidade do gabarito. Não é nova pontuação da suíte e não prova capacidade geral do modelo.',
    results: [] as unknown[] };
  for (let run = 1; run <= 3; run++) {
    let diagnostics: CommandCodeRunDiagnostics | undefined;
    const start = performance.now();
    try {
      const response = await interpretWithCommandCode(testCase.context, { command: process.env.COMMAND_CODE_CLI ?? 'cmd', env,
        effort: 'high', recovery: true, additionalInstructions: instruction, capture: (value) => { diagnostics = value; } });
      const result = evaluate(testCase, response);
      report.results.push({ run, ...result, durationMs: Math.round(performance.now() - start), response, diagnostics });
      console.log(`Controle ${run}/3: ${result.passed ? 'PASSOU' : 'FALHOU'}; ações: ${response.actions.length}`);
    } catch (error) {
      report.results.push({ run, passed: false, error: error instanceof Error ? error.message : String(error), durationMs: Math.round(performance.now() - start), diagnostics });
      console.log(`Controle ${run}/3: ERRO`);
    }
    await writeFile('eval-results/glm-policy-control.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  }
  report.completedAt = new Date().toISOString();
  await writeFile('eval-results/glm-policy-control.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
