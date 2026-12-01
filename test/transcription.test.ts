import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('transcribes with the mocked OpenAI API and converts unsupported audio to WAV', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'observer-transcription-test-'));
  const ffmpeg = path.join(directory, 'ffmpeg');
  const ffmpegArgsPath = path.join(directory, 'ffmpeg-args.json');
  await writeFile(ffmpeg, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(ffmpegArgsPath)}, JSON.stringify(args));
fs.writeFileSync(args.at(-1), 'fixture wav');
`);
  await chmod(ffmpeg, 0o700);

  const original = {
    ffmpeg: process.env.FFMPEG_CLI,
    apiKey: process.env.OPENAI_API_KEY,
    model: process.env.OPENAI_TRANSCRIPTION_MODEL
  };
  const originalFetch = globalThis.fetch;
  process.env.FFMPEG_CLI = ffmpeg;
  process.env.OPENAI_API_KEY = 'test-openai-key';
  process.env.OPENAI_TRANSCRIPTION_MODEL = 'test-transcription-model';
  const requests: Array<{ name: string; type: string; text: string }> = [];
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), 'https://api.openai.com/v1/audio/transcriptions');
    assert.equal(init?.method, 'POST');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-openai-key');
    const form = init?.body as FormData;
    assert.equal(form.get('model'), 'test-transcription-model');
    assert.deepEqual(form.getAll('languages[]'), ['pt']);
    const file = form.get('file') as File;
    requests.push({ name: file.name, type: file.type, text: await file.text() });
    return new Response(JSON.stringify({ text: 'Precisamos exportar o relatório em CSV.' }), { status: 200 });
  };

  try {
    const { transcribeAudio } = await import('../src/modules/transcription.js');
    assert.equal(await transcribeAudio(Buffer.from('fixture ogg'), 'audio/ogg'), 'Precisamos exportar o relatório em CSV.');
    assert.equal(await transcribeAudio(Buffer.from('fixture opus'), 'audio/opus'), 'Precisamos exportar o relatório em CSV.');

    assert.deepEqual(requests, [
      { name: 'audio.ogg', type: 'audio/ogg', text: 'fixture ogg' },
      { name: 'audio.wav', type: 'audio/wav', text: 'fixture wav' }
    ]);
    const ffmpegArgs = JSON.parse(await readFile(ffmpegArgsPath, 'utf8')) as string[];
    assert.equal(ffmpegArgs[ffmpegArgs.indexOf('-ar') + 1], '16000');
    assert.equal(ffmpegArgs[ffmpegArgs.indexOf('-ac') + 1], '1');
    assert.ok(ffmpegArgs.includes('pcm_s16le'));
    assert.match(ffmpegArgs.at(-1) ?? '', /normalized\.wav$/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries({
      FFMPEG_CLI: original.ffmpeg,
      OPENAI_API_KEY: original.apiKey,
      OPENAI_TRANSCRIPTION_MODEL: original.model
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
