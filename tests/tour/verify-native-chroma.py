"""用自带向量验证原生Chroma：写入/过滤/更新/删除/落盘及独立进程重开。无模型下载。"""
from __future__ import annotations
import argparse
import gc
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import traceback
sys.stdout.reconfigure(encoding='utf-8',errors='replace')

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--work-root',type=Path)
parser.add_argument('--output',type=Path,required=True)
parser.add_argument('--sdk',type=Path,required=True)
parser.add_argument('--reopen',type=Path)
a=parser.parse_args()
for key in list(os.environ):
    if key.upper() in {'PYTHONPATH','PYTHONHOME'}:os.environ.pop(key,None)
os.environ['ANONYMIZED_TELEMETRY']='False'
os.environ['HF_HUB_OFFLINE']='1'
os.environ['TRANSFORMERS_OFFLINE']='1'
sdk=a.sdk.resolve()
os.environ['PATH']=os.pathsep.join(p for p in os.environ.get('PATH','').split(os.pathsep)
                                   if str(sdk).lower() not in p.lower())
spec=importlib.util.spec_from_file_location('native_runtime_evidence',Path(__file__).with_name('native_runtime_evidence.py'))
helper=importlib.util.module_from_spec(spec);spec.loader.exec_module(helper)
report={'ok':False,'scope':'稳定Chroma1.5.9自带向量与原生持久化功能，非完整应用验收','checks':{},
        'security_audit_performed':False,'redistribution_approval_performed':False}
client=None;work=None
try:
    import chromadb
    from chromadb.config import Settings
    from chromadb.utils.embedding_functions.onnx_mini_lm_l6_v2 import ONNXMiniLM_L6_V2
    model_download_attempts=[]
    def refuse_model_download(self):
        model_download_attempts.append('ONNXMiniLM')
        raise RuntimeError('原生向量存储探针禁止自动下载模型；文档操作必须显式传向量')
    ONNXMiniLM_L6_V2._download_model_if_not_exists=refuse_model_download
    assert chromadb.__version__=='1.5.9',chromadb.__version__
    if a.reopen:
        storage=a.reopen.resolve()
    else:
        assert a.work_root is not None
        a.work_root.mkdir(parents=True,exist_ok=True)
        work=Path(tempfile.mkdtemp(prefix='chroma-native-',dir=a.work_root.resolve()))
        storage=work/'database'
    client=chromadb.PersistentClient(path=str(storage),settings=Settings(anonymized_telemetry=False,allow_reset=False))
    if a.reopen:
        collection=client.get_collection('native_probe',embedding_function=None)
        assert collection.count()==3
        row=collection.get(ids=['alpha'],include=['documents','metadatas'])
        assert row['documents']==['原生更新'] and row['metadatas'][0]['group']=='b'
        answer=collection.query(query_embeddings=[[1.0,0.0,0.0]],n_results=1,where={'group':'b'})
        assert answer['ids'][0][0]=='alpha',answer['ids']
        report['checks']['cross_process_reopen_query']=True
    else:
        collection=client.create_collection('native_probe',embedding_function=None)
        collection.add(ids=['alpha','beta','gamma'],embeddings=[[1.,0.,0.],[0.,1.,0.],[0.,0.,1.]],
                       documents=['原生甲','原生乙','原生丙'],
                       metadatas=[{'group':'a','rank':1},{'group':'b','rank':2},{'group':'a','rank':3}])
        assert collection.count()==3
        answer=collection.query(query_embeddings=[[1.,0.,0.]],n_results=2,where={'group':'a'},
                                include=['distances','documents','metadatas'])
        assert answer['ids'][0][0]=='alpha' and set(answer['ids'][0])=={'alpha','gamma'},answer['ids']
        collection.update(ids=['alpha'],embeddings=[[1.,0.,0.]],documents=['原生更新'],metadatas=[{'group':'b','rank':1}])
        collection.upsert(ids=['delta'],embeddings=[[0.9,0.1,0.]],documents=['增量'],metadatas=[{'group':'a','rank':4}])
        assert collection.count()==4
        collection.delete(ids=['gamma'])
        assert collection.count()==3
        report['checks'].update({'create_add':True,'vector_query_filter':True,'unicode_documents':True,
                                 'update_upsert_delete':True})
        print('Chroma 原生建库、向量查询/过滤、更新/删除通过',flush=True)
    client.close()
    client=None
    collection=None
    gc.collect()
    report['runtime']=helper.verified_native_runtime(['chromadb'],[sdk])
    if not a.reopen:
        result_path=work/'reopen-result.json'
        subprocess.run([sys.executable,'-I',str(Path(__file__).resolve()),'--reopen',str(storage),
                        '--sdk',str(sdk),'--output',str(result_path)],check=True,timeout=35)
        child=json.loads(result_path.read_text(encoding='utf-8'))
        assert child['ok'] and child['checks']['cross_process_reopen_query']
        report['checks']['cross_process_reopen_query']=True
        report['reopen_runtime']=child['runtime']
        print('Chroma 独立进程重开、持久化及二次查询通过',flush=True)
    report['checks']['model_downloads_blocked']=True
    report['checks']['model_download_attempt_count']=len(model_download_attempts)
    assert not model_download_attempts
    report['ok']=True
except BaseException as error:
    report['error']=type(error).__name__+': '+str(error)
    traceback.print_exc()
finally:
    if client is not None:
        try:client.close()
        except Exception as error:report['cleanup_error']=str(error)
    if work:
        if report.get('ok'):
            try:shutil.rmtree(work);report['temporary_database_removed']=True
            except OSError as error:
                report['cleanup_error']=str(error);report['ok']=False
        if not report.get('ok'):report['diagnostic_work_directory']=str(work)
    a.output.parent.mkdir(parents=True,exist_ok=True)
    a.output.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
raise SystemExit(0 if report['ok'] else 1)
