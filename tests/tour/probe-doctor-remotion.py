"""只调用原 doctor 的 Remotion 深检，不调用 gateway 或生产 job。"""
import json
import os
from pathlib import Path
import sys
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, str(Path(os.environ['VIDEOCLAW_ENGINE']) / 'tools'))
import doctor
try:
    result = doctor.check_remotion(True)
except Exception as error:
    result = {'ok': False, 'exception': type(error).__name__, 'detail': str(error)}
print(json.dumps(result, ensure_ascii=False))
