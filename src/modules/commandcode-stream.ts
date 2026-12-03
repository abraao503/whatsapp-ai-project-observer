// Keep the growing message_update/thinking stream out of the buffered runner.
// The parent owns the timeout and process group, including this child CLI.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error('Command Code CLI ausente');
const child = spawn(command, args, { stdio: ['inherit', 'pipe', 'pipe'], shell: false });
const relevant = new Set(['model_request_start', 'tool_queued', 'tool_running', 'tool_completed', 'tool_errored', 'mod_error']);
let malformed = false;
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr = (stderr + chunk.toString()).slice(0, 100_000);
});
const lines = createInterface({ input: child.stdout });
lines.on('line', (line) => {
  if (!line.trim()) return;
  try {
    const frame = JSON.parse(line);
    if (frame.type === 'result' || frame.type === 'event' && relevant.has(frame.event?.type)) {
      process.stdout.write(`${line}\n`);
    }
    if (frame.type === 'event' && frame.event?.type === 'notice' && frame.event.message?.startsWith('observer:')) process.stdout.write(`${line}\n`);
  } catch {
    malformed = true;
    console.error('Command Code emitiu uma linha que não é JSON');
  }
});
child.on('error', (error) => { stderr += error.message; });
child.on('close', (code, signal) => {
  process.stdout.write(`${JSON.stringify({ type: 'process_exit', code: malformed ? 1 : code ?? 1, signal, stderr })}\n`);
});
