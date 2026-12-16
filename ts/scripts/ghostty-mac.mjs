// Stage the existing CLI in a native arm64 macOS application. Build TypeScript first.
// Inputs: new app path, libghostty archive, directory containing the portable runtimes.
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,symlinkSync,writeFileSync} from "node:fs";
import {join,resolve,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
const ts=fileURLToPath(new URL("../",import.meta.url));
const [out,archive,runtime]=process.argv.slice(2);
if(process.platform!=="darwin"||process.arch!=="arm64"||!out?.endsWith(".app")||existsSync(out)||!archive||!runtime)
  throw Error("Expected a new .app path, GhosttyKit zip and portable runtime directory on Apple silicon.");
// https://github.com/Lakr233/libghostty-spm/releases/download/upstream.e92100b9874c/GhosttyKit.xcframework.zip
assert.equal(createHash("sha256").update(readFileSync(archive)).digest("hex"),"a80aeef0fe520f19d394a0cb692ec02070e7a63987d6fc3305d7bb1ca6dc97aa");
const scratch=mkdtempSync(join(tmpdir(),"weave-sdk-"));
const slice="GhosttyKit.xcframework/macos-arm64_x86_64";
execFileSync("/usr/bin/unzip",["-q",resolve(archive),slice+"/*","-d",scratch]);
const kit=join(scratch,slice), contents=join(resolve(out),"Contents"),res=join(contents,"Resources");
const cli=join(res,"Weave/ts");
const copy=(from,to)=>cpSync(from,to,{recursive:true,verbatimSymlinks:true,errorOnExist:true,force:false});
mkdirSync(join(contents,"MacOS"),{recursive:true});
mkdirSync(join(cli,"dist"),{recursive:true});
execFileSync("/usr/bin/swiftc",["-target","arm64-apple-macos14.0","-swift-version","5","-I",join(kit,"Headers/libghostty"),
  join(ts,"scripts/mac/main.swift"),join(ts,"scripts/mac/Theme.swift"),join(kit,"libghostty.a"),"-lc++","-framework","Carbon",
  "-framework","Metal","-framework","QuartzCore","-o",join(contents,"MacOS/Weave")],{stdio:"inherit"});
copy(join(kit,"Headers/Licenses"),join(res,"Licenses"));
execFileSync("/usr/bin/strip",["-S","-x",join(contents,"MacOS/Weave")]);
for(const file of ["LICENSE","THIRD_PARTY_NOTICES"])copy(join(ts,"..",file),join(res,"Licenses",file));
copy(runtime,join(res,"runtime"));
copy(join(ts,"scripts/mac/workspace.sb"),join(res,"workspace.sb"));
const dist=join(ts,"dist");
for(const name of ["core","ui","tools","providers","hooks"]){
  for(const file of readdirSync(join(dist,name),{recursive:true})){
    if(!file.endsWith(".js")||/^ui\/(browser|launch|chat|desktop)\.js$/.test(name+"/"+file))continue;
    const target=join(cli,"dist",name,file);
    mkdirSync(dirname(target),{recursive:true});
    copy(join(dist,name,file),target);
  }
}
copy(join(dist,"index.js"),join(cli,"dist/index.js"));
writeFileSync(join(cli,"package.json"),'{"type":"module"}');
const packages=JSON.parse(readFileSync(join(ts,"package-lock.json"),"utf8")).packages;
for(const [name,info] of Object.entries(packages)){
  if(!name || info.dev || name.indexOf("/node_modules/")>=0)continue;
  assert.ok(name.startsWith("node_modules/")&&!name.includes("..")&&!info.link);
  if(info.optional&&!existsSync(join(ts,name)))continue;
  copy(join(ts,name),join(cli,name));
}
for(const name of ["typescript","@types/node","undici-types"]){
  const path=join("node_modules",name);
  if(!existsSync(join(cli,path)))copy(join(ts,path),join(cli,path));
}
mkdirSync(join(cli,"node_modules/.bin"),{recursive:true});
symlinkSync("../typescript/bin/tsc",join(cli,"node_modules/.bin/tsc"));
writeFileSync(join(res,"terminal.conf"),"shell-integration = none\nfont-size = 12\nwindow-padding-x = 10\nwindow-padding-y = 8\n");
writeFileSync(join(contents,"Info.plist"),`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.weave.terminal</string>
<key>CFBundleExecutable</key><string>Weave</string>
<key>CFBundleName</key><string>Weave Terminal</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>0.1</string>
<key>NSHighResolutionCapable</key><true/>
<key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>`);
execFileSync("/usr/bin/plutil",["-lint",join(contents,"Info.plist")],{stdio:"inherit"});execFileSync("/usr/bin/codesign",["--force","--sign","-","--timestamp=none",resolve(out)],{stdio:"inherit"});
execFileSync("/usr/bin/codesign",["--verify","--strict",resolve(out)],{stdio:"inherit"});
