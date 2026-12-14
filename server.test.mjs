import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transcript, reader } from './server.mjs';
import { activityReader, cachedEntries, quotaSnapshot } from './activity.mjs';

const timestamp=new Date().toISOString();
const use=(id,command)=>({timestamp,type:'assistant',message:{content:[{type:'tool_use',name:'Bash',id,input:{command}}]}});
const result=(id,stdout,extra={})=>({timestamp,type:'user',toolUseResult:{stdout,...extra},message:{content:[{type:'tool_result',tool_use_id:id}]}});

test('direct CLI requests, reversed replies, and unrelated commands',()=>{
  const {ingest,calls}=transcript();
  ingest(use('doc','echo "codex exec example"'));
  ingest(use('help','agy --help'));
  ingest(use('x','cd repo && /bin/codex exec -c a=b -s read-only "[DELEGATED] 검사"'));
  ingest(use('g',"git diff | /bin/agy --mode plan -p='설계 검토'"));
  ingest(result('g','결과'));
  ingest(result('x','테스트 완료 API_KEY=hidden'));
  assert.deepEqual(calls.map(c=>[c.target,c.prompt,c.body,c.mode]),[
    ['x','[DELEGATED] 검사','테스트 완료 API_KEY=[가림]','done'],
    ['g','설계 검토','결과','done']
  ]);
});
test('background acknowledgement is not an answer, duplicate notifications are ignored',()=>{
  const {ingest,calls}=transcript();
  ingest(use('bg','agy --mode plan -p "question"'));
  ingest(result('bg','started',{backgroundTaskId:'T'}));
  assert.equal(calls[0].end,undefined);
  const content='<task-notification><task-id>T</task-id><status>completed</status></task-notification>';
  ingest({type:'queue-operation',timestamp,content});
  ingest({type:'user',timestamp,message:{content}});
  assert.equal(calls.length,1);
  assert.equal(calls[0].mode,'unknown');
  assert.match(calls[0].body,/미확인/);
});
test('do not attribute shared output or follow file references',()=>{
  const {ingest,calls}=transcript();
  ingest(use('multi','codex review --uncommitted & agy -p "$(cat /etc/hosts)"'));
  ingest(result('multi','unattributable'));
  assert.equal(calls.length,2);
  assert.equal(calls[1].prompt,'요청 본문 미확인');
  // The detached Codex review stays open; it waits for its own Codex run.
  assert.equal(calls[0].detached,true);
  assert.equal(calls[0].end,undefined);
  assert.equal(calls[1].mode,'unknown');
  assert(!calls[1].body.includes('unattributable'));
});
test('detached codex exec: cd, -C, cat >> prompt, and 2>&1 is not a detach',()=>{
  const {ingest,calls}=transcript();
  const cmd=[
    "S=/tmp/s; cat $S/common.txt > $S/t.txt && cat >> $S/t.txt <<'EOF'",
    '[DELEGATED] 작업 본문',
    'EOF',
    'cd /work/repo && (codex exec -C .worktrees/ms -s workspace-write -o $S/t.md "$(cat $S/t.txt)" < /dev/null > $S/t.log 2>&1 &); sleep 2',
    'codex exec -C /work/other "[DELEGATED] 전경" > /tmp/o.log 2>&1'
  ].join('\n');
  ingest({...use('d',cmd),cwd:'/home/u'});
  ingest(result('d','12345'));
  assert.equal(calls.length,2);
  assert.deepEqual([calls[0].detached,calls[0].dir,calls[0].end],[true,'/work/repo/.worktrees/ms',undefined]);
  assert.equal(calls[0].prompt,'[DELEGATED] 작업 본문');
  assert.equal(calls[1].detached,undefined);
  assert.equal(calls[1].mode,'unknown');
});
test('ssh runs the delegation on another host and closes when ssh returns',()=>{
  const {ingest,calls}=transcript();
  ingest(use('a',String.raw`ssh -o ConnectTimeout=5 -p 22 user@lab-1 "cd ~/w && codex exec -s read-only \"[DELEGATED] 원격 작업\" </dev/null"`));
  ingest(use('b',"ssh -tt lab-2 'bash -lc \"agy --mode plan -p=리뷰\"'"));
  ingest(use('c',String.raw`ssh lab-1 "nohup codex exec \"[DELEGATED] 배경\" > o.log 2>&1 &"`));
  ingest(use('d','ssh lab-1 ls; ssh -i ~/.ssh/k lab-1'));
  assert.deepEqual(calls.map(c=>[c.target,c.host,c.prompt,c.detached]),[
    ['x','lab-1','[DELEGATED] 원격 작업',undefined],
    ['g','lab-2','리뷰',undefined],
    ['x','lab-1','[DELEGATED] 배경',undefined]
  ]);
  ingest(result('a','원격 응답'));
  ingest(result('c','4242'));
  assert.deepEqual([calls[0].mode,calls[0].body],['done','원격 응답']);
  assert.equal(calls[2].mode,'unknown','a background job is still running after ssh returns');
});
test('a detached codex exec closes when its Codex run completes',t=>{
  const root=mkdtempSync(join(tmpdir(),'magi-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'project'));
  const start=Date.now()-2*3600_000,iso=ms=>new Date(ms).toISOString();
  const launch={...use('d','cd /w && (codex exec -C a "[DELEGATED] 긴 작업" > l 2>&1 &)'),timestamp:iso(start)};
  writeFileSync(join(root,'project','s.jsonl'),JSON.stringify(launch)+'\n'+JSON.stringify({...result('d','1'),timestamp:iso(start+2000)})+'\n');
  const read=reader(root);
  const other={start:start/1000+5,cwd:'/w/b'},run={start:start/1000+8,cwd:'/w/a'};
  let events=read(Date.now(),undefined,[other,run]);
  assert.equal(events.length,1,'running for two hours, still open');
  assert.equal(events[0][6],null);
  assert.equal(read(Date.now(),undefined,[])[0][6],'unknown','no run found: expires after an hour');
  Object.assign(run,{end:start/1000+3000,aborted:false,reply:'완료 보고'});
  events=read(Date.now(),undefined,[other,run]);
  assert.deepEqual(events.map(e=>[e[2],e[3],e[5],e[6]]),[['c','x','[DELEGATED] 긴 작업',null],['x','c','완료 보고','done']]);
  assert.equal(events[1][0],start/1000+3000);
  assert.equal(read(Date.now(),undefined,[])[1]?.[6],'done','result kept after the run leaves the scan');
});
test('read new UTF-8 lines once, expire unfinished calls, handle truncated logs',t=>{
  const root=mkdtempSync(join(tmpdir(),'magi-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'project'));
  const path=join(root,'project','test.jsonl'),read=reader(root);
  const bytes=Buffer.from(JSON.stringify(use('x','codex exec "검토"'))+'\n');
  const split=bytes.indexOf('검')+1;
  writeFileSync(path,bytes.subarray(0,split));
  assert.equal(read().length,0);
  appendFileSync(path,bytes.subarray(split));
  assert.equal(read()[0][5],'검토');
  assert.equal(read(Date.now()+3601000)[0][6],'unknown');
  appendFileSync(path,JSON.stringify(result('x','ok'))+'\n');
  assert.equal(read().length,2);
  assert.equal(read()[1][5],'ok');
  writeFileSync(path,'');
  assert.deepEqual(read(),[]);
});

test('Claude readers share listings and see session additions and removals on the next poll',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-list-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'.claude/projects'),dir=join(root,'project'),sessions=join(home,'.claude/sessions');
  for(const path of [dir,sessions])mkdirSync(path,{recursive:true});
  writeFileSync(join(sessions,process.pid+'.json'),JSON.stringify({
    pid:process.pid,kind:'interactive',status:'busy',sessionId:'new',statusUpdatedAt:Date.parse(timestamp)
  }));
  const snapshot=reader(root),activity=activityReader(home),beginPoll=cachedEntries();
  const {readdirSync}=fs,listings=[];
  t.mock.method(fs,'readdirSync',(path,options)=>{
    if(path===root||path===dir)listings.push(path);
    return readdirSync(path,options);
  });
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()});
  syncBuiltinESMExports();
  function poll(){
    const list=beginPoll(),now=Date.now();
    return [snapshot(now,list).map(e=>e[5]),activity(now,list).c.tasks[0].kind];
  }
  assert.deepEqual(poll(),[[],'WORKING']);
  assert.deepEqual(poll(),[[],'WORKING']);
  assert.deepEqual(listings,[root,dir]);
  const path=join(dir,'new.jsonl');
  writeFileSync(path,JSON.stringify(use('x','codex exec "new"'))+'\n');
  assert.deepEqual(poll(),[['new'],'DELEGATING']);
  rmSync(path);
  assert.deepEqual(poll(),[[],'WORKING']);
  assert.deepEqual(listings,[root,dir,dir,dir]);
});

