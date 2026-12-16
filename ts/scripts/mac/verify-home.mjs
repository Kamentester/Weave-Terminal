// Run only against a staged native build. No existing home or provider is used.
import {mkdtempSync,writeFileSync,readFileSync,mkdirSync,statSync,symlinkSync,existsSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";

const app=resolve(process.argv[2],"Contents"),res=join(app,"Resources");
const tmp=tmpdir(),base=mkdtempSync(join(tmp,"Weave home "));
const home=join(base,".weave","agent"),workspace=join(home,"workspace");
const env={HOME:base,PATH:"/usr/bin:/bin",SHELL:"/bin/sh",LANG:"en_US.UTF-8",TMPDIR:tmp};
function run(program,args,cwd,expected=0){
  const r=spawnSync(program,args,{cwd,env,encoding:"utf8",timeout:30000});
  assert.equal(r.status,expected,r.error?.message??r.stderr.slice(-700));
  return r.stdout+r.stderr;
}
function launch(dir,first=false,expected=0,extra=[]){
  writeFileSync(join(dir,".weave-native-fixture"),"");
  return run(join(app,"MacOS/Weave"),["--check-terminal",...extra,...(first?["--check-onboarding"]:[])],dir,expected);
}
assert.match(launch(base,true),/First launch: onboarding visible/);
for(const path of [home,workspace,join(home,".config"),join(home,"tmp")]){
  assert.equal(statSync(path).mode&0o777,0o700);
}
for(const entry of ["memory","skills","kernel.md","persona.md"]){
  assert.ok(existsSync(join(workspace,".weave",entry)),entry);
}
assert.match(launch(base,false,0,["--check-login"]),/Validated login and resolved browser/);
console.log("Sandboxed ChatGPT handoff, URL restrictions, and default browser lookup passed.");
const config=join(home,".config","weave");
mkdirSync(config,{recursive:true,mode:0o700});
writeFileSync(join(config,"user-profile.json"),JSON.stringify({name:"Fixture",agent_name:"weave",preferences:[],corrections:[],protected_paths:[]}));
writeFileSync(join(config,"config.json"),JSON.stringify({providers:[{name:"fixture",kind:"ollama",base_url:"http://127.0.0.1:1",model:"offline-native-test"}]}));
const outside=join(base,"outside.txt");
writeFileSync(outside,"unchanged");
symlinkSync(outside,join(workspace,"indirect"));
const sandbox=["-D","ROOT="+home,"-D","RES="+res,"-f",join(res,"workspace.sb"),
  "/usr/bin/env","-i","HOME="+home,"TMPDIR="+join(home,"tmp"),"PATH=/usr/bin:/bin",join(res,"runtime/node")];
const probe=`
const fs=require('node:fs'), {spawnSync}=require('node:child_process'), assert=require('node:assert/strict');
fs.writeFileSync("kept.txt","survived");
assert.equal(fs.readFileSync("kept.txt","utf8"),"survived");
for(const f of ["../../../outside.txt","indirect"]){
  assert.throws(()=>fs.readFileSync(f),{code:"EPERM"});
  assert.throws(()=>fs.writeFileSync(f,"changed"),{code:"EPERM"});
}
assert.throws(()=>fs.writeFileSync("../../../new.txt","changed"),{code:"EPERM"});
const child=spawnSync("/bin/sh",["-c","cat kept.txt && ! cat indirect && ! echo bad > ../../../outside.txt"],{encoding:"utf8"});
assert.equal(child.status,0,child.stderr);
assert.equal(child.stdout,"survived");
console.log("Internal read/write and child command passed; direct, parent, and symlink escapes denied.");
`;
console.log(run("/usr/bin/sandbox-exec",[...sandbox,"-e",probe],workspace).trim());
assert.equal(readFileSync(outside,"utf8"),"unchanged");
assert.ok(!existsSync(join(base,"new.txt")));
const taskProbe=`
import assert from "node:assert/strict";
import {pathToFileURL} from "node:url";
import {writeFileSync} from "node:fs";
const {taskTools}=await import(pathToFileURL(process.argv[1]).href);
const tools=taskTools(process.cwd());
const call=(name,args)=>JSON.parse(tools.find(t=>t.name===name).run(args).output);
const first=call("task_graph",{});
if(!first.total){
  call("task_update",{action:"add",id:"check",revision:0,title:"Check price"});
  call("task_update",{action:"start",id:"check",revision:1});
  const task=call("task_workspace",{id:"check"});
  writeFileSync(task.areas[0].path+"/note","checked");
}else{
  assert.equal(first.tasks[0].status,"active");
  assert.equal(call("task_workspace",{id:"check"}).areas[0].entries[0].name,"note");
}
`;
for(let i=0;i<2;i++) run("/usr/bin/sandbox-exec",[...sandbox,"--input-type=module","-e",taskProbe,join(res,"Weave/ts/dist/core/tasks.js")],workspace);
console.log("Task graph and workspace survived a fresh sandbox process.");
const second=launch(base,false,0,["--check-theme"]);
assert.match(second,/Theme controls passed/);
assert.match(launch(base,false,0,["--check-saved"]),/Saved theme restored/);
console.log("Carbon palette, live switching, reset, contrast, and custom theme persistence passed.");
assert.match(second,/Help visible after key events/);
assert.match(second,/Reload preserved conversation controls/);
assert.match(second,/PASS: child exited/);
assert.equal(readFileSync(join(workspace,"kept.txt"),"utf8"),"survived");
const linked=mkdtempSync(join(tmp,"Weave link "));
symlinkSync(base,join(linked,".weave"));
launch(linked,false,5);
console.log("Clean onboarding, permissions, restart, key input, quit and startup link rejection passed.");
const profile=join(config,"config.json");
writeFileSync(profile,JSON.stringify({providers:[{name:"Codex",kind:"codex",base_url:"https://chatgpt.com/backend-api/",model:"gpt-6.1-terra"}]}));
for(const flag of ["--check-model","--check-model-restart"]){
  const output=launch(base,false,0,[flag]);
  assert.match(output,/Model prompt responsive/);
  assert.match(output,/PASS: child exited/);
  assert.equal(JSON.parse(readFileSync(profile,"utf8")).providers[0].model,"gpt-6.3-astra");
}
console.log("Model search, selection, blank Enter, /help, restart, active checkmark, Escape, and /quit passed.");
