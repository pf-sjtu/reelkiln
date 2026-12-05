"""隔离准备官方FFmpeg7.1.1的MSVC ARM64共享库；不改FFmpeg8/Python环境或全局PATH。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
from uuid import uuid4
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--configure-timeout',type=int,default=90)
options=parser.parse_args()
OUT=Path(__file__).resolve().parent;ROOT=OUT.parents[1]
SOURCE=ROOT/'tmp/f7';BUILD=ROOT/'tmp/f7b';SDK=OUT/'ffmpeg7-sdk'
ARCHIVE=OUT/'FFmpeg-n7.1.1.tar.gz'
EXPECTED='f117507dc501f2a6c11f9241d8d0c3213846cfad91764361af37befd6b6c523d'
MAKE_ARCHIVE=OUT/'make-4.4.1-2-x86_64.pkg.tar.zst'
MAKE_SHA='2408af61717dae87b00c855b132769a125c708907fc94a46bb16dae076113e5c'
assert hashlib.sha256(ARCHIVE.read_bytes()).hexdigest()==EXPECTED
assert hashlib.sha256(MAKE_ARCHIVE.read_bytes()).hexdigest()==MAKE_SHA
if not (SOURCE/'configure').exists():
    SOURCE.mkdir(parents=True,exist_ok=True)
    with tarfile.open(ARCHIVE) as archive:
        members=[]
        for member in archive.getmembers():
            assert member.name.startswith('FFmpeg-n7.1.1/') or member.name=='FFmpeg-n7.1.1'
            member.name=member.name.removeprefix('FFmpeg-n7.1.1/').removeprefix('FFmpeg-n7.1.1')
            if member.name:members.append(member)
        archive.extractall(SOURCE,members=members,filter='data')
TOOLS=OUT/'ffmpeg7-host-tools';TOOLS.mkdir(exist_ok=True)
with tarfile.open(MAKE_ARCHIVE) as archive:
    (TOOLS/'make.exe').write_bytes(archive.extractfile('usr/bin/make.exe').read())
vs=Path('C:/Program Files (x86)/Microsoft Visual Studio/2022/BuildTools/VC/Auxiliary/Build/vcvarsall.bat')
process=subprocess.run(f'call "{vs}" arm64 >nul && set',shell=True,capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=30)
assert process.returncode==0,process.stderr[-1000:]
env={key.upper():value for key,value in os.environ.items()}
for line in process.stdout.splitlines():
    if '=' not in line:continue
    key,value=line.split('=',1)
    if key.upper() in {'PATH','INCLUDE','LIB','LIBPATH','VCINSTALLDIR','VCTOOLSINSTALLDIR','WINDOWSSDKDIR','WINDOWSSDKVERSION','VSCMD_ARG_TGT_ARCH','VSCMD_ARG_HOST_ARCH'}:env[key.upper()]=value
assert env.get('VSCMD_ARG_TGT_ARCH')=='arm64'
env['PATH']=str(TOOLS)+os.pathsep+env['PATH']+os.pathsep+'C:/msys64/usr/bin'
compiler=shutil.which('cl.exe',path=env['PATH']);linker=shutil.which('link.exe',path=env['PATH'])
assert compiler and linker and 'Microsoft Visual Studio' in compiler and 'Microsoft Visual Studio' in linker,(compiler,linker)
env['SHELL']='C:/msys64/usr/bin/bash.exe';env['CHERE_INVOKING']='1'
BUILD.mkdir(exist_ok=True)
def msys_path(path):return '/'+path.drive[0].lower()+path.as_posix()[2:]
env['FFMPEG7_SOURCE']=msys_path(SOURCE);env['FFMPEG7_PREFIX']=msys_path(SDK)
meta={'source_url':'https://codeload.github.com/FFmpeg/FFmpeg/tar.gz/refs/tags/n7.1.1','tag':'n7.1.1','source_sha256':EXPECTED,
 'host_make_url':'https://repo.msys2.org/msys/x86_64/make-4.4.1-2-x86_64.pkg.tar.zst','host_make_sha256':MAKE_SHA,
 'note':'make/MSYS仅构建调度，不是ARM64运行时产物；源码TLS+SHA不等于PGP/安全/再分发审核',
 'target':'aarch64-pc-windows-msvc','compiler':compiler,'linker':linker,'source':str(SOURCE),'build':str(BUILD),'sdk':str(SDK),
 'configured':False,'compiled':False,'functional_validation_completed':False,'security_audit_performed':False,'redistribution_approval_performed':False}
(OUT/'ffmpeg7-build-info.json').write_text(json.dumps(meta,ensure_ascii=False,indent=2),encoding='utf-8')
result=subprocess.run([str(TOOLS/'make.exe'),'--version'],env=env,capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=10)
assert result.returncode==0,result.stderr
print(result.stdout.splitlines()[0],flush=True)
if (BUILD/'ffbuild/config.log').exists():
    history=OUT/'ffmpeg7-configure-history';history.mkdir(exist_ok=True)
    shutil.copyfile(BUILD/'ffbuild/config.log',history/(uuid4().hex+'.log'))
with (OUT/'ffmpeg7-configure.log').open('wb') as log:
    result=subprocess.run(['C:/msys64/usr/bin/bash.exe','--noprofile','--norc',str(OUT/'configure_ffmpeg7.sh').replace('\\','/')],cwd=BUILD,env=env,stdout=log,stderr=log,timeout=options.configure_timeout)
meta['configure_returncode']=result.returncode;meta['configured']=result.returncode==0
(OUT/'ffmpeg7-build-info.json').write_text(json.dumps(meta,ensure_ascii=False,indent=2),encoding='utf-8')
if result.returncode:print((OUT/'ffmpeg7-configure.log').read_text(encoding='utf-8',errors='replace')[-4500:],flush=True)
else:print('FFmpeg7 ARM64 configure已完成；尚未编译或功能验收',flush=True)
raise SystemExit(result.returncode)