test('skip bad blocks and records without losing later lines in the same buffer',t=>{
  const root=mkdtempSync(join(tmpdir(),'magi-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'project'),read=reader(root);
  mkdirSync(dir);
  const request=use('x','codex exec "first"'),reply=result('x','ok');
  request.message.content.unshift(null,42);
  reply.message.content.unshift(null);
  const bad={...use('bad','agy -p "skip"'),timestamp:{toString:null}};
  writeFileSync(join(dir,'test.jsonl'),'{tool_result\n'+
    [request,reply,bad,use('g','agy -p "next"')].map(record=>JSON.stringify(record)).join('\n')+'\n');
  for(let i=0;i<2;i++)assert.deepEqual(read().map(e=>e[5]),['first','ok','next']);
});

test('a project or log disappearing during a scan leaves other logs readable',t=>{
  const root=mkdtempSync(join(tmpdir(),'magi-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const gone=join(root,'gone'),dir=join(root,'project');
  const beforeStat=join(dir,'before-stat.jsonl'),beforeOpen=join(dir,'before-open.jsonl');
  mkdirSync(gone);mkdirSync(dir);
  for(const file of [beforeStat,beforeOpen])writeFileSync(file,JSON.stringify(use('g','agy -p "gone"'))+'\n');
  writeFileSync(join(dir,'keep.jsonl'),JSON.stringify(use('x','codex exec "keep"'))+'\n');
  const {readdirSync,statSync}=fs;
  t.mock.method(fs,'readdirSync',(path,options)=>{
    const list=readdirSync(path,options);
    if(path===root)rmSync(gone,{recursive:true});
    if(path===dir)rmSync(beforeStat);
    return list;
  });
  t.mock.method(fs,'statSync',(path,options)=>{
    const stat=statSync(path,options);
    if(path===beforeOpen)rmSync(beforeOpen);
    return stat;
  });
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()});
  syncBuiltinESMExports();
  assert.deepEqual(reader(root)().map(e=>e[5]),['keep']);
  for(const path of [gone,beforeStat,beforeOpen])assert(!fs.existsSync(path));
});

test('desktop emits one JSON line per newline',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-desktop-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const child=spawnSync(process.execPath,['server.mjs','--desktop'],{
    cwd:import.meta.dirname,env:{...process.env,HOME:home},input:'\n\n\n',encoding:'utf8',timeout:5000
  });
  assert.equal(child.status,0,child.stderr);
  const lines=child.stdout.split('\n');
  assert.equal(lines.pop(),'');
  assert.equal(lines.length,3);
  for(const line of lines)assert.deepEqual(JSON.parse(line),[[],{c:null,g:null,x:null,quota:{}}]);
});

test('CodexBar chooses the smaller remaining percentage and isolates Gemini quotas',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-usage-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const dir=join(home,'Library/Group Containers/Y5PE65HELJ.com.steipete.codexbar');
  mkdirSync(dir,{recursive:true});
  const path=join(dir,'widget-snapshot.json');
  const now=Date.parse(timestamp);
  const data={updatedAt:timestamp,quotaOwnerKey:'private'};
  assert.deepEqual(quotaSnapshot(home,now),{});
  writeFileSync(path,'{');
  assert.deepEqual(quotaSnapshot(home,now),{});
  writeFileSync(path,JSON.stringify({usageBarsShowUsed:true,entries:[
    {...data,provider:'claude',primary:{usedPercent:95,windowMinutes:300},secondary:{usedPercent:40,windowMinutes:10080},tokenUsage:{sessionTokens:123,updatedAt:timestamp}},
    {...data,provider:'codex',usageRows:[{id:'weekly',percentLeft:0}]},
    {...data,provider:'antigravity',primary:{usedPercent:100,windowMinutes:300},usageRows:[
      {id:'antigravity-quota-summary-gemini-5h',percentLeft:78.9},
      {id:'antigravity-quota-summary-gemini-weekly',percentLeft:51,window:{resetsAt:new Date(now+10000).toISOString()}},
      {id:'other',percentLeft:1}
    ]}
  ]}));
  const q=quotaSnapshot(home,now);
  assert.deepEqual(q.c.windows.map(w=>w.left),[5,60]);
  assert.equal(q.c.tokens,123);
  assert.equal(q.x.windows[0].left,0);
  assert.deepEqual(q.g.windows.map(w=>w.left),[51,78.9]);
  assert(!JSON.stringify(q).includes('private'));
  assert.deepEqual(quotaSnapshot(home,now+10000).g.windows.map(w=>w.left),[78.9]);
  assert.equal(quotaSnapshot(home,now+3600000).x,undefined);
  assert.deepEqual(quotaSnapshot(home,now+86400000),{});
});

