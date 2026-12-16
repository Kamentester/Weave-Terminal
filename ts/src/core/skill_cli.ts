import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { evaluatePolicy } from "./policy.js";
import { loadUserProfile } from "./user_profile.js";
import type { Tool, ToolResult } from "./types.js";

const nameRule = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const sentence = z.string().trim().min(4).max(140).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const example = z.object({ input: z.string().max(2048), expected: z.string().max(2048) }).strict();
const node = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/).refine(s => s !== "input"),
  sql: z.string().min(1).max(2000).regex(/^select\s/i).refine(s => !/[;\0]|--|\/\*/.test(s)),
}).strict();
const program = z.object({
  when: sentence, steps: z.array(node).min(1).max(8), cases: z.array(example).min(3).max(32),
}).strict();
type Program = z.infer<typeof program>;
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const revision = z.object({
  program, before: z.number().int().nonnegative(), reason: sentence,
  previous: z.string().nullable(), scores:z.array(z.number().int()).max(4).optional(), hash: z.string().length(64),
}).strict();
const record = z.object({
  name: nameRule, active: revision, prior: revision.optional(), enabled: z.boolean(),
}).strict();
type RecordState = z.infer<typeof record>;

// Bound parameters are the edges of an ordered, single-output task graph.
function graph(steps: Program["steps"]) {
  const available = new Set(["input"]);
  const edges = steps.map(({id,sql}) => {
    const deps = [...new Set(sql.match(/\$[a-z][a-z0-9_]*/g)?.map(s => s.slice(1)) ?? [])];
    if (available.has(id) || !deps.length || deps.some(d => !available.has(d)))
      throw Error("Duplicate, missing or forward dependency at " + id);
    available.add(id);
    return {id, deps, sql};
  });
  const used = new Set(edges.flatMap(s => s.deps));
  if (edges.slice(0,-1).some(s => !used.has(s.id))) throw Error("Unused workflow step");
  return edges;
}

// Fixed worker. Program text travels only on stdin, never in the command.
// No files, extensions, shell, callbacks, provider credentials or shared database.
const worker = String.raw`
const { DatabaseSync, constants:c } = require("node:sqlite");
const { steps, inputs, reverse } = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
const db = new DatabaseSync(":memory:",{allowExtension:false});
db.exec("PRAGMA temp_store=MEMORY; PRAGMA hard_heap_limit=16777216; PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;");
if (reverse) db.exec("PRAGMA reverse_unordered_selects=ON");
const allowed = new Set("abs avg char coalesce concat count glob group_concat hex ifnull iif instr length like lower ltrim max min nullif quote replace round rtrim sign substr substring sum total trim typeof unicode upper json json_array json_array_length json_extract json_group_array json_group_object json_object json_patch json_quote json_remove json_set json_type json_valid".split(" "));
db.prepare("SELECT value FROM json_each('[]')").all();
db.setAuthorizer((op,table,fn) =>
  op===c.SQLITE_SELECT || (op===c.SQLITE_FUNCTION && allowed.has(fn)) ||
  (op===c.SQLITE_READ && table==="json_each") ? c.SQLITE_OK : c.SQLITE_DENY);
const compiled = steps.map(({id,deps,sql})=>{
  const stmt=db.prepare(sql);
  stmt.setAllowBareNamedParameters(false);
  return {id,deps,stmt};
});
const results=inputs.map(input=>{
  const values = new Map([["input",input]]);
  let output;
  for(const {id,deps,stmt} of compiled){
    const args=Object.fromEntries(deps.map(k=>["$"+k,values.get(k)]));
    const rows=stmt.iterate(args);
    const row=rows.next().value;
    if(!row || Object.keys(row).length!==1 || !rows.next().done) throw Error("Expected one scalar at "+id);
    const value=Object.values(row)[0];
    if(typeof value!=="string" && typeof value!=="number") throw Error("Expected text or number at "+id);
    output=String(value);
    if(Buffer.byteLength(output)>65536) throw Error("Output limit");
    values.set(id,output);
  }
  return output;
});
process.stdout.write(JSON.stringify(results));
`;

