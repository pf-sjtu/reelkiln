"""验证显式本地OpenCV contrib分发；不绕过CPU检查，不借用SDK DLL给Python补漏。"""
from __future__ import annotations
import argparse
import importlib.util
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import sysconfig
import tempfile
import traceback
sys.stdout.reconfigure(encoding='utf-8',errors='replace')

def varint(value):
    result=bytearray()
    while value>127:result.append((value&127)|128);value>>=7
    result.append(value)
    return bytes(result)

def integer(number,value):return varint(number<<3)+varint(value)
def message(number,value):return varint((number<<3)|2)+varint(len(value))+value

def relu_model():
    shape=b''.join(message(1,integer(1,n)) for n in [1,1,2,2])
    tensor=integer(1,1)+message(2,shape)
    def info(name):return message(1,name)+message(2,message(1,tensor))
    node=message(1,b'x')+message(2,b'y')+message(3,b'relu')+message(4,b'Relu')
    graph=message(1,node)+message(2,b'native_relu')+message(11,info(b'x'))+message(12,info(b'y'))
    return integer(1,8)+message(7,graph)+message(8,integer(2,13))

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--sdk',type=Path,required=True)
parser.add_argument('--work-root',type=Path,required=True)
parser.add_argument('--output',type=Path,required=True)
a=parser.parse_args()
a.work_root.mkdir(parents=True,exist_ok=True)
work=Path(tempfile.mkdtemp(prefix='opencv-functional-',dir=a.work_root.resolve()))
sdk=a.sdk.resolve()
report={'ok':False,'python':sys.version.split()[0],'platform':sysconfig.get_platform(),
        'security_audit_performed':False,'redistribution_approval_performed':False,'checks':{}}
try:
    assert sysconfig.get_platform()=='win-arm64'
    for key in ['OPENCV_SKIP_CPU_BASELINE_CHECK','OPENCV_CPU_DISABLE']:
        os.environ.pop(key,None)
    os.environ['PATH']=os.pathsep.join(p for p in os.environ.get('PATH','').split(os.pathsep) if str(sdk).lower() not in p.lower())
    import cv2
    import numpy as np
    assert cv2.__version__=='4.14.0',cv2.__version__
    cv2.setNumThreads(1)
    report.update({'opencv_version':cv2.__version__,'numpy_version':np.__version__,
                   'cpu_features':cv2.getCPUFeaturesLine(),'build_information':cv2.getBuildInformation()})
    rng=np.random.default_rng(42)
    frame=rng.integers(0,256,size=(80,80,3),dtype=np.uint8)
    gray=cv2.cvtColor(frame,cv2.COLOR_BGR2GRAY)
    assert gray.shape==(80,80)
    assert cv2.Canny(gray,60,150).sum()>0
    assert len(cv2.ORB_create().detect(gray,None))>0
    ok,encoded=cv2.imencode('.png',frame)
    assert ok and np.array_equal(cv2.imdecode(encoded,cv2.IMREAD_COLOR),frame)
    shifted=np.roll(gray,1,axis=1)
    flow=cv2.calcOpticalFlowFarneback(gray,shifted,None,0.5,3,15,3,5,1.2,0)
    assert flow.shape==(80,80,2) and np.isfinite(flow).all()
    cascade=Path(cv2.data.haarcascades)/'haarcascade_frontalface_default.xml'
    assert cascade.is_file() and not cv2.CascadeClassifier(str(cascade)).empty()
    report['checks']['image_and_optical_flow']=True
    trackers={}
    for name in ['CSRT','KCF']:
        factory=getattr(cv2,'Tracker'+name+'_create',None) or getattr(cv2.legacy,'Tracker'+name+'_create')
        tracker=factory()
        initialized=tracker.init(frame,(15,15,35,35))
        tracked,bbox=tracker.update(frame.copy())
        assert tracked and len(bbox)==4,(name,tracked)
        trackers[name]={'created':True,'initialized':initialized,'updated':True}
    report['checks']['contrib_tracking']=trackers
    model=work/'relu.onnx';model.write_bytes(relu_model())
    net=cv2.dnn.readNetFromONNX(str(model))
    net.setPreferableBackend(cv2.dnn.DNN_BACKEND_OPENCV)
    net.setPreferableTarget(cv2.dnn.DNN_TARGET_CPU)
    input_array=np.array([-1,2,-3,4],dtype=np.float32).reshape(1,1,2,2)
    net.setInput(input_array)
    assert np.array_equal(net.forward(),np.maximum(input_array,0))
    report['checks']['dnn_onnx_relu_cpu']=True
    print('OpenCV 原生图像、光流、CSRT/KCF 与 ONNX DNN 通过',flush=True)
    child_env=dict(os.environ)
    child_env['PATH']=str(sdk/'Library/bin')+os.pathsep+child_env.get('PATH','')
    ffmpeg=sdk/'Library/bin/ffmpeg.exe'
    samples=[]
    for extension,codec in [('mp4','libopenh264'),('mkv','ffv1')]:
        path=work/('sample.'+extension)
        subprocess.run([str(ffmpeg),'-nostdin','-hide_banner','-loglevel','error','-y','-f','lavfi','-i',
                        'testsrc2=size=80x80:rate=5:duration=1','-c:v',codec,'-an','-pix_fmt','yuv420p',str(path)],
                       env=child_env,stdin=subprocess.DEVNULL,check=True,timeout=20)
        # Python没有SDK DLL路径；此处必须由wheel自带的原生FFmpeg链完成。
        capture=cv2.VideoCapture(str(path),cv2.CAP_FFMPEG)
        try:
            assert capture.isOpened(),extension
            ok,decoded=capture.read()
            assert ok and decoded.shape==(80,80,3),extension
            backend=capture.getBackendName()
            assert backend=='FFMPEG',backend
            capture.set(cv2.CAP_PROP_POS_FRAMES,2)
            ok,decoded=capture.read()
            assert ok and decoded.shape==(80,80,3)
            samples.append({'container':extension,'codec':codec,'backend':backend,'read':True,'seek':True})
        finally:capture.release()
    target=work/'writer.avi'
    writer=cv2.VideoWriter(str(target),cv2.CAP_FFMPEG,cv2.VideoWriter_fourcc(*'MJPG'),5,(80,80))
    assert writer.isOpened()
    for _ in range(3):writer.write(frame)
    writer.release()
    assert target.stat().st_size>0
    report['checks']['video']=samples
    report['checks']['video_writer_mjpeg']=True
    evidence_spec=importlib.util.spec_from_file_location('native_runtime_evidence',Path(__file__).with_name('native_runtime_evidence.py'))
    evidence_module=importlib.util.module_from_spec(evidence_spec);evidence_spec.loader.exec_module(evidence_module)
    report['runtime']=evidence_module.verified_native_runtime(['opencv-contrib-python','numpy'],[sdk])
    report['ok']=True
    print('OpenCV 内置原生FFmpeg读取MP4/H264、MKV/FFV1及视频写入通过',flush=True)
except BaseException as error:
    report['error']=type(error).__name__+': '+str(error)
    traceback.print_exc()
finally:
    if report.get('ok'):shutil.rmtree(work)
    else:report['diagnostic_work_directory']=str(work)
    a.output.parent.mkdir(parents=True,exist_ok=True)
    a.output.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
raise SystemExit(0 if report['ok'] else 1)
