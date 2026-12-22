// Offline conversion of an authorized export. Never fetch HTML or evaluate Lua.
import {readFileSync,statSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {playerIdDirectory,playerIdSource} from '../../apps/api/dist/modules/upcoming/liquipedia-player-ids.js';

export function convertPlayerIds(text,checkedAt){
 const input=text.replace(/^\uFEFF/,'').trim();
 if(!checkedAt)throw Error('missing_review_date');
 const players=[];
 // A list of reviewed records or literal numeric entries from Module:IngameID/data.
 // Reject unfamiliar syntax rather than silently publishing a partial directory.
 if(/^\[\s*\{/.test(input)){
  for(const entry of JSON.parse(input))players.push(entry);
 }else{
  for(const [index,line] of input.split(/\r?\n/).entries()){
   const value=line.trim();
   if(!value||/^--(?!\[)/.test(value)||value==='return {'||value==='}')continue;
   const row=value.match(/^\[(['"])([0-9]+)\1\]\s*=\s*\{([^{}]+)\},?\s*(?:--.*)?$/);
   const invalid=()=>Error('invalid_row_'+(index+1));
   if(!row)throw invalid();
   const fields=new Map();
   const field=/\s*(flag|player|playerlink)\s*=\s*(?:'([^'\\]*)'|"([^"\\]*)")\s*(?:,|$)/y;
   while(field.lastIndex<row[3].length){
    const match=field.exec(row[3]);
    if(!match||fields.has(match[1]))throw invalid();
    fields.set(match[1],match[2]??match[3]);
   }
   if(!fields.has('player'))throw invalid();
   players.push({accountId:row[2],name:fields.get('player')});
  }
 }
 const data={source:playerIdSource,license:'CC-BY-SA-3.0',checkedAt,players};
 const directory=playerIdDirectory(data);
 return {data,summary:{records:players.length,names:directory.size,sha256:directory.sha256}};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 try{
  const [file,checkedAt,output]=process.argv.slice(2);
  if(!file||!checkedAt||!output||process.argv.length!==5)throw Error('usage');
  const stat=statSync(file);
  if(!stat.isFile()||stat.size>8*1024*1024)throw Error('input_size');
  const {data,summary}=convertPlayerIds(readFileSync(file,'utf8'),checkedAt);
  const bytes=JSON.stringify(data)+'\n';
  if(Buffer.byteLength(bytes)>8*1024*1024)throw Error('output_size');
  writeFileSync(output,bytes,{flag:'wx',mode:0o600});
  console.log(JSON.stringify(summary));
 }catch(e){
  const reason=e.code==='EEXIST'?'Файл назначения уже существует.':
   /^invalid_row_\d+$/.test(e.message)?'Проверьте строку '+e.message.split('_').at(-1)+'.':
   'Проверьте экспорт, время сверки UTC и путь нового файла.';
  console.error('Справочник не создан. '+reason);
  process.exitCode=1;
 }
}
