"""本机ARM64编译锁定Remotion业务源码和适配FFmpeg7；SDK只进当前构建子进程。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from process_tree import run_tree
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
p=argparse.ArgumentParser(description=__doc__);p.add_argument('--timeout',type=int,default=300);p.add_argument('--locked',action='store_true');p.add_argument('--libclang-path',default='C:/msys64/clangarm64/opt/llvm-21/bin');p.add_argument('--test-logger',action='store_true');a=p.parse_args()
OUT=Path(__file__).resolve().parent;ROOT=OUT.parents[1];PROJECT=ROOT/'tmp/rm';TARGET=ROOT/'tmp/rmt';SDK=OUT/'ffmpeg7-sdk'
assert json.loads((OUT/'ffmpeg7-build-info.json').read_text(encoding='utf-8'))['compiled']
vs=Path('C:/Program Files (x86)/Microsoft Visual Studio/2022/BuildTools/VC/Auxiliary/Build/vcvarsall.bat')
r=subprocess.run(f'call "{vs}" arm64 >nul && set',shell=True,capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=30)
assert r.returncode==0,r.stderr[-1000:]
env={key.upper():value for key,value in os.environ.items()}
for line in r.stdout.splitlines():
    if '=' not in line:continue
    key,value=line.split('=',1)
    if key.upper() in {'PATH','INCLUDE','LIB','LIBPATH','VCINSTALLDIR','VCTOOLSINSTALLDIR','WINDOWSSDKDIR','WINDOWSSDKVERSION','VSCMD_ARG_TGT_ARCH','VSCMD_ARG_HOST_ARCH'}:env[key.upper()]=value
assert env.get('VSCMD_ARG_TGT_ARCH')=='arm64'
link=shutil.which('link.exe',path=env['PATH']);assert link and 'Microsoft Visual Studio' in link
clang=a.libclang_path
assert (Path(clang)/'libclang.dll').is_file() and (Path(clang)/'clang.exe').is_file()
env['PATH']=str(SDK/'bin')+os.pathsep+env['PATH']+os.pathsep+clang
env.update({'FFMPEG_DIR':str(SDK),'LIBCLANG_PATH':clang,'CLANG_PATH':str(Path(clang)/'clang.exe'),'CARGO_TARGET_DIR':str(TARGET),'CARGO_BUILD_JOBS':'2',
 'CARGO_PROFILE_RELEASE_LTO':'false','CARGO_PROFILE_RELEASE_DEBUG':'0','CARGO_PROFILE_RELEASE_CODEGEN_UNITS':'16',
 'CARGO_INCREMENTAL':'0','RUSTUP_TOOLCHAIN':'stable-aarch64-pc-windows-msvc','CARGO_NET_GIT_FETCH_WITH_CLI':'true',
 'CARGO_TARGET_AARCH64_PC_WINDOWS_MSVC_LINKER':link})
cargo=str(Path.home()/'.cargo/bin/cargo.exe')
identity=subprocess.run([cargo,'-vV'],env=env,capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=20)
assert identity.returncode==0 and 'host: aarch64-pc-windows-msvc' in identity.stdout,identity.stdout+identity.stderr
original_lock=OUT/'remotion-native-patches/rm-Cargo.lock.original'
if not original_lock.exists():shutil.copyfile(PROJECT/'Cargo.lock',original_lock)
args=[cargo,'build','--release','--target','aarch64-pc-windows-msvc','--bin','remotion']+(['--locked'] if a.locked else [])
if a.test_logger:args=[cargo,'test','--release','--target','aarch64-pc-windows-msvc','-p','ffmpeg-next','--lib','--locked','native_formatter::round_trip_real_ffmpeg_varargs_short_utf8_and_long','--','--nocapture']
report={'scope':'原生compositor编译状态，不等于视频渲染或安全/许可批准','target':'aarch64-pc-windows-msvc','cargo':identity.stdout,
 'linker':link,'sdk':str(SDK),'libclang_path':clang,'command':args,'compiled':False,'functional_validation_completed':False}
report_path=OUT/('remotion-native-logger-test.json' if a.test_logger else 'remotion-native-build-info.json');report_path.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
start=time.monotonic();log_path=OUT/'remotion-native-build.log'
with log_path.open('ab') as log:
    log.write(('\n=== '+str(args)+' ===\n').encode());log.flush()
    try:result=run_tree(args,cwd=PROJECT,env=env,stdout=log,stderr=log,timeout=a.timeout)
    except subprocess.TimeoutExpired:
        report['status']='timed_out_cache_retained';report_path.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
        print('Rust编译本轮达到限时，已停止本次子树并保留增量缓存',flush=True);raise SystemExit(124)
report['returncode']=result.returncode;report['elapsed_seconds']=round(time.monotonic()-start,2)
if (PROJECT/'Cargo.lock').exists():report['cargo_lock_sha256']=hashlib.sha256((PROJECT/'Cargo.lock').read_bytes()).hexdigest()
if result.returncode:
    report_path.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
    print(log_path.read_text(encoding='utf-8',errors='replace')[-9000:],flush=True);raise SystemExit(result.returncode)
if a.test_logger:
    output=log_path.read_text(encoding='utf-8',errors='replace').split('=== '+str(args)+' ===')[-1]
    assert 'running 1 test' in output and 'test result: ok. 1 passed;' in output,'未实际发现并通过指定日志ABI测试'
    report['logger_test_passed']=True;report['scope']='FFmpeg C到Rust回调：中文、整数浮点、4096字节日志实际ABI测试；不等于视频验收'
    report_path.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
    print('原生FFmpeg日志变参/UTF8/长消息测试通过',flush=True);raise SystemExit(0)
exe=TARGET/'aarch64-pc-windows-msvc/release/remotion.exe';data=exe.read_bytes()
assert data[:2]==b'MZ' and int.from_bytes(data[int.from_bytes(data[0x3c:0x40],'little')+4:][:2],'little')==0xaa64
report.update({'compiled':True,'executable':str(exe),'sha256':hashlib.sha256(data).hexdigest(),'machine':'0xaa64'})
report_path.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
print('Remotion compositor原生PE构建通过；仍待ABI/启动/实际视频验收',flush=True)
