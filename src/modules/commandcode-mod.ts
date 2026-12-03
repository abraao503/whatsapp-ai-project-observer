/** Build a trusted per-run mod. No repository/user mods or shell tools are needed. */
export function commandCodeMod(settings: {
  mode: 'interpretation' | 'analysis';
  images: Array<{ type: 'image'; source: { type: 'base64'; media_type: string; data: string } }>;
  repositoryPath?: string;
  files?: string[];
}): string {
  return `import fs from 'node:fs/promises';
import path from 'node:path';
const settings = ${JSON.stringify(settings)};
export default function observer(cmd) {
  const names = [];
  const authorized = new Set(settings.files ?? []);
  const text = (value) => ({ok:true, content:[{type:'text',text:value}]});
  async function read(relative) {
    if (typeof relative !== 'string' || !authorized.has(relative)) throw new Error('Arquivo fora do snapshot autorizado');
    const target = await fs.realpath(path.resolve(settings.repositoryPath, relative));
    const rel = path.relative(settings.repositoryPath, target);
    if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) throw new Error('Caminho fora do snapshot');
    const stat = await fs.stat(target);
    if (!stat.isFile() || stat.size > 524288) throw new Error('Arquivo ausente, binário ou maior que 512 KiB');
    const content = await fs.readFile(target, 'utf8');
    if (content.includes('\\u0000')) throw new Error('Arquivo binário');
    return content;
  }
  function tool(name, description, properties, required, run) {
    names.push(name);
    cmd.addTool({readOnly:true, schema:{name,description,input_schema:{type:'object',additionalProperties:false,properties,required}},
      run:async ({input}) => {try{return text(await run(input));}catch(error){return {ok:false,error:String(error.message ?? error)};}}});
  }
  if (settings.mode === 'analysis') {
    tool('observer_list_files','Listar arquivos do snapshot. Filtre pelo trecho do caminho.',{contains:{type:'string'}},[],async (input) =>
      settings.files.filter((file)=>file.toLowerCase().includes(String(input.contains ?? '').toLowerCase())).slice(0,1000).join('\\n'));
    tool('observer_read_file','Ler um arquivo de texto do snapshot com números de linha.',{path:{type:'string'},startLine:{type:'integer',minimum:1},limit:{type:'integer',minimum:1,maximum:400}},['path'],async (input) => {
      const start = Number.isInteger(input.startLine) && input.startLine > 0 ? input.startLine : 1;
      const limit = Number.isInteger(input.limit) && input.limit > 0 ? Math.min(input.limit,400) : 200;
      return (await read(input.path)).split('\\n').slice(start-1,start-1+limit).map((line,index)=>(start+index)+': '+line).join('\\n').slice(0,30000);
    });
    tool('observer_search','Buscar texto literal nos arquivos do snapshot; retorna caminho, linha e trecho.',{query:{type:'string',minLength:1,maxLength:200},pathContains:{type:'string'}},['query'],async (input) => {
      if (typeof input.query !== 'string' || !input.query.length || input.query.length > 200) throw new Error('Busca inválida');
      const hits = [];
      for (const file of settings.files.filter((file)=>file.toLowerCase().includes(String(input.pathContains ?? '').toLowerCase()))) {
        let content;try{content=await read(file);}catch{continue;}
        const lines = content.split('\\n');
        for (let index=0;index<lines.length;index++) if (lines[index].toLowerCase().includes(input.query.toLowerCase())) {
          hits.push(file+':'+(index+1)+': '+lines[index].slice(0,400));
          if (hits.length>=100) return hits.join('\\n')+'\\n[limite de 100 resultados]';
        }
      }
      return hits.join('\\n') || '(nenhuma ocorrência)';
    });
  }
  cmd.setActiveTools(names);
  cmd.hooks({
    onTurnStart:({state},ctx)=>{
      cmd.setActiveTools(names);
      ctx.emit({type:'notice',level:'info',message:'observer:ready:'+settings.mode+':'+settings.images.length});
      return state;
    },
    beforeToolCall:({toolName}) => names.includes(toolName) ? undefined : {block:true,terminate:true,additionalContext:'Ferramenta não autorizada pelo Observer'},
    transformContext:({messages})=>{
      if (!settings.images.length) return messages;
      const result=[...messages];
      for (let index=result.length-1;index>=0;index--) if(result[index].role==='user') {
        result[index]={...result[index],content:[...result[index].content.filter((block)=>block.type!=='image'),...settings.images]};break;
      }
      return result;
    }
  });
}
`;
}
