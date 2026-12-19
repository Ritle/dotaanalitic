import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const count=(xs,f)=>xs.filter(f).length;
const escapeCell=value=>{
  const s=String(value??'').replace(/[\r\n\t]/g,' ');
  return '"'+(/^[\s\uFEFF]*[=+@-]/.test(s)?"'":'')+s.replaceAll('"','""')+'"';
};
export const csv=rows=>'\uFEFF'+rows.map(row=>row.map(escapeCell).join(';')).join('\r\n')+'\r\n';
const date=start=>new Date(start*1000).toISOString().slice(0,10);
const known={bound:'Привязка',owner:'Выбор владельца',candidate:'Кандидат'};
const missing=m=>m.action==='check_source';
const standard=m=>m.category==='standard' && missing(m);
const qualifier=m=>standard(m)&&/qualif/i.test(m.name);
const key=m=>m.league+'/'+m.series;

export function review(report,year) {
  assert(report.format==='bo3-account-coverage-v1' && report.purpose==='review_only');
  const {games,players}=report;
  const roster=new Map(players.map(p=>[p.account,p]));
  assert.equal(roster.size,players.length);
  assert.equal(new Set(games.map(m=>m.map)).size,games.length);
  const recent=m=>new Date(m.start*1000).getUTCFullYear()===year;
  const selected=m=>m.players.some(p=>['owner','bound'].includes(roster.get(p.account).source));
  // Groups contain only observed maps. A native series ID never proves completeness or eligibility.
  const groups=Map.groupBy(games,key);
  const shortlist=[];
  for(const rows of groups.values()) {
    if(!rows.every(m=>recent(m)&&qualifier(m)&&m.series&&m.seriesListed&&m.mapListed&&selected(m)&&
        !m.sharedPointer&&!m.inArchive&&m.dbStatus==='absent'))continue;
    shortlist.push({leagueId:rows[0].league,sourceSeriesId:rows[0].series,observedIds:rows.map(m=>m.map).sort()});
  }
  const shortIds=new Set(shortlist.flatMap(g=>g.observedIds));
  const links=games.filter(m=>m.action==='check_links').map(m=>({matchId:m.map,
    slots:m.players.filter(p=>!p.linked).map(({account,slot,sourceSlot})=>({account,slot,sourceSlot}))}));
  const sums=xs=>({unique:xs.length,local:count(xs,m=>m.dbStatus==='present'),missing:count(xs,missing),
    links:count(xs,m=>m.action==='check_links'),archive:count(xs,m=>m.inArchive),standardMissing:count(xs,standard),
    selectedMissing:count(xs,m=>standard(m)&&selected(m)),qualifierMissing:count(xs,qualifier),
    separateMissing:count(xs,m=>missing(m)&&m.category==='separate'),
    unclassifiedMissing:count(xs,m=>missing(m)&&m.category==='unclassified')});
  const summary={purpose:'review_only',page:report.page,cutoff:report.cutoff,checkedAt:report.checkedAt,
    year,all:sums(games),period:sums(games.filter(recent)),shortlist,links};
  const overview=[['Команда заявки','Игрок','Steam32','Основание','Все годы','За '+year,'Есть на ПК1','Нет на ПК1',
    'Из них обычные лиги','Из них стримерские с pro-статусом','Из них без pro-статуса','Проверить связь','В архиве BO3 за '+year]];
  for(const p of players) {
    const all=games.filter(m=>m.players.some(s=>s.account===p.account));
    const xs=all.filter(recent),n=sums(xs),player=m=>m.players.find(s=>s.account===p.account);
    overview.push([p.team,p.name,p.account,known[p.source],all.length,n.unique,n.local,n.missing,n.standardMissing,
      n.separateMissing,n.unclassifiedMissing,count(xs,m=>m.action==='check_links'&&!player(m).linked),
      count(xs,m=>player(m).archive)]);
  }
  const actions={check_archive:'Проверить архив',check_links:'Проверить связи',check_local:'Проверить локальные данные',
    check_registry:'Сверить реестр',covered:'Уже есть'};
  const rows=[['Дата UTC','ID карты','Лига','ID лиги','Категория OpenDota','ID серии источника','Аккаунты','Игроки',
    'На проверку','Стримерский или медийный турнир','Есть в архиве BO3','Указатель VPS','Карта в реестре раскрытий',
    'Серия в реестре раскрытий','Основания по порядку игроков']];
  const gaps=[rows[0]],repairs=[['Дата UTC','ID карты','Лига','Слот','Steam32','Игрок','Совпадает с ID в слоте ПК1']];
  for(const m of games) {
    const action=actions[m.action]??(m.category==='unclassified'?'Нет подтверждения pro':m.show?'Отдельно, стримеры':
      shortIds.has(m.map)?'Сверить сетку квалификации':!m.series?'Найти серию':!selected(m)?'Уточнить аккаунты':
      !m.mapListed||!m.seriesListed?'Проверить защиту выборки':'Проверить серию и исключения');
    rows.push([date(m.start),m.map,m.name,m.league,m.tier,m.series,m.players.map(p=>p.account).join(', '),
      m.players.map(p=>roster.get(p.account).name).join(', '),action,
      ...[m.show,m.inArchive,m.sharedPointer,m.mapListed,m.seriesListed].map(b=>b?'Да':'Нет'),
      m.players.map(p=>known[roster.get(p.account).source]).join(', ')]);
    if(recent(m)&&standard(m))gaps.push(rows.at(-1));
    if(m.action==='check_links')for(const p of m.players.filter(p=>!p.linked))
      repairs.push([date(m.start),m.map,m.name,p.slot,p.account,roster.get(p.account).name,
        p.sourceSlot===null?'Нет слота':p.sourceSlot?'Да':'Нет']);
  }
  return {summary,overview,rows,gaps,repairs};
}

async function main() {
  const [file,dir]=process.argv.slice(2);
  const bytes=await readFile(file),hash=createHash('sha256').update(bytes).digest('hex');
  assert(file.endsWith('coverage-'+hash.slice(0,16)+'.json'));
  const r=JSON.parse(bytes);
  const {summary,overview,rows,gaps,repairs}=review(r,new Date(r.cutoff).getUTCFullYear());
  await mkdir(dir,{recursive:true});
  for(const [name,data] of [['players.csv',csv(overview)],['maps.csv',csv(rows)],
    ['gaps.csv',csv(gaps)],['links.csv',csv(repairs)],
    ['review.json',JSON.stringify({inputSha256:hash,...summary},null,2)+'\n']])
    await writeFile(join(dir,name),data,{flag:'wx'});
  console.log(summary.all,summary.period,summary.shortlist.length,summary.links.length);
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await main();