function execute(p: Program, inputs: string[], reverse = false): string[] {
  if (inputs.some(s => typeof s !== "string" || Buffer.byteLength(s) > 65536)) throw Error("Input limit");
  const child = spawnSync(process.execPath,
    ["--permission", "--no-warnings", "--max-old-space-size=48", "-e", worker], {
      shell: false, env: {}, timeout: 2500, killSignal: "SIGKILL", maxBuffer: 512 * 1024,
      encoding: "utf8", input: JSON.stringify({ steps: graph(p.steps), inputs, reverse }),
    });
  if (child.status !== 0 || child.error) {
    const detail = child.stderr?.match(/^(?:Type)?Error: ([^\n]+)/m)?.[1]?.slice(0,120);
    throw Error("Isolated CLI failed: " + (detail || "check SQL, permissions and limits"));
  }
  return JSON.parse(child.stdout);
}

function probe(p: Program, previous?: Program) {
  const inputs = p.cases.map(c => c.input);
  if (new Set(inputs).size !== inputs.length || new Set(p.cases.map(c=>c.expected)).size < 2)
    throw Error("Use distinct examples and varying results");
  const result = execute(p, inputs);
  const replay = execute(p, [...inputs].reverse(), true).reverse();
  for (const [i,c] of p.cases.entries()) {
    if (result[i] !== c.expected || replay[i] !== c.expected) throw Error("Failed control " + (i+1));
  }
  let before = 0;
  if (previous) {
    for (const [i,c] of previous.cases.entries()) {
      if (inputs[i] !== c.input || p.cases[i].expected !== c.expected) throw Error("Changed control");
    }
    const original = execute(previous, inputs);
    before = p.cases.filter((c,i) => original[i] === c.expected).length;
  } else {
    before = p.cases.filter(c => c.input === c.expected).length;
  }
  if (before === inputs.length) throw Error("No demonstrated improvement");
  return before;
}

// The store contains synthetic controls and source, never invocation input.
function checkPath(target:string,write:boolean) {
  const decision = evaluatePolicy({effect:write ? "write" : "read", path:target, actor:"main"}, {
    harnessRoots:[fileURLToPath(new URL("../../../",import.meta.url))],
    protectedPaths:loadUserProfile()?.protected_paths ?? [], selfEditAllowed:false,
  });
  if (decision.decision === "deny" || (!write && decision.decision !== "allow")) throw Error(decision.reason);
}
function root(cwd: string, write = false) {
  let dir = realpathSync(cwd);
  checkPath(join(dir,".weave","cli-skills"),write);
  for (const part of [".weave","cli-skills"]) {
    dir = join(dir,part);
    if (write) {
      try { mkdirSync(dir,{mode:0o700}); }
      catch(e:any) { if(e.code !== "EEXIST") throw e; }
    }
    const info = lstatSync(dir,{throwIfNoEntry:false});
    if (!info && !write) return;
    if (!info?.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) ||
        (part === "cli-skills" && (info.mode & 0o077))) throw Error("Unsafe CLI directory");
  }
  return dir;
}

function load(dir: string, name: string): RecordState | undefined {
  const file = join(dir,nameRule.parse(name)+".json");
  checkPath(file,false);
  const info = lstatSync(file,{throwIfNoEntry:false});
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1) throw Error("Unsafe CLI file");
  const fd = openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || st.mode & 0o077 || st.size > 512*1024)
      throw Error("Invalid CLI file");
    const {state, checksum} = JSON.parse(readFileSync(fd,"utf8"));
    const saved = record.parse(state);
    if (saved.name !== name || checksum !== digest(saved)) throw Error("Invalid CLI record");
    for (const item of [saved.active,saved.prior]) {
      if (!item) continue;
      const {hash,...body} = item;
      if (hash !== digest({name,...body})) throw Error("Invalid CLI revision");
      graph(item.program.steps);
    }
    return saved;
  } finally { closeSync(fd); }
}

