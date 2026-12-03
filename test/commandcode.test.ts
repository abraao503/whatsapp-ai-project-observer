import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';
import { runCommandCode } from '../src/modules/commandcode-runtime.js';
import { commandCodeAnalysisText } from '../src/modules/commandcode.js';

test('Command Code GLM high is the default independently of legacy Codex settings', () => {
  assert.equal(config.aiProvider, 'commandcode');
  assert.equal(config.commandCodeModel, 'z-ai/glm-5.3-flash');
  assert.equal(config.commandCodeEffort, 'high');
});

test('real sandbox confines analysis tools to the snapshot and blocks writes outside the run directory', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'observer-runtime-security-'));
  const snapshot = path.join(root, 'snapshot');
  const cli = path.join(root, 'fake-commandcode');
  try {
    await mkdir(snapshot);
    await writeFile(path.join(snapshot, 'source.ts'), 'export const value = 42;\n');
    await writeFile(path.join(root, 'untouched.txt'), 'original');
    await writeFile(cli, `#!/usr/bin/env node
const fs=require('node:fs/promises'), path=require('node:path'), {pathToFileURL}=require('node:url');
(async()=>{
 const args=process.argv.slice(2);require('node:fs').readFileSync(0,'utf8');
 const mod=args[args.indexOf('--mod')+1], registered={}, events=[];let active=[],hooks;
 const factory=(await import(pathToFileURL(mod))).default;
 factory({addTool(tool){registered[tool.schema.name]=tool;},setActiveTools(names){active=names;},hooks(value){hooks=value;}});
 hooks.onTurnStart({state:{}},{emit(event){events.push(event);}});
 if(active.length!==3 || active.some(name=>!name.startsWith('observer_')))throw Error('unexpected tool');
 if(!hooks.beforeToolCall({toolName:'shell_command'}).block)throw Error('shell allowed');
 const read=await registered.observer_read_file.run({input:{path:'source.ts'}});
 if(!read.ok || !read.content[0].text.includes('42'))throw Error('read failed');
 const outside=await registered.observer_read_file.run({input:{path:'../untouched.txt'}});
 if(outside.ok)throw Error('outside snapshot read allowed');
 for(const file of [path.join(process.cwd(),'tamper.ts'),${JSON.stringify(path.join(root, 'untouched.txt'))}]){
   let blocked=false;try{await fs.writeFile(file,'modified');}catch(error){blocked=['EROFS','EACCES'].includes(error.code);}
   if(!blocked)throw Error('write was not blocked');
 }
 await fs.writeFile(path.join(process.env.TMPDIR,'allowed.txt'),'temporary');
 if(process.env.OPENAI_API_KEY)throw Error('unrelated credential leaked');
 for(const event of events)console.log(JSON.stringify({type:'event',event}));
 console.log(JSON.stringify({type:'event',event:{type:'model_request_start',model:'z-ai/glm-5.3-flash'}}));
 console.log(JSON.stringify({type:'result',subtype:'success',finalText:'Leitura confinada e escrita bloqueada.'}));
})().catch(error=>{console.error(error);process.exitCode=1;});
`, { mode: 0o700 });
    const output = await runCommandCode('Inspecione o snapshot.', { command: cli, env: { PATH: process.env.PATH },
      effort: 'high', timeoutMs: 20_000, repositoryPath: snapshot });
    assert.equal(commandCodeAnalysisText(output), 'Leitura confinada e escrita bloqueada.');
    assert.equal(await readFile(path.join(root, 'untouched.txt'), 'utf8'), 'original');
    await assert.rejects(access(path.join(snapshot, 'tamper.ts')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('image mod attaches frames directly, in order, and removes every tool from interpretation', async () => {
  const { commandCodeMod } = await import('../src/modules/commandcode-mod.js');
  const root = await mkdtemp(path.join(tmpdir(), 'observer-image-mod-'));
  try {
    const mod = path.join(root, 'mod.mjs');
    const images = ['one', 'two'].map((data) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data } }));
    await writeFile(mod, commandCodeMod({ mode: 'interpretation', images }));
    const module = await import(require('node:url').pathToFileURL(mod).href);
    let hooks: any;
    let tools: string[] = ['shell_command'];
    module.default({ setActiveTools(value: string[]) { tools = value; }, hooks(value: unknown) { hooks = value; } });
    hooks.onTurnStart({ state: {} }, { emit() {} });
    assert.deepEqual(tools, []);
    const messages = hooks.transformContext({ messages: [{ role: 'user', content: [{ type: 'text', text: 'Vídeo' }] }] });
    assert.deepEqual(messages[0].content.slice(1), images);
    assert.equal(hooks.beforeToolCall({ toolName: 'read_file' }).block, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