test('CodexBar history restores limits for the preferred account when the widget is unavailable',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-history-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const dir=join(home,'Library/Application Support/com.steipete.codexbar/history');
  mkdirSync(dir,{recursive:true});
  const now=Date.parse(timestamp);
  const group=(name,windowMinutes,usedPercent,resetsAt)=>({name,windowMinutes,entries:[
    {capturedAt:new Date(now-10000).toISOString(),usedPercent:90},
    {capturedAt:timestamp,usedPercent,resetsAt}
  ]});
  const save=(provider,groups)=>writeFileSync(join(dir,provider+'.json'),JSON.stringify({
    preferredAccountKey:'private',accounts:{other:[group('weekly',10080,99)],private:groups}
  }));
  save('claude',[group('session',300,24),group('weekly',10080,47)]);
  save('codex',[group('session',300,90,timestamp),group('weekly',10080,14)]);
  save('antigravity',[group('session',300,88),group('weekly',10080,24)]);
  const q=quotaSnapshot(home,now,{denied:true});
  assert.deepEqual(q.c.windows.map(w=>w.left),[53,76]);
  assert.deepEqual(q.x.windows.map(w=>w.left),[86]);
  assert.deepEqual(q.g.windows.map(w=>w.left),[12,76]);
  assert.equal(q.x.history,true);
  assert(!JSON.stringify(q).includes('private'));
  assert.deepEqual(quotaSnapshot(home,now+3600000),{});
  writeFileSync(join(dir,'codex.json'),'{');
  assert.equal(quotaSnapshot(home,now).x,undefined);
  assert.equal(quotaSnapshot(home,now).c.windows[0].left,53);
});

