import {createHash} from 'node:crypto';
import {open,readdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

// Finalist pairs are unordered. Only the presence of a possible disclosure leaves this module.
const editions=[
  ['587888',/singapore[ _-]+major/i,/evil geniuses|\bEG\b/i,/invictus gaming|\biG\b/i],
  ['597998',/esl[ _-]+one[ _-]+summer/i,/\bt1\b/i,/virtus\.?\s*pro|\bVP\b/i],
  ['624720',/(?:gamers galaxy.{0,60}dubai|dubai.{0,60}gamers galaxy)/i,/boom esports/i,/tundra esports/i],
  ['757927',/berlin[ _-]+major/i,/gaimin gladiators|\bGG\b/i,/\bliquid\b/i],
  ['799061',/bali[ _-]+major/i,/gaimin gladiators|\bGG\b/i,/\bliquid\b/i],
  ['787859',/dreamleague[ _-]+(?:season[ _-]+|s)20\b/i,/betboom|\bBB\b/i,/gaimin gladiators|\bGG\b/i]
];
const fingerprint = value=>createHash('sha256').update(value).digest('hex');
export function placementSignals(line) {
  const flags=[];
  for (const [id,name,a,b] of editions) {
    if (!name.test(line)) continue;
    const cells=line.split('|').map(c=>c.trim()).filter(Boolean);
    const [left,right]=cells.slice(-2);
    if (cells.length>=7 && /tier\s*1/i.test(line) &&
        ((a.test(left)&&b.test(right)) || (a.test(right)&&b.test(left)))) flags.push({id,kind:'placement_row'});
    else if (line.length<=900 && /\b(?:won|champions?|runner.up|winner|defeated|beats?)\b|победил|стал[аи]? чемпион/iu.test(line) &&
      (a.test(line)||b.test(line))) flags.push({id,kind:'text_requires_review'});
  }
  return flags;
}

// Only model-visible tool replies and assistant messages from this project's exact working trees.
// Skip user messages, prompts, reasoning, environment values and raw report exports.
export async function visitPriorDisplays(root,project,before,visit) {
  const directory=p=>path.resolve(p.replace(/^\\\\\?\\/,'')).toLowerCase();
  const allowed=[directory(project),directory(path.dirname(project))];
  const paths=(await readdir(root,{recursive:true})).filter(p=>p.endsWith('.jsonl')).sort();
  let sessions=0,outputs=0,malformed=0;
  for (const file of paths) {
    const handle=await open(path.join(root,file),'r');
    try {
      // Bounded read of the cwd field, which precedes long session instructions.
      const header=Buffer.alloc(8192),{bytesRead}=await handle.read(header,0,header.length,0);
      const cwd=header.toString('utf8',0,bytesRead).split('\n')[0].match(/"cwd"\s*:\s*("(?:\\.|[^"\\])*")/);
      if (!cwd || !allowed.includes(directory(JSON.parse(cwd[1])))) continue;
      const stream=handle.createReadStream({start:0,autoClose:false});
      const lines=createInterface({input:stream,crlfDelay:Infinity});
      let counted=false;
      try {
        for await (const raw of lines) {
          if (!raw.includes('"response_item"')) continue;
          let row;
          try {row=JSON.parse(raw);} catch {malformed++;continue;}
          if (!(row.timestamp<before) || row.type!=='response_item') continue;
          const item=row.payload;
          let body;
          if (['function_call_output','custom_tool_call_output'].includes(item.type))
            body=typeof item.output==='string'?item.output:JSON.stringify(item.output);
          else if (item.type==='message' && item.role==='assistant')
            body=item.content?.map(c=>c.text??'').join('\n');
          if (!body) continue;
          if (!counted) {sessions++;counted=true;}
          outputs++;
          visit(body,row.timestamp,item);
        }
      } finally {lines.close();stream.destroy();}
    } finally {await handle.close();}
  }
  return {before,sessions,outputs,malformed};
}

export async function priorDisplays(root,project,before) {
  const hits=new Map();
  let mentions=0;
  const {sessions,outputs,malformed}=await visitPriorDisplays(root,project,before,(body,timestamp)=>{
    if (!editions.some(([,name])=>name.test(body))) return;
    mentions++;
    for (const line of body.replaceAll('\\n','\n').split('\n')) {
      for (const hit of placementSignals(line)) {
        const key=fingerprint(line);
        hits.set(hit.id+key,{...hit,lineSha256:key,recordedAt:timestamp});
      }
    }
  });
  return {before,sessions,outputs,outputsMentioningEditions:mentions,malformed,hits:[...hits.values()]};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [sessions,project,before,output,...extra]=process.argv.slice(2);
  assert(sessions && project && new Date(before).toISOString()===before && output && !extra.length);
  await writeFile(output,JSON.stringify(await priorDisplays(sessions,project,before)),{flag:'wx'});
}
