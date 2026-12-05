"""只连接探针自己的本地TLS服务器，验证libpq默认GSS偏好；密码不进入命令行/报告。"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import sys
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--port',type=int,required=True)
parser.add_argument('--cert',type=Path,required=True)
parser.add_argument('--sdk',type=Path,required=True)
a=parser.parse_args()
assert not any(name.upper().startswith('PG') for name in os.environ),'默认模式探针不能继承PG配置'
import psycopg2
connection=None
try:
    connection=psycopg2.connect(host='localhost',port=a.port,user='reelkiln_probe',
        password=os.environ.pop('_REELKILN_NATIVE_PROBE_PASSWORD'),dbname='postgres',connect_timeout=5,
        sslmode='verify-full',sslrootcert=str(a.cert),options='-c statement_timeout=5000')
    assert connection.info.ssl_in_use
    parameters=connection.get_dsn_parameters()
    assert parameters['gssencmode'] in {'prefer','disable'},parameters['gssencmode']
    with connection.cursor() as cursor:
        cursor.execute('SELECT 6 * 7')
        assert cursor.fetchone()[0]==42
    spec=importlib.util.spec_from_file_location('native_runtime_evidence',Path(__file__).with_name('native_runtime_evidence.py'))
    helper=importlib.util.module_from_spec(spec);spec.loader.exec_module(helper)
    print(json.dumps({'ok':True,'gssencmode':parameters['gssencmode'],'tls_verify_full':True,'sql':True,
                      'scope':'未指定gssencmode，报告该构建实际默认值；显式TLS/SCRAM，不是企业GSS/SSPI认证验收',
                      'runtime':helper.verified_native_runtime(['psycopg2-binary'],[a.sdk])},ensure_ascii=False))
finally:
    if connection is not None:connection.close()
