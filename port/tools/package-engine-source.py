"""离线打包原版引擎源码供bootstrap；不修改源码，不包含.env/工作数据/已安装依赖。"""
from __future__ import annotations
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import sys
import tarfile
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
ROOT=Path(__file__).resolve().parents[2]
EXCLUDED={'.git','.venv','node_modules','__pycache__','.cache','jobs','.port-runtime','.port-node'}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source',type=Path,default=ROOT/'engine')
    parser.add_argument('--output',type=Path,default=ROOT/'port/build/native/win32-arm64/engine')
    a=parser.parse_args()
    source=a.source.resolve();output=a.output.resolve()
    if output==source or output.is_relative_to(source):raise ValueError('输出目录不能在引擎源码内')
    version=json.loads((source/'ENGINE_VERSION.json').read_text(encoding='utf-8'))['version']
    if not version or any(c not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._+-' for c in version):
        raise ValueError('引擎版本不能用作安全文件名')
    pins={name:hashlib.sha256((source/name).read_bytes()).hexdigest() for name in ['uv.lock','pyproject.toml','.python-version']}
    output.mkdir(parents=True,exist_ok=True)
    filename='engine-'+version+'.tar.gz'
    entries=[]
    for directory,dirs,files in os.walk(source,followlinks=False):
        dirs[:]=sorted(name for name in dirs if name not in EXCLUDED)
        for name in sorted(dirs+files):
            path=Path(directory)/name;relative=path.relative_to(source)
            if name.lower()=='.env' or (name.lower().startswith('.env.') and name.lower()!='.env.example'):continue
            if not path.resolve().is_relative_to(source):raise ValueError('源码链接越界：'+str(relative))
            entries.append((path,relative))
    entries.sort(key=lambda item:item[1].as_posix())
    # gzip和tar元数据固定，不把本机用户名/时间戳打入分发物；文件内容保持原样。
    temporary=output/(filename+'.building')
    if temporary.exists():raise ValueError('已有构建暂存文件，拒绝并发覆盖：'+str(temporary))
    try:
        with temporary.open('xb') as raw,gzip.GzipFile(fileobj=raw,filename='',mode='wb',mtime=0) as compressed:
            with tarfile.open(fileobj=compressed,mode='w',format=tarfile.PAX_FORMAT,dereference=False) as archive:
                for path,relative in entries:
                    info=archive.gettarinfo(str(path),arcname='engine/'+relative.as_posix())
                    info.uid=info.gid=0;info.uname=info.gname='';info.mtime=0
                    info.pax_headers={}
                    if info.isfile():
                        with path.open('rb') as file:archive.addfile(info,file)
                    else:archive.addfile(info)
        assert pins=={name:hashlib.sha256((source/name).read_bytes()).hexdigest() for name in pins}
        target=output/filename
        if target.exists():
            if hashlib.sha256(target.read_bytes()).digest()!=hashlib.sha256(temporary.read_bytes()).digest():
                raise ValueError('同名已有源码包内容不同，拒绝覆盖')
            temporary.unlink()
        else:temporary.rename(target)
        manifest={'version':version,'minAppVersion':json.loads((ROOT/'port/package.json').read_text(encoding='utf-8'))['version'],'file':filename,'sha256':hashlib.sha256(target.read_bytes()).hexdigest(),
                  'sourceFilePins':pins,'sourceOnly':True,'pythonRuntime':'独立ARM64 profile；原版锁保留',
                  'excludes':sorted(EXCLUDED),
                  'secretFilesExcluded':'.env及.env.*（保留.env.example）'}
        (output/'engine.manifest.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding='utf-8')
        print('已打包引擎源码 '+str(target)+'，'+str(len(entries))+'个条目，sha256='+manifest['sha256'],flush=True)
    finally:
        if temporary.exists():temporary.unlink()
    return 0

if __name__=='__main__':raise SystemExit(main())
