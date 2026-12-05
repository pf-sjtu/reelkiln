"""汇总已发生的隔离安装/打包实测，不把局部通过提升为完整渲染通过。"""
import argparse
from datetime import datetime,timezone
import hashlib
import json
from pathlib import Path
import re
import sys
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
ROOT=Path(__file__).resolve().parents[2]
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--work',type=Path,default=ROOT/'tmp/arm64-engine-e2e')
p.add_argument('--smoke-log',type=Path,default=ROOT/'.pi/tasks/session-55720-55720/b47fb77a6.output')
p.add_argument('--regression-log',type=Path,default=ROOT/'.pi/tasks/session-55720-55720/b1f22f143.output')
p.add_argument('--output',type=Path,default=ROOT/'tests/tour/windows-arm64-install-app-audit.json')
a=p.parse_args()
load=lambda path:json.loads(path.read_text(encoding='utf-8'))
installed=load(a.work/'bootstrap-install-result.json');assert installed['ok']
packaged=load(a.work/'packaged-arm64-audit.json');assert packaged['ok']
renderer=load(a.work/'renderer-environment-result.json')
smoke_text=a.smoke_log.read_text(encoding='utf-8',errors='replace')
start=re.search(r'^\[\s*$',smoke_text,re.MULTILINE);assert start,'未找到实际smoke JSON'
smoke,_=json.JSONDecoder().raw_decode(smoke_text[start.start():]);assert smoke and all(row.get('ok') for row in smoke)
doctor_rows=[]
for line in (a.work/'doctor.stdout.log').read_text(encoding='utf-8').splitlines():
    try:doctor_rows.append(json.loads(line))
    except json.JSONDecodeError:pass
doctor=next(row for row in reversed(doctor_rows) if row.get('step')=='doctor')
local_failures=[row for row in doctor['failing'] if row['check']!='gateway']
assert not local_failures,local_failures
text=a.regression_log.read_text(encoding='utf-8',errors='replace')
counts={key:[int(n) for n in re.findall(r'^ℹ '+key+r' (\d+)',text,re.MULTILINE)] for key in ['tests','pass','fail','skipped']}
assert counts['tests'] and all(n==0 for n in counts['fail']),counts
profile=ROOT/'port/vendor/python-runtime/win32-arm64/profile.json'
report={'checked_at':datetime.now(timezone.utc).isoformat(),'target':'win32-arm64',
 'scope':'真实隔离安装+本地doctor+打包完整性/PE+GUI/IPC/SDK/SQLite；未包含视频渲染与登录后付费操作',
 'core_install_ok':True,'packaged_gui_ok':True,'full_application_ok':False,
 'profile_sha256':hashlib.sha256(profile.read_bytes()).hexdigest(),
 'installed':installed,'packaged_resource_audit':packaged,'packaged_smoke':smoke,'doctor':doctor,
 'regression_counts':counts,'renderer_environment':renderer,
 'remaining':['锁定Remotion4.0.505没有Windows ARM64原生compositor；现有FFmpeg8不能冒用7.1 ABI',
              '未配置真实gateway账户key，不能把doctor总体状态报告为ready',
              '尚未完成实际视频渲染、所有编解码/GPU/字体路径、NSIS/portable安装及更新回滚实机验收'],
 'security_audit_performed':False,'redistribution_approval_performed':False}
a.output.parent.mkdir(parents=True,exist_ok=True)
a.output.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
print('已汇总真实证据：'+str(a.output)+'；完整应用验收仍为False')
