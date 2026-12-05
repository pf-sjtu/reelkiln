"""检验实际小样本声画结果，不把一个本地样本提升为完整应用验收。"""
from pathlib import Path
import hashlib
import json
import math
import struct
import subprocess
import sys
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
OUT=Path(__file__).resolve().parent;ROOT=OUT.parents[1];WORK=ROOT/'tmp/arm64-render-smoke';BIN=WORK/'binaries'
result=json.loads((WORK/'render-result.json').read_text(encoding='utf-8'));assert result['ok'],result
output=WORK/'output.mp4'
raw=subprocess.run([str(BIN/'ffprobe.exe'),'-v','error','-count_frames','-show_streams','-show_format','-of','json',str(output)],capture_output=True,check=True,timeout=15)
media=json.loads(raw.stdout);video=next(s for s in media['streams'] if s['codec_type']=='video');audio=next(s for s in media['streams'] if s['codec_type']=='audio')
assert video['codec_name']=='h264' and video['width']==320 and video['height']==180 and int(video['nb_read_frames'])==12,video
assert audio['codec_name']=='aac' and audio.get('profile')=='LC' and abs(float(media['format']['duration'])-1.0)<0.15,media['format']
def frame(index):
    r=subprocess.run([str(BIN/'ffmpeg.exe'),'-v','error','-i',str(output),'-vf',f'select=eq(n\\,{index})','-vsync','0','-frames:v','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],capture_output=True,check=True,timeout=15)
    assert len(r.stdout)==320*180*3 and len(set(r.stdout))>10
    return hashlib.sha256(r.stdout).hexdigest()
first=frame(0);last=frame(11);assert first!=last
samples=subprocess.run([str(BIN/'ffmpeg.exe'),'-v','error','-i',str(output),'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','pipe:1'],capture_output=True,check=True,timeout=15).stdout
values=[v[0] for v in struct.iter_unpack('<f',samples)];assert values and all(math.isfinite(v) for v in values)
rms=math.sqrt(sum(v*v for v in values)/len(values));assert 0.001<rms<0.5,rms
report={'ok':True,'scope':'纯本地1秒320x180 H264/AAC、OffthreadVideo实际帧解码/合成和有声输出；不是全部格式/GUI引擎集成验收',
 'target':'win32-arm64','render_smoke_passed':True,'full_application_ok':False,'output':str(output),'bytes':output.stat().st_size,
 'output_sha256':hashlib.sha256(output.read_bytes()).hexdigest(),'render':result,'media':media,
 'decoded_video':{'frames':12,'first_sha256':first,'last_sha256':last,'different_frames':True},'decoded_audio':{'samples':len(values),'rms':rms},
 'runtime_inputs':json.loads((WORK/'input-manifest.json').read_text(encoding='utf-8')),'security_audit_performed':False,'redistribution_approval_performed':False}
(ROOT/'tests/tour/remotion-native-render-arm64-audit.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
print('原生小样本真实声画验收通过：H264/AAC、12个变化帧、音频RMS='+str(round(rms,6)))
