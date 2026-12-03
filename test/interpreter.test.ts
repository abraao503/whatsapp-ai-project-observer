process.env.AI_PROVIDER = 'codex';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ObserverContext } from '../src/modules/interpreter.js';

test('Codex interpretation attaches sampled video frames to the initial prompt', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'observer-interpreter-test-'));
  const cli = path.join(directory, 'codex');
  const argsPath = path.join(directory, 'args.json');
  const promptPath = path.join(directory, 'prompt.txt');
  const imageOne = path.join(directory, 'frame-1.jpg');
  const imageTwo = path.join(directory, 'frame-2.jpg');
  await writeFile(imageOne, 'frame one');
  await writeFile(imageTwo, 'frame two');
  await writeFile(cli, `#!/bin/sh
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  printf '%s\\n' 'Logged in'
  exit 0
fi
if [ "$1" != "exec" ]; then exit 2; fi
printf '%s\\n' "$@" > ${JSON.stringify(argsPath)}
output=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output-last-message) output=$2; shift 2 ;;
    --image) if [ ! -f "$2" ]; then printf '%s\\n' "Imagem ausente: $2" >&2; exit 1; fi; shift 2 ;;
    *) shift ;;
  esac
done
cat > ${JSON.stringify(promptPath)}
printf '%s' '{"conversationSummary":"O cliente mostrou o fluxo.","actions":[{"action":"new","demandId":null,"demandVersion":null,"demandRelation":"related_uncertain","relatedDemandId":33,"matchReason":"O assunto pode estar ligado ao card 33, mas o gatilho observado ainda não confirma que seja o mesmo problema.","projectId":2,"projectRelevance":"direct","title":"Corrigir falha no callback de transferência","summary":"O callback retorna erro quando não consegue entregar uma mensagem.","demandContext":"A falha ocorre quando a lista de mensagens está vazia.","type":"bug","requirements":["Finalizar o atendimento mesmo sem mensagem"],"requirementsToAdd":[],"requirementsToRemove":[],"openQuestions":[],"openQuestionsToAdd":[],"openQuestionsToResolve":[],"progressNote":"","ready":true,"confidence":0.91,"decision":"","evidenceMessageIds":["17"]}]}' > "$output"
printf '%s\\n' 'model: gpt-6-luna'
`);
  await chmod(cli, 0o700);
  const envNames = ['CODEX_CLI', 'CODEX_MODEL', 'CODEX_HOME'];
  const original = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  Object.assign(process.env, { CODEX_CLI: cli, CODEX_MODEL: 'gpt-6-luna', CODEX_HOME: directory });

  try {
    const { interpret, validateCodexAccess } = await import('../src/modules/interpreter.js');
    const status = await validateCodexAccess();
    assert.equal(status.state, 'available');
    const context: ObserverContext = {
      conversation: { provider: 'waha', instance: 'observer', remoteJid: 'chat@c.us', summary: '', decisions: [] },
      recentMessages: [],
      projects: [{
        id: 2, name: 'CRM', description: 'Sistema de atendimento.', technicalInstructions: '',
        demands: [{
          id: 33, version: 2, title: 'Encerrar contato ao receber status encerrado.',
          summary: 'Finaliza o atendimento quando a IA retorna status encerrado.', type: 'bug', status: 'ready',
          linearStateType: 'started', origin: 'this_conversation', requirements: [], openQuestions: [],
          linearIdentifier: 'ABR-33', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-10T00:00:00.000Z',
          evidenceExcerpts: [{ sentAt: '2026-10-10T00:00:00.000Z', sender: 'Cliente', text: 'A IA retorna encerrado.' }]
        }]
      }],
      batchMessages: [{ id: '17', sentAt: new Date().toISOString(), sender: 'Cliente', fromMe: false, kind: 'video', text: 'Vídeo enviado.' }],
      videoFrames: [
        { messageId: '17', frameNumber: 1, timestampSeconds: 1.5, durationSeconds: 6 },
        { messageId: '17', frameNumber: 2, timestampSeconds: 4.5, durationSeconds: 6 }
      ]
    };
    const result = await interpret(context, [imageOne, imageTwo]);
    assert.equal(result.actions.length, 1);
    assert.equal(result.actions[0]?.demandRelation, 'related_uncertain');
    assert.equal(result.actions[0]?.relatedDemandId, 33);
    const args = (await readFile(argsPath, 'utf8')).trim().split('\n');
    assert.equal(args[args.indexOf('--model') + 1], 'gpt-6-luna');
    const images = args.flatMap((value, index) => value === '--image' ? [args[index + 1]!] : []);
    assert.deepEqual(images, [imageOne, imageTwo]);
    const prompt = await readFile(promptPath, 'utf8');
    assert.match(prompt, /"timestampSeconds":1\.5/);
    assert.match(prompt, /mesma ordem/);
    assert.match(prompt, /identidade da demanda/i);
    assert.match(prompt, /sintoma observável, o gatilho\/reprodução e o resultado esperado/);
    assert.match(prompt, /mesmo projeto, módulo, endpoint/);
    assert.match(prompt, /demandas separadas/);
    assert.match(prompt, /requirementsToAdd/);
    assert.match(prompt, /progressNote/);
    assert.match(prompt, /related_uncertain/);
    assert.match(prompt, /"linearIdentifier":"ABR-33"/);
    assert.match(prompt, /"origin":"this_conversation"/);
    assert.match(prompt, /"evidenceExcerpts"/);
    assert.ok(args.includes('--sandbox') && args[args.indexOf('--sandbox') + 1] === 'read-only');
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test('interpreter instructions take the operator name from configuration', async () => {
  const { interpreterInstructions } = await import('../src/modules/interpreter.js');
  const named = interpreterInstructions('Maria Souza');
  assert.match(named, /Maria Souza é o nome do Operador\. Nos cards e resumos, chame quem envia fromMe=true apenas de Operador/);
  const unnamed = interpreterInstructions('');
  assert.doesNotMatch(unnamed, /é o nome do Operador/);
  assert.match(unnamed, /- Nos cards e resumos, chame quem envia fromMe=true apenas de Operador/);
  for (const instructions of [named, unnamed]) {
    assert.doesNotMatch(instructions, /\{\{|Abraão|Clara|ENCERRADO/);
  }
});
