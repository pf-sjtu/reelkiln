"""增量构建已配置的FFmpeg7 ARM共享SDK；只有真实PE与运行版本过后才写compiled=true。"""
import argparse
import ctypes
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import time
import msvcrt
from process_tree import run_tree
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
p=argparse.ArgumentParser(description=__doc__);p.add_argument('--timeout',type=int,default=300);p.add_argument('--jobs',type=int,default=4);a=p.parse_args()
OUT=Path(__file__).resolve().parent;ROOT=OUT.parents[1];BUILD=ROOT/'tmp/f7b';SOURCE=ROOT/'tmp/f7';SDK=OUT/'ffmpeg7-sdk'
info_path=OUT/'ffmpeg7-build-info.json';meta=json.loads(info_path.read_text(encoding='utf-8'))
assert meta['configured'] and meta['target']=='aarch64-pc-windows-msvc'
lock=(OUT/'ffmpeg7-build.lock').open('a+b')
if lock.tell()==0:lock.write(b'0');lock.flush()
lock.seek(0)
msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
vs=Path('C:/Program Files (x86)/Microsoft Visual Studio/2022/BuildTools/VC/Auxiliary/Build/vcvarsall.bat')
r=subprocess.run(f'call "{vs}" arm64 >nul && set',shell=True,capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=30)
assert r.returncode==0,r.stderr[-1000:]
env={key.upper():value for key,value in os.environ.items()}
for line in r.stdout.splitlines():
    if '=' not in line:continue
    key,value=line.split('=',1)
    if key.upper() in {'PATH','INCLUDE','LIB','LIBPATH','VCINSTALLDIR','VCTOOLSINSTALLDIR','WINDOWSSDKDIR','WINDOWSSDKVERSION','VSCMD_ARG_TGT_ARCH','VSCMD_ARG_HOST_ARCH'}:env[key.upper()]=value
assert env.get('VSCMD_ARG_TGT_ARCH')=='arm64'
tools=OUT/'ffmpeg7-host-tools';env['PATH']=str(tools)+os.pathsep+env['PATH']+os.pathsep+'C:/msys64/usr/bin'
env['SHELL']='C:/msys64/usr/bin/bash.exe';env['CHERE_INVOKING']='1'
assert shutil.which('cl.exe',path=env['PATH'])==meta['compiler']
assert shutil.which('link.exe',path=env['PATH'])==meta['linker']
start=time.monotonic();log_path=OUT/'ffmpeg7-make.log'
with log_path.open('ab') as log:
    log.write(('\n=== make jobs='+str(a.jobs)+' ===\n').encode());log.flush()
    try:result=run_tree([str(tools/'make.exe'),'-j'+str(a.jobs)],cwd=BUILD,env=env,stdout=log,stderr=log,timeout=a.timeout)
    except subprocess.TimeoutExpired:
        meta['last_build_status']='timed_out_incremental_cache_retained';meta['last_build_elapsed_seconds']=round(time.monotonic()-start,2)
        info_path.write_text(json.dumps(meta,ensure_ascii=False,indent=2),encoding='utf-8')
        print('构建达到本轮限时；保留已完成对象，未声称SDK编译完成',flush=True)
        raise SystemExit(124)
if result.returncode:
    meta['last_build_status']='make_failed';meta['last_build_returncode']=result.returncode
    info_path.write_text(json.dumps(meta,ensure_ascii=False,indent=2),encoding='utf-8')
    print(log_path.read_text(encoding='utf-8',errors='replace')[-6000:],flush=True);raise SystemExit(result.returncode)
with (OUT/'ffmpeg7-install.log').open('wb') as log:
    installed=run_tree([str(tools/'make.exe'),'install'],cwd=BUILD,env=env,stdout=log,stderr=log,timeout=90)
    if installed.returncode:raise RuntimeError('make install失败：'+str(installed.returncode))
records=[]
for path in sorted((SDK/'bin').glob('*.dll')):
    data=path.read_bytes();assert data[:2]==b'MZ'
    machine=struct.unpack_from('<H',data,struct.unpack_from('<I',data,0x3c)[0]+4)[0]
    assert machine==0xaa64,(path,machine)
    records.append({'name':path.name,'machine':'0xaa64'})
assert len(records)>=7,records
versions={}
with os.add_dll_directory(str(SDK/'bin')):
    for name,major in [('avutil',59),('avcodec',61),('avformat',61),('avfilter',10),('avdevice',61),('swscale',8),('swresample',5)]:
        dll=ctypes.WinDLL(str(SDK/'bin'/f'{name}-{major}.dll'))
        query=getattr(dll,name+'_version');query.argtypes=[];query.restype=ctypes.c_uint
        version=query();assert version>>16==major,(name,version)
        versions[name]=version
licenses=SDK/'licenses';licenses.mkdir(exist_ok=True)
for name in ['LICENSE.md','COPYING.LGPLv2.1','COPYING.LGPLv3','COPYING.GPLv2','COPYING.GPLv3']:
    if (SOURCE/name).exists():shutil.copyfile(SOURCE/name,licenses/name)
meta.update({'compiled':True,'last_build_status':'compiled_installed_and_version_probed','dlls':records,'runtime_library_versions':versions,
 'last_build_elapsed_seconds':round(time.monotonic()-start,2),'functional_validation_completed':False})
info_path.write_text(json.dumps(meta,ensure_ascii=False,indent=2),encoding='utf-8')
print('原生FFmpeg7 SDK构建/PE/版本装入通过；compositor/视频功能尚未验收',flush=True)