test('standalone sessions change without delegation or prompt collection',t=>{
  const root=mkdtempSync(join(tmpdir(),'magi-state-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=(folder,name)=>{
    const path=join(root,folder);
    mkdirSync(path,{recursive:true});
    return join(path,name);
  };
  const read=activityReader(root);
  const claude=file('.claude/sessions',process.pid+'.json');
  const codex=file('.codex/sessions/2026/10/03','rollout-test.jsonl');
  const agy=file('.gemini/antigravity-cli/log','cli-test.log');
  const session=status=>JSON.stringify({kind:'interactive',pid:process.pid,status,statusUpdatedAt:Date.now(),name:'private'});
  const event=type=>JSON.stringify({timestamp,ordinal:1,type:'event_msg',payload:{type}})+'\n';
  writeFileSync(claude,session('busy'));
  writeFileSync(codex,event('task_started'));
  writeFileSync(agy,'Starting language server process with pid '+process.pid+'\n');
  assert.equal(read().g,null);
  appendFileSync(agy,'Print mode: starting (promptLength=88, model="gemini-4-neon-high")\nSending user message to conversation private\n');
  const active=read();
  assert.deepEqual(Object.values(active).map(s=>s.busy),[1,1,1]);
  assert(!JSON.stringify(active).includes('private'));
  writeFileSync(claude,session('idle'));
  appendFileSync(codex,event('task_complete'));
  appendFileSync(agy,'CLI store manager shutting down\n');
  assert.deepEqual(Object.values(read()).map(s=>s.busy),[0,0,0]);
  appendFileSync(codex,event('task_started')+event('turn_aborted'));
  assert.equal(read().x.busy,0);
  assert.equal(read(Date.now()+3601000).x,null);
});

test('Gemini reads only appended bytes and uses birth time until shutdown, then modification time',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-gemini-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const dir=join(home,'.gemini/antigravity-cli/log'),read=activityReader(home);
  mkdirSync(dir,{recursive:true});
  const path=join(dir,'cli-test.log');
  const start='Starting language server process with pid '+process.pid+'\n'+
    'Print mode: starting model="gemini-test"\nSending user message to conversation';
  const {readSync}=fs,offsets=[];
  t.mock.method(fs,'readSync',(...args)=>{
    offsets.push(args[4]);
    return readSync(...args);
  });
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()});
  syncBuiltinESMExports();
  appendFileSync(path,start+'\n');
  const active=at=>({busy:1,at,tasks:[{kind:'WORKING',at,changed:at,needs:undefined,thread:undefined}]});
  const {birthtimeMs,size}=fs.statSync(path);
  assert.deepEqual(read().g,active(birthtimeMs/1000));
  appendFileSync(path,'Language server shutting down');
  fs.utimesSync(path,new Date(),new Date(birthtimeMs+2000));
  const ended={busy:0,at:fs.statSync(path).mtimeMs/1000,tasks:[],replied:false};
  assert.deepEqual(read().g,ended);
  assert.deepEqual(read().g,ended);
  assert.deepEqual(offsets,[0,size]);
  writeFileSync(path,'');
  assert.equal(read().g,null);
  const ongoing=join(dir,'cli-ongoing.log');
  writeFileSync(ongoing,start);
  const at=fs.statSync(ongoing).birthtimeMs/1000;
  assert.deepEqual(read().g,active(at));
  appendFileSync(ongoing,' private\n');
  fs.utimesSync(ongoing,new Date(),new Date(birthtimeMs+4000));
  assert.deepEqual(read().g,active(at));
});