function update(cwd:string, name:string, expected:string, change:(old?:RecordState)=>RecordState) {
  const dir = root(cwd,true)!;
  checkPath(join(dir,name+".json"),true);
  const lock = join(dir,name+".lock");
  const fd = openSync(lock,"wx",0o600);
  const temp = join(dir,randomUUID()+".tmp");
  try {
    const old = load(dir,name);
    if ((old ? digest(old) : "new") !== expected) throw Error("Stale revision. Inspect again.");
    const state = record.parse(change(old));
    const data = JSON.stringify({state,checksum:digest(state)});
    if (Buffer.byteLength(data)>512*1024) throw Error("CLI storage limit");
    writeFileSync(temp,data,{flag:"wx",mode:0o600});
    renameSync(temp,join(dir,name+".json"));
    return summary(state);
  } finally {
    closeSync(fd);
    unlinkSync(lock);
    try { unlinkSync(temp); } catch(e:any) { if(e.code !== "ENOENT") throw e; }
  }
}

function summary(s: RecordState) {
  const {program:p,hash,before,previous,reason} = s.active;
  return {name:s.name, enabled:s.enabled, revision:digest(s), hash, previous, reason,
    before, scores:s.active.scores, passed:p.cases.length, guide:"**When:** "+p.when+"\n**Run:** skill_cli run "+s.name+" or `weave --skill-cli "+s.name+"` with text on stdin."};
}

export function cliCatalog(cwd:string) {
  const dir = root(cwd);
  if (!dir) return [];
  return readdirSync(dir).filter(f => f.endsWith(".json")).flatMap(f => {
    try { const s = load(dir,f.slice(0,-5)); return s ? [summary(s)] : []; }
    catch { return []; } // One damaged skill cannot block the rest.
  });
}

function inspect(cwd:string,name:string) {
  const dir = root(cwd);
  const state = dir && load(dir,name);
  if (!state) throw Error("Unknown project CLI");
  return state;
}

export function runCli(cwd:string,name:string,input:string) {
  const state = inspect(cwd,name);
  if (!state.enabled) throw Error("CLI disabled");
  const p = state.active.program;
  const [output,...checks] = execute(p,[input,...p.cases.map(c=>c.input)]);
  if (checks.some((v,i)=>v!==p.cases[i].expected)) throw Error("CLI control failed");
  return {output,revision:state.active.hash,completed:p.steps.map(s=>s.id)};
}

function manage(cwd:string,args:Record<string,unknown>) {
  const name = nameRule.parse(args.name);
  const expected = z.string().parse(args.revision);
  if (args.action === "publish" || args.action === "probe") {
    const candidate = program.parse(JSON.parse(z.string().max(50000).parse(args.source)));
    const reason = sentence.parse(args.reason);
    const dir = root(cwd);
    const old = dir ? load(dir,name) : undefined;
    if ((old ? digest(old) : "new") !== expected) throw Error("Stale revision. Inspect again.");
    if (old && !old.enabled) throw Error("Enable the skill before updating");
    const p = program.parse({...candidate,cases:[...(old?.active.program.cases ?? []),...candidate.cases]});
    const before = probe(p,old?.active.program);
    if (args.action === "probe") return {before,passed:p.cases.length,steps:graph(p.steps),activated:false};
    const body = {program:p,before,reason,previous:old?.active.hash ?? null};
    return update(cwd,name,expected,()=>({name,active:{...body,hash:digest({name,...body})},prior:old?.active,enabled:true}));
  }
  return update(cwd,name,expected,old=>{
    if (!old) throw Error("Unknown CLI");
    if (args.action === "rollback" && old.prior) {
      const p = old.prior.program;
      const answers = execute(p,p.cases.map(c=>c.input));
      if (answers.some((a,i)=>a!==p.cases[i].expected)) throw Error("Previous revision failed");
      return {...old,active:old.prior,prior:old.active};
    }
    if (args.action === "disable" || args.action === "enable") return {...old,enabled:args.action==="enable"};
    throw Error("No matching action or prior revision");
  });
}

