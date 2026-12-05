"""原生探针的运行时身份/包源/自进程DLL清单；不枚举其他进程或输出无关宿主路径。"""
from __future__ import annotations
import ctypes
from ctypes import wintypes
from importlib import metadata
import json
from pathlib import Path
import struct
import sys
import sysconfig
from urllib.parse import unquote,urlsplit


def runtime_evidence(packages=(),sdk_directories=()):
    prefix=Path(sys.prefix).resolve()
    config=prefix/'pyvenv.cfg'
    settings={}
    if config.is_file():
        for line in config.read_text(encoding='utf-8').splitlines():
            if '=' in line:
                key,value=line.split('=',1);settings[key.strip().lower()]=value.strip()
    result={'executable':sys.executable,'prefix':sys.prefix,'base_prefix':sys.base_prefix,
            'base_executable':getattr(sys,'_base_executable',None),'python':sys.version.split()[0],
            'platform':sysconfig.get_platform(),'include_system_site_packages':settings.get('include-system-site-packages'),
            'packages':{}}
    for name in packages:
        dist=metadata.distribution(name)
        row={'version':dist.version}
        direct=dist.read_text('direct_url.json')
        if direct:
            source=json.loads(direct)
            row['source_filename']=Path(unquote(urlsplit(source.get('url','')).path)).name
            row['archive_hashes']=source.get('archive_info',{}).get('hashes',{})
        result['packages'][name]=row
    if sys.platform!='win32':
        result['dll_inventory_available']=False
        return result
    try:
        kernel=ctypes.WinDLL('kernel32',use_last_error=True)
        kernel.GetCurrentProcess.restype=wintypes.HANDLE
        kernel.K32EnumProcessModules.argtypes=[wintypes.HANDLE,ctypes.POINTER(wintypes.HMODULE),wintypes.DWORD,ctypes.POINTER(wintypes.DWORD)]
        kernel.K32EnumProcessModules.restype=wintypes.BOOL
        kernel.GetModuleFileNameW.argtypes=[wintypes.HMODULE,wintypes.LPWSTR,wintypes.DWORD]
        kernel.GetModuleFileNameW.restype=wintypes.DWORD
        modules=(wintypes.HMODULE*4096)();needed=wintypes.DWORD()
        if not kernel.K32EnumProcessModules(kernel.GetCurrentProcess(),modules,ctypes.sizeof(modules),ctypes.byref(needed)):
            raise ctypes.WinError(ctypes.get_last_error())
        if needed.value>ctypes.sizeof(modules):raise RuntimeError('模块清单超过探针上限')
        selected=[];sdk_loaded=[];unresolved=0
        sdk_roots=[Path(path).resolve() for path in sdk_directories]
        for module in list(modules)[:needed.value//ctypes.sizeof(wintypes.HMODULE)]:
            text=ctypes.create_unicode_buffer(32768)
            length=kernel.GetModuleFileNameW(module,text,len(text))
            if not length or length==len(text):unresolved+=1;continue
            path=Path(text.value).resolve()
            for sdk in sdk_roots:
                if path.is_relative_to(sdk):sdk_loaded.append(str(path.relative_to(sdk)))
            if path.is_relative_to(prefix):
                with path.open('rb') as file:
                    header=file.read(64)
                    if header[:2]!=b'MZ':continue
                    file.seek(struct.unpack_from('<I',header,0x3c)[0])
                    signature=file.read(6)
                if signature[:4]!=b'PE\0\0':continue
                selected.append({'path':str(path.relative_to(prefix)),'machine':hex(struct.unpack_from('<H',signature,4)[0])})
        result.update({'dll_inventory_available':True,'dll_inventory_complete':unresolved==0,
                       'unresolved_module_count':unresolved,'venv_loaded_binaries':selected,'sdk_loaded_into_python':sdk_loaded})
    except (OSError,RuntimeError,ValueError,struct.error) as error:
        result.update({'dll_inventory_available':False,'dll_inventory_error':type(error).__name__+': '+str(error)})
    return result


def verified_native_runtime(packages=(),sdk_directories=()):
    result=runtime_evidence(packages,sdk_directories)
    assert result['platform']=='win-arm64',result['platform']
    assert result['prefix']!=result['base_prefix'],'目标不是隔离venv'
    assert result['include_system_site_packages']=='false','系统包未隔离'
    assert result.get('dll_inventory_available'),result.get('dll_inventory_error')
    assert result['dll_inventory_complete'],'不能解析全部模块路径'
    assert not result['sdk_loaded_into_python'],result['sdk_loaded_into_python']
    assert result['venv_loaded_binaries'],'未记录目标venv的真实本地扩展'
    assert all(row['machine']=='0xaa64' for row in result['venv_loaded_binaries']),result['venv_loaded_binaries']
    return result