test('Codex chat, tool activity and concurrent turns expose only status and times',t=>{
  const root=mkdtempSync(join(tmpdir(),'magi-codex-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const folder=join(root,'.codex/sessions/2026/12/13');
  mkdirSync(folder,{recursive:true});
  const a=join(folder,'rollout-a.jsonl'),b=join(folder,'rollout-b.jsonl');
  const read=activityReader(root);
  const at=Date.now();
  let step=0;
  function line(type,payload){
    return JSON.stringify({timestamp:new Date(at+step++*1000).toISOString(),ordinal:step,type,payload})+'\n';
  }
  const event=type=>line('event_msg',{type});
  const item=(type,props)=>line('response_item',{type,...props});
  const chat=role=>item('message',{role,content:'private'});
  const kind=()=>read().x.tasks.map(s=>s.kind);
  writeFileSync(a,event('task_started')+chat('user'));
  assert.deepEqual(kind(),['CHATTING']);
  appendFileSync(a,chat('assistant')+event('task_complete'));
  assert.deepEqual(kind(),[]);
  assert.equal(read().x.replied,true);
  appendFileSync(a,event('task_started')+item('custom_tool_call',{name:'exec',input:'await tools.exec_command({cmd:"cd repo && cat private"})'}));
  assert.deepEqual(kind(),['READING']);
  writeFileSync(b,event('task_started')+chat('user'));
  assert.deepEqual(kind(),['CHATTING','READING']);
  const call=item('custom_tool_call',{name:'exec',input:'await tools.apply_patch("private")'});
  appendFileSync(a,call.slice(0,-3));
  assert.equal(read().x.busy,2);
  appendFileSync(a,call.slice(-3));
  assert.deepEqual(kind(),['CODING','CHATTING']);
  assert(!JSON.stringify(read()).includes('private'));
  appendFileSync(a,item('function_call',{name:'exec_command',arguments:JSON.stringify({cmd:'rg private'})}));
  assert.deepEqual(kind(),['SEARCHING','CHATTING']);
  appendFileSync(b,event('turn_aborted'));
  appendFileSync(a,item('function_call',{name:'wait_agent'}));
  assert.deepEqual(kind(),['WAITING']);
  writeFileSync(a,event('task_started'));
  assert.deepEqual(kind(),['WORKING']);
});

test('Claude matches the busy session and ignores old work and tool result text',t=>{
  const root=mkdtempSync(join(tmpdir(),'magi-claude-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const sessions=join(root,'.claude/sessions'),dir=join(root,'.claude/projects/project');
  for(const path of [sessions,dir])mkdirSync(path,{recursive:true});
  const file=join(dir,'private.jsonl'),read=activityReader(root);
  const set=status=>writeFileSync(join(sessions,process.pid+'.json'),JSON.stringify({
    kind:'interactive',pid:process.pid,sessionId:'private',status,statusUpdatedAt:Date.parse(timestamp)
  }));
  const log=record=>appendFileSync(file,JSON.stringify({timestamp,...record})+'\n');
  const kind=()=>read().c.tasks[0]?.kind;
  set('busy');
  log({...use('old','cat old'),timestamp:new Date(Date.parse(timestamp)-60000).toISOString()});
  assert.equal(kind(),'WORKING');
  log({type:'user',message:{content:'private'}});
  assert.equal(kind(),'CHATTING');
  log({type:'assistant',message:{content:[{type:'tool_use',name:'Edit',input:{file_path:'private'}}]}});
  assert.equal(kind(),'CODING');
  log(use('new','codex exec "private"'));
  log(result('new','private'));
  assert.equal(kind(),'DELEGATING');
  assert(!JSON.stringify(read()).includes('private'));
  log({type:'assistant',message:{content:[{type:'text',text:'private'}]}});
  set('idle');
  assert.equal(read().c.busy,0);
  assert.equal(read().c.replied,true);
  assert.equal(kind(),undefined);
});

test('Claude flags only explicit input and permission waits from live interactive sessions',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-prompt-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const dir=join(home,'.claude/sessions'),read=activityReader(home);
  mkdirSync(dir,{recursive:true});
  function check(status,waitingFor){
    writeFileSync(join(dir,process.pid+'.json'),JSON.stringify({
      pid:process.pid,kind:'interactive',status,waitingFor,statusUpdatedAt:Date.now()
    }));
    return read().c?.tasks[0]?.needs;
  }
  assert.equal(check('waiting','input needed'),'INPUT');
  assert.equal(check('waiting','dialog open'),undefined);
  assert.equal(check('waiting','permission prompt'),'APPROVAL');
  assert.equal(check('busy','permission prompt'),undefined);
  assert.equal(check('idle','input needed'),undefined);
  assert.equal(check('waiting',null),undefined);
});

test('Claude Desktop keeps an idle thread alert until the owner replies in that thread',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-claude-thread-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const records=join(home,'Library/Application Support/Claude/claude-code-sessions/account/team');
  const project=join(home,'.claude/projects/project'),sessions=join(home,'.claude/sessions');
  for(const dir of [records,project,sessions])mkdirSync(dir,{recursive:true});
  const desktop=activityReader(home,{desktop:true}),web=activityReader(home);
  const at=Date.now()-30000;
  const ask=(standingAsk,isArchived=false)=>writeFileSync(join(records,'local_private.json'),JSON.stringify({
    recordKind:'ccd',cliSessionId:'private',isArchived,standingAsk
  }));
  const relay=(thread,received,author_kind,written)=>appendFileSync(join(project,'private.jsonl'),JSON.stringify({
    type:'user',timestamp:new Date(at+received),hearthRelayThreadTs:thread,
    hearthRelayRows:[{author_kind,author_id:author_kind+'-private',written_at:new Date(at+written),text:'private response'}]
  })+'\n');
  const session=(status,waitingFor)=>writeFileSync(join(sessions,process.pid+'.json'),JSON.stringify({
    kind:'interactive',pid:process.pid,sessionId:'private',status,waitingFor,statusUpdatedAt:at
  }));
  const alerts=()=>desktop().c?.tasks.map(t=>t.needs)??[];
  ask({at});
  assert.deepEqual(alerts(),[]);
  relay('private-thread',-1000,'owner',-2000);
  assert.deepEqual(alerts(),['INPUT']);
  assert.equal(web().c,null);
  session('idle');
  relay('private-thread',1000,'owner',-2000);
  relay('private-thread',2000,'agent',1500);
  const wake=(thread,author,sent,trust='principal')=>appendFileSync(join(project,'private.jsonl'),JSON.stringify({
    type:'queue-operation',operation:'enqueue',timestamp:new Date(at+2500),
    content:`<wake reason="mention"><project id="private"><thread ts="${thread}">
      <message trigger="true" trust="${trust}" author-id="${author}" sent-at="${new Date(at+sent).toISOString()}">private</message></thread></project></wake>`
  })+'\n');
  wake('another-thread','owner-private',2100);
  wake('private-thread','agent-private',2100);
  wake('private-thread','owner-private',2100,'external');
  wake('private-thread','owner-private',-1000);
  assert.deepEqual(alerts(),['INPUT']);
  wake('private-thread','owner-private',2100);
  assert.deepEqual(alerts(),[]);
  assert.equal(activityReader(home,{desktop:true})().c.busy,0);
  ask({at:at+2800});
  relay('another-thread',3000,'owner',2500);
  assert.deepEqual(alerts(),['INPUT']);
  // Only the app session ID leaves the collector, so the alert can open that chat.
  assert.equal(desktop().c.tasks.find(t=>t.needs).thread,'local_private');
  assert(!JSON.stringify(desktop()).replaceAll('local_private','').includes('private'));
  session('busy');
  assert.deepEqual(alerts(),['INPUT']);
  session('waiting','permission prompt');
  assert.deepEqual(alerts(),['APPROVAL']);
  session('idle');
  ask({at:at+2800},true);
  assert.deepEqual(alerts(),[]);
  ask(undefined);
  assert.deepEqual(alerts(),[]);
  ask({at:at+2800});
  assert.deepEqual(alerts(),['INPUT']);
  relay('private-thread',4000,'owner',3500);
  assert.deepEqual(alerts(),[]);
  relay('private-thread',5000,'owner',-2000);
  assert.deepEqual(alerts(),[]);
  assert.equal(activityReader(home,{desktop:true})().c.busy,0);
});

test('Claude Desktop clears an alert when the owner answers a card',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-claude-card-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const records=join(home,'Library/Application Support/Claude/claude-code-sessions/account/team');
  const project=join(home,'.claude/projects/project');
  for(const dir of [records,project])mkdirSync(dir,{recursive:true});
  const desktop=activityReader(home,{desktop:true});
  const at=Date.now()-30000;
  writeFileSync(join(records,'local_private.json'),JSON.stringify({recordKind:'ccd',cliSessionId:'private',isArchived:false,standingAsk:{at}}));
  const card=(received,picked)=>appendFileSync(join(project,'private.jsonl'),JSON.stringify({
    type:'user',timestamp:new Date(at+received),hearthRelayThreadTs:'private-thread',
    hearthRelayRows:[{author_kind:'owner',author_id:'owner-private',written_at:new Date(at-2000),text:'old'}],
    message:{content:`<relay><note>\n      ${new Date(at+picked).toISOString()} Card: "private?" Picked: "yes" About it: "private"\n</note></relay>`}
  })+'\n');
  const alerts=()=>desktop().c?.tasks.map(t=>t.needs)??[];
  card(-1000,-1500);
  assert.deepEqual(alerts(),['INPUT']);
  // Opening the chat does not clear a card: it waits for a pick.
  writeFileSync(join(records,'local_private.json'),JSON.stringify({recordKind:'ccd',cliSessionId:'private',isArchived:false,standingAsk:{at},lastTurnEdgeAt:at,lastFocusedAt:at+5000}));
  assert.deepEqual(alerts(),['INPUT']);
  card(1000,500);
  assert.deepEqual(alerts(),[]);
});

test('Claude Desktop clears an alert when the coordinator decides after the question',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-claude-coordinator-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const records=join(home,'Library/Application Support/Claude/claude-code-sessions/account/team');
  const project=join(home,'.claude/projects/project');
  for(const dir of [records,project])mkdirSync(dir,{recursive:true});
  const desktop=activityReader(home,{desktop:true});
  const at=Date.now()-30000;
  writeFileSync(join(records,'local_private.json'),JSON.stringify({recordKind:'ccd',cliSessionId:'private',isArchived:false,standingAsk:{at}}));
  const relay=(received,content)=>appendFileSync(join(project,'private.jsonl'),JSON.stringify({
    type:'user',timestamp:new Date(at+received),hearthRelayThreadTs:'private-thread',
    hearthRelayRows:[{author_kind:'owner',author_id:'owner-private',written_at:new Date(at-2000),text:'old'}],
    message:{content}
  })+'\n');
  const alerts=()=>desktop().c?.tasks.map(t=>t.needs)??[];
  relay(-1000,'<relay from="coordinator" session="s">\n  <note>\n    earlier decision\n  </note>\n</relay>');
  assert.deepEqual(alerts(),['INPUT'],'a note before the question does not answer it');
  relay(1000,'<relay from="coordinator" session="s">\n  <cited author="user">old</cited>\n</relay>');
  assert.deepEqual(alerts(),['INPUT'],'a relay without a note does not answer it');
  relay(2000,'<relay from="coordinator" session="s">\n  <note>\n    Proceed with option A.\n  </note>\n</relay>');
  assert.deepEqual(alerts(),[]);
});

