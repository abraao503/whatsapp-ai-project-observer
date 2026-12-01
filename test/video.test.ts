import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('video preparation transcribes extracted audio through mocked OpenAI and cleans temporary files', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'observer-video-test-'));
  const ffmpeg = path.join(directory, 'ffmpeg');
  const ffprobe = path.join(directory, 'ffprobe');
  const ffmpegArgsPath = path.join(directory, 'ffmpeg-args.jsonl');
  await writeFile(ffprobe, `#!/bin/sh
case "$*" in
  *.mov*) printf '%s\\n' '{"format":{"duration":"181"},"streams":[{"codec_type":"video"},{"codec_type":"audio"}]}' ;;
  *) printf '%s\\n' '{"format":{"duration":"6"},"streams":[{"codec_type":"video"},{"codec_type":"audio"}]}' ;;
esac
`);
  await writeFile(ffmpeg, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ffmpegArgsPath)}, JSON.stringify(args) + '\\n');
fs.writeFileSync(args.at(-1), args.at(-1).endsWith('.jpg') ? 'fixture jpeg' : 'fixture wav');
`);
  for (const executable of [ffmpeg, ffprobe]) await chmod(executable, 0o700);

  const envNames = ['FFMPEG_CLI', 'FFPROBE_CLI', 'OPENAI_API_KEY', 'OPENAI_TRANSCRIPTION_MODEL', 'MAX_VIDEO_BYTES'];
  const original = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, {
    FFMPEG_CLI: ffmpeg,
    FFPROBE_CLI: ffprobe,
    OPENAI_API_KEY: 'test-openai-key',
    OPENAI_TRANSCRIPTION_MODEL: 'test-transcription-model',
    MAX_VIDEO_BYTES: '64'
  });
  const transcriptionUploads: Array<{ name: string; type: string; text: string }> = [];
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), 'https://api.openai.com/v1/audio/transcriptions');
    assert.equal(init?.method, 'POST');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-openai-key');
    const form = init?.body as FormData;
    assert.equal(form.get('model'), 'test-transcription-model');
    assert.deepEqual(form.getAll('languages[]'), ['pt']);
    const file = form.get('file') as File;
    transcriptionUploads.push({ name: file.name, type: file.type, text: await file.text() });
    return new Response(JSON.stringify({ text: 'A pessoa toca no botão exportar.' }), { status: 200 });
  };

  try {
    const { allocateVideoFrameCounts, prepareVideo, videoFrameTimestamps } = await import('../src/modules/video.js');
    assert.deepEqual(videoFrameTimestamps(6, 2), [1.5, 4.5]);
    assert.deepEqual(allocateVideoFrameCounts(4, 6, 2), [0, 1, 0, 1]);
    assert.deepEqual(allocateVideoFrameCounts(2, 2, 3), [2, 1]);

    const prepared = await prepareVideo(Buffer.from('video fixture'), 'video/mp4', { frameCount: 2, transcribe: true });
    assert.equal(prepared.durationSeconds, 6);
    assert.equal(prepared.transcript, 'A pessoa toca no botão exportar.');
    assert.deepEqual(prepared.frames.map((frame) => frame.timestampSeconds), [1.5, 4.5]);
    assert.equal((await stat(prepared.frames[0]!.path)).size, Buffer.byteLength('fixture jpeg'));
    assert.deepEqual(transcriptionUploads, [{ name: 'audio.wav', type: 'audio/wav', text: 'fixture wav' }]);

    const ffmpegCalls = (await readFile(ffmpegArgsPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[]);
    assert.equal(ffmpegCalls.length, 3, 'extrai o áudio uma vez e gera apenas os dois quadros configurados');
    assert.ok(ffmpegCalls[0]?.includes('-map'));
    assert.equal(ffmpegCalls[0]?.[ffmpegCalls[0]!.indexOf('-ar') + 1], '16000');
    assert.equal(ffmpegCalls[0]?.[ffmpegCalls[0]!.indexOf('-ac') + 1], '1');
    assert.ok(ffmpegCalls[0]?.includes('pcm_s16le'));
    assert.deepEqual(ffmpegCalls.slice(1).map((args) => args[args.indexOf('-ss') + 1]), ['1.5', '4.5']);
    const framePath = prepared.frames[0]!.path;
    await prepared.cleanup();
    await assert.rejects(stat(framePath), { code: 'ENOENT' });

    await assert.rejects(
      prepareVideo(Buffer.alloc(65), 'video/mp4', { frameCount: 0, transcribe: false }),
      /MAX_VIDEO_BYTES/
    );
    await assert.rejects(
      prepareVideo(Buffer.from('video fixture'), 'video/quicktime', { frameCount: 0, transcribe: false }),
      /VIDEO_MAX_DURATION_SECONDS/
    );
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