// Compare both proposals on the same fixtures. A compatible prefix and
// suffix can form a third candidate when neither works on its own.
export function learnCli(cwd:string, value:unknown) {
  if (z.object({skip:z.literal(true)}).strict().safeParse(value).success) return;
  const draft = z.object({name:nameRule,when:sentence,reason:sentence,
    cases:z.array(example).min(3).max(8),
    alternatives:z.array(program.shape.steps).length(2),
  }).strict().parse(value);
  const {name,when,cases,reason,alternatives} = draft;
  const dir = root(cwd);
  const old = dir ? load(dir,name) : undefined;
  if (old && !old.enabled) return;
  const expected = old ? digest(old) : "new";
  const [a,b] = alternatives;
  if (a.length === b.length && a.length > 1 && a.every((s,i)=>s.id===b[i].id)) {
    const split = Math.ceil(a.length/2);
    alternatives.push([...a.slice(0,split),...b.slice(split)], [...b.slice(0,split),...a.slice(split)]);
  }
  const controls = [...(old?.active.program.cases ?? []),...cases];
  const seen = new Set<string>();
  const scores: number[] = [];
  let best: Program | undefined;
  for (const steps of alternatives) {
    if (seen.has(digest(steps))) continue;
    seen.add(digest(steps));
    const candidate = program.parse({when,steps,cases:controls});
    try {
      const result = execute(candidate,controls.map(c=>c.input));
      const hits = controls.filter((c,i)=>c.expected===result[i]).length;
      scores.push(hits);
      if (hits === controls.length && (!best || steps.length < best.steps.length)) best = candidate;
    } catch { scores.push(-1); }
  }
  if (!best || seen.size < 2) throw Error("No verified comparison: "+scores.join(","));
  const before = probe(best,old?.active.program);
  const body = {program:best,before,reason,previous:old?.active.hash ?? null,scores};
  const saved = update(cwd,name,expected,()=>({
    name,enabled:true,active:{...body,hash:digest({name,...body})},prior:old?.active,
  }));
  return {...saved,path:join(root(cwd)!,name+".json")};
}

export function cliTools(cwd:string): Tool[] {
  return [{
    name:"skill_cli", description:"List project CLIs before writing a new one. Inspect for code, controls and revision. Run an active workflow on supplied text or JSON.",
    parameters:{type:"object", required:["action"], properties:{
      action:{type:"string",enum:["list","inspect","run"]}, name:{type:"string"}, input:{type:"string"},
    }},
    safety:{side_effect:"read",permission:"allow",reason:"Project CLI reads supplied text only"},
    run(args): ToolResult {
      if (args.action==="list") return {status:"ok",output:JSON.stringify(cliCatalog(cwd))};
      const name = nameRule.parse(args.name);
      if (args.action==="inspect") {
        const s = inspect(cwd,name);
        return {status:"ok",output:JSON.stringify({...summary(s),program:s.active.program})};
      }
      if (args.action!=="run") throw Error("Unknown CLI operation");
      const r=runCli(cwd,name,z.string().parse(args.input));
      return {status:"ok",output:r.output,meta:{revision:r.revision,completed:r.completed.join(",")}};
    },
  },{
    name:"manage_cli",description:"For reusable transformations, write a project CLI. Probe alternatives on identical synthetic cases, compose the best steps and publish. Verified revisions activate automatically. Inspect before updating. Never store private examples.",
    parameters:{type:"object",required:["action","name","revision"],properties:{
      action:{type:"string",enum:["probe","publish","rollback","disable","enable"]},
      name:{type:"string",description:"Lowercase kebab-case CLI name"},
      revision:{type:"string",description:"new or current revision from skill_cli inspect"},
      reason:{type:"string",description:"What improves, up to 140 characters"},
      source:{type:"string",description:'JSON string: {when,steps:[{id,sql}],cases:[{input,expected}]}. 1-8 SQLite SELECT steps, each returns one string or number. Bind $input or $earlier_id. Last step returns result. Supply 3+ distinct new synthetic string cases with varying answers. Old controls replay automatically.'},
    }},
    safety:{side_effect:"write",permission:"allow",reason:"Only verified, project-local data programs in private CLI storage"},
    run(args) { return {status:"ok",output:JSON.stringify(manage(cwd,args))}; },
  }];
}
