import { activityReader, cachedEntries, quotaSnapshot, updateLog } from "./activity.mjs";
import { createServer } from 'node:http';
import { statSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const hour=3600_000;
const clean=text=>String(text||'').trim()
  .replace(/\x1b\[[0-9;]*m/g,'')
  .replace(/(\b(?:[\w-]*(?:api[_-]?key|token|secret|password)|authorization)\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi,'$1[가림]')
  .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|AIza[\w-]{25,})/g,'[가림]')
  .slice(0,12000);

// Tokenize literal arguments only. Never run shell code or follow paths found in a log.
const words=/"(?:\\[\s\S]|[^"\\])*"|'[^']*'|&&|\|\||[;&|()\n]|[^\s"';&|()]+/g;
function commands(command,depth=0){
  const calls=[];
  const inputs=new Map(),vars=new Map();
  const text=command.replace(/\\\n/g,' ').replace(/([^\n]*?)<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)^\2[ \t]*$/gm,
    (_,prefix,tag,body)=>{
      const dest=prefix.match(/\bcat\s*>\s*([^\s;]+)/)?.[1];
      if(dest)inputs.set(dest,body);
      return prefix+'\n';
    });
  let args=[];
  function inspect(){
    while(args.length && (/^\w+=/.test(args[0])||['env','command','nohup','time','then','do','{'].includes(args[0]))){
      const assignment=args.shift().match(/^(\w+)=([\s\S]+)/);
      if(assignment)vars.set('$'+assignment[1],assignment[2]);
    }
    if(args[0]==='timeout'||args[0]==='gtimeout')args.splice(0,2);
    const bin=args[0]?.split('/').pop();
    if(!depth&&['bash','sh','zsh'].includes(bin)&&/^-[a-z]*c$/.test(args[1])) {
      calls.push(...commands(args[2]||'',1));return;
    }
    const gem=bin==='agy'&&args.some(v=>/^(?:-p|--print|--prompt)(=|$)/.test(v));
    if(!gem&&!(bin==='codex'&&['exec','review'].includes(args[1])))return;
    if(args.includes('--help')||args.includes('-h'))return;
    const op=gem?'agy':bin+' '+args[1];
    const marker=args.find(a=>a.includes('[DELEGATED]'));
    let prompt=marker?.slice(marker.indexOf('[DELEGATED]'));
    if(!prompt){
      let i=gem?args.findIndex(a=>/^(?:-p|--print|--prompt)(=|$)/.test(a)):1;
      if(gem)prompt=args[i].includes('=')?args[i].split('=').slice(1).join('='):args[i+1];
      else {
        for(i++;i<args.length;i++){
          if(['-c','-C','-s','-o','-m','--config','--model','--sandbox','--cd','--base','--commit','--add-dir','--output-last-message'].includes(args[i])){i++;continue}
          if(!args[i].startsWith('-')){prompt=args[i];break}
        }
      }
    }
    if(/^\$\(cat [^()]+\)$/.test(prompt))prompt=inputs.get(prompt.slice(6,-1).trim());
    else if(/^\$\w+$/.test(prompt)&&!/key|token|pass|secret/i.test(prompt))prompt=vars.get(prompt);
    if(!prompt||/^(?:-|\$|[<>])/.test(prompt))prompt='요청 본문 미확인';
    calls.push({target:gem?'g':'x',op,prompt:clean(prompt)});
  }
  for(const m of (text+'\n').matchAll(words)){
    const token=m[0];
    if(/^[;&|()\n]+$/.test(token)){inspect();args=[];continue}
    const quoted=/^['"]/.test(token);
    const value=quoted?token.slice(1,-1):token;
    if(quoted&&args.at(-1)?.endsWith('='))args[args.length-1]+=value;
    else args.push(value);
  }
  return calls;
}

