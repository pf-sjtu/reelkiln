"""把已在同一独立venv实测的ARM候选变成可安装资源；不构建、不补造验证结果。"""
from __future__ import annotations
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile
from uuid import uuid4
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
ROOT=Path(__file__).resolve().parents[2]
sha=lambda path:hashlib.sha256(path.read_bytes()).hexdigest()

def load(path):return json.loads(path.read_text(encoding='utf-8'))
def same_prefix(actual,expected):return Path(actual).resolve()==expected.resolve()

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--candidate',type=Path,required=True)
    p.add_argument('--venv',type=Path,required=True)
    p.add_argument('--validation-root',type=Path,default=ROOT/'tests/tour')
    p.add_argument('--engine',type=Path,default=ROOT/'engine')
    p.add_argument('--output',type=Path,default=ROOT/'port/vendor/python-runtime/win32-arm64')
    a=p.parse_args()
    candidate=a.candidate.resolve();output=a.output.absolute();venv=a.venv.resolve()
    if output==candidate or output.is_relative_to(candidate) or candidate.is_relative_to(output):raise ValueError('输出不能覆盖候选目录')
    metadata=load(candidate/'candidate.json')
    assert metadata['targetId']=='win32-arm64' and not metadata['missing_wheels']
    assert metadata['pythonVersion']=='3.14.6'
    assert metadata['baseLockSha256']==sha(a.engine/'uv.lock')
    assert (a.engine/'.python-version').read_text(encoding='utf-8').strip()==metadata['pythonVersion']
    reports={}
    filenames=['python-native-engine-deps-arm64-audit.json','python-chroma-native-arm64-audit.json',
               'python-opencv-native-runtime-audit.json','python-native-services-final-arm64-audit.json']
    sources={row['name']:row for row in metadata['wheel_sources']}
    assert len(sources)==len(metadata['wheel_sources'])==5
    for record in sources.values():
        filename=record['filename']
        assert Path(filename).name==filename and filename.endswith('.whl') and ':' not in filename and '\\' not in filename
    observed={}
    installed_proofs={}
    for name in filenames:
        report_path=a.validation_root/name;report=load(report_path)
        assert report.get('ok'),(name,report.get('error'),report.get('fatal'))
        runtime=report['runtime']
        assert same_prefix(runtime['prefix'],venv) and runtime['platform']=='win-arm64',name
        assert runtime['include_system_site_packages']=='false'
        assert runtime['dll_inventory_available'] and runtime['dll_inventory_complete'] and not runtime['sdk_loaded_into_python']
        for package,record in runtime['packages'].items():
            if package in sources:
                assert record['source_filename']==sources[package]['filename'],(package,record)
                claimed=record['archive_hashes'].get('sha256')
                if claimed:assert claimed==sources[package]['sha256'],(package,'安装记录摘要不符')
                if package not in installed_proofs:
                    wheel=candidate/'wheels'/sources[package]['filename']
                    assert sha(wheel)==sources[package]['sha256']
                    members=0
                    site=venv/'Lib/site-packages'
                    with zipfile.ZipFile(wheel) as archive:
                        for item in archive.infolist():
                            if item.is_dir():continue
                            path=Path(item.filename)
                            if any(part.endswith('.dist-info') for part in path.parts[:-1]) and path.name in {'RECORD','RECORD.jws','RECORD.p7s','direct_url.json','INSTALLER','REQUESTED'}:continue
                            assert not path.is_absolute() and '..' not in path.parts and ':' not in item.filename and '\\' not in item.filename
                            assert not any(part.endswith('.data') for part in path.parts),'此绑定器不静默猜测wheel .data重定位'
                            installed=site/path
                            assert installed.resolve().is_relative_to(site.resolve()) and installed.is_file()
                            assert hashlib.sha256(archive.read(item)).hexdigest()==sha(installed),(package,item.filename,'安装成员与源wheel不同')
                            members+=1
                    assert members
                    installed_proofs[package]={'wheel_filename':wheel.name,'sha256':sha(wheel),'verified_installed_members':members,'uv_archive_hash_available':bool(claimed),'installation_owned_metadata_excluded':['RECORD','RECORD.jws','RECORD.p7s','direct_url.json','INSTALLER','REQUESTED']}
                observed[package]=record
        reports[name]={'path':report_path,'sha256':sha(report_path)}
    assert set(sources)<=set(observed),'验证报告未绑定全部本地wheel'
    services=load(a.validation_root/filenames[-1])
    assert services['checks']['postgres_default_gss_preference']['ok']
    assert services['isolated_server_stopped'] and services['temporary_cluster_removed']
    output.parent.mkdir(parents=True,exist_ok=True)
    if output.is_symlink() or output.is_junction():raise ValueError('输出不能是链接')
    if output.exists():
        prior=load(output/'profile.json')
        assert prior.get('producer')=='reelkiln.promote-windows-runtime','拒绝覆盖未知资源目录'
        expected={'profile.json'}
        for item in prior['files']:
            path=output/item['path']
            assert not path.is_symlink() and path.resolve().is_relative_to(output.resolve()) and path.is_file() and sha(path)==item['sha256']
            expected.add(item['path'])
        actual=set()
        for path in output.rglob('*'):
            assert not path.is_symlink() and not path.is_junction(),'已有资源包含链接，拒绝覆盖'
            if path.is_file():actual.add(path.relative_to(output).as_posix())
        assert actual==expected,'已有资源含未跟踪文件，拒绝覆盖'
    staging=Path(tempfile.mkdtemp(prefix='.win32-arm64-profile-',dir=output.parent));backup=None
    try:
        def copy(source,relative):
            target=staging/relative;target.parent.mkdir(parents=True,exist_ok=True)
            shutil.copyfile(source,target);assert sha(source)==sha(target)
        for name in ['pyproject.toml','uv.lock','original-constraints.txt']:
            copy(candidate/name,name)
        for record in sources.values():
            source=candidate/'wheels'/record['filename'];assert sha(source)==record['sha256']
            copy(source,'wheels/'+record['filename'])
        copy(candidate/'candidate.json','sources/resolution-inputs.json')
        (staging/'sources/installed-wheel-contents.json').write_text(json.dumps(installed_proofs,ensure_ascii=False,indent=2),encoding='utf-8')
        for name,record in reports.items():copy(record['path'],'validation/'+name)
        (staging/'VALIDATION.md').write_text('# 验证范围\n\nWindows ARM64/CPython3.14.6完整115依赖及列出的CPU/RPC/TLS/SQL/Chroma功能。\n'
            '不是完整应用渲染/所有认证与模型格式验收；企业GSS未验。\n来源安全和再分发许可仍未审批，wheel保留自己的许可。\n',encoding='utf-8')
        files=[{'path':path.relative_to(staging).as_posix(),'sha256':sha(path)} for path in sorted(staging.rglob('*')) if path.is_file()]
        profile={'schemaVersion':1,'targetId':'win32-arm64','status':'ready','pythonVersion':metadata['pythonVersion'],
                 'baseLockSha256':metadata['baseLockSha256'],'producer':'reelkiln.promote-windows-runtime',
                 'files':files,'validatedScope':'独立venv完整依赖+指定核心原生功能；非完整应用/安全/再分发审批',
                 'securityAuditPerformed':False,'redistributionApprovalPerformed':False}
        (staging/'profile.json').write_text(json.dumps(profile,ensure_ascii=False,indent=2),encoding='utf-8')
        subprocess.run(['node',str(ROOT/'port/tools/check-windows-runtime.mjs'),str(staging),str(a.engine)],check=True,timeout=30)
        if output.exists():
            backup=output.with_name(output.name+'.backup-'+uuid4().hex);output.rename(backup)
        try:staging.rename(output)
        except OSError:
            if backup:backup.rename(output)
            raise
        if backup:shutil.rmtree(backup)
        print('已提升经真实目标环境验证的ARM依赖资源：'+str(output),flush=True)
    finally:
        if staging.exists():shutil.rmtree(staging)
    return 0

if __name__=='__main__':raise SystemExit(main())
