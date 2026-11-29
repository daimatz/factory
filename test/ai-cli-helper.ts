import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { aiProviders } from '../src/ai-cli.js';

export async function fakeCLIs() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'factory-ai-cli-'));
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const saved = Object.fromEntries(
    ['PATH', 'FACTORY_TEST_AI_ROOT', 'GITHUB_TOKEN', 'TEST_AI_API_KEY'].map((key) => [
      key,
      process.env[key],
    ]),
  );
  process.env.PATH = bin + path.delimiter + process.env.PATH;
  process.env.FACTORY_TEST_AI_ROOT = root;
  process.env.GITHUB_TOKEN = 'test-github-secret';
  process.env.TEST_AI_API_KEY = 'test-ai-secret';
  const script = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const root=process.env.FACTORY_TEST_AI_ROOT;
const name=path.basename(process.argv[1]);
const args=process.argv.slice(2);
if(args.includes('--version')){console.log(name+' v2.3.0');process.exit(0);}
let prompt='';for await(const part of process.stdin)prompt+=part;
const schema=JSON.parse(fs.readFileSync(process.env.FACTORY_SCHEMA_FILE,'utf8'));
const agent=args.includes('--agent')?fs.readFileSync(path.join(process.cwd(),'.opencode/agents',args[args.indexOf('--agent')+1]+'.md'),'utf8'):undefined;
fs.writeFileSync(path.join(root,'request.json'),JSON.stringify({name,args,prompt,schema,agent,cwd:process.cwd(),pwd:process.env.PWD,github:process.env.GITHUB_TOKEN,ai:process.env.TEST_AI_API_KEY}));
const behavior=fs.existsSync(path.join(root,'behavior'))?fs.readFileSync(path.join(root,'behavior'),'utf8'):'';
if(behavior==='fail'){console.error('Auth failed '+process.env.TEST_AI_API_KEY);process.exit(1);}
if(behavior==='empty')process.exit(0);
if(behavior==='hang'){setInterval(()=>{},1000);await new Promise(()=>{});}
const value=JSON.parse(fs.readFileSync(path.join(root,'response.json'),'utf8'));
if(behavior==='provider-error' || behavior==='provider-error-zero') {
 console.log(JSON.stringify({type:'step_start',part:{type:'step-start'}}));
 console.log(JSON.stringify({type:'error',error:value}));
 process.exit(behavior==='provider-error'?1:0);
}
if(name==='codex')fs.writeFileSync(process.env.FACTORY_RESULT_FILE,JSON.stringify(value));
else if(name==='claude')console.log(JSON.stringify({type:'result',is_error:false,structured_output:value}));
else {
 console.log(JSON.stringify({type:'text',part:{messageID:'thinking-turn',text:'Inspecting repository.'}}));
 const text=JSON.stringify(value),mid=Math.floor(text.length/2);
 for(const chunk of [text.slice(0,mid),text.slice(mid)]) console.log(JSON.stringify({type:'text',part:{messageID:'final',text:chunk}}));
 console.log(JSON.stringify({type:'step_finish',part:{reason:'stop'}}));
}
`;
  for (const provider of aiProviders)
    await writeFile(path.join(bin, provider), script, { mode: 0o700 });
  await writeFile(path.join(root, 'response.json'), '{"summary":"ok"}');
  return {
    root,
    bin,
    response: (value: unknown) =>
      writeFile(path.join(root, 'response.json'), JSON.stringify(value)),
    behavior: (value: string) => writeFile(path.join(root, 'behavior'), value),
    request: async () => JSON.parse(await readFile(path.join(root, 'request.json'), 'utf8')),
    async close() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}
