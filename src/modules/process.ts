import { spawn } from 'node:child_process';
import path from 'node:path';

export function runCaptured(
  executable: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number; input?: string; outputLimit?: number; env?: NodeJS.ProcessEnv }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: options.env ?? process.env,
      detached: process.platform !== 'win32'
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let collected = 0;
    let stderrBytes = 0;
    let finished = false;
    const killProcessGroup = () => {
      if (process.platform !== 'win32' && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // O processo pode já ter encerrado ou ter perdido o grupo.
        }
      }
      child.kill('SIGKILL');
    };
    const fail = (error: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      killProcessGroup();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error(`Processo ${path.basename(executable)} excedeu o timeout`)), options.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      collected += chunk.length;
      if (collected > (options.outputLimit ?? 1_000_000)) {
        fail(new Error(`Processo ${path.basename(executable)} excedeu o limite de saída`));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const remaining = 100_000 - stderrBytes;
      if (remaining <= 0) return;
      const limited = chunk.subarray(0, remaining);
      stderr.push(limited);
      stderrBytes += limited.length;
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') fail(error);
    });
    child.on('error', (error) => fail(new Error(`Não foi possível executar ${path.basename(executable)}: ${error.message}`)));
    child.on('close', (code) => {
      if (finished) return;
      clearTimeout(timer);
      finished = true;
      const out = Buffer.concat(stdout).toString('utf8');
      const err = Buffer.concat(stderr).toString('utf8');
      if (code !== 0) reject(new Error(`${path.basename(executable)} saiu com código ${code}: ${err.slice(0, 500)}`));
      else resolve({ stdout: out, stderr: err });
    });
    child.stdin.end(options.input ?? '');
  });
}

