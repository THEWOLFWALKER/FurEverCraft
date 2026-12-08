import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import Database from 'better-sqlite3';

const child = `
import { appendFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { Readable, Writable } from 'node:stream';
import { runAttach } from ${JSON.stringify(new URL('../../dist/cli/main.js', import.meta.url).href)};
import { FakeClientBridge } from ${JSON.stringify(new URL('../../dist/bridge/fake/index.js', import.meta.url).href)};
import { createRuntime } from ${JSON.stringify(new URL('../../dist/execution/factory.js', import.meta.url).href)};
import { createControlServer } from ${JSON.stringify(new URL('../../dist/server/index.js', import.meta.url).href)};
const [db, sink, stage, hash, mode, originalId] = process.argv.slice(1);
const original = {requestId:'original', command:'message', payload:{text:'private-user-sentinel',goalId:'checkpoint-goal',goalRevision:1,checkpoint:true}};
class Body extends FakeClientBridge {
  snapshot(...args) {
    const sample = super.snapshot(...args);
    return stage==='B' && mode==='unknown-inventory'
      ? {...sample, inventory:987654321, fields:{...sample.fields, inventory:{...sample.fields.inventory, available:false, freshness:'unknown'}}}
      : sample;
  }
  place(x,y) { appendFileSync(sink, x+','+y+'\\n',{flush:true}); const result=super.place(x,y); if (mode==='half-pair') process.exit(73); return mode==='ambiguous' ? {...result, ambiguous:true} : result; }
  releaseOwnedInputs() { appendFileSync(sink, 'released\\n',{flush:true}); return {released:true}; }
  async shutdown() {}
}
const bridge = new Body(12,{context:{accountId:stage==='B' && mode==='foreign'?'other-account':'fixture-account',connectionEpoch:stage,bodyEpoch:stage}});
let messages=[], count=0;
const write = (id) => ({choices:[{message:{content:stage==='A'?'private-assistant-sentinel':null,tool_calls:[{id,type:'function',function:{name:'start_skill',arguments:'{"skill":"place_one","x":0,"y":1}'}}]},finish_reason:'tool_calls'}]});
let reached;
const followup = new Promise(resolve=>{reached=resolve;});
let unblock, returned;
const responseGate = new Promise(resolve=>{unblock=resolve;});
const transportReturned = new Promise(resolve=>{returned=resolve;});
const runtime = createRuntime({ db, bridge, allowModelNetwork:false, modelProvider:'openai', transport:{async post(_u,body){
  count++;
  if (stage==='A') {
    if (count===1 && mode==='provider-error') return {choices:[{finish_reason:'opaque-initial-failure-sentinel',message:{content:null}}]};
    if (count===1) return write('raw-provider-id-sentinel');
    reached();
    if (mode==='crash') process.exit(73);
    if (mode==='cancel') return new Promise(()=>{});
    throw new Error('offline-request-ended');
  }
  messages.push(body.messages);
  if (mode.startsWith('late-')) {
    reached();
    await responseGate; // Deliberately ignore the AbortSignal received by the transport.
    returned();
    return {choices:[{message:{content:'late-provider-response'},finish_reason:'stop'}]};
  }
  if (count===1) {
    const response=write('different-id');
    const paired=body.messages.some(m=>m.role==='tool' && m.content==='{"status":"confirmed"}');
    if (paired) response.choices[0].message.tool_calls.push({id:'inventory-read',type:'function',function:{name:'get_inventory',arguments:'{}'}});
    return response;
  }
  return {choices:[{message:{content:'opaque-final-model-text-sentinel'},finish_reason:'stop'}]};
}}});
const server = createControlServer(runtime);
await runtime.start();
const url = await server.listen({host:'127.0.0.1',port:0});
async function command(requestId, command, payload){
  const response=await fetch(url+'/api/v1/commands',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({requestId,command,payload}),signal:AbortSignal.timeout(3000)});
  return await response.json();
}
async function attach(line){
  let output='';
  await runAttach(url,{input:Readable.from([line+'\\nquit\\n']),output:new Writable({write(chunk,_enc,cb){output+=chunk;cb();}})},{subscribe:false});
  return JSON.parse(output.trim().split('\\n')[0]);
}
let result;
if (stage==='A') {
  const goal=await command('set','goal.set',{goalId:'checkpoint-goal',text:'test the placement'});
  const run=mode==='cli' ? attach('checkpoint-message checkpoint-goal 1 private-user-sentinel') : command(original.requestId,original.command,original.payload);
  if (mode==='cancel') { await Promise.race([followup,run]); result={goal,pause:await command('pause','pause',{}),receipt:await run}; }
  else {
    const receipt=await run;
    if (mode==='stopped') await command('stop','stop',{});
    if (mode==='fault-pause' || mode==='fault-stop' || mode==='fault-cancel') {
      runtime.store.db.exec("CREATE TRIGGER fail_update BEFORE UPDATE ON model_turn_checkpoints BEGIN SELECT RAISE(ABORT,'opaque-storage-error'); END");
      const action=mode.slice(6);
      const payload=action==='cancel'?{executionId:runtime.control.executions()[0].executionId}:{};
      const invoke=runtime.router.invoke.bind(runtime.router);
    runtime.router.invoke=(call,...args)=>{
      if (call.name==='cancel_execution') appendFileSync(sink,'cancel-invoked\\n',{flush:true});
      return invoke(call,...args);
    };
    const outcome=await command('operator',action,payload);
      result={goal,receipt,operator:outcome};
    }
    if (mode==='paused') await command('pause','pause',{});
    if (mode==='goal-paused') await command('pause-goal','goal.set',{goalId:'checkpoint-goal',text:'test the placement',status:'paused'});
    if (mode==='release-crash') runtime.ownership.release=()=>process.exit(73);
    if (mode==='quit-observer'||mode==='commit-fault') {
      if (mode==='commit-fault') runtime.store.db.exec("PRAGMA foreign_keys=ON; CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY); CREATE TEMP TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_commit AFTER UPDATE ON runtime_control_interlock WHEN NEW.status='clean' BEGIN INSERT INTO child VALUES(101); END");
      const ro=new Database(db,{readonly:true});
      const observed=[];
      const unsubscribe=runtime.session.events.subscribe(event=>{
        if(event.kind!=='control.quit') return;
        const row=ro.prepare('SELECT status FROM runtime_control_interlock').get();
        const durable=ro.prepare('SELECT event_id FROM critical_events WHERE event_seq=?').get(event.seq);
        observed.push({event,interlock:row?.status,id:durable?.event_id});
      });
      const quit=await command(mode==='commit-fault'?'quit-fault':'quit-clean','quit',{});
      const ring=mode==='commit-fault'?runtime.session.events.read('0',100,'control.quit').events:undefined;
      result={goal,receipt,quit,observed,ring};
      unsubscribe(); ro.close();
    }
    if (mode==='seal-fault') {
      runtime.store.db.exec("CREATE TEMP TRIGGER fail_seal BEFORE UPDATE ON model_turn_checkpoints WHEN NEW.state='ready' BEGIN SELECT RAISE(ABORT,'opaque-seal-error'); END");
      result={goal,receipt,quit:await command('quit-fault','quit',{})};
    }
    if (mode==='same-owner') result={goal,receipt,same:await command('same','message',{text:'too soon',goalId:'checkpoint-goal',goalRevision:1,resume:{requestId:receipt.requestId,payloadHash:receipt.payloadHash}})};
    else result??={goal,receipt};
  }
} else {
  const payload={text:'report what happened',goalId:'checkpoint-goal',goalRevision:1,resume:{requestId:'original',payloadHash:hash}};
  const replay=mode==='foreign'?null:await command(original.requestId,original.command,original.payload);
  const conflict=mode==='foreign'?null:await command(original.requestId,original.command,{...original.payload,text:'different'});
  const bad=await command('bad','message',{...payload,resume:{...payload.resume,payloadHash:'a'.repeat(64)}});
  if (mode==='revised') await command('revise','goal.revise',{goalId:'checkpoint-goal',expectedRevision:1,change:'replacement'});
  const held=mode==='normal'?await command('held','message',{text:'do it again',goalId:'checkpoint-goal',goalRevision:1}):null;
  const run=mode==='cli' ? attach('resume-message checkpoint-goal 1 '+originalId+' '+hash+' report what happened') : command('new','message',payload);
  let operator, returnedLate=false;
  if (mode.startsWith('late-')) {
    await Promise.race([followup,run.then(()=>{throw new Error('provider-gate-not-reached');})]);
    const action=mode.slice(5);
    try {
      operator=action==='revise' ? await command('late-control','goal.revise',{goalId:'checkpoint-goal',expectedRevision:1,change:'replacement'})
        : await command('late-control',action,{});
    } finally { unblock(); }
    await transportReturned;
    returnedLate=true;
  }
  const resumed=await run;
  const duplicate=await command('new','message',payload);
  const reused=await command('third','message',payload);
  result={replay,conflict,bad,held,resumed,duplicate,reused,operator,returnedLate};
}
const shutdown = await runtime.close();
await server.close();
console.log(JSON.stringify({result,count,messages,shutdown,network:runtime.providerMetadata.networkEnabled}));
`;

