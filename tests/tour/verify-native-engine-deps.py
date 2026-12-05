"""原生完整依赖组合的直接导入与关键CPU能力；不创建付费SDK客户端/下载模型。"""
from __future__ import annotations
import argparse
from importlib import import_module
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import traceback
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--sdk',type=Path,action='append',default=[])
p.add_argument('--output',type=Path,required=True)
a=p.parse_args()
for key in ['PYTHONPATH','PYTHONHOME']:os.environ.pop(key,None)
roots=[str(path.resolve()).replace('/','\\').lower() for path in a.sdk]
os.environ['PATH']=os.pathsep.join(value for value in os.environ.get('PATH','').split(os.pathsep)
    if not any(root in value.replace('/','\\').lower() for root in roots))
os.environ['MPLBACKEND']='Agg'
os.environ['HF_HUB_OFFLINE']='1'
os.environ['ANONYMIZED_TELEMETRY']='False'
report={'ok':False,'scope':'直接依赖导入及选定CPU能力；不是完整应用/远程服务验收','checks':{},'errors':{}}
network_attempts=[]
try:
    import httpx
    import requests
    def no_http(*args,**kwargs):
        network_attempts.append('HTTP')
        raise RuntimeError('本地依赖探针禁止网络请求')
    async def no_async_http(*args,**kwargs):return no_http(*args,**kwargs)
    httpx.Client.send=no_http
    httpx.AsyncClient.send=no_async_http
    requests.sessions.Session.request=no_http
    modules=['requests','dotenv','PIL','cv2','numpy','scipy','mediapipe','replicate','openai','elevenlabs','fal_client',
             'psycopg2','yt_dlp','chromadb','google.genai','pillow_heif','onnxruntime','brotli','httptools']
    for name in modules:
        try:
            import_module(name);report['checks']['import:'+name]=True
        except BaseException as error:
            report['errors']['import:'+name]=type(error).__name__+': '+str(error)
    def check(name,action):
        try:action();report['checks'][name]=True
        except BaseException as error:
            report['errors'][name]=type(error).__name__+': '+str(error)
            traceback.print_exc()
    def images():
        import numpy as np
        import mediapipe as mp
        import pillow_heif
        from PIL import Image
        image=mp.Image(image_format=mp.ImageFormat.SRGB,data=np.zeros((16,16,3),dtype=np.uint8))
        assert image.numpy_view().shape==(16,16,3)
        pillow_heif.register_heif_opener()
        stream=BytesIO();Image.new('RGB',(16,16),'red').save(stream,format='HEIF')
        stream.seek(0)
        with Image.open(stream) as restored:assert restored.size==(16,16)
    check('mediapipe_image_heif_roundtrip',images)
    def scientific():
        import numpy as np
        from scipy.linalg import solve
        assert np.allclose(solve([[2.,1.],[1.,3.]],[7.,11.]),[2.,3.])
    check('scipy_native_solve',scientific)
    def codec_http():
        import brotli
        import httptools
        data='原生ARM64压缩'.encode()
        assert brotli.decompress(brotli.compress(data))==data
        class Protocol:
            complete=False
            def on_message_complete(self):self.complete=True
        protocol=Protocol();parser=httptools.HttpRequestParser(protocol)
        parser.feed_data(b'GET /native HTTP/1.1\r\nHost: localhost\r\n\r\n')
        assert protocol.complete
    check('brotli_httptools_native',codec_http)
    def signatures():
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        private=Ed25519PrivateKey.generate();data=b'native-arm64'
        private.public_key().verify(private.sign(data),data)
    check('cryptography_ed25519',signatures)
    def onnx_cpu():
        import numpy as np
        import onnxruntime as ort
        def varint(n):
            result=bytearray()
            while n>127:result.append((n&127)|128);n>>=7
            result.append(n);return bytes(result)
        def integer(field,n):return varint(field<<3)+varint(n)
        def message(field,data):return varint((field<<3)|2)+varint(len(data))+data
        shape=b''.join(message(1,integer(1,n)) for n in [1,1,2,2])
        tensor=integer(1,1)+message(2,shape)
        def info(name):return message(1,name)+message(2,message(1,tensor))
        node=message(1,b'x')+message(2,b'y')+message(3,b'relu')+message(4,b'Relu')
        graph=message(1,node)+message(2,b'native_relu')+message(11,info(b'x'))+message(12,info(b'y'))
        model=integer(1,8)+message(7,graph)+message(8,integer(2,13))
        session=ort.InferenceSession(model,providers=['CPUExecutionProvider'])
        data=np.array([-1,2,-3,4],dtype=np.float32).reshape(1,1,2,2)
        assert np.array_equal(session.run(None,{'x':data})[0],np.maximum(data,0))
    check('onnxruntime_native_cpu',onnx_cpu)
    spec=importlib.util.spec_from_file_location('native_runtime_evidence',Path(__file__).with_name('native_runtime_evidence.py'))
    helper=importlib.util.module_from_spec(spec);spec.loader.exec_module(helper)
    report['runtime']=helper.verified_native_runtime(['mediapipe','onnxruntime','scipy','pillow-heif','cryptography'],a.sdk)
    report['network_attempt_count']=len(network_attempts)
    assert not network_attempts,'探针出现不应有的网络尝试'
    report['ok']=not report['errors']
except BaseException as error:
    report['fatal']=type(error).__name__+': '+str(error);traceback.print_exc()
finally:
    a.output.parent.mkdir(parents=True,exist_ok=True)
    a.output.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
print('原生直接依赖CPU验收：'+('通过' if report['ok'] else '未通过'),flush=True)
raise SystemExit(0 if report['ok'] else 1)
