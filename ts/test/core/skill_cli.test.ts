import {test} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {join} from "node:path";
import {existsSync, readFileSync, writeFileSync, symlinkSync} from "node:fs";
import {createTestCwd, cleanupTestCwd} from "../fixtures.js";
import {composeRuntime} from "../../src/core/compose.js";
import {agentLoop} from "../../src/core/loop.js";
import {buildOverlayMaps} from "../../src/core/overlay_router.js";
import {learnFromNoSkillTrace} from "../../src/core/skill_learning.js";
import {cliCatalog, runCli} from "../../src/core/skill_cli.js";

const name="normalise-label";
const when="Normalise labels with stray spaces and capitals";
const reason="Trim and lowercase labels";
const steps=[{id:"clean",sql:"SELECT trim($input)"},{id:"label",sql:"SELECT lower($clean)"}];
const cases=[" A ","b "," HI"].map(input=>({input,expected:input.trim().toLowerCase()}));
const proposal={name,when,reason,cases,alternatives:[
  [steps[0],{id:"label",sql:"SELECT upper($clean)"}],
  [{id:"clean",sql:"SELECT $input"},steps[1]],
]};
function publish(source:unknown,revision="new"){
  return {name,action:"publish",reason,revision,source:JSON.stringify(source)};
}
function project(t:{after:(fn:()=>void)=>void}){
  const cwd=createTestCwd("cli-trial-");
  t.after(()=>cleanupTestCwd(cwd));
  return cwd;
}

test("post-turn learner composes a passing graph from two failing proposals; fresh CLI reuses it",async t=>{
  const cwd=project(t);
  const provider={async *stream_completion(){
    yield {type:"text" as const,content:JSON.stringify(proposal)};
  }};
  const input={cwd,prompt:"normalise labels",finalAnswer:"complete",steps:["tool:read_file:ok"],
    observationIds:[],sessionId:"trial",provider,model:"fixture",outcome:"success" as const,projectCli:true};
  assert.equal((await learnFromNoSkillTrace({...input,outcome:"failure"})).disposition,"trace-only");
  assert.equal((await learnFromNoSkillTrace({...input,steps:["tool:read_file:error"]})).disposition,"trace-only");
  assert.equal(cliCatalog(cwd).length,0);
  const result=await learnFromNoSkillTrace(input);
  assert.equal(result.disposition,"catalogued",result.reasons.join(","));
  const [active]=cliCatalog(cwd);
  assert.deepEqual(active.scores,[0,0,3,0]);
  assert.equal(active.before,0);
  assert.equal(active.enabled,true);
  assert.match(active.guide,/weave --skill-cli normalise-label/);
  const fresh=composeRuntime(cwd).registry;
  const value=await fresh.run("skill_cli",{action:"run",name,input:" New Label "});
  assert.equal(value.output,"new label");
  assert.equal(value.meta?.completed,"clean,label");
  assert.ok(buildOverlayMaps(cwd).some(c=>c.id==="cli:"+name && !c.content?.includes("SELECT")));
  const entry=fileURLToPath(new URL("../../src/index.ts",import.meta.url));
  const out=spawnSync(process.execPath,["--import",import.meta.resolve("tsx"),entry,"--skill-cli",name],
    {cwd,input:" Foo'S Label ",encoding:"utf8",env:{HOME:cwd,PATH:process.env.PATH,TMPDIR:cwd},timeout:10000});
  assert.equal(out.status,0,out.stderr);
  assert.equal(out.stdout,"foo's label");
  assert.doesNotMatch(readFileSync(result.installedPaths[0],"utf8"),/New Label|Foo/);
  assert.throws(()=>runCli(project(t),name,"secret"),/Unknown/);
});

