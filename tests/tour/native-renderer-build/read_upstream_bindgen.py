from pathlib import Path
import hashlib
import tarfile
import sys
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
out=Path(__file__).resolve().parent
archive=out/'ffmpeg-sys-next-7.1.0.crate'
with tarfile.open(archive) as source:
    data=source.extractfile('ffmpeg-sys-next-7.1.0/build.rs').read()
(out/'upstream-ffmpeg-sys-build.rs').write_bytes(data)
print('上游7.1.0 crate SHA256：'+hashlib.sha256(archive.read_bytes()).hexdigest())
