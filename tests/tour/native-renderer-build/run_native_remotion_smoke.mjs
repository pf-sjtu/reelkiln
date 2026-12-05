import {createRequire} from 'node:module';
import {readFileSync,writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=join(dirname(fileURLToPath(import.meta.url)),'../..');
const work=join(root,'tmp/arm64-render-smoke');
const engine=JSON.parse(readFileSync(join(root,'tmp/arm64-engine-e2e/bootstrap-install-result.json'),'utf8')).engine_path;
const require=createRequire(join(engine,'remotion/package.json'));
const {bundle}=require('@remotion/bundler');
const {selectComposition,renderMedia}=require('@remotion/renderer');
const browserExecutable='C:/Program Files/Google/Chrome/Application/chrome.exe';
const binariesDirectory=join(work,'binaries');
const report={ok:false,node_arch:process.arch,scope:'纯本地1秒H264/AAC及OffthreadVideo原生链路，不等于完整应用/全部格式验收',browserExecutable,binariesDirectory};
try {
 if(process.arch!=='arm64')throw new Error('必须使用原生ARM64 Node');
 const moduleRoot=join(engine,'remotion/node_modules');
 const version=JSON.parse(readFileSync(join(moduleRoot,'@remotion/renderer/package.json'),'utf8')).version;
 const audioOptions=require(join(moduleRoot,'@remotion/renderer/dist/options/audio-codec.js'));
 const originalMapping=audioOptions.mapAudioCodecToFfmpegAudioCodecName;
 if(version!=='4.0.505'||originalMapping('aac')!=='libfdk_aac')throw new Error('仅允许已核锁定版本的AAC映射适配');
 audioOptions.mapAudioCodecToFfmpegAudioCodecName=(codec)=>codec==='aac'?'aac':originalMapping(codec);
 report.compatibility={rendererVersion:version,aacEncoder:'aac',replacedOriginalEncoder:'libfdk_aac',scope:'显式使用本机内置AAC，待验证AAC-LC；非原编码器bit-exact，不改磁盘源码或ffmpeg.exe'};
 const serveUrl=await bundle({entryPoint:join(work,'index.tsx'),outDir:join(work,'bundle'),rootDir:join(engine,'remotion'),publicDir:join(work,'public'),enableCaching:true,
   webpackOverride:(config)=>({...config,resolve:{...config.resolve,modules:[moduleRoot,...(config.resolve?.modules??['node_modules'])]}})});
 const composition=await selectComposition({serveUrl,id:'NativeSmoke',browserExecutable,binariesDirectory,chromeMode:'chrome-for-testing',logLevel:'error'});
 report.composition={id:composition.id,width:composition.width,height:composition.height,fps:composition.fps,durationInFrames:composition.durationInFrames};
 await renderMedia({serveUrl,composition,codec:'h264',audioCodec:'aac',outputLocation:join(work,'output.mp4'),browserExecutable,binariesDirectory,chromeMode:'chrome-for-testing',
   concurrency:1,logLevel:'error',overwrite:true,timeoutInMilliseconds:45000});
 report.ok=true;
} catch(error) {report.error=error.stack??error.message;process.exitCode=1;}
writeFileSync(join(work,'render-result.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
