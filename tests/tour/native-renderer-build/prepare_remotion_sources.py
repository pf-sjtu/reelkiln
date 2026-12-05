"""准备锁定Remotion compositor及FFmpeg Rust包装源码，不拉取sys仓库的大型预编译zips。"""
import concurrent.futures
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tarfile
import urllib.request
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
OUT=Path(__file__).resolve().parent;ROOT=OUT.parents[1]
COMPOSITOR=ROOT/'tmp/rm';SYS=ROOT/'tmp/rfs';WRAPPER=ROOT/'tmp/rff'
SYS_COMMIT='e20f3b7d15db0386e1ab62cb107ca6bab0cd79ae'
WRAPPER_COMMIT='4f47c49110f98566e7243bdcc8b762ec877d8584'
records=[]

def blob_sha(data):return hashlib.sha1(b'blob '+str(len(data)).encode()+b'\0'+data).hexdigest()
def fetch(url,path,expected=None):
    path.parent.mkdir(parents=True,exist_ok=True)
    if not path.exists():
        with urllib.request.urlopen(url,timeout=25) as response:data=response.read()
        if expected:assert blob_sha(data)==expected,(url,'git blob SHA不符')
        path.write_bytes(data)
    data=path.read_bytes()
    if expected:assert blob_sha(data)==expected,(url,'缓存blob SHA不符')
    return {'url':url,'path':str(path),'sha256':hashlib.sha256(data).hexdigest(),'git_blob_verified':bool(expected)}

rust=json.loads((OUT/'remotion-rust-dir.json').read_text(encoding='utf-8'))
commands=json.loads((OUT/'research/compositor-commands-dir.json').read_text(encoding='utf-8'))
top=json.loads((OUT/'remotion-compositor-dir.json').read_text(encoding='utf-8'))
for record in rust+commands+top:
    if record.get('type')!='file':continue
    if record['path'].startswith('packages/compositor/rust/') or record['name'] in {'Cargo.toml','Cargo.lock','README.md'}:
        relative=record['path'].removeprefix('packages/compositor/')
        assert not Path(relative).is_absolute() and '..' not in Path(relative).parts
        destination=COMPOSITOR/relative
        cached=OUT/'research'/('compositor-'+record['name'])
        if relative=='rust/commands/mod.rs':cached=OUT/'research/compositor-commands-mod.rs'
        if cached.exists() and not destination.exists() and blob_sha(cached.read_bytes())==record['sha']:
            destination.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(cached,destination)
        records.append(fetch(record['download_url'],destination,record['sha']))

sys_tree=json.loads((OUT/'research/sys-tree.json').read_text(encoding='utf-8'))['files']
paths=[row['path'] for row in sys_tree if row['path'].startswith('src/') or row['path'] in {'Cargo.toml','build.rs','README.md','LICENSE'}]
def get_sys(path):return fetch('https://raw.githubusercontent.com/remotion-dev/rust-ffmpeg-sys/'+SYS_COMMIT+'/'+path,SYS/path)
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:records.extend(pool.map(get_sys,paths))
archive=OUT/('rust-ffmpeg-'+WRAPPER_COMMIT+'.tar.gz')
records.append(fetch('https://codeload.github.com/remotion-dev/rust-ffmpeg/tar.gz/'+WRAPPER_COMMIT,archive))
if not (WRAPPER/'Cargo.toml').exists():
    WRAPPER.mkdir(parents=True,exist_ok=True)
    prefix='rust-ffmpeg-'+WRAPPER_COMMIT+'/'
    with tarfile.open(archive) as source:
        selected=[]
        for member in source.getmembers():
            assert member.name.startswith(prefix) or member.name==prefix.rstrip('/')
            member.name=member.name.removeprefix(prefix).removeprefix(prefix.rstrip('/'))
            if member.name:selected.append(member)
        source.extractall(WRAPPER,members=selected,filter='data')
report={'scope':'固定上游源码准备，尚未适配sys/bindings、编译或功能验收','compositor_tag':'v4.0.505','sys_commit':SYS_COMMIT,
 'wrapper_commit':WRAPPER_COMMIT,'records':records,'compiled':False,'functional_validation_completed':False,
 'security_audit_performed':False,'redistribution_approval_performed':False}
(OUT/'remotion-source-preparation.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
print('已准备固定源码 '+str(len(records))+'项；未下载sys预编译zips，未声明native compositor已可用',flush=True)
