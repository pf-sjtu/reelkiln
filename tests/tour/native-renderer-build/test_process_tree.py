import ctypes
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from process_tree import ProcessTreeCleanupError, run_tree
from unittest.mock import patch
sys.stdout.reconfigure(encoding='utf-8',errors='replace')


def alive(pid):
    kernel=ctypes.WinDLL('kernel32',use_last_error=True)
    kernel.OpenProcess.argtypes=[ctypes.c_ulong,ctypes.c_int,ctypes.c_ulong];kernel.OpenProcess.restype=ctypes.c_void_p
    kernel.WaitForSingleObject.argtypes=[ctypes.c_void_p,ctypes.c_ulong];kernel.WaitForSingleObject.restype=ctypes.c_ulong
    kernel.CloseHandle.argtypes=[ctypes.c_void_p]
    handle=kernel.OpenProcess(0x100000,False,pid)
    if not handle:return False
    try:return kernel.WaitForSingleObject(handle,0)==258
    finally:kernel.CloseHandle(handle)

class ProcessTreeTests(unittest.TestCase):
    def test_success(self):
        self.assertEqual(run_tree([sys.executable,'-c','pass'],timeout=5).returncode,0)
    @unittest.skipUnless(sys.platform=='win32','Windows进程树专测')
    def test_timeout_removes_child(self):
        with tempfile.TemporaryDirectory(prefix='ffmpeg-tree-') as folder:
            record=Path(folder)/'pids.json'
            with self.assertRaises(subprocess.TimeoutExpired):
                run_tree([sys.executable,__file__,'--spawn',str(record)],timeout=2,state_dir=folder,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            self.assertTrue(record.exists())
            for pid in json.loads(record.read_text()):self.assertFalse(alive(pid),pid)

    @unittest.skipUnless(sys.platform=='win32','Windows进程树专测')
    def test_cleanup_failure_blocks_retry(self):
        with tempfile.TemporaryDirectory(prefix='ffmpeg-cleanup-failure-') as folder:
            with patch('process_tree.subprocess.run',return_value=subprocess.CompletedProcess([],1)):
                with self.assertRaises(ProcessTreeCleanupError):
                    run_tree([sys.executable,__file__,'--sleep'],timeout=0.3,state_dir=folder)
            self.assertTrue((Path(folder)/'process-tree-cleanup-failed.json').exists())
            with patch('process_tree.subprocess.Popen') as spawn:
                with self.assertRaises(ProcessTreeCleanupError):
                    run_tree([sys.executable,'-c','pass'],timeout=1,state_dir=folder)
                spawn.assert_not_called()

if __name__=='__main__':
    if len(sys.argv)>1 and sys.argv[1]=='--sleep':time.sleep(60)
    elif len(sys.argv)>1 and sys.argv[1]=='--spawn':
        import os
        child=subprocess.Popen([sys.executable,__file__,'--sleep'])
        Path(sys.argv[2]).write_text(json.dumps([os.getpid(),child.pid]))
        time.sleep(60)
    else:unittest.main()
