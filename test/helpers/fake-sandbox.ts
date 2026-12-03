import path from 'node:path';
import { writeFile } from 'node:fs/promises';

/** Transport unit tests mock the sandbox. Security tests use the real bwrap. */
export async function fakeSandbox(directory: string): Promise<string> {
  const executable = path.join(directory, 'sandbox-fixture');
  await writeFile(executable, `#!/usr/bin/env node
const {spawnSync}=require('node:child_process');
const args=process.argv.slice(2), separator=args.indexOf('--');
if(separator<0)process.exit(2);
const result=spawnSync(args[separator+1],args.slice(separator+2),{stdio:'inherit',env:process.env});
process.exitCode=result.status??1;
`, { mode: 0o700 });
  return executable;
}