test('Claude Desktop flags a finished turn whose summary asks the user to act',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-claude-summary-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const records=join(home,'Library/Application Support/Claude/claude-code-sessions/account/team');
  const project=join(home,'.claude/projects/project');
  for(const dir of [records,project])mkdirSync(dir,{recursive:true});
  writeFileSync(join(project,'private.jsonl'),'');
  const at=Date.now()-30000;
  const record=(fields)=>writeFileSync(join(records,'local_private.json'),JSON.stringify({
    recordKind:'ccd',cliSessionId:'private',isArchived:false,lastAssistantUuid:'turn-2',lastTurnEdgeAt:at,
    postTurnSummary:JSON.stringify({status_category:'blocked',needs_action:'answer the open questions'}),postTurnSummaryFor:'turn-2',...fields
  }));
  const alerts=()=>activityReader(home,{desktop:true})().c?.tasks.map(t=>t.needs+':'+t.thread)??[];
  record({latestUserFrameAt:at-5000});
  assert.deepEqual(alerts(),['INPUT:local_private']);
  record({latestUserFrameAt:at+1000});
  assert.deepEqual(alerts(),[]);
  record({latestUserFrameAt:at-5000,lastFocusedAt:at-100});
  assert.deepEqual(alerts(),['INPUT:local_private'],'chat opened before the turn ended');
  record({latestUserFrameAt:at-5000,lastFocusedAt:at+2000});
  assert.deepEqual(alerts(),[],'opening the chat after the turn counts as seen');
  record({latestUserFrameAt:at-5000,postTurnSummaryFor:'turn-1'});
  assert.deepEqual(alerts(),[]);
  record({latestUserFrameAt:at-5000,postTurnSummary:JSON.stringify({status_category:'completed',needs_action:''})});
  assert.deepEqual(alerts(),[]);
  record({latestUserFrameAt:at-5000,isArchived:true});
  assert.deepEqual(alerts(),[]);
});

