import {test,after} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";

const root=mkdtempSync(join(tmpdir(),"terminal-check-"));
process.env.HOME=root;
process.env.WEAVE_PROFILE_DIR=join(root,"profile");
delete process.env.WEAVE_STATE_ROOT;
const {cleanupTestCwd,seedMemoryTree}=await import("../fixtures.js");
after(()=>cleanupTestCwd(root));
const {reviewLearning,recentDialogue,chooseModel,recoveryChoice}=await import("../../src/core/terminal_session.js");
const {appendSessionLog,buildRecord}=await import("../../src/core/recall.js");
const {recordObservation}=await import("../../src/core/observations.js");
const {buildSystemPrompt}=await import("../../src/core/system_prompt.js");
const {agentLoop}=await import("../../src/core/loop.js");
const {ToolRegistry}=await import("../../src/core/registry.js");
const {codexProviderProfile,storeCodexCredentials,loadCodexCredentials}=await import("../../src/core/codex_oauth.js");
const {loadConfig,saveConfig}=await import("../../src/core/config.js");

test("ChatGPT defaults, active picker and a single refresh across concurrent consumers",async t=>{
  const cwd=mkdtempSync(join(root,"auth-"));
  const profile=codexProviderProfile();
  assert.equal(chooseModel(profile,"GPT-6.2 Sol"),"gpt-6.2-sol");
  assert.throws(()=>chooseModel(profile,"gpt-5.4"));
  storeCodexCredentials({api_key:"fixture-old",id_token:"fixture",refresh_token:"fixture-refresh",expires_at:1});
  const config=loadConfig(cwd);
  assert.equal(config.providers[0].model,profile.model);
  assert.equal(config.providers[0].api_key,undefined);
  saveConfig({providers:[{...profile,api_key:"fixture-old",model:"gpt-5.4"}]});
  const upgraded=loadConfig(cwd);
  assert.equal(upgraded.providers[0].model,profile.model);
  assert.equal(upgraded.providers[0].api_key,undefined);
  saveConfig(upgraded);
  assert.doesNotMatch(readFileSync(join(root,".config/weave/config.json"),"utf8"),/fixture/);
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original});
  let count=0;
  globalThis.fetch=async input=>{
    assert.equal(String(input),"https://auth.openai.com/oauth/token");
    count++;
    return Response.json({access_token:"fixture-new",refresh_token:"fixture-rotated",expires_in:3600});
  };
  const refreshed=await Promise.all([loadCodexCredentials(),loadCodexCredentials()]);
  assert.equal(refreshed[0]?.api_key,"fixture-new");
  assert.equal((await loadCodexCredentials())?.refresh_token,"fixture-rotated");
  assert.equal(count,1);
});

test("reviewed correction reaches the next system prompt once; cancellation leaves it alone",async()=>{
  const cwd=mkdtempSync(join(root,"memory-"));
  seedMemoryTree(cwd);
  const {createDefaultProfile,saveUserProfile}=await import("../../src/core/user_profile.js");
  saveUserProfile(createDefaultProfile());
  const entry="Use calendar dates in reports";
  recordObservation(cwd,{type:"correction",session_id:"first",summary:"User correction: "+entry,
    evidence:entry,pattern_key:"correction:user:dates",links:[]});
  assert.equal(await reviewLearning(cwd,async()=>0),"No changes.");
  assert.ok(!buildSystemPrompt(cwd).includes(entry));
  let index=0;
  assert.match(await reviewLearning(cwd,async()=>index++),/Saved preference/);
  assert.ok(buildSystemPrompt(cwd).includes(entry));
  assert.match(await reviewLearning(cwd,async()=>1),/No new/);
});

