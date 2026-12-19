// Produce the private H2 monitor release. Only the pinned baseline travels with it.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createRequire,isBuiltin} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=fileURLToPath(new URL('../../../',import.meta.url));
const web=createRequire(new URL('../../../apps/web/package.json',import.meta.url));
const {build}=createRequire(web.resolve('vite/package.json'))('esbuild');
const base='tools/research/', service=base+'h2-vps/', entry=service+'monitor.mjs';
const readiness='docs/evidence/h2-january-readiness-20261220.json';
const files=[
  readiness,'docs/evidence/h2-january-joint-window-owner-selection-20261211.json',
  base+'player-hero-conditional-future-policy.json',base+'check_h2_organizer_pages.py',base+'h2_first_fissure_card.py',
  service+'dota-h2-publications.service',service+'dota-h2-publications.timer',service+'verify.py'
];
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const posix=path=>path.split(sep).join('/');

// Imported research scripts also have CLI entry points. Preserve each module's
// original URL relative to the installed monitor, including its JSON/Python paths.
const researchModules={name:'research-module-urls',setup(context){
  context.onLoad({filter:/\.mjs$/},async({path})=>{
    const location=posix(relative(root,path));
    if(location===entry || !location.startsWith(base)) return;
    const url=JSON.stringify(posix(relative(dirname(join(root,entry)),path)));
    const source=await readFile(path,'utf8');
    // Bind the existing dynamic Zod lookup to the same contracts dependency at build time.
    const contents=source.replace(
      /const \{z\}\s*=\s*createRequire\(new URL\('\.\.\/\.\.\/packages\/contracts\/package\.json',\s*import\.meta\.url\)\)\('zod'\);/g,
      "import {z} from '../../packages/contracts/node_modules/zod/index.js';"
    ).replaceAll('import.meta.url','new URL('+url+',import.meta.url).href');
    return {contents,loader:'js'};
  });
}};

export async function bundleMonitor(){
  const result=await build({absWorkingDir:root,entryPoints:[entry],platform:'node',target:'node22',
    bundle:true,format:'esm',write:false,metafile:true,plugins:[researchModules],external:['pg-native'],
    banner:{js:"import {createRequire as createNodeRequire} from 'node:module'; const require=createNodeRequire(import.meta.url);"}});
  assert.equal(result.outputFiles.length,1);
  const external=Object.values(result.metafile.outputs)[0].imports.filter(item=>!isBuiltin(item.path));
  assert(external.every(item=>item.path==='pg-native'),'unexpected_runtime_package');
  const bytes=Buffer.from(result.outputFiles[0].contents);
  assert(!bytes.includes(root) && !bytes.includes(posix(root)),'checkout_path_in_bundle');
  return bytes;
}

async function verified(path,digest){
  assert.match(digest,/^[0-9a-f]{64}$/);
  const bytes=await readFile(path);
  assert.equal(sha(bytes),digest,'pinned_input_changed');
  return bytes;
}

export async function baselineFiles(archive,organizers){
  const report=JSON.parse(await readFile(join(root,readiness)));
  const inputs=new Map();
  for(const name of ['organizers','summary','watch']){
    const hash=report.references[(name==='organizers'?'cycle':name)+'Sha256'];
    const file=name+'-'+hash+'.json';
    inputs.set('replay/'+file,await verified(join(archive,file),hash));
  }
  const summary=JSON.parse(inputs.get('replay/summary-'+report.references.summarySha256+'.json'));
  for(const {key,sourceSha256} of report.entries){
    assert(['fissure-2027-january','dreamleague-31'].includes(key));
    for(const [suffix,hash] of [['.review.json',summary.reviewFileSha256[key]],['.source',sourceSha256]]){
      const name=key+suffix;
      inputs.set('organizers/'+name,await verified(join(organizers,name),hash));
    }
  }
  assert.equal(inputs.size,7);
  return inputs;
}

export async function pack(output,archive,organizers){
  const payload=await baselineFiles(archive,organizers);
  for(const name of files){
    const bytes=await readFile(join(root,name));
    payload.set(name,name.endsWith('.json')?bytes:Buffer.from(bytes.toString('utf8').replaceAll('\r\n','\n')));
  }
  payload.set(entry,await bundleMonitor());
  const parent=resolve(tmpdir());
  const stage=await mkdtemp(join(parent,'h2-package-'));
  try{
    const sums=[];
    for(const name of [...payload.keys()].sort()){
      const path=join(stage,name),bytes=payload.get(name);
      await mkdir(dirname(path),{recursive:true});
      await writeFile(path,bytes,{flag:'wx',mode:0o600});
      sums.push(sha(bytes)+'  '+name);
    }
    await writeFile(join(stage,'SHA256SUMS'),sums.join('\n')+'\n',{flag:'wx'});
    const python=process.platform==='win32'?'python':'python3';
    const env=Object.fromEntries(['SystemRoot','WINDIR','PATH','TEMP','TMP','TMPDIR']
      .filter(name=>process.env[name]).map(name=>[name,process.env[name]]));
    const result=execFileSync(python,['-I','-B',join(stage,service,'verify.py'),'--pack',resolve(output),process.execPath],
      {cwd:stage,env,windowsHide:true,encoding:'utf8',timeout:120000});
    return JSON.parse(result);
  } finally {
    assert(dirname(stage)===parent && relative(parent,stage).startsWith('h2-package-'));
    await rm(stage,{recursive:true,force:true});
  }
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [out,archive,organizers,...extra]=process.argv.slice(2);
  assert(out?.endsWith('.tar.gz') && !extra.length && Boolean(archive)===Boolean(organizers),
    'usage: pack.mjs NEW.tar.gz [H2_ARCHIVE ORGANIZER_DOCUMENTS]');
  console.log(JSON.stringify(await pack(out,archive??'.tools/h2-readiness',organizers??'.tools/h2-official-PC1-20261220')));
}
