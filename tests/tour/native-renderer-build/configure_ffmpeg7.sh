#!/usr/bin/bash
set -eu
exec "$FFMPEG7_SOURCE/configure" \
  --prefix="$FFMPEG7_PREFIX" \
  --arch=aarch64 --target-os=win32 --toolchain=msvc \
  --cc=cl.exe --ld=link.exe --ar=lib.exe \
  --enable-shared --disable-static --disable-programs \
  --disable-doc --disable-debug --disable-stripping \
  --disable-asm --disable-x86asm --disable-autodetect \
  --disable-network --disable-hwaccels --enable-w32threads