test("resume restores complete dialogue only and never treats escape as discard",()=>{
  const cwd=mkdtempSync(join(root,"restart-"));
  const now=new Date().toISOString();
  appendSessionLog(cwd,"sample",now,[
    buildRecord(1,[{role:"user",content:"Find the due date"},{role:"assistant",content:"",
      tool_calls:[{name:"read_file",id:"a",arguments:"{}"}]},{role:"tool",tool_call_id:"a",content:"private evidence"},
      {role:"assistant",content:"Tuesday"}],0,"sample"),
    buildRecord(2,[{role:"user",content:"unfinished"}],0,"sample")
  ]);
  assert.deepEqual(recentDialogue(cwd),[{role:"user",content:"Find the due date"},{role:"assistant",content:"Tuesday"}]);
  for(const uncertain of [true,false])assert.equal(recoveryChoice(uncertain,-1),undefined);
  assert.equal(recoveryChoice(true,1),"retry-uncertain");
  assert.equal(recoveryChoice(true,2),"discard");
});

test("failed provider turn cannot dispatch an assembled tool",async()=>{
  const cwd=mkdtempSync(join(root,"error-"));
  const registry=new ToolRegistry();
  let calls=0;
  registry.run=async()=>{calls++;return {status:"ok",output:"executed"}};
  const result=await agentLoop("Read the project summary",{async *stream_completion(){
    yield {type:"tool_call_start",tool_name:"read_file",tool_call_id:"x"};
    yield {type:"tool_call_delta",tool_call_id:"x",arguments_fragment:'{"file_path":"summary.txt"}'};
    yield {type:"tool_call_end",tool_call_id:"x"};
    yield {type:"error",error:"interrupted"};
  }},registry,{cwd,model:"test",max_turns:1});
  assert.equal(calls,0);assert.equal(result.stop_reason,"error");
});

test("real CLI lists subscription models and follows a local read through to the answer",()=>{
  const cwd=mkdtempSync(join(root,"cli-"));
  const entry=fileURLToPath(new URL("../../src/index.ts",import.meta.url));
  const env={HOME:root,PATH:process.env.PATH,TMPDIR:root,WEAVE_OFFLINE:"1",WEAVE_PROFILE_DIR:join(root,"cli-profile")};
  const loader=import.meta.resolve("tsx");
  const run=(args:string[])=>spawnSync(process.execPath,["--import",loader,...args],{cwd,env,encoding:"utf8",timeout:15000});
  storeCodexCredentials({api_key:"fixture-current",id_token:"fixture",refresh_token:"fixture-refresh",expires_at:Date.now()+600000});
  saveConfig({providers:[codexProviderProfile()]});
  const list=run([entry,"--models"]);
  assert.equal(list.status,0,list.stderr);
  assert.match(list.stdout,/\* GPT-6.1 Terra/);
  assert.match(list.stdout,/GPT-6 Luna \(gpt-6-luna\)/);
  assert.doesNotMatch(list.stdout,/GPT-5.4/);
  writeFileSync(join(cwd,"deadline.txt"),"Friday at noon");
  const mock=join(root,"offline.mjs");
  writeFileSync(mock,`import assert from "node:assert/strict";
  let n=0;
  globalThis.fetch=async (url,opts)=>{
    assert.equal(String(url),"https://chatgpt.com/backend-api/codex/responses");
    const body=JSON.parse(opts.body);
    assert.equal(body.model,"gpt-6.1-terra");
    assert.ok(body.tools.some(t=>t.name==="read_file"));
    const item={type:"function_call",id:"item-1",call_id:"read-1",name:"read_file",arguments:JSON.stringify({file_path:process.cwd()+"/deadline.txt"})};
    let events;
    if(++n===1)events=[{type:"response.output_item.added",item},{type:"response.output_item.done",item}];
    else{
      assert.equal(n,2);
      const output=body.input.find(m=>m.type==="function_call_output");
      assert.equal(output.call_id,"read-1");
      assert.match(output.output,/Friday at noon/);
      events=[{type:"response.output_text.delta",delta:"The deadline is Friday at noon."}];
    }
    events.push({type:"response.completed"});
    return new Response(events.map(e=>"data: "+JSON.stringify(e)+"\\n\\n").join(""));
  };`);
  const result=run(["--import",mock,entry,"-x","Read deadline.txt and tell me when it is due."]);
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/The deadline is Friday at noon/);
});
