"""只读核对SDK头文件/导入lib/DLL与本次构建树字节，禁止把SDK校验算作渲染验收。"""
from pathlib import Path
import hashlib
import json
import struct
import sys
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
OUT=Path(__file__).resolve().parent;ROOT=OUT.parents[1];SDK=OUT/'ffmpeg7-sdk';SOURCE=ROOT/'tmp/f7';BUILD=ROOT/'tmp/f7b'

def coff_imports(path):
    data=path.read_bytes();assert data.startswith(b'!<arch>\n'),path
    offset=8;machines=[];dlls=set()
    while offset+60<=len(data):
        header=data[offset:offset+60];assert header[-2:]==b'`\n'
        name=header[:16].decode('ascii').strip();size=int(header[48:58]);payload=data[offset+60:offset+60+size]
        assert len(payload)==size
        if name not in {'/','//'}:
            if payload[:4]==b'\0\0\xff\xff':
                assert len(payload)>=20;machine=struct.unpack_from('<H',payload,6)[0]
                if struct.unpack_from('<H',payload,4)[0]==0:
                    names=payload[20:].split(b'\0');assert len(names)>1
                    dlls.add(names[1].decode('ascii'))
            else:
                assert len(payload)>=20;machine=struct.unpack_from('<H',payload)[0]
            machines.append(machine)
        offset+=60+size+(size%2)
    assert machines and set(machines)=={0xaa64},(path,machines)
    return {'coff_members':len(machines),'machines':['0xaa64'],'dll_imports':sorted(dlls)}

if __name__=='__main__':
    records=[];imports={};majors={'avcodec':61,'avformat':61,'avdevice':61,'avfilter':10,'avutil':59,'swresample':5,'swscale':8}
    for name,major in majors.items():
        for relative,source in [(f'bin/{name}-{major}.dll',BUILD/f'lib{name}/{name}-{major}.dll'),(f'bin/{name}.lib',BUILD/f'lib{name}/{name}.lib')]:
            path=SDK/relative;data=path.read_bytes();assert data==source.read_bytes(),(relative,'与构建产物不同')
            if path.suffix=='.dll':assert struct.unpack_from('<H',data,struct.unpack_from('<I',data,0x3c)[0]+4)[0]==0xaa64
            else:
                imports[name]=coff_imports(path);assert imports[name]['dll_imports']==[f'{name}-{major}.dll'],imports[name]
            records.append({'path':relative,'build_source':str(source),'sha256':hashlib.sha256(data).hexdigest()})
    for path in sorted((SDK/'include').rglob('*.h')):
        relative=path.relative_to(SDK/'include');data=path.read_bytes()
        candidates=[base/relative for base in [BUILD,SOURCE]]
        source=next((p for p in candidates if p.is_file() and p.read_bytes()==data),None)
        assert source,(path,'头文件未匹配本次源码/构建树')
        records.append({'path':'include/'+relative.as_posix(),'build_source':str(source),'sha256':hashlib.sha256(data).hexdigest()})
    info=json.loads((OUT/'ffmpeg7-build-info.json').read_text(encoding='utf-8'));assert info['compiled']
    report={'ok':True,'scope':'SDK7.1头文件/ARM64 COFF导入库/DLL与构建树字节一致及既有版本装入记录；不是compositor/视频验收',
      'target':'win32-arm64','same_build_inputs_verified':True,'render_passed':False,'sdk':str(SDK),'import_libraries':imports,
      'sdk_build':info,'files':records,'security_audit_performed':False,'redistribution_approval_performed':False}
    (ROOT/'tests/tour/remotion-native-sdk-arm64-audit.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
    print('SDK7 '+str(len(records))+'个文件与构建树逐项相符，7类COFF与DLL均ARM64；渲染尚未验收')
