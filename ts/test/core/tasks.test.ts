import {test,after} from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {mkdtempSync,readFileSync,writeFileSync,existsSync,mkdirSync,realpathSync,symlinkSync,linkSync} from "node:fs";
import {tmpdir} from "node:os";
import {cleanupTestCwd} from "../fixtures.js";

const base=realpathSync(mkdtempSync(join(tmpdir(),"weave-tasks-")));
after(()=>cleanupTestCwd(base));
process.env.HOME=base;
process.env.WEAVE_PROFILE_DIR=join(base,"profile");
delete process.env.WEAVE_STATE_ROOT;
const {composeRuntime}=await import("../../src/core/compose.js");
const {taskHint}=await import("../../src/core/tasks.js");
const {agentLoop}=await import("../../src/core/loop.js");
function project() {
  const cwd=mkdtempSync(join(base,"project "));
  const {registry}=composeRuntime(cwd);
  async function call(name:string,args:Record<string,unknown>={}) {
    const result=await registry.run(name,args);
    assert.equal(result.status,"ok",result.output);
    return JSON.parse(result.output);
  }
  const change=(revision:number,action:string,id:string,extra={})=>call("task_update",{revision,action,id,...extra});
  return {cwd,registry,call,change};
}

test("readiness survives restart, prevents stale edits, and invalidates downstream evidence",async()=>{
  const {cwd,change,call}=project();
  assert.equal((await call("task_graph")).total,0);
  assert.ok(!existsSync(join(cwd,".weave","tasks")));
  await change(0,"add","quotes",{title:"Get quotes"});
  await change(1,"add","cost",{title:"Calculate totals",needs:["quotes"]});
  await change(2,"add","memo",{title:"Write memo",needs:["cost"]});
  await assert.rejects(change(3,"depend","quotes",{needs:["memo"]}),/Circular/);
  await assert.rejects(change(3,"start","memo"),/not ready/);
  await assert.rejects(change(3,"add","other",{title:"Other",needs:["missing"]}),/Unknown prerequisite/);
  await change(3,"wait","quotes",{detail:"Waiting for the supplier"});
  await assert.rejects(change(3,"start","quotes"),/Stale/);
  assert.match(taskHint(cwd),/quotes:waiting/);
  await change(4,"resume","quotes");
  await change(5,"start","quotes");
  await assert.rejects(change(6,"finish","quotes"),/evidence/);
  await change(6,"finish","quotes",{detail:"Both replies checked"});
  const seen=await composeRuntime(cwd).registry.run("task_graph",{id:"cost"});
  assert.equal(JSON.parse(seen.output).task.status,"ready");
  await change(7,"start","cost");
  await change(8,"finish","cost",{detail:"Totals checked"});
  await change(9,"start","memo");
  await change(10,"reopen","quotes",{detail:"Pricing changed"});
  const graph=await call("task_graph");
  assert.deepEqual(graph.tasks.map((t:any)=>t.status),["ready","blocked","blocked"]);
  assert.equal(graph.tasks[1].detail,"Recheck after change to quotes");
  assert.equal((await project().call("task_graph")).total,0);
});

