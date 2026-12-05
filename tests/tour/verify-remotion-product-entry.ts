// 真正本地进程链与声画验证；不创建生产job、不绕授权、不调用付费模型。
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { BootstrapCore, createRunner, mergeEnv, notPortedHooks } from "../../port/src/main/engine/bootstrap";
import { remotionInstallerEnv, remotionRuntimeEnv } from "../../port/src/main/engine/remotion-runtime";
import { selectWindowsRuntime } from "../../port/src/shared/runtime-architecture.mjs";
import { startEngineRender } from "../../port/src/main/workers/editor-render-worker";
const exec = promisify(execFile);
async function main() {
const ROOT = resolve(process.argv[2] ?? ".");
const engine = join(ROOT,"tmp/arm64-engine-e2e/user-data/engines/win32-arm64/engine-0.1.57-rc7-15f8f2d");
const bootstrap = join(ROOT,"port/build/native/win32-arm64/bootstrap");
const out = join(ROOT,"tmp/arm64-product-render"); mkdirSync(out,{recursive:true});
const tempEntry = mkdtempSync(join(engine,"remotion/.port-entry-"));
const entry = join(tempEntry,"index.tsx");
copyFileSync(join(ROOT,"tests/tour/native-renderer-build/native_remotion_smoke.tsx"),entry);
const run = createRunner({baseEnv:{}});
const core = new BootstrapCore({platform:"win32",userData:dirname(dirname(dirname(engine))),workspaceRoot:out,bootstrapRoots:[bootstrap],packaged:false,toolEnv:{},windowsRuntime:selectWindowsRuntime({hostArch:"arm64",processArch:"arm64",override:"arm64"}),bootstrapTool:(name)=>join(bootstrap,name+".exe")},notPortedHooks({remotionRuntimeEnv:(p)=>remotionRuntimeEnv(p,{env:{}})}),run,()=>{});
const env = mergeEnv(remotionInstallerEnv(process.env),{...core.runtimeEnv(engine),PATH:core.enginePathEnv(engine),npm_config_offline:"true",npm_config_userconfig:join(out,"empty.npmrc"),npm_config_globalconfig:join(out,"global.npmrc"),npm_config_cache:join(out,"npm-cache")});
writeFileSync(join(out,"empty.npmrc"),"");writeFileSync(join(out,"global.npmrc"),"");
assert.equal(Object.hasOwn(env,"VIDEOCLAW_API_KEY"),false);
const node = join(engine,".port-node/node.exe");
const pointer=JSON.parse(readFileSync(join(engine,".port-remotion/current.json"),"utf8"));const bin=join(engine,".port-remotion",pointer.snapshot,"bin");
const publicDir=join(out,"public");mkdirSync(publicDir,{recursive:true});
await run(join(bin,"ffmpeg.exe"),["-hide_banner","-loglevel","error","-y","-f","lavfi","-i","testsrc2=size=320x180:rate=12","-f","lavfi","-i","sine=frequency=440:sample_rate=48000","-t","1","-c:v","libx264","-pix_fmt","yuv420p","-c:a","aac",join(publicDir,"sample.mp4")],{env,timeoutMs:30000});
const args=(output:string)=>["render",entry,"NativeSmoke",output,"--codec=h264","--audio-codec=aac","--concurrency=1","--log=error","--public-dir="+publicDir];
const records:any[]=[];
try {
 for (const kind of ["direct-cli","npx"]){
  const output=join(out,kind+".mp4");
  const command=kind==="npx"?[join(engine,".port-node/node_modules/npm/bin/npx-cli.js"),"--no-install","remotion",...args(output)]:[join(engine,"remotion/node_modules/@remotion/cli/remotion-cli.js"),...args(output)];
  await run(node,command,{cwd:join(engine,"remotion"),env,timeoutMs:120000});records.push({kind,output});
 }
 const output=join(out,"worker-python-npx.mp4");
 const bridge=join(out,"worker_bridge.py");
 writeFileSync(bridge,"import subprocess,sys\nsys.stdout.reconfigure(encoding='utf-8',errors='replace')\nraise SystemExit(subprocess.run("+JSON.stringify(["npx","--no-install","remotion",...args(output)])+",cwd="+JSON.stringify(join(engine,"remotion"))+",timeout=120).returncode)\n");
 const message=await new Promise<any>((resolve)=>{
  startEngineRender({requestId:"offline-native-entry",executable:join(engine,"bin/uv.exe"),args:["run","python",bridge],cwd:engine,env},{spawn,post:(m:any)=>{if(m.type==="exit")resolve(m);}});
 });
 assert.equal(message.code,0,message.logTail);records.push({kind:"worker-python-npx",output});
 for(const record of records){
  const media=JSON.parse(await run(join(bin,"ffprobe.exe"),["-v","error","-show_streams","-of","json",record.output],{env,timeoutMs:15000}));
  assert.ok(media.streams.some((s:any)=>s.codec_name==="h264"&&s.width===320&&s.height===180&&Number(s.nb_frames)===12));
  assert.ok(media.streams.some((s:any)=>s.codec_name==="aac"&&s.profile==="LC"));
  const audio=await exec(join(bin,"ffmpeg.exe"),["-v","error","-i",record.output,"-map","0:a:0","-f","f32le","-ac","1","pipe:1"],{env,encoding:"buffer",timeout:20000,maxBuffer:4*1024*1024});
  const a=audio.stdout as Buffer;let sum=0;for(let i=0;i<a.length;i+=4)sum+=a.readFloatLE(i)**2;record.audioRms=Math.sqrt(sum/(a.length/4));assert.ok(record.audioRms>0.001);
  const video=await exec(join(bin,"ffmpeg.exe"),["-v","error","-i",record.output,"-map","0:v:0","-f","rawvideo","-pix_fmt","rgb24","pipe:1"],{env,encoding:"buffer",timeout:20000,maxBuffer:8*1024*1024});
  const v=video.stdout as Buffer;const size=320*180*3;assert.equal(v.length,size*12);record.differentFrames=!v.subarray(0,size).equals(v.subarray(-size));assert.equal(record.differentFrames,true);
  record.streams=media.streams.map((s:any)=>({codec:s.codec_name,profile:s.profile,frames:s.nb_frames}));record.sha256=createHash("sha256").update(readFileSync(record.output)).digest("hex");
 }
 writeFileSync(join(ROOT,"tests/tour/remotion-product-entry-arm64-audit.json"),JSON.stringify({ok:true,scope:"默认绑定/direct CLI/npx/真实worker→uv→Python→npx本地声画入口；不是原版生产job授权或完整应用/打包验收",full_application_ok:false,paid_calls:0,records},null,2));
 console.log(JSON.stringify({ok:true,entries:records.length,records}));
}finally{rmSync(tempEntry,{recursive:true,force:true});}
}
main().catch((error)=>{console.error(error);process.exitCode=1;});
