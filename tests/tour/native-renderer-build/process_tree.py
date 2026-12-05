"""Windows构建超时终止本次PID子树；清理失败留下阻断标记，禁止直接续编。"""
import json
import os
from pathlib import Path
import subprocess

class ProcessTreeCleanupError(RuntimeError):
    pass

def run_tree(args,*,timeout,state_dir=None,**kwargs):
    state=Path(state_dir) if state_dir else Path(__file__).resolve().parent
    marker=state/'process-tree-cleanup-failed.json'
    if marker.exists():
        raise ProcessTreeCleanupError('存在未核清理失败记录，先核PID/工作区再移除：'+str(marker))
    process=subprocess.Popen(args,**kwargs)
    try:
        code=process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        failure=None
        if os.name=='nt':
            taskkill=Path(os.environ.get('SystemRoot','C:/Windows'))/'System32/taskkill.exe'
            try:
                killed=subprocess.run([str(taskkill),'/PID',str(process.pid),'/T','/F'],capture_output=True,timeout=15,check=False)
                if killed.returncode!=0:failure='taskkill返回'+str(killed.returncode)
            except (OSError,subprocess.TimeoutExpired) as error:failure=type(error).__name__
        else:failure='本帮助器尚未证明POSIX子树清理'
        def record_failure(reason):
            state.mkdir(parents=True,exist_ok=True)
            marker.write_text(json.dumps({'pid':process.pid,'reason':reason,'status':'manual_process_tree_inspection_required'}),encoding='utf-8')
        if failure:record_failure(failure)
        try:
            if failure and process.poll() is None:process.kill()
            process.wait(timeout=10)
        except (OSError,subprocess.TimeoutExpired) as error:
            failure=failure or type(error).__name__;record_failure(failure)
        if failure:
            raise ProcessTreeCleanupError('父进程清理已尝试，但子树清理未证明；阻止重试：'+failure)
        raise
    return subprocess.CompletedProcess(args,code)
