import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { runCaptured } from './process.js';
import { commandCodeMod } from './commandcode-mod.js';

export function commandCodeEnvironment(): NodeJS.ProcessEnv {
  const allowed = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'COMMAND_CODE_API_KEY'];
  return Object.fromEntries(allowed.flatMap((name) => process.env[name] ? [[name, process.env[name]]] : []));
}

async function snapshotFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target);
      else files.push(path.relative(root, target));
      if (files.length > 30_000) throw new Error('Snapshot excede 30.000 arquivos');
    }
  }
  await visit(root);
  return files.sort();
}

export async function runCommandCode(prompt: string, options: {
  command: string;
  env: NodeJS.ProcessEnv;
  effort: string;
  timeoutMs: number;
  imagePaths?: string[];
  repositoryPath?: string;
}): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'observer-commandcode-'));
  try {
    const home = path.join(directory, 'home');
    const temporary = path.join(directory, 'tmp');
    await mkdir(path.join(home, '.commandcode'), { recursive: true });
    await mkdir(temporary);
    if (options.env.HOME && !options.env.COMMAND_CODE_API_KEY) {
      try { await copyFile(path.join(options.env.HOME, '.commandcode/auth.json'), path.join(home, '.commandcode/auth.json')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const imagePaths = options.imagePaths ?? [];
    if (imagePaths.length > config.videoMaxFramesPerBatch) throw new Error('Quadros excedem o limite do lote');
    const images = await Promise.all(imagePaths.map(async (file) => {
      const bytes = await readFile(file);
      if (bytes.length > 5 * 1024 * 1024) throw new Error('Quadro excede 5 MiB');
      const extension = path.extname(file).toLowerCase();
      const mime = extension === '.png' ? 'image/png' : ['.jpg', '.jpeg'].includes(extension) ? 'image/jpeg' : extension === '.webp' ? 'image/webp' : null;
      if (!mime) throw new Error('Formato de quadro não suportado');
      return { type: 'image' as const, source: { type: 'base64' as const, media_type: mime, data: bytes.toString('base64') } };
    }));
    const mode = options.repositoryPath ? 'analysis' : 'interpretation';
    const modPath = path.join(directory, 'observer.mjs');
    await writeFile(modPath, commandCodeMod({ mode, images, ...(options.repositoryPath ? {
      repositoryPath: options.repositoryPath, files: await snapshotFiles(options.repositoryPath)
    } : {}) }), { mode: 0o600 });
    // JS is emitted by tsc; source runs use the installed tsx loader by absolute path.
    const builtStream = path.join(__dirname, 'commandcode-stream.js');
    const streamArgs = existsSync(builtStream) ? [builtStream] : ['--import', require.resolve('tsx'), path.join(__dirname, 'commandcode-stream.ts')];
    const args = [
      '--die-with-parent', '--new-session', '--unshare-pid', '--ro-bind', '/', '/',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--bind', directory, directory,
      ...(options.repositoryPath ? ['--ro-bind', options.repositoryPath, options.repositoryPath] : []),
      ...(path.isAbsolute(options.command) && options.command.startsWith('/tmp/') ? ['--ro-bind', path.dirname(options.command), path.dirname(options.command)] : []),
      '--chdir', options.repositoryPath ?? directory,
      '--', process.execPath, ...streamArgs, options.command,
      '-p', '--model', config.commandCodeModel, '--effort', options.effort, '--output-format', 'json',
      '--no-session', '--no-skills', '--no-auto-update', '--skip-onboarding', '--mod', modPath,
      '--permission-mode', 'plan', '--max-turns', options.repositoryPath ? '30' : '1'
    ];
    const { stdout } = await runCaptured(config.aiSandboxCli, args, {
      cwd: options.repositoryPath ?? directory,
      env: { ...options.env, HOME: home, TMPDIR: temporary, XDG_CONFIG_HOME: path.join(home, '.config') },
      timeoutMs: options.timeoutMs, outputLimit: 1_000_000, input: prompt
    });
    const expected = `observer:ready:${mode}:${images.length}`;
    if (!stdout.split('\n').some((line) => {
      try { const frame = JSON.parse(line); return frame.type === 'event' && frame.event?.type === 'notice' && frame.event.message === expected; }
      catch { return false; }
    })) {
      // Preserve CLI failures for the caller's parser/diagnostics, even before mod startup.
      const exit = stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((frame) => frame.type === 'process_exit');
      if (exit?.code === 0) throw new Error('Command Code não confirmou o isolamento e os anexos do Observer');
    }
    return stdout;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
