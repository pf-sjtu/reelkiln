// 隔离新 userData/workspace 的实际包安装链；无账户key，不放宽doctor，不调用付费模型。
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
const exec=promisify(execFile);
const root=resolve(process.argv[2]??'.');
const app=resolve(process.argv[3]??join(root,'port/release-arm64-renderer-smoke/win-arm64-unpacked'));
const resources=join(app,'resources'),bootstrap=join(resources,'bootstrap');
const base=join(root,'tmp/arm64-full-install-e2e');mkdirSync(base,{recursive:true});
const runDir=mkdtempSync(join(base,'run-')),userData=join(runDir,'user-data'),workspace=join(runDir,'workspace');
mkdirSync(workspace,{recursive:true});
const env={ELECTRON_RUN_AS_NODE:'1'};
const allow=new Set(['SYSTEMROOT','WINDIR','SYSTEMDRIVE','COMSPEC','TEMP','TMP','PATH','PATHEXT','LOCALAPPDATA','APPDATA','USERPROFILE','HOMEDRIVE','HOMEPATH','PROGRAMFILES','PROGRAMW6432','PROGRAMDATA','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE','OS','LANG','LC_ALL']);
for(const [key,value]of Object.entries(process.env))if(allow.has(key.toUpperCase()))env[key]=value;
for(const name of ['user','global'])writeFileSync(join(runDir,name+'.npmrc'),'');
Object.assign(env,{npm_config_userconfig:join(runDir,'user.npmrc'),npm_config_globalconfig:join(runDir,'global.npmrc'),npm_config_audit:'false',npm_config_fund:'false',npm_config_update_notifier:'false'});
assert.equal(Object.keys(env).some(x=>x.startsWith('VIDEOCLAW_')),false);
const report={ok:false,scope:'真实ARM包新隔离目录安装链，不含账户/原生产job/全部业务验收',packagedApp:app,runDir,userData,workspace,full_application_ok:false,paid_calls:0,steps:[]};
const save=()=>{const text=JSON.stringify(report,null,2);writeFileSync(join(runDir,'audit.json'),text);writeFileSync(join(root,'tests/tour/packaged-full-install-arm64-audit.json'),text);};
const invoke=async(name,args,timeout=90000,allowFailure=false)=>{
 const start=Date.now();let result;
 try{result=await exec(join(app,'videoclaw-port.exe'),[join(resources,'app.asar/dist/cli/port-cli.cjs'),name,...args],{env,encoding:'utf8',timeout,maxBuffer:8*1024*1024,windowsHide:true});}
 catch(error){if(!allowFailure)throw error;result={stdout:error.stdout??'',stderr:error.stderr??''};}
 const rows=result.stdout.split(/\r?\n/).filter(x=>x.startsWith('{')).map(x=>JSON.parse(x));
 const final=rows.at(-1);if(!final)throw Error(name+': no CLI verdict '+result.stderr.slice(-1200));
 report.steps.push({name,elapsed_ms:Date.now()-start,...final});save();console.log(JSON.stringify({step:name,...final}));
 if(final.ok!==true&&!allowFailure)throw Error(name+': '+(final.error??'failed'));
 return final;
};
try{
 const installed=await invoke('install-engine',[bootstrap,userData],60000);report.enginePath=installed.path;save();
 await invoke('venv',[installed.path,bootstrap],120000);
 await invoke('remotion',[installed.path,bootstrap],120000);
 await invoke('hyperframes',[installed.path,bootstrap],120000);
 await invoke('stage-workspace',[installed.path,workspace],30000);
 await invoke('engine-contracts',[installed.path],30000);
 const doctor=await invoke('doctor',[installed.path,workspace,bootstrap],90000,true);
 const stage=report.steps.find((step)=>step.name==='stage-workspace');
 report.workspace_not_ported=Array.isArray(stage?.notPorted)?stage.notPorted:null;
 let deep={ok:false,error:'not-run'};
 try{
  const deepRun=await exec(process.execPath,[join(root,'tests/tour/verify-doctor-deep-arm64.mjs'),root],{encoding:'utf8',timeout:60000,maxBuffer:2*1024*1024,windowsHide:true});
  deep=JSON.parse(deepRun.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1));
 }catch(error){deep={ok:false,error:String(error.stderr||error.stdout||error.message||error).slice(-2000)};}
 report.doctor_deep=deep;
 const onlyGateway=doctor.ok===false&&Array.isArray(doctor.failing)&&doctor.failing.length>0&&doctor.failing.every((item)=>item.check==='gateway');
 const workspaceClean=Array.isArray(report.workspace_not_ported)&&report.workspace_not_ported.length===0;
 report.ok=doctor.ok===true&&workspaceClean&&deep.ok===true;
 report.only_account_blocked=onlyGateway&&workspaceClean&&deep.ok===true;
 report.remaining=report.ok?'标准doctor全绿，仍需原生产job、全格式及新机器验收':report.only_account_blocked?'离线安装、工作区守卫和Remotion版本深检已过；标准doctor仅缺真实账户key':'安装链仍有账户以外的失败，保留真实阻断';
 save();console.log(JSON.stringify({ok:report.ok,only_account_blocked:report.only_account_blocked,workspace_not_ported:report.workspace_not_ported,doctor_deep_ok:deep.ok,packagedApp:app,runDir,remaining:report.remaining}));
 if(!report.ok&&!report.only_account_blocked)process.exitCode=1;
}catch(error){report.error=String(error.message??error).slice(-3000);save();console.error(JSON.stringify({ok:false,error:report.error,runDir}));process.exitCode=1;}
