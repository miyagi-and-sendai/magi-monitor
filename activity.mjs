import { readdirSync, readFileSync, statSync, openSync, closeSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawnSync } from 'node:child_process';

export function updateLog(files,path,stat,create,filter,parse=JSON.parse){
  let f=files.get(path);
  if(!f||stat.ino!==f.ino||stat.size<f.offset||(stat.size===f.offset&&stat.mtimeMs!==f.mtime)){
    f={...create(),offset:0,ino:stat.ino,partial:'',decoder:new StringDecoder()};
    files.set(path,f);
  }
  if(stat.size===f.offset)return f;
  const fd=openSync(path,'r');
  try{
    const buf=Buffer.alloc(256*1024);
    while(f.offset<stat.size){
      const n=readSync(fd,buf,0,Math.min(buf.length,stat.size-f.offset),f.offset);
      if(!n)break;
      f.offset+=n;
      const lines=(f.partial+f.decoder.write(buf.subarray(0,n))).split('\n');
      f.partial=lines.pop();
      for(const line of lines){
        if(!filter.test(line))continue;
        try{f.ingest(parse(line))}catch{continue}
      }
    }
    f.mtime=stat.mtimeMs;
  }finally{closeSync(fd)}
  return f;
}

function running(pid){
  if(!Number.isSafeInteger(pid)||pid<=0)return false;
  try{process.kill(pid,0);return true}catch{return false}
}

export function entries(root){
  try{return readdirSync(root,{withFileTypes:true})}catch{return []}
}

export function cachedEntries(){
  let cache=new Map();
  return function beginPoll(){
    const previous=cache,current=new Map();
    cache=current;
    return dir=>{
      if(current.has(dir))return current.get(dir).files;
      try{
        const {mtimeMs}=statSync(dir);
        let item=previous.get(dir);
        if(item?.mtimeMs!==mtimeMs)item={mtimeMs,files:readdirSync(dir,{withFileTypes:true})};
        current.set(dir,item);
        return item.files;
      }catch{return []}
    };
  };
}

function commandKind(command){
  const cmd=String(command||'').trim().replace(/^cd\s+[^;&\n]+(?:&&|;|\n)\s*/,'').replace(/^(?:[\w.-]+=\S+\s+)*(?:[\w./-]+\/)?/,'');
  if(/^(?:codex (?:exec|review)|agy .*?(?:-p|--print)|claude -p)\b/.test(cmd))return 'DELEGATING';
  if(/^(?:rg|grep|find|fd|git grep)\b/.test(cmd))return 'SEARCHING';
  if(/^(?:apply_patch|sed -i|cat\s*>|tee\b)/.test(cmd))return 'CODING';
  if(/^(?:cat|head|tail|less|ls|pwd|stat|wc|sed|git (?:show|diff|status|log))\b/.test(cmd))return 'READING';
  return 'EXECUTING';
}