test("compare, improve, reject regression, reject stale activation, roll back and disable",async t=>{
  const cwd=project(t);
  const registry=composeRuntime(cwd).registry;
  const execute=(args:Record<string,unknown>)=>registry.run("manage_cli",args);
  const first=publish({when,steps,cases});
  assert.equal((await execute({...first,action:"probe"})).status,"ok");
  assert.equal(cliCatalog(cwd).length,0);
  const created=await execute(first);
  assert.equal(created.status,"ok",created.output);
  const v1=JSON.parse(created.output);
  assert.equal((await execute(first)).status,"error");
  const extra=["A-1","C-D","b-E"].map(input=>({input,expected:input.toLowerCase().replace("-"," ")}));
  const improved={when,steps:[...steps,{id:"spaces",sql:"SELECT replace($label,'-',' ')"}],cases:extra};
  const changed=await execute(publish(improved,v1.revision));
  assert.equal(changed.status,"ok",changed.output);
  const v2=JSON.parse(changed.output);
  assert.equal(v2.before,3);
  assert.equal(v2.passed,6);
  assert.equal(runCli(cwd,name," D-E ").output,"d e");
  assert.equal((await execute(publish({when,steps:[{id:"out",sql:"SELECT upper($input)"}],
    cases:["g","h","i"].map(input=>({input,expected:input.toUpperCase()}))},v2.revision))).status,"error");
  assert.equal(cliCatalog(cwd)[0].revision,v2.revision);
  assert.equal((await execute({name,action:"rollback",revision:v1.revision})).status,"error");
  const back=await execute({name,action:"rollback",revision:v2.revision});
  assert.equal(back.status,"ok",back.output);
  assert.equal(runCli(cwd,name," D-E ").output,"d-e");
  assert.equal((await execute({name,action:"disable",revision:JSON.parse(back.output).revision})).status,"ok");
  assert.throws(()=>runCli(cwd,name,"data"),/disabled/);
  assert.ok(!buildOverlayMaps(cwd).some(c=>c.id==="cli:"+name));
});

test("agent loop learns after a successful tool turn and reuses the CLI without a second distillation",async t=>{
  const cwd=project(t);
  writeFileSync(join(cwd,"labels.txt")," A ");
  let learned=0;
  const distilProvider={async *stream_completion(){
    learned++;
    yield {type:"text" as const,content:JSON.stringify(proposal)};
  }};
  const work=async (tool:string,args:object,answer:string)=>{
    let first=true;
    const results:string[]=[];
    const {registry}=composeRuntime(cwd);
    await agentLoop("Normalise the labels from supplied text", {async *stream_completion(req){
      if(first){
        first=false;
        assert.ok(req.tools.some(def=>def.name==="manage_cli"));
        yield {type:"tool_call_start",tool_name:tool,tool_call_id:"one"};
        yield {type:"tool_call_delta",tool_call_id:"one",arguments_fragment:JSON.stringify(args)};
        yield {type:"tool_call_end",tool_call_id:"one"};
      } else yield {type:"text",content:answer};
      yield {type:"done",finish_reason:"stop"};
    }},registry,{cwd,model:"fixture",max_turns:3,distilProvider,on_tool_result:r=>results.push(r.output)});
    return results;
  };
  const initial=await work("read_file",{file_path:join(cwd,"labels.txt")},"a");
  assert.ok(initial.some(s=>s.includes(" A")),initial.join(","));
  for(let n=0;n<40&&!cliCatalog(cwd).length;n++) await new Promise(r=>setTimeout(r,25));
  assert.equal(cliCatalog(cwd)[0]?.name,name);
  const result=await work("skill_cli",{action:"run",name,input:" New Input "},"new input");
  assert.ok(result.includes("new input"),result.join(","));
  assert.equal(learned,1);
});

test("reject unverified, unsafe or corrupt programs and escaped storage",async t=>{
  const cwd=project(t),registry=composeRuntime(cwd).registry;
  for(const sql of ["SELECT $later","SELECT $input; SELECT 1","SELECT random() || $input",
    "SELECT load_extension($input)","SELECT $input FROM sqlite_schema","SELECT $input UNION ALL SELECT $input"]){
    const result=await registry.run("manage_cli",publish({when,cases,steps:[{id:"out",sql}]}));
    assert.equal(result.status,"error",sql);
  }
  assert.equal(cliCatalog(cwd).length,0);
  const outside=project(t), unsafe=project(t);
  symlinkSync(outside,join(unsafe,".weave"));
  assert.equal((await composeRuntime(unsafe).registry.run("manage_cli",publish({when,cases,steps}))).status,"error");
  assert.ok(!existsSync(join(outside,"cli-skills")));
  const casesJson=["[1]","[1,2]","[]"].map(input=>({input,expected:String(JSON.parse(input).length)}));
  const created=await registry.run("manage_cli",publish({when,cases:casesJson,steps:[{id:"n",sql:"SELECT count(*) FROM json_each($input)"}]}));
  assert.equal(created.status,"ok",created.output);
  assert.equal(runCli(cwd,name,"[1,2,3]").output,"3");
  const file=join(cwd,".weave","cli-skills",name+".json");
  writeFileSync(file,readFileSync(file,"utf8").replace("count(*)","sum(value)"));
  assert.throws(()=>runCli(cwd,name,"[]"),/Invalid CLI/);
});