test("distinct workspaces, approved copy only, no overwrite or link traversal",async()=>{
  const {cwd,call,registry,change}=project();
  await change(0,"add","a",{title:"A"});
  await change(1,"add","b",{title:"B"});
  await change(2,"start","a");
  await change(3,"start","b");
  const [work,tmp,out]=(await call("task_workspace",{id:"a"})).areas;
  assert.notEqual(work.path,(await call("task_workspace",{id:"b"})).areas[0].path);
  assert.deepEqual([work.area,tmp.area,out.area],["work","tmp","outputs"]);
  const file_path=join(cwd,"result.txt");
  writeFileSync(join(out.path,"result.txt"),"checked");
  const args={revision:4,id:"a",file_path};
  await assert.rejects(call("task_deliver",args),/requires permission/);
  assert.ok(!existsSync(file_path));
  registry.setPermissionHandler(()=>true);
  await assert.rejects(call("task_deliver",{...args,file_path:join(base,"result.txt")}),/project root/);
  const secret=join(base,"outside");
  writeFileSync(secret,"private");
  symlinkSync(secret,join(out.path,"link"));
  linkSync(secret,join(out.path,"hard"));
  for(const name of ["link","hard"]) {
    await assert.rejects(call("task_deliver",{...args,file_path:join(cwd,name)}));
    assert.ok(!existsSync(join(cwd,name)));
  }
  await call("task_deliver",args);
  writeFileSync(file_path,"human edit");
  await assert.rejects(call("task_deliver",{...args,revision:5}),/EEXIST/);
  assert.equal(readFileSync(file_path,"utf8"),"human edit");
  assert.equal((await call("task_graph")).revision,5);
  assert.equal((await call("task_workspace",{id:"a"})).areas[2].count,3);
});

test("failed first change leaves a readable board; task commands use private paths and existing approvals",async()=>{
  const {change,call,registry}=project();
  await assert.rejects(change(0,"start","draft"),/Unknown task/);
  assert.equal((await call("task_graph")).revision,0);
  await change(0,"add","draft",{title:"Prepare report"});
  await change(1,"start","draft");
  const args={task_id:"draft",command:'pwd; echo "$TMPDIR"; echo "$WEAVE_OUTPUTS"'};
  assert.match((await registry.run("bash",args)).output,/requires permission/);
  registry.setPermissionHandler(()=>true);
  const result=await registry.run("bash",args);
  assert.deepEqual(result.output.trim().split("\n"),(await call("task_workspace",{id:"draft"})).areas.map((a:any)=>a.path));
  const {formatApprovalCard}=await import("../../src/core/operator_surface.js");
  assert.match(formatApprovalCard("bash",args).target,/Task draft/);
  assert.equal(formatApprovalCard("task_deliver",{file_path:"/project/report"}).target,"/project/report");
  await change(2,"wait","draft",{detail:"Check figures"});
  assert.match((await registry.run("bash",args)).output,/must be active/);
});
test("unsafe task directories fail closed, relocated state stays project scoped",async()=>{
  const {cwd,change}=project();
  mkdirSync(join(cwd,".weave"));
  symlinkSync(base,join(cwd,".weave","tasks"));
  await assert.rejects(change(0,"add","bad",{title:"Bad"}),/Unsafe/);
  process.env.WEAVE_STATE_ROOT=mkdtempSync(join(base,"state-"));
  try {
    await change(0,"add","good",{title:"Good"});
    assert.equal((await project().call("task_graph")).total,0);
    assert.match(taskHint(cwd),/good:ready/);
  } finally { delete process.env.WEAVE_STATE_ROOT; }
});

test("agent sees refreshed task state and answers without a slash command",async()=>{
  const {cwd,registry,call}=project();
  let turn=0;
  const provider={async *stream_completion(req:any) {
    assert.ok(req.tools.some((t:any)=>t.name==="task_workspace"));
    if(!turn++) {
      yield {type:"tool_call_start" as const,tool_name:"task_update",tool_call_id:"a"};
      yield {type:"tool_call_delta" as const,tool_call_id:"a",arguments_fragment:JSON.stringify({action:"add",id:"review",revision:0,title:"Review costs"})};
      yield {type:"tool_call_end" as const,tool_call_id:"a"};
    } else {
      assert.match(JSON.stringify(req.messages),/review:ready/);
      yield {type:"text" as const,content:"The review is ready."};
    }
    yield {type:"done" as const,finish_reason:"stop"};
  }};
  const result=await agentLoop("Track the cost review",provider,registry,{cwd,model:"fixture",max_turns:3});
  assert.equal(result.final_answer,"The review is ready.");
  assert.equal((await call("task_graph")).tasks[0].id,"review");
});