type Receipt = { requestId: string; state: string; code?: string; payloadHash: string };
function scenario(mode: string, check: (a: any, b: any, sink: string, db: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'fec-checkpoint-'));
  const db = join(dir, 'runtime.sqlite');
  const sink = join(dir, 'sink');
  const run = (stage: string, hash = '', originalId = '') => spawnSync(process.execPath, ['--input-type=module', '-e', child, db, sink, stage, hash, mode, originalId], { encoding: 'utf8', timeout: 6000 });
  try {
    const first = run('A');
    expect(first.error).toBeUndefined();
    if (mode === 'release-crash') {
      expect(first.status,first.stderr+first.stdout).toBe(73);
      const ro = new Database(db,{readonly:true});
      let source: {request_id:string;payload_hash:string};
      try { source = ro.prepare("SELECT request_id,payload_hash FROM model_turn_checkpoints WHERE state='ready'").get() as typeof source; }
      finally { ro.close(); }
      const second = run('B',source.payload_hash,source.request_id);
      expect(second.status,second.stderr+second.stdout).toBe(0);
      expect(JSON.parse(second.stdout)).toMatchObject({count:0,result:{resumed:{state:'rejected',code:'model-continuation-unavailable'}}});
      expect(readFileSync(sink,'utf8')).toBe('0,1\n');
      return;
    }
    if (mode === 'crash' || mode === 'half-pair') {
      expect(first.status, first.stderr + first.stdout).toBe(73);
      const ro = new Database(db, { readonly: true });
      try { expect(ro.prepare('SELECT state, history FROM model_turn_checkpoints').get()).toEqual({ state: 'open', history: null }); }
      finally { ro.close(); }
      const second = run('B', 'a'.repeat(64));
      expect(second.status).toBe(1);
      expect(second.stderr).toContain('runtime-control-interlock-unclean');
      expect(readFileSync(sink, 'utf8')).toBe('0,1\n');
      return;
    }
    expect(first.status, first.stderr + first.stdout).toBe(0);
    const a = JSON.parse(first.stdout) as {result:{receipt:Receipt}; shutdown:{complete:boolean}; count:number; network:boolean};
    if (mode === 'seal-fault' || mode === 'commit-fault') {
      const quit = (a.result as any).quit;
      if (mode === 'commit-fault') {
        const {observed,ring} = a.result as any;
        expect(observed).toHaveLength(1);
        expect(observed[0]).toMatchObject({interlock:'uncertain',id:observed[0].event.eventId,event:{payload:{state:'unknown',result:quit.result}}});
        expect(ring).toEqual([observed[0].event]);
      }
      expect(quit).toMatchObject({ state:'unknown', code:'shutdown-unverified', result:{cleanup:'uncertain',closed:false} });
      expect(readFileSync(sink,'utf8')).toBe('0,1\nreleased\n');
      const ro = new Database(db, { readonly:true });
      try {
        const receipt = ro.prepare("SELECT status,result_code,full_result_json FROM action_receipts WHERE command_id='quit-fault'").get() as {status:string,result_code:string,full_result_json:string};
        expect(receipt).toMatchObject({ status:'unknown',result_code:'shutdown-unverified' });
        expect(JSON.parse(receipt.full_result_json)).toEqual(quit);
        const rows = ro.prepare("SELECT payload_json FROM critical_events WHERE kind='control.quit'").all() as {payload_json:string}[];
        expect(rows.map(row=>JSON.parse(row.payload_json))).toEqual([{ requestId:'quit-fault',state:'unknown',result:quit.result }]);
        expect(ro.prepare('SELECT status FROM runtime_control_interlock').get()).toEqual({status:'uncertain'});
        expect(ro.prepare("SELECT count(*) AS n FROM model_turn_checkpoints WHERE state='ready'").get()).toEqual({n:0});
      } finally { ro.close(); }
      expect(readFileSync(db).includes('opaque-seal-error')).toBe(false);
      expect(run('B', a.result.receipt.payloadHash).stderr).toContain('runtime-control-interlock-unclean');
      return;
    }
    if (mode.startsWith('fault-')) {
      expect(a.shutdown).toMatchObject({ complete:false, uncertain:expect.arrayContaining(['model-checkpoint-invalidation-failed']) });
      expect((a.result as any).operator).toMatchObject({ state:'unknown',code:'model-checkpoint-invalidation-failed' });
      expect(first.stdout).not.toContain('opaque-storage-error');
      const second = run('B', a.result.receipt.payloadHash, a.result.receipt.requestId);
      expect(second.stderr).toContain('runtime-control-interlock-unclean');
      expect(readFileSync(sink, 'utf8')).toBe(`0,1\n${mode==='fault-stop'?'released\n':mode==='fault-cancel'?'cancel-invoked\n':''}`);
      if (mode === 'fault-pause') expect((a.result as any).operator.result).toMatchObject({ paused:true, settled:true });
      return;
    }
    if (mode === 'provider-error') {
      expect(a.result.receipt).toMatchObject({ state:'rejected',code:'model-checkpoint-failed' });
      expect(first.stdout).not.toContain('opaque-initial-failure-sentinel');
      expect(readFileSync(db).includes('opaque-initial-failure-sentinel')).toBe(false);
      return;
    }
    expect(a.shutdown.complete).toBe(true);
    expect(a.network).toBe(false);
    if (mode === 'bad-history') {
      const writer = new Database(db);
      try { writer.prepare('UPDATE model_turn_checkpoints SET history=?').run(JSON.stringify({ version: 99, groups: [[{ kind: 'confirmed-placement', x: 0, y: 1 }]] })); }
      finally { writer.close(); }
    }
    const second = run('B', a.result.receipt.payloadHash, a.result.receipt.requestId);
    expect(second.status, second.stderr + second.stdout).toBe(0);
    const b = JSON.parse(second.stdout);
    expect(b.shutdown.complete).toBe(true);
    expect(b.network).toBe(false);
    check(a, b, readFileSync(sink, 'utf8'), db);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

it('uses paired safe history in a new Node process, never re-dispatching a confirmed placement', () => {
  scenario('normal', (a, b, sink, db) => {
    expect(a.result.receipt).toMatchObject({state:'unknown',code:'model-turn-incomplete',result:{resumeEligible:true}});
    expect(a.count).toBe(2);
    expect(b.result.replay).toEqual(a.result.receipt);
    expect(b.result.conflict).toMatchObject({state:'conflict',code:'command-payload-conflict'});
    expect(b.result.bad.state).toBe('rejected');
    expect(b.result.held).toMatchObject({ state: 'rejected', code: 'model-turn-checkpoint-held' });
    expect(b.result.resumed).toMatchObject({state:'terminal',result:{response:{stopReason:'completed'}}});
    expect(JSON.stringify(b)).not.toContain('opaque-final-model-text-sentinel');
    expect(readFileSync(db).includes('opaque-final-model-text-sentinel')).toBe(false);
    expect(b.result.duplicate).toEqual(b.result.resumed);
    expect(b.result.reused.state).toBe('rejected');
    expect(b.count).toBe(2);
    const assistant = b.messages[0].find((m: any) => m.role==='assistant');
    const tool = b.messages[0].find((m: any) => m.role==='tool');
    expect(assistant.tool_calls[0].id).toBe(tool.tool_call_id);
    expect(JSON.parse(tool.content)).toEqual({status:'confirmed'});
    expect(JSON.stringify(b.messages[1])).toContain('model-continuation-read-only');
    expect(b.messages[1].filter((m: any) => m.role === 'tool').at(-1)).toMatchObject({ content: expect.stringContaining('"count":8') });
    for (const sentinel of ['private-user-sentinel','private-assistant-sentinel','raw-provider-id-sentinel']) {
      expect(JSON.stringify(b.messages)).not.toContain(sentinel);
      expect(readFileSync(db).includes(sentinel)).toBe(false);
    }
    expect(sink).toBe('0,1\n');
  });
}, 15_000);

it('does not turn an unavailable fresh read into a count during cross-process v1 continuation', () => {
  scenario('unknown-inventory', (a, b, sink, db) => {
    expect(a.result.receipt).toMatchObject({ state: 'unknown', result: { resumeEligible: true } });
    expect(b.result.resumed).toMatchObject({ state: 'terminal' });
    expect(b.count).toBe(2);
    const messages = b.messages[1];
    const tools = messages.filter((message: { role: string }) => message.role === 'tool');
    expect(tools[0].content).toBe('{"status":"confirmed"}'); // valid paired old write history
    expect(JSON.parse(tools.at(-1).content)).toMatchObject({ ok: false, error: 'inventory-unavailable' });
    expect(JSON.parse(tools.at(-1).content)).not.toHaveProperty('result');
    expect(JSON.stringify(messages)).not.toMatch(/"count"|987654321/);
    expect(readFileSync(db).includes('987654321')).toBe(false);
    expect(sink).toBe('0,1\n'); // no second write was dispatched
  });
}, 15_000);

it('delivers one durable quit event after the clean transaction commits', () => {
  scenario('quit-observer',(a,b,sink)=>{
    expect(a.result.quit).toMatchObject({state:'accepted',result:{cleanup:'complete',closed:true}});
    expect(a.result.observed).toHaveLength(1);
    const item = a.result.observed[0];
    expect(item).toMatchObject({ interlock:'clean', id:item.event.eventId, event:{durable:true,payload:{requestId:'quit-clean',state:'accepted',result:a.result.quit.result}} });
    expect(b.result.resumed.state).toBe('terminal');
    expect(sink).toBe('0,1\nreleased\n');
  });
},15_000);

it('uses the original identity printed by the attach client to resume on a new owner', () => {
  scenario('cli', (a, b, sink) => {
    expect(a.result.receipt).toMatchObject({ state:'unknown', requestId:expect.any(String), payloadHash:expect.stringMatching(/^[a-f0-9]{64}$/), result:{resumeEligible:true} });
    expect(b.result.resumed).toMatchObject({ state:'terminal', result:{response:{stopReason:'completed'}} });
    expect(b.result.resumed.requestId).not.toBe(a.result.receipt.requestId);
    expect(b.count).toBe(2);
    expect(sink).toBe('0,1\n');
  });
}, 15_000);

it('requires a different owner even when the old receipt is complete enough to offer recovery', () => {
  scenario('same-owner', (a, b, sink) => {
    expect(a.result.same).toMatchObject({ state: 'rejected', code: 'model-continuation-unavailable' });
    expect(a.count).toBe(2);
    expect(b.result.resumed.state).toBe('terminal');
    expect(sink).toBe('0,1\n');
  });
}, 15_000);

it.each(['pause','stop','revise'])('rejects a late provider response after %s during recovery', action => {
  scenario('late-'+action, (_a,b,sink,db) => {
    expect(b.result.operator.state).toBe(action==='stop'?'accepted':'terminal');
    expect(b.result.returnedLate).toBe(true);
    expect(b.count).toBe(1);
    expect(b.result.resumed).toMatchObject({state:'rejected',code:'model-continuation-failed'});
    const ro=new Database(db,{readonly:true});
    try {
      const receipt=ro.prepare("SELECT status,full_result_json FROM action_receipts WHERE command_id='new'").get() as {status:string;full_result_json:string};
      expect(receipt.status).toBe('rejected');
      expect(JSON.parse(receipt.full_result_json)).toEqual(b.result.resumed);
    } finally { ro.close(); }
    expect(sink).toBe(action==='stop'?'0,1\nreleased\n':'0,1\n');
  });
},15_000);

it.each(['cancel','ambiguous','revised','foreign','crash','half-pair','release-crash','bad-history','paused','goal-paused','stopped','provider-error','seal-fault','commit-fault','fault-pause','fault-stop','fault-cancel'])('fails closed across processes for %s', mode => {
  scenario(mode, (a, b, sink) => {
    expect(a.result.receipt.state).toBe('unknown');
    expect(b.result.resumed.state).not.toBe('terminal');
    expect(b.count).toBe(0);
    expect(sink).toBe(mode === 'stopped' ? '0,1\nreleased\n' : '0,1\n');
  });
}, 15_000);
