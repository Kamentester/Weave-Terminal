import {test, type TestContext} from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {lstatSync,symlinkSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {Continuity} from "../../src/core/continuity.js";
import {agentLoop} from "../../src/core/loop.js";
import {budgetFor,estimateMessagesTokens,estimateTokens} from "../../src/core/context_window.js";
import {ToolRegistry} from "../../src/core/registry.js";
import {saveRunState,loadRunState} from "../../src/core/run_state.js";
import {createTestCwd,cleanupTestCwd} from "../fixtures.js";
import type {Message, CompletionRequest, Provider} from "../../src/core/types.js";

const profile={kind:"codex",name:"Codex",model:"fixture"};
function setup(t:TestContext) {
  const cwd=createTestCwd("continuity-");
  const env=process.env.WEAVE_STATE_ROOT;
  delete process.env.WEAVE_STATE_ROOT;
  t.after(()=>{cleanupTestCwd(cwd);if(env!==undefined) process.env.WEAVE_STATE_ROOT=env;});
  return cwd;
}
function pair(question:string,answer:string):Message[] {
  return [{role:"user",content:question},{role:"assistant",content:answer}];
}
const sys:Message={role:"system",content:"Keep permissions."};
const quiet:Provider={async *stream_completion(){ yield {type:"text",content:'{"skip":true}'}; }};

test("bounded history across days, restart, repeated text and scoped reset",t=>{
  const cwd=setup(t);
  let j=new Continuity(cwd,profile);
  const id=j.head.id;
  const path=join(cwd,".weave","continuity","history.sqlite");
  assert.equal(lstatSync(path).mode&0o077,0);
  const db=new DatabaseSync(path);
  db.exec("UPDATE heads SET started='2020-01-01T00:00:00Z'");
  db.close();
  for(let i=0;i<110;i++) {
    const messages=pair(i===0?"Use the cerulean format":"next","answer "+i);
    j.save(id,"turn"+i,messages,true);
    j.save(id,"turn"+i,messages,true);
  }
  j.checkpoint("Keep the chosen format; verify output next.");
  j.close();
  j=new Continuity(cwd,{...profile,model:"smaller"});
  t.after(()=>j.close());
  assert.equal(j.head.id,id);
  assert.equal(j.status().exchanges,110);
  assert.equal(j.history().length,16);
  assert.equal(j.status().rollovers,1);
  assert.equal(j.history().at(-1)?.content,"answer 109");
  const q:Message={role:"user",content:"What was the cerulean format?"};
  const view=j.project([sys,...j.history(),q],q,"",[],budgetFor("fixture"));
  assert.match(view.messages.at(-1)!.content,/Use the cerulean format/);
  assert.match(view.messages.at(-1)!.content,/verify output next/);
  const hit=j.search("cerulean")[0];
  assert.equal(j.read(hit.id).text,"Use the cerulean format");
  j.compact();
  assert.equal(j.history().length,4);
  j.switchProvider(cwd,{...profile,name:"Other"});
  assert.deepEqual(j.history(),[]);
  assert.throws(()=>j.read(hit.id));
  j.switchProvider(cwd,profile);
  assert.equal(j.head.id,id);
  j.fresh();
  assert.deepEqual(j.history(),[]);
  assert.equal(j.head.note,"");
  assert.throws(()=>j.read(hit.id));
  assert.throws(()=>j.save(id,"stale",pair("stale","late"),true));
  j.close(); j=new Continuity(cwd,profile);
  assert.equal(j.status().exchanges,0);
});

test("rollover retains whole exchanges, exact text pages, and current user input",t=>{
  const cwd=setup(t),j=new Continuity(cwd,profile);
  t.after(()=>j.close());
  for(let i=0;i<9;i++)j.save(j.head.id,"r"+i,pair("question "+i,"漢".repeat(200)+i),true);
  const q:Message={role:"user",content:"Keep this current question."};
  const batch:Message[]=[q,{role:"assistant",content:"",tool_calls:[{id:"x",name:"probe",arguments:"{}"}]},
    {role:"tool",tool_call_id:"x",content:"x".repeat(10000)+" buriedidentifier "+"z".repeat(9000)}];
  j.save(j.head.id,"busy",batch);
  const view=j.project([sys,...j.history(),...batch],q,"extra".repeat(4000),[],budgetFor("small",512,2600));
  assert.ok(view.reduced);
  assert.ok(view.tokens<=2088);
  assert.equal(view.messages[0].content,sys.content);
  assert.ok(view.messages.some(m=>m.content.includes(q.content)));
  assert.ok(view.messages.some(m=>m.content.includes("session_history")));
  assert.ok(!view.messages.some(m=>m.role==="tool"||m.tool_calls));
  assert.equal(j.head.rolls,1);
  const hit=j.search("buriedidentifier")[0];
  let text="",offset:number|null=0;
  while(offset!==null){const page=j.read(hit.id,offset);text+=page.text;offset=page.next;}
  assert.equal(text,batch[2].content);
  assert.equal(j.history().at(-1)?.content,"漢".repeat(200)+8);
});

test("agent loop crosses the window in a single tool turn, completes, and resumes exactly once",async t=>{
  const cwd=setup(t);
  let j=new Continuity(cwd,profile);
  const registry=new ToolRegistry();
  for(const tool of j.tools())registry.register(tool);
  let effects=0;
  registry.register({name:"lookup",description:"Look up a fixture",parameters:{type:"object",properties:{}},
    safety:{side_effect:"read",permission:"allow",reason:"fixture"},
    run:()=>{effects++;return {status:"ok",output:"result-token "+("evidence ".repeat(30000))+" final-marker"};}});
  const seen:CompletionRequest[]=[];
  const provider:Provider={async *stream_completion(req){
    seen.push(req);
    if(seen.length===1){
      yield {type:"tool_call_start",tool_call_id:"one",tool_name:"lookup"};
      yield {type:"tool_call_delta",tool_call_id:"one",arguments_fragment:"{}"};
      yield {type:"tool_call_end",tool_call_id:"one"};
      yield {type:"usage",usage:{input_tokens:12500,output_tokens:50}};
    } else yield {type:"text",content:"Finished cleanly."};
    yield {type:"done",finish_reason:"stop"};
  }};
  const opts={cwd,model:"fixture",tool_call_capability:"native" as const,context_limit:16000,max_tokens:2000,distilProvider:quiet};
  const result=await agentLoop("Find final marker",provider,registry,{...opts,continuity:j});
  assert.equal(result.final_answer,"Finished cleanly.");
  assert.equal(effects,1);
  assert.equal(seen.length,2);
  for(const req of seen)assert.ok(estimateMessagesTokens(req.messages)+estimateTokens(JSON.stringify(req.tools))<=14000);
  assert.match(seen[1].messages.at(-1)!.content,/final-marker/);
  assert.equal(j.head.rolls,1);
  j.close();j=new Continuity(cwd,profile);
  t.after(()=>j.close());
  assert.deepEqual(j.history(),pair("Find final marker","Finished cleanly."));
  assert.equal(j.search("final-marker").filter(x=>x.role==="tool").length,1);
  await agentLoop("Continue",provider,new ToolRegistry(),{...opts,continuity:j});
  assert.equal(seen[2].messages.filter(m=>m.content==="Finished cleanly.").length,1);
  assert.equal(effects,1);
  assert.equal(j.status().exchanges,2);
  saveRunState(cwd,{version:1,sessionId:j.head.id,prompt:"check",phase:"tool",uncertainAction:{kind:"write",display:"file"},updatedAt:new Date().toISOString()});
  const stopped=await agentLoop("Go on",provider,registry,{...opts,continuity:j});
  assert.equal(stopped.stop_reason,"recovery_required");
  assert.equal(seen.length,3);
  assert.ok(loadRunState(cwd)?.uncertainAction);
});

test("failed turns stay out of restored dialogue; unsafe workspace fails closed",async t=>{
  const cwd=setup(t),j=new Continuity(cwd,profile);
  const result=await agentLoop("interrupted",{async *stream_completion(){yield {type:"error",error:"offline"};}},
    new ToolRegistry(),{cwd,model:"fixture",continuity:j});
  assert.equal(result.stop_reason,"error");
  assert.deepEqual(j.history(),[]);
  j.close();
  const other=setup(t);
  symlinkSync(cwd,join(other,".weave"));
  assert.throws(()=>new Continuity(other,profile),/Unsafe/);
});