export function transcript(){
  const tools=new Map(), tasks=new Map(), calls=[];
  function ingest(record){
    if(!record||typeof record!=='object')return;
    const {type,message,toolUseResult:r}=record;
    const time=Date.parse(record.timestamp);
    if(!Number.isFinite(time))return;
    const content=message?.content;
    const blocks=Array.isArray(content)?content:[];
    if(type==='assistant')for(const b of blocks){
      if(b?.type!=='tool_use'||b.name!=='Bash'||!b.id||tools.has(b.id))continue;
      const cmd=b.input?.command;
      if(typeof cmd!=='string'||!/(?:codex|agy)\b/.test(cmd))continue;
      const batch=commands(cmd);
      if(!batch.length)continue;
      const indirect=batch.length>1||/(?:^|\s)(?:1?>{1,2}(?!&)|&(?:\s*\)|\s*$))|\b(?:bash|sh|zsh)\s+-[a-z]*c\b/m.test(cmd);
      for(const call of batch){call.time=time;calls.push(call)}
      const echoed=/>\s*([^\s;]+)\s*(?:2>&1)?;\s*(?:cat|(?:head|tail)\s+(?:-c\s+\d+|-\d+))\s+\1\s*$/.test(cmd);
      const filtered=/\|\s*(?:head|tail|grep)\b[^;\n]*$/.test(cmd);
      tools.set(b.id,{batch,indirect,excerpt:batch.length===1&&(echoed||filtered)});
    }
    if(type==='user')for(const b of blocks){
      if(b?.type!=='tool_result')continue;
      const group=tools.get(b.tool_use_id);
      if(!group)continue;
      if(r?.backgroundTaskId){tasks.set(r.backgroundTaskId,group);continue}
      const problem=b.is_error||r?.interrupted;
      const raw=typeof r?.stdout==='string'?r.stdout:b.content;
      const body=typeof raw==='string'&&(!group.indirect||group.excerpt)?clean(raw):'';
      for(const call of group.batch){
        if(call.end)continue;
        call.end=time;
        call.mode=problem&&!group.indirect?'error':body&&!group.excerpt?'done':'unknown';
        call.body=body&&group.excerpt?'기록된 출력 일부 · 전체 응답 미확인\n'+body:body||'응답 본문 미확인';
      }
    }
    let notice=type==='queue-operation'?record.content:type==='user'?content:null;
    if(type==='attachment')notice=record.attachment?.content;
    if(typeof notice!=='string'||!notice.includes('<task-notification>'))return;
    for(const [,part] of notice.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)){
      const id=part.match(/<task-id>([^<]+)</)?.[1];
      const group=tasks.get(id)||tools.get(part.match(/<tool-use-id>([^<]+)</)?.[1]);
      if(!group)continue;
      const status=part.match(/<status>([^<]+)</)?.[1];
      if(!['completed','failed','killed','stopped'].includes(status))continue;
      for(const call of group.batch){
        if(call.end)continue;
        call.end=time;
        call.mode=status==='completed'||group.indirect?'unknown':'error';
        call.body=(status==='completed'?'백그라운드 종료 알림':'백그라운드 중단 알림')+' · 응답 본문 미확인';
      }
    }
  }
  return {ingest,calls};
}

export function reader(root=join(homedir(),'.claude','projects')){
  const files=new Map(),beginPoll=cachedEntries();
  return function snapshot(now=Date.now(),list=beginPoll()){
    const seen=new Set(), all=[];
    const cutoff=now-72*hour;
    for(const project of list(root)){
      if(!project.isDirectory())continue;
      const dir=join(root,project.name);
      for(const file of list(dir)){
        if(!file.isFile()||!file.name.endsWith('.jsonl'))continue;
        const path=join(dir,file.name);
        let log;
        try{
          const stat=statSync(path);
          if(stat.mtimeMs<cutoff)continue;
          log=updateLog(files,path,stat,transcript,/tool_result|task-notification|tool_use/);
        }catch{continue}
        seen.add(path);
        for(const call of log.calls)if(call.time>=cutoff)all.push(call);
      }
    }
    for(const path of files.keys())if(!seen.has(path))files.delete(path);
    const events=[];
    for(const [i,c] of all.sort((a,b)=>a.time-b.time).entries()){
      const key=c.target+(i+1);
      const stale=!c.end&&now-c.time>hour;
      events.push([c.time/1000,key,'c',c.target,c.op,c.prompt,stale?'unknown':null]);
      if(c.end)events.push([c.end/1000,key,c.target,'c',c.mode==='done'?'응답':c.mode==='error'?'호출 실패':'응답 미확인',c.body,c.mode]);
    }
    return events.sort((a,b)=>a[0]-b[0]);
  };
}


if(import.meta.main&&process.argv.includes('--desktop')){
  const home=homedir(),snapshot=reader(),activity=activityReader(home,{desktop:true});
  const widgetAccess={},beginPoll=cachedEntries();
  let quota={},refreshAt=0;
  function respond(){
    let message;
    const now=Date.now();
    if(now>=refreshAt){
      try{quota=quotaSnapshot(home,now,widgetAccess)}catch{quota={}}
      refreshAt=now+10000;
    }
    const list=beginPoll();
    try{message=JSON.stringify([snapshot(Date.now(),list),{...activity(Date.now(),list),quota}])}catch{message=''}
    process.stdout.write(message+'\n');
  }
  process.stdin.on('data',chunk=>{
    for(const byte of chunk)if(byte===10)respond();
  });
}else if(import.meta.main){
  const address='127.0.0.1',port=Number(process.env.PORT||4371);
  const snapshot=reader(),activity=activityReader(),beginPoll=cachedEntries();
  const server=createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
    const host=address+':'+server.address().port;
    if(req.method!=='GET'||req.headers.host!==host||(req.headers.origin&&req.headers.origin!=='http://'+host)){
      res.writeHead(403).end();return;
    }
    try{
      if(req.url==='/'||req.url==='/demo'){
        res.setHeader('Content-Type','text/html; charset=utf-8');
        res.end(readFileSync(new URL('index.html',import.meta.url)));
      }else if(req.url==='/events'&&req.headers['x-magi']==='local'){
        res.setHeader('Content-Type','application/json; charset=utf-8');
        const list=beginPoll();
        res.setHeader('X-Magi-Activity',JSON.stringify(activity(Date.now(),list)));
        res.end(JSON.stringify(snapshot(Date.now(),list)));
      }else res.writeHead(404).end();
    }catch{res.writeHead(503).end()}
  });
  server.listen(port,address,()=>console.log('MAGI http://'+address+':'+server.address().port));
}