function toolKind(name,input){
  if(name==='exec'&&typeof input==='string'){
    const call=input.match(/\btools\.(\w+)\s*\(/)?.[1];
    if(call==='exec_command'){
      const cmd=input.match(/\bcmd\s*:\s*["'` ]([^"'`\n]+)/)?.[1];
      return commandKind(cmd);
    }
    name=call||name;
  }
  switch(name){
    case 'Read':case 'read_file':case 'view_image':case 'list_dir':return 'READING';
    case 'Write':case 'Edit':case 'MultiEdit':case 'NotebookEdit':case 'apply_patch':case 'write_file':return 'CODING';
    case 'Grep':case 'Glob':case 'WebSearch':case 'WebFetch':case 'web__run':case 'web_search':case 'search_query':return 'SEARCHING';
    case 'Agent':case 'Task':case 'spawn_agent':case 'send_message':case 'followup_task':return 'DELEGATING';
    case 'wait':case 'wait_agent':case 'TaskOutput':case 'AskUserQuestion':case 'request_user_input':case 'request_user_input_async':return 'WAITING';
    case 'Bash':case 'exec_command':case 'shell_command':case 'shell':return commandKind(input?.cmd||input?.command);
    default:return 'EXECUTING';
  }
}

function codexLog(){
  const state={},exec={};
  const questions=new Map();
  function updateQuestions(p){
    if(p.type==='function_call'&&p.call_id&&['request_user_input','request_user_input_async'].includes(p.name)){
      let items;
      try{items=JSON.parse(p.arguments).questions}catch{return}
      if(!Array.isArray(items)||!items.length)return;
      const asyncRequest=p.name==='request_user_input_async';
      questions.set(p.call_id,{asyncRequest,accepted:!asyncRequest,remaining:new Set(items.keys())});
    }else if(p.type==='function_call_output'&&questions.has(p.call_id)){
      const request=questions.get(p.call_id);
      // Async acknowledgement only opens the question. The answers arrive separately.
      if(request.asyncRequest){
        try{request.accepted=JSON.parse(p.output)?.accepted===true}catch{request.accepted=false}
      }
      if(!request.asyncRequest||!request.accepted)questions.delete(p.call_id);
    }else if(p.type==='message'&&p.role==='user'&&Array.isArray(p.content)){
      for(const part of p.content){
        const match=part?.text?.trim?.().match(/^<send_user_message_question_reply>\s*([\s\S]+?)\s*<\/send_user_message_question_reply>$/);
        if(!match)continue;
        try{
          for(const reply of JSON.parse(match[1])){
            const [name,id,index]=JSON.parse(reply.questionItemId);
            const request=questions.get(id);
            if(!request?.asyncRequest||name!=='request_user_input_async')continue;
            request.remaining.delete(index);
            if(!request.remaining.size)questions.delete(id);
          }
        }catch{continue}
      }
    }else return;
    state.needs=[...questions.values()].some(q=>q.accepted)?'INPUT':null;
  }
  function ingest({timestamp,type,payload:p}){
    const at=Date.parse(timestamp)/1000;
    if(!Number.isFinite(at)||!p)return;
    // A non-interactive `codex exec` run: lets a detached Claude delegation find its end.
    if(type==='session_meta'){
      if(p.originator==='codex_exec'&&p.source==='exec'&&typeof p.cwd==='string')exec.run={start:at,cwd:p.cwd};
      return;
    }
    if(type==='event_msg'){
      if(exec.run&&exec.run.end==null&&(p.type==='task_complete'||p.type==='turn_aborted')){
        Object.assign(exec.run,{end:at,aborted:p.type==='turn_aborted',reply:typeof p.last_agent_message==='string'?p.last_agent_message:''});
      }
      if(['task_started','task_complete','turn_aborted'].includes(p.type)){
        questions.clear();
        state.needs=null;
      }
      if(p.type==='task_started')Object.assign(state,{at,busy:true,kind:'WORKING',changed:at,replied:false});
      if(p.type==='task_complete'||p.type==='turn_aborted'){
        const replied=p.type==='task_complete'&&state.replied;
        Object.assign(state,{at,busy:false,replied});
      }
      if(p.type==='user_message'&&state.busy)Object.assign(state,{kind:'CHATTING',changed:at});
      return;
    }
    if(type!=='response_item'||!state.busy)return;
    updateQuestions(p);
    let kind;
    if(p.type==='message'&&['user','assistant'].includes(p.role))kind='CHATTING';
    if(p.type==='web_search_call')kind='SEARCHING';
    if(p.type==='function_call'||p.type==='custom_tool_call'){
      let input=p.input;
      if(typeof p.arguments==='string'&&['exec_command','shell_command','shell'].includes(p.name)){
        try{input=JSON.parse(p.arguments)}catch{}
      }
      kind=toolKind(p.name,input);
    }
    if(kind)Object.assign(state,{kind,changed:at,replied:kind==='CHATTING'&&p.role==='assistant'});
  }
  return {state,exec,ingest};
}

function desktopAsks(home,cache,seen,now){
  const root=join(home,'Library','Application Support','Claude','claude-code-sessions');
  const asks=new Map(),waits=new Map(),local=new Map();
  function scan(dir,depth){
    for(const file of entries(dir)){
      const path=join(dir,file.name);
      if(depth&&file.isDirectory()){scan(path,depth-1);continue}
      if(depth||!file.isFile()||!/^local_[\w-]+\.json$/.test(file.name))continue;
      seen.add(path);
      try{
        const {mtimeMs,size,ino}=statSync(path);
        let item=cache.get(path);
        if(!item||item.mtimeMs!==mtimeMs||item.size!==size||item.ino!==ino){
          const {recordKind,isArchived,cliSessionId,standingAsk,postTurnSummary,postTurnSummaryFor,lastAssistantUuid,lastTurnEdgeAt,latestUserFrameAt,lastFocusedAt}=JSON.parse(readFileSync(path,'utf8'));
          item={mtimeMs,size,ino};
          if(recordKind==='ccd'&&isArchived===false&&typeof cliSessionId==='string'&&cliSessionId){
            item.log=cliSessionId+'.jsonl';
            item.id=file.name.slice(0,-5);
            item.at=standingAsk?.at;
            // The app's summary of the latest turn names an action for the user, and no message came after that turn.
            // Opening the chat after the turn ended counts as seen. Cards and permission prompts stay until answered.
            let summary;
            try{summary=typeof postTurnSummary==='string'?JSON.parse(postTurnSummary):postTurnSummary}catch{}
            if(summary?.needs_action&&postTurnSummaryFor&&postTurnSummaryFor===lastAssistantUuid&&!(latestUserFrameAt>=lastTurnEdgeAt)&&!(lastFocusedAt>=lastTurnEdgeAt))item.wait=lastTurnEdgeAt;
          }
          cache.set(path,item);
        }
        if(item.log)local.set(item.log,item.id);
        if(Number.isSafeInteger(item.at)&&item.at>0&&item.at<=now)asks.set(item.log,item.at);
        if(Number.isSafeInteger(item.wait)&&item.wait>0&&item.wait<=now)waits.set(item.log,item.wait);
      }catch{continue}
    }
  }
  scan(root,2);
  return {asks,waits,local};
}

function recordClaudeWake(threads,content){
  if(!threads?.size||typeof content!=='string'||!content.startsWith('<wake '))return;
  const header=content.match(/^<wake [^>]*>\s*<project [^>]*>\s*<thread ts="([^"]+)">\s*<message ([^>]*)>/);
  if(!header)return;
  const thread=threads.get(header[1]);
  if(!thread?.ownerId)return;
  const attrs=Object.fromEntries([...header[2].matchAll(/([\w-]+)="([^"]*)"/g)].map(([,k,v])=>[k,v]));
  if(attrs.trigger!=='true'||attrs.trust!=='principal'||attrs['author-id']!==thread.ownerId)return;
  const sent=Date.parse(attrs['sent-at']);
  if(Number.isFinite(sent))thread.owner=Math.max(thread.owner,sent);
}

function claudeLog(){
  const state={};
  function ingest(record){
    const {timestamp,type,message,isMeta,isSidechain,attachment}=record;
    const changed=Date.parse(timestamp)/1000;
    if(isMeta||!Number.isFinite(changed))return;
    const queued=type==='attachment'&&attachment?.type==='queued_command';
    if(!isSidechain){
      if(type==='queue-operation'&&record.operation==='enqueue')recordClaudeWake(state.threads,record.content);
      if(type==='user'&&record.promptSource==='sdk')recordClaudeWake(state.threads,message?.content);
      if(queued)recordClaudeWake(state.threads,attachment.prompt);
    }
    const {hearthRelayThreadTs,hearthRelayRows}=queued?attachment:record;
    if((type==='user'||queued)&&!isSidechain&&typeof hearthRelayThreadTs==='string'&&hearthRelayThreadTs&&Array.isArray(hearthRelayRows)){
      // A relay can replay older messages long after the question was asked.
      state.threads??=new Map();
      const thread=state.threads.get(hearthRelayThreadTs)??{first:changed*1000,owner:0};
      for(const row of hearthRelayRows){
        if(row?.author_kind!=='owner')continue;
        if(typeof row.author_id==='string'&&row.author_id)thread.ownerId=row.author_id;
        const written=Date.parse(row.written_at);
        if(Number.isFinite(written))thread.owner=Math.max(thread.owner,written);
      }
      // A card answer reaches the session only as a line in the server's relay note.
      const relayText=queued?attachment.prompt:message?.content;
      if(typeof relayText==='string'){
        for(const [,picked] of relayText.matchAll(/^\s*(\d{4}-\d\d-\d\dT[\d:.]+Z) Card: .* Picked: /gm)){
          const answered=Date.parse(picked);
          if(Number.isFinite(answered))thread.owner=Math.max(thread.owner,answered);
        }
        // A coordinator note decides for the owner, so a question asked before it is settled.
        if(/^\s*<relay from="coordinator"[^>]*>[\s\S]*<note>/.test(relayText))thread.owner=Math.max(thread.owner,changed*1000);
      }
      state.threads.set(hearthRelayThreadTs,thread);
    }
    if(type!=='assistant'&&type!=='user')return;
    const content=message?.content;
    const blocks=Array.isArray(content)?content:[];
    const tool=blocks.findLast(b=>b?.type==='tool_use');
    if(tool)Object.assign(state,{changed,kind:toolKind(tool.name,tool.input),replied:false});
    else if(typeof content==='string'||blocks.some(b=>b?.type==='text'))Object.assign(state,{changed,kind:'CHATTING',replied:type==='assistant'});
  }
  return {state,ingest};
}

function unanswered(threads,at){
  if(!threads?.size||!at)return false;
  const candidates=[...threads.values()].filter(thread=>thread.first<=at);
  if(!candidates.length&&threads.size===1)candidates.push(threads.values().next().value);
  return candidates.length===1&&candidates[0].owner>0&&candidates[0].owner<at;
}

// local maps a CLI log to its Claude app session, so an alert can open that chat.
function claudeActivity(root,read,now,{asks,waits,local},list){
  const states=[],recent=new Map(),dir=join(root,'sessions');
  for(const file of entries(dir)){
    if(!file.isFile()||!/^\d+\.json$/.test(file.name))continue;
    try{
      const {pid,kind,status,waitingFor,statusUpdatedAt,updatedAt,sessionId}=JSON.parse(readFileSync(join(dir,file.name),'utf8'));
      const at=statusUpdatedAt??updatedAt;
      if(kind!=='interactive'||file.name!==pid+'.json'||!Number.isFinite(at)||!running(pid))continue;
      if(status==='waiting'&&['permission prompt','input needed'].includes(waitingFor)){
        asks.delete(sessionId+'.jsonl');
        waits.delete(sessionId+'.jsonl');
        states.push({busy:true,at:at/1000,kind:'WAITING',needs:waitingFor==='permission prompt'?'APPROVAL':'INPUT',thread:local.get(sessionId+'.jsonl')});
        continue;
      }
      if(status!=='busy'&&status!=='idle')continue;
      const state={busy:status==='busy',at:at/1000,kind:'WORKING'};
      states.push(state);
      if(sessionId&&(state.busy||now-at<4000))recent.set(sessionId+'.jsonl',state);
    }catch{continue}
  }
  if(recent.size||asks.size||waits.size){
    const projects=join(root,'projects');
    for(const project of list(projects)){
      if(!project.isDirectory())continue;
      const folder=join(projects,project.name);
      for(const file of list(folder)){
        const session=recent.get(file.name);
        const ask=asks.get(file.name),wait=waits.get(file.name);
        if((!session&&!ask&&!wait)||!file.isFile())continue;
        try{
          const path=join(folder,file.name);
          const task=read(path,statSync(path),claudeLog,/"type"\s*:\s*"(?:assistant|user|queue-operation|queued_command)"/);
          if(session&&task.changed>=session.at-2)Object.assign(session,task);
          const asked=wait??(unanswered(task.threads,ask)?ask:null);
          if(asked){
            if(session?.busy)Object.assign(session,{needs:'INPUT',thread:local.get(file.name)});
            else states.push({busy:true,at:asked/1000,kind:'WAITING',needs:'INPUT',thread:local.get(file.name)});
          }
        }catch{continue}
      }
    }
  }
  return states;
}

function geminiLog(){
  const state={};
  function ingest(line,target=state){
    target.print||=/Print mode: starting .*model="gemini-/i.test(line);
    target.sent||=line.includes('Sending user message to conversation');
    target.pid??=line.match(/Starting language server process with pid (\d+)/)?.[1];
    target.ended||=/CLI store manager shutting down|Language server shutting down/.test(line);
  }
  return {state,ingest};
}

function geminiState(log,stat){
  // Include an unterminated line without committing a potentially partial PID.
  const state={...log.state};
  if(log.partial)log.ingest(log.partial,state);
  if(!state.print||!state.sent)return null;
  const pid=Number(state.pid),ended=state.ended;
  return {pid,busy:!ended,at:(ended?stat.mtimeMs:stat.birthtimeMs)/1000,kind:'WORKING'};
}

function aggregate(states){
  if(!states.length)return null;
  const tasks=states.filter(s=>s.busy).map(({kind,at,changed=at,needs,thread})=>({kind,at,changed,needs:needs||undefined,thread})).sort((a,b)=>b.changed-a.changed);
  if(tasks.length)return {busy:tasks.length,at:tasks[0].at,tasks};
  const latest=states.reduce((a,b)=>a.at>b.at?a:b);
  return {busy:0,at:latest.at,tasks,replied:!!latest.replied};
}

// Select the configured account only. Do not forward account identifiers to the UI.
function historyQuota(home,provider,now){
  const path=join(home,'Library','Application Support','com.steipete.codexbar','history',provider+'.json');
  let history;
  try{history=JSON.parse(readFileSync(path,'utf8'))}catch{return}
  const groups=history?.preferredAccountKey
    ?history.accounts?.[history.preferredAccountKey]:history?.unscoped;
  if(!Array.isArray(groups))return;
  const windows=[];
  let at=0;
  for(const minutes of [300,10080]){
    const group=groups.find(g=>g?.windowMinutes===minutes&&g.name===(minutes===300?'session':'weekly'));
    const latest=Array.isArray(group?.entries)?group.entries.at(-1):null;
    const sampled=Date.parse(latest?.capturedAt),reset=Date.parse(latest?.resetsAt);
    if(!Number.isFinite(sampled)||sampled>now+60000||now-sampled>=3600000||reset<=now)continue;
    const used=latest.usedPercent;
    if(!Number.isFinite(used)||used<0||used>100)continue;
    windows.push({minutes,left:100-used,reset:Number.isFinite(reset)?reset/1000:null});
    at=Math.max(at,sampled);
  }
  if(windows.length)return {windows:windows.sort((a,b)=>a.left-b.left),at:at/1000,history:true};
}

export function quotaSnapshot(home=homedir(),now=Date.now(),access={}){
  const path=join(home,'Library','Group Containers','Y5PE65HELJ.com.steipete.codexbar','widget-snapshot.json');
  let snapshot;
  if(!access.denied){
    try{snapshot=JSON.parse(readFileSync(path,'utf8'))}catch(error){
      if(error.code==='EPERM'||error.code==='EACCES')access.denied=true;
    }
  }
  const entries=Array.isArray(snapshot?.entries)?snapshot.entries:null;
  const quota={};
  for(const [key,provider] of [['c','claude'],['x','codex'],['g','antigravity']]){
    if(!entries){
      const data=historyQuota(home,provider,now);
      if(data)quota[key]=data;
      continue;
    }
    const entry=entries.find(e=>e?.provider===provider);
    if(!entry)continue;
    const at=Date.parse(entry.updatedAt);
    const windows=[];
    if(at<=now+60000&&now-at<3600000){
      const rows=Array.isArray(entry.usageRows)?entry.usageRows:[];
      for(const minutes of [300,10080]){
        const id=minutes===300?'5h':'weekly';
        // Antigravity's primary and secondary counters can belong to other models.
        const row=provider==='antigravity'
          ?rows.find(r=>r?.id==='antigravity-quota-summary-gemini-'+id)
          :rows.find(r=>r?.window?.windowMinutes===minutes||r?.id===id);
        const fallback=provider==='antigravity'?null:[entry.primary,entry.secondary].find(w=>w?.windowMinutes===minutes);
        const window=row?.window??fallback;
        const left=row?.percentLeft??(Number.isFinite(window?.usedPercent)?100-window.usedPercent:null);
        const reset=Date.parse(window?.resetsAt);
        if(!Number.isFinite(left)||left<0||left>100||reset<=now)continue;
        windows.push({minutes,left,reset:Number.isFinite(reset)?reset/1000:null});
      }
    }
    windows.sort((a,b)=>a.left-b.left);
    const data={windows};
    if(windows.length)data.at=at/1000;
    const usage=entry.tokenUsage,tokenAt=Date.parse(usage?.updatedAt);
    if(Number.isSafeInteger(usage?.sessionTokens)&&usage.sessionTokens>=0&&
       new Date(tokenAt).toDateString()===new Date(now).toDateString()){
      data.tokens=usage.sessionTokens;
      data.tokenAt=tokenAt/1000;
    }
    if(windows.length||data.tokens!=null)quota[key]=data;
  }
  return quota;
}

// A finished `codex exec` run whose log left the hourly scan: its first line names the run and its end sits near the tail.
// Delegations stay on screen for 72 hours, so this lets a restarted app still close them.
function pastRun(path,stat){
  const fd=openSync(path,'r');
  try{
    const read=(at,size)=>{const buf=Buffer.alloc(size);return buf.toString('utf8',0,readSync(fd,buf,0,size,at))};
    const head=read(0,Math.min(stat.size,256*1024)),first=head.indexOf('\n');
    if(first<0||!/"type"\s*:\s*"session_meta"/.test(head.slice(0,first))||!head.slice(0,first).includes('"codex_exec"'))return null;
    const log=codexLog();
    log.ingest(JSON.parse(head.slice(0,first)));
    if(!log.exec.run)return null;
    const from=Math.max(first+1,stat.size-256*1024);
    for(const line of read(from,stat.size-from).split('\n')){
      if(!/"type"\s*:\s*"(?:task_complete|turn_aborted)"/.test(line))continue;
      try{log.ingest(JSON.parse(line))}catch{continue}
      if(log.exec.run.end!=null)break;
    }
    return log.exec.run;
  }finally{closeSync(fd)}
}

// Codex keeps thread-writer-locks/<thread>.lock while a process writes that thread, and removes it on exit.
// A process killed outright leaves the file, so a lock is trusted only after lsof shows a holder, checked at most once a minute.
function codexLocks(dir){
  let checked=-Infinity,held=new Set();
  return (now,list)=>{
    const names=list(dir).filter(f=>f.isFile()&&/^[\w-]+\.lock$/.test(f.name)).map(f=>f.name);
    let fresh=false;
    return id=>{
      const name=id+'.lock';
      if(!names.includes(name))return false;
      if(!fresh&&now-checked>=60000){
        fresh=true;
        checked=now;
        const {stdout}=spawnSync('lsof',['-F','n','--',...names.map(n=>join(dir,n))],{encoding:'utf8',timeout:5000});
        held=new Set(String(stdout||'').split('\n').filter(l=>l.startsWith('n')).map(l=>l.slice(l.lastIndexOf('/')+1)));
      }
      return held.has(name);
    };
  };
}

export function activityReader(home=homedir(),{desktop=false}={}){
  const cache=new Map(),past=new Map(),beginPoll=cachedEntries(),locks=codexLocks(join(home,'.codex','thread-writer-locks'));
  return function activity(now=Date.now(),list=beginPoll()){
    const seen=new Set(),kept=new Set(),codex=[],gemini=[],execs=[],locked=locks(now,list);
    function read(path,stat,create,filter){
      seen.add(path);
      return updateLog(cache,path,stat,create,filter).state;
    }
    function scan(dir,agent,depth=0){
      for(const file of list(dir)){
        const path=join(dir,file.name);
        if(depth&&file.isDirectory()&&/^\d+$/.test(file.name)){scan(path,agent,depth-1);continue}
        if(!file.isFile()||!(agent==='x'?/^rollout-.*\.jsonl$/:/^cli-.*\.log$/).test(file.name))continue;
        try{
          const stat=statSync(path);
          const id=agent==='x'?file.name.match(/-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i)?.[1]:undefined;
          // A Codex run waiting on one long command writes nothing, so its log stays while its writer lock is held.
          if(now-stat.mtimeMs>3600000&&!(id&&locked(id))){
            if(agent!=='x'||now-stat.mtimeMs>72*3600000)continue;
            let item=past.get(path);
            if(item?.mtimeMs!==stat.mtimeMs||item.size!==stat.size)past.set(path,item={mtimeMs:stat.mtimeMs,size:stat.size,run:pastRun(path,stat)});
            kept.add(path);
            if(item.run)execs.push(item.run);
            continue;
          }
          if(agent==='x'){
            seen.add(path);
            const log=updateLog(cache,path,stat,codexLog,/"type"\s*:\s*"(?:session_meta|task_started|task_complete|turn_aborted|user_message|message|function_call|function_call_output|custom_tool_call|web_search_call)"/);
            const state=log.state;
            if(log.exec.run)execs.push(log.exec.run);
            if(state.at!=null){
              const thread=desktop&&state.needs?id:undefined;
              codex.push({...state,thread});
            }
          }else{
            seen.add(path);
            const log=updateLog(cache,path,stat,geminiLog,/Print mode:|Sending user message|Starting language server|shutting down/i,String);
            const state=geminiState(log,stat);
            if(state&&(!state.busy||running(state.pid)))gemini.push(state);
          }
        }catch{continue}
      }
    }
    scan(join(home,'.codex','sessions'),'x',3);
    scan(join(home,'.gemini','antigravity-cli','log'),'g');
    const desktopSessions=desktop?desktopAsks(home,cache,seen,now):{asks:new Map(),waits:new Map(),local:new Map()};
    const claude=claudeActivity(join(home,'.claude'),read,now,desktopSessions,list);
    for(const file of cache.keys())if(!seen.has(file))cache.delete(file);
    for(const file of past.keys())if(!kept.has(file))past.delete(file);
    const result={c:aggregate(claude),g:aggregate(gemini),x:aggregate(codex)};
    // Kept out of JSON: the delegation reader uses it to close detached Codex runs.
    Object.defineProperty(result,'execs',{value:execs});
    return result;
  };
}