test('Codex requires a pending question, matches multi-question replies, and clears on stop',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-input-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const dir=join(home,'.codex/sessions'),read=activityReader(home);
  const desktop=activityReader(home,{desktop:true});
  const thread='12345678-1234-4567-89ab-123456789abc';
  mkdirSync(dir,{recursive:true});
  function ingest(payload,type='response_item'){
    appendFileSync(join(dir,'rollout-test-'+thread+'.jsonl'),JSON.stringify({timestamp,type,payload})+'\n');
    return read().x.tasks[0]?.needs;
  }
  const event=type=>ingest({type},'event_msg');
  const request=(name,call_id)=>ingest({type:'function_call',name,call_id,arguments:JSON.stringify({questions:[{},{}]})});
  const output=(call_id,accepted)=>ingest({type:'function_call_output',call_id,output:JSON.stringify({accepted})});
  const name='request_user_input_async';
  function answer(id,index){
    const data=JSON.stringify([{questionItemId:JSON.stringify([name,id,index]),answer:'private'}]);
    return ingest({type:'message',role:'user',content:[{type:'input_text',text:'<send_user_message_question_reply>\n'+data+'\n</send_user_message_question_reply>'}]});
  }
  event('task_started');
  assert.equal(request('send_message_to_user_async','n'),undefined);
  assert.equal(output('n',true),undefined);
  assert.equal(request('wait_agent','b'),undefined);
  assert.equal(request(name,'a'),undefined);
  assert.equal(output('a',false),undefined);
  assert.equal(request(name,'q'),undefined);
  assert.equal(output('q',true),'INPUT');
  assert.equal(desktop().x.tasks[0].thread,thread);
  assert(!JSON.stringify(read()).includes(thread));
  assert.equal(ingest({type:'custom_tool_call',name:'exec',input:'private'}),'INPUT');
  assert.equal(answer('other',0),'INPUT');
  assert.equal(answer('q',1),'INPUT');
  assert.equal(answer('q',0),undefined);
  assert.equal(desktop().x.tasks[0].thread,undefined);
  assert(!JSON.stringify(read()).includes('private'));
  assert.equal(request('request_user_input','s'),'INPUT');
  assert.equal(output('s',true),undefined);
  request(name,'q2');output('q2',true);
  assert.equal(event('turn_aborted'),undefined);
  assert.equal(event('task_started'),undefined);
  assert.equal(ingest({type:'message',role:'assistant',content:[{text:'질문인가요?'}]}),undefined);
  request(name,'q3');output('q3',true);
  assert.equal(event('task_complete'),undefined);
});
test('Codex reader reports codex exec runs without putting them in the JSON',t=>{
  const home=mkdtempSync(join(tmpdir(),'magi-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const dir=join(home,'.codex','sessions','2026','12','13');
  mkdirSync(dir,{recursive:true});
  const at=s=>new Date(Date.now()-60_000+s*1000).toISOString();
  const line=(s,type,payload)=>JSON.stringify({timestamp:at(s),type,payload})+'\n';
  writeFileSync(join(dir,'rollout-exec.jsonl'),
    line(0,'session_meta',{originator:'codex_exec',source:'exec',cwd:'/w/a'})+
    line(1,'event_msg',{type:'task_started'})+
    line(9,'event_msg',{type:'task_complete',last_agent_message:'끝'}));
  writeFileSync(join(dir,'rollout-guard.jsonl'),
    line(0,'session_meta',{originator:'codex_exec',source:{subagent:{other:'guardian'}},cwd:'/w/a'})+
    line(1,'event_msg',{type:'task_started'}));
  const act=activityReader(home)();
  assert.equal(act.execs.length,1);
  assert.deepEqual([act.execs[0].cwd,act.execs[0].reply,act.execs[0].aborted],['/w/a','끝',false]);
  assert.equal(act.execs[0].end-act.execs[0].start,9);
  assert(!JSON.stringify(act).includes('execs'));
});

test('a quiet Codex log stays while a process holds its thread writer lock',t=>{
  const root=mkdtempSync(join(tmpdir(),'magi-codex-lock-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const folder=join(root,'.codex/sessions/2026/12/14'),locks=join(root,'.codex/thread-writer-locks');
  for(const dir of [folder,locks])mkdirSync(dir,{recursive:true});
  const id='01a27224-4015-7672-b3d3-b67af95499ab',log=join(folder,`rollout-2026-12-14T10-21-48-${id}.jsonl`),lock=join(locks,id+'.lock');
  const at=Date.now()-3*3600000,old=new Date(at+60000);
  writeFileSync(log,[
    {timestamp:new Date(at).toISOString(),type:'session_meta',payload:{originator:'codex_exec',source:'exec',cwd:'/repo'}},
    {timestamp:new Date(at+1000).toISOString(),type:'event_msg',payload:{type:'task_started'}}
  ].map(r=>JSON.stringify(r)+'\n').join(''));
  fs.utimesSync(log,old,old);
  const busy=()=>{const r=activityReader(root)();return [r.x?.busy??0,r.execs.length]};
  assert.deepEqual(busy(),[0,1],'no lock: the log leaves the status scan and only feeds pairing');
  writeFileSync(lock,'');
  assert.deepEqual(busy(),[0,1],'a lock file nobody holds is left over from a killed run');
  const fd=fs.openSync(lock,'r');
  t.after(()=>{try{fs.closeSync(fd)}catch{}});
  assert.deepEqual(busy(),[1,1],'a held lock keeps the run busy and pairable');
  fs.closeSync(fd);
  assert.deepEqual(busy(),[0,1]);
});

test('a restarted reader still finds codex exec runs that ended more than an hour ago',t=>{
  const root=mkdtempSync(join(tmpdir(),'magi-codex-past-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const folder=join(root,'.codex/sessions/2026/12/14');
  mkdirSync(folder,{recursive:true});
  const write=(name,age,meta,end)=>{
    const at=Date.now()-age,path=join(folder,name);
    const rows=[
      {timestamp:new Date(at).toISOString(),type:'session_meta',payload:{originator:'codex_exec',source:'exec',cwd:'/repo',...meta}},
      {timestamp:new Date(at+1000).toISOString(),type:'event_msg',payload:{type:'task_started'}},
      {timestamp:new Date(at+2000).toISOString(),type:'response_item',payload:{type:'message',role:'assistant',content:'x'.repeat(300*1024)}},
      end&&{timestamp:new Date(at+3000).toISOString(),type:'event_msg',payload:{type:end,last_agent_message:'private reply'}}
    ];
    writeFileSync(path,rows.filter(Boolean).map(r=>JSON.stringify(r)+'\n').join(''));
    const time=new Date(at+60000);
    fs.utimesSync(path,time,time);
    return at/1000;
  };
  const done=write('rollout-done.jsonl',3*3600000,{},'task_complete');
  const stopped=write('rollout-stopped.jsonl',4*3600000,{},'turn_aborted');
  const open=write('rollout-open.jsonl',5*3600000,{});
  write('rollout-guardian.jsonl',3*3600000,{source:{subagent:{other:'guardian'}}},'task_complete');
  write('rollout-tui.jsonl',3*3600000,{originator:'codex_cli_rs',source:'cli'},'task_complete');
  write('rollout-expired.jsonl',80*3600000,{},'task_complete');
  const runs=()=>activityReader(root)().execs.map(r=>[r.start,r.end!=null,!!r.aborted,r.reply??null]).sort((a,b)=>a[0]-b[0]);
  assert.deepEqual(runs(),[[open,false,false,null],[stopped,true,true,'private reply'],[done,true,false,'private reply']]);
  const read=activityReader(root);
  assert.equal(read().x,null,'old runs only feed pairing, not the Codex status');
});
