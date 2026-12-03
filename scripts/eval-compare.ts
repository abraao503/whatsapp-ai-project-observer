import { readFile, writeFile } from 'node:fs/promises';

interface Report {
  provider: string;
  model: string;
  effort?: string;
  completedAt: string | null;
  runs: number;
  schemaSha256: string;
  protocol?: unknown;
  cases: Array<{ name: string; expected: unknown; contextSha256: string; promptSha256: string }>;
  results: Array<{ name: string; run: number; passed: boolean; durationMs: number; error?: string; failures: string[];
    initialPassed?: boolean; firstAttemptPassed?: boolean; recoveryStage?: string; attemptCount?: number;
    diagnostics?: { wrappedInMarkdown?: boolean; attempts?: Array<{ diagnostics?: { wrappedInMarkdown?: boolean } }> } }>;
}

export function compareReports(baseline: Report, candidate: Report) {
  if (!baseline.completedAt || !candidate.completedAt) throw new Error('As duas execuções precisam estar concluídas');
  if (baseline.runs !== candidate.runs || baseline.schemaSha256 !== candidate.schemaSha256 ||
      JSON.stringify(baseline.cases) !== JSON.stringify(candidate.cases)) {
    throw new Error('As execuções precisam usar os mesmos casos, expectativas, prompts, schema e repetições');
  }
  const summarize = (report: Report, name?: string) => {
    if (report.results.length !== report.cases.length * report.runs) throw new Error('Relatório com quantidade incompleta de resultados');
    for (const testCase of report.cases) {
      const runs = report.results.filter((result) => result.name === testCase.name).map((result) => result.run).sort((a, b) => a - b);
      if (JSON.stringify(runs) !== JSON.stringify(Array.from({ length: report.runs }, (_, index) => index + 1))) {
        throw new Error(`Resultados ausentes ou duplicados para ${testCase.name}`);
      }
    }
    const results = report.results.filter((result) => name === undefined || result.name === name);
    const durations = results.map((result) => result.durationMs).sort((a, b) => a - b);
    const passed = results.filter((result) => result.passed).length;
    return {
      model: report.model, effort: report.effort ?? 'cli-default', total: results.length, passed, errors: results.filter((result) => result.error).length,
      protocol: report.protocol ?? 'legacy-single-attempt',
      initialPassed: results.filter((result) => result.initialPassed ?? result.passed).length,
      firstAttemptPassed: results.filter((result) => result.firstAttemptPassed ?? result.passed).length,
      normalizedRecovered: results.filter((result) => result.passed && result.recoveryStage === 'normalization').length,
      retryRecovered: results.filter((result) => result.passed && result.recoveryStage === 'retry').length,
      retriedCases: results.filter((result) => (result.attemptCount ?? 1) > 1).length,
      totalAttempts: results.reduce((total, result) => total + (result.attemptCount ?? 1), 0),
      markdownWrappedResponses: results.filter((result) => result.diagnostics?.wrappedInMarkdown ||
        result.diagnostics?.attempts?.some((attempt) => attempt.diagnostics?.wrappedInMarkdown)).length,
      accuracyPercent: passed / results.length * 100,
      meanDurationMs: durations.reduce((sum, value) => sum + value, 0) / durations.length,
      medianDurationMs: (durations[Math.floor((durations.length - 1) / 2)]! + durations[Math.floor(durations.length / 2)]!) / 2,
      failures: results.filter((result) => !result.passed).map(({ name, run, failures }) => ({ name, run, failures }))
    };
  };
  const before = summarize(baseline);
  const after = summarize(candidate);
  return {
    baseline: before, candidate: after,
    meanSpeedup: before.meanDurationMs / after.meanDurationMs,
    cases: baseline.cases.map(({ name }) => ({ name, baseline: summarize(baseline, name), candidate: summarize(candidate, name) })),
    notes: [
      'Comparação dos CLIs com seus modelos; os prompts base, contextos, expectativas e schema têm os mesmos hashes.',
      'Luna recebe schema pela saída estruturada do Codex; GLM recebe schema no prompt. Ambos passam pela validação da aplicação.',
      'Tempos incluem inicialização do CLI e podem refletir cache, rede e configurações padrão de cada provedor.',
      'Compare também protocol e totalAttempts: uma execução com recuperação pode usar duas chamadas por caso; o gabarito nunca participa do feedback.',
      `Amostra de ${baseline.cases.length} cenários sintéticos de texto; não valida mídia, análise de repositório nem sincronização com Linear.`
    ]
  };
}

async function main() {
  const [baselinePath, candidatePath, outputPath] = process.argv.slice(2);
  if (!baselinePath || !candidatePath) throw new Error('Uso: npm run eval:compare -- baseline.json candidate.json [comparison.json]');
  const reports = await Promise.all([baselinePath, candidatePath].map(async (file) => JSON.parse(await readFile(file, 'utf8')) as Report));
  const comparison = compareReports(reports[0]!, reports[1]!);
  if (outputPath) await writeFile(outputPath, `${JSON.stringify(comparison, null, 2)}\n`, { mode: 0o600 });
  for (const summary of [comparison.baseline, comparison.candidate]) {
    console.log(`${summary.model} (${summary.effort}): ${summary.passed}/${summary.total} (${summary.accuracyPercent.toFixed(1)}%), média ${(summary.meanDurationMs / 1000).toFixed(2)}s, mediana ${(summary.medianDurationMs / 1000).toFixed(2)}s, erros ${summary.errors}`);
  }
  console.log(`Razão de tempos médios (baseline/candidato): ${comparison.meanSpeedup.toFixed(2)}x`);
  for (const item of comparison.cases) console.log(`${item.name}: ${item.baseline.passed}/${item.baseline.total} → ${item.candidate.passed}/${item.candidate.total}`);
}

if (require.main === module) {
  main().catch((error) => { console.error(`[eval:compare] ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
}
