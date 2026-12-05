"""仅初始化隔离渲染试验，复用本机native FFmpeg，不修改应用/原工具。"""
from pathlib import Path
import hashlib
import json
import os
import shutil
import subprocess
import sys
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
OUT=Path(__file__).resolve().parent;ROOT=OUT.parents[1];WORK=ROOT/'tmp/arm64-render-smoke';SDK=OUT/'ffmpeg7-sdk'
meta=json.loads((OUT/'remotion-native-build-info.json').read_text(encoding='utf-8'));assert meta['compiled']
WORK.mkdir(exist_ok=True);BIN=WORK/'binaries';BIN.mkdir(exist_ok=True);PUBLIC=WORK/'public';PUBLIC.mkdir(exist_ok=True)
records=[]
sources=[(Path(meta['executable']),'remotion.exe')]+[(p,p.name) for p in (SDK/'bin').glob('*.dll')]+[(Path('C:/green_tools/ffmpeg/bin')/name,name) for name in ['ffmpeg.exe','ffprobe.exe']]
for source,name in sources:
    target=BIN/name
    if target.exists():target.unlink()
    if source.parent==Path('C:/green_tools/ffmpeg/bin'):
        try:os.link(source,target)
        except OSError:shutil.copyfile(source,target)
    else:shutil.copyfile(source,target)
    data=target.read_bytes();offset=int.from_bytes(data[0x3c:0x40],'little');assert int.from_bytes(data[offset+4:offset+6],'little')==0xaa64
    records.append({'source':str(source),'target':name,'sha256':hashlib.sha256(data).hexdigest(),'machine':'0xaa64'})
shutil.copyfile(OUT/'native_remotion_smoke.tsx',WORK/'index.tsx')
subprocess.run([str(BIN/'ffmpeg.exe'),'-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=160x90:rate=12','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','1','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',str(PUBLIC/'sample.mp4')],check=True,timeout=30)
(WORK/'input-manifest.json').write_text(json.dumps({'scope':'只初始化试验，不是渲染通过','files':records,'source_cli':'本机n8.0 static，7.1 DLL仅供compositor'},ensure_ascii=False,indent=2),encoding='utf-8')
print('已准备真实声画样本与10个native入口/库，尚未执行渲染')
