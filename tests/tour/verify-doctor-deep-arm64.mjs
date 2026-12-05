// 原版 doctor.check_remotion(true) 的离线调用。这个函数只执行 versions，不是视频渲染，也不调用账户或生产 job。
import {readFileSync,writeFileSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join,resolve} from 'node:path';
const root=resolve(process.argv[2]??'.');
const installed=JSON.parse(readFileSync(join(root,'tests/tour/packaged-full-install-arm64-audit.json'),'utf8'));
const engine=installed.enginePath;
const pointer=JSON.parse(readFileSync(join(engine,'.port-remotion/current.json'),'utf8'));
const snapshot=join(engine,'.port-remotion',pointer.snapshot);
const env={};
for(const [key,value] of Object.entries(process.env)) if(['SYSTEMROOT','WINDIR','TEMP','TMP','USERPROFILE','LOCALAPPDATA','PROGRAMFILES','COMSPEC'].includes(key.toUpperCase())) env[key]=value;
Object.assign(env,{
  PATH:[join(engine,'.port-node'),join(engine,'bin'),join(env.SYSTEMROOT??env.SystemRoot??'C:/Windows','System32')].join(';'),
  PYTHONUTF8:'1',
  UV_NO_SYNC:'1',
  UV_PROJECT_ENVIRONMENT:join(engine,'.venv'),
  VIDEOCLAW_ENGINE:engine,
  VIDEOCLAW_WORKSPACE:installed.workspace,
  VIDEOCLAW_PORT_REMOTION_BINDING:join(snapshot,'binding.json'),
  NODE_OPTIONS:'--require="'+join(snapshot,'preload.cjs').replace(/\\/g,'/')+'"',
});
const {stdout}=await promisify(execFile)(join(engine,'.venv/Scripts/python.exe'),[join(root,'tests/tour/probe-doctor-remotion.py')],{env,cwd:engine,timeout:45000,encoding:'utf8',windowsHide:true,maxBuffer:2*1024*1024});
const result=JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).at(-1));
const report={scope:'原 doctor.check_remotion(True) 真实无账户离线调用，只核对版本；不等于视频或全应用验收',engine,packagedApp:installed.packagedApp??null,...result};
writeFileSync(join(root,'tests/tour/doctor-deep-arm64-audit.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify(report));
