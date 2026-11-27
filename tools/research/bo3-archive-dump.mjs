import {execFileSync} from 'node:child_process';

export function readArchiveTable(dump, table) {
  const copy = execFileSync(process.env.PG_RESTORE || 'pg_restore',['-a','-t',table,'-f','-',dump],
    {encoding:'utf8',maxBuffer:128 * 1024 * 1024});
  const lines = copy.split(/\r?\n/);
  const start = lines.findIndex(line=>line.startsWith('COPY public.'+table+' ('));
  if(start<0) throw new Error('ARCHIVE_TABLE_MISSING: '+table);
  const columns = lines[start].match(/\(([^)]+)\) FROM stdin;$/)?.[1].split(', ');
  const end = lines.indexOf('\\.',start+1);
  if(!columns || end<0) throw new Error('ARCHIVE_COPY_INVALID: '+table);
  const rows = lines.slice(start+1,end).map(line=>line.split('\t').map(field=>
    field.replace(/\\([\\nrt])/g,(_,c)=>({n:'\n',r:'\r',t:'\t','\\':'\\'})[c])));
  if(rows.some(row=>row.length!==columns.length)) throw new Error('ARCHIVE_COLUMNS_INVALID: '+table);
  return {columns,rows};
}

export function namedArchiveRows(dump,table) {
  const {columns,rows} = readArchiveTable(dump,table);
  return rows.map(row=>Object.fromEntries(columns.map((name,i)=>[name,row[i]])));
}
