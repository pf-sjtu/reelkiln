"""只改隔离的锁定Rust依赖：外部7.1 SDK、ARM/MSVC探针、原生生成bindings；业务源码保留。"""
from pathlib import Path
import difflib
import hashlib
import json
import sys
import tarfile
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
OUT=Path(__file__).resolve().parent;ROOT=OUT.parents[1];SYS=ROOT/'tmp/rfs';WRAPPER=ROOT/'tmp/rff';COMPOSITOR=ROOT/'tmp/rm'
info=json.loads((OUT/'ffmpeg7-build-info.json').read_text(encoding='utf-8'))
assert info['compiled'] and info['target']=='aarch64-pc-windows-msvc'
PATCHES=OUT/'remotion-native-patches';PATCHES.mkdir(exist_ok=True)
records=[]

def patch(path,transform):
    pristine=PATCHES/(path.parent.name+'-'+path.name+'.original')
    if not pristine.exists():pristine.write_bytes(path.read_bytes())
    before=pristine.read_text(encoding='utf-8');after=transform(before)
    path.write_text(after,encoding='utf-8',newline='\n')
    (PATCHES/(pristine.name+'.patch')).write_text(''.join(difflib.unified_diff(before.splitlines(True),after.splitlines(True),fromfile=str(path),tofile=str(path))),encoding='utf-8',newline='\n')
    records.append({'path':str(path),'before_sha256':hashlib.sha256(pristine.read_bytes()).hexdigest(),'after_sha256':hashlib.sha256(path.read_bytes()).hexdigest()})

patch(COMPOSITOR/'Cargo.toml',lambda source:source.replace('ffmpeg-next = { git = "https://github.com/remotion-dev/rust-ffmpeg", rev = "4f47c49110f98566e7243bdcc8b762ec877d8584" }','ffmpeg-next = { path = "../rff" }'))
patch(WRAPPER/'Cargo.toml',lambda source:source.replace('rev = "e20f3b7d15db0386e1ab62cb107ca6bab0cd79ae"\n','').replace('git = "https://github.com/remotion-dev/rust-ffmpeg-sys"','path = "../rfs"'))
with tarfile.open(OUT/'ffmpeg-sys-next-7.1.0.crate') as archive:
    header=archive.extractfile('ffmpeg-sys-next-7.1.0/channel_layout_fixed.h').read()
(SYS/'channel_layout_fixed.h').write_bytes(header)
upstream=(OUT/'upstream-ffmpeg-sys-build.rs').read_text(encoding='utf-8')
bindgen=upstream[upstream.index('    let clang_includes = include_paths'):]
assert bindgen.rstrip().endswith('}')
bindgen=bindgen.rstrip()[:-1]
bindgen=bindgen.replace('.clang_args(clang_includes)', '.clang_args(clang_includes)\n        .clang_arg("--target=aarch64-pc-windows-msvc")\n        .clang_args(env::var("INCLUDE").unwrap().split(\';\').filter(|v| !v.is_empty()).map(|v| format!("-I{}", v)))')
bindgen=bindgen.replace('.header("channel_layout_fixed.h")','.header(PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("channel_layout_fixed.h").to_string_lossy())')
helpers='''
fn search_include(include_paths: &[PathBuf], header: &str) -> String {
    for dir in include_paths {
        let file = dir.join(header);
        if file.is_file() { return file.to_string_lossy().into_owned(); }
    }
    panic!("SDK header missing: {}", header);
}
fn maybe_search_include(include_paths: &[PathBuf], header: &str) -> Option<String> {
    include_paths.iter().map(|p| p.join(header)).find(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned())
}
fn generate_arm_bindings(include_paths: Vec<PathBuf>) {
    let ffmpeg_major_version = 7;
'''+bindgen+'\n}\n'

def patch_build(source):
    begin=source.index('    // Read zips/macos.gz')
    end=source.index('    println!("cargo:rustc-env=',begin)
    source=source[:begin]+'''    let target = env::var("TARGET").unwrap();
    println!("cargo:rerun-if-env-changed=FFMPEG_DIR");
    println!("cargo:rerun-if-env-changed=INCLUDE");
    println!("cargo:rerun-if-env-changed=LIBCLANG_PATH");
    println!("cargo:rerun-if-env-changed=CLANG_PATH");
    let ffmpeg_dir = if let Some(sdk) = env::var_os("FFMPEG_DIR") {
        assert_eq!(target, "aarch64-pc-windows-msvc", "local SDK branch is ARM64 MSVC only");
        let directory=PathBuf::from(sdk);
        assert!(directory.is_absolute() && (directory.join("lib/avcodec.lib").is_file() || directory.join("bin/avcodec.lib").is_file()));
        let header=std::fs::read_to_string(directory.join("include/libavcodec/version_major.h")).unwrap();
        let major=header.lines().find(|v| v.starts_with("#define LIBAVCODEC_VERSION_MAJOR ")).unwrap().split_whitespace().nth(2).unwrap();
        assert_eq!(major, "61", "7.1 wrapper cannot use FFmpeg8 ABI");
        directory
    } else {
        let manifest_dir=PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
        std::env::set_var("TARGET", get_zip_name().replace(".gz", ""));
        let input=File::open(manifest_dir.join("zips").join(get_zip_name())).unwrap();
        let mut decoder=GzDecoder::new(BufReader::new(input));
        let mut bytes=Vec::new();decoder.read_to_end(&mut bytes).unwrap();
        let destination=manifest_dir.join("extracted").join(&target);
        Archive::new(std::io::Cursor::new(bytes)).unpack(&destination).unwrap();
        destination.join("remotion")
    };
''' +source[end:]
    source=source.replace('ffmpeg_dir.join("lib").to_string_lossy()', '(if ffmpeg_dir.join("lib/avcodec.lib").is_file() { ffmpeg_dir.join("lib") } else { ffmpeg_dir.join("bin") }).to_string_lossy()')
    source=source.replace('    let mut compiler = cc::Build::new()', '    let compiler_tool = cc::Build::new()')
    source=source.replace('        .get_compiler()\n        .to_command();','        .get_compiler();\n    let mut compiler = compiler_tool.to_command();')
    source=source.replace('    if !compiler\n        .current_dir(&out_dir)\n        .arg("-o")\n        .arg(&executable)','    if compiler_tool.is_like_msvc() { compiler.arg(format!("/Fe{}", executable.display())); }\n    else { compiler.arg("-o").arg(&executable); }\n    if !compiler\n        .current_dir(&out_dir)')
    tail=source.rfind('}')
    source=source[:tail]+'    if env::var_os("FFMPEG_DIR").is_some() { generate_arm_bindings(include_paths); }\n'+source[tail:]
    return source+helpers
patch(SYS/'build.rs',patch_build)

def patch_lib(source):
    begin=source.index('include!(concat!(');end=source.index('));',begin)+3
    old=source[begin:end]
    return source[:begin]+'''#[cfg(all(target_os = "windows", target_arch = "aarch64", target_env = "msvc"))]
include!(concat!(env!("OUT_DIR"), "/bindings.rs"));
#[cfg(not(all(target_os = "windows", target_arch = "aarch64", target_env = "msvc")))]
'''+old+source[end:]
patch(SYS/'src/lib.rs',patch_lib)

def patch_logger(source):
    source=source.replace('use std::ffi::CString;', '#[cfg(not(all(target_os = "windows", target_env = "msvc")))]\nuse std::ffi::CString;')
    source=source.replace('pub unsafe fn make_log_message(', '#[cfg(not(all(target_os = "windows", target_env = "msvc")))]\npub unsafe fn make_log_message(')
    return source+'\n'+(OUT/'msvc_logger.rs.fragment').read_text(encoding='utf-8')
patch(WRAPPER/'src/util/log/mod.rs',patch_logger)
report={'scope':'原生compositor构建输入与补丁；尚未编译/功能验收','records':records,
 'bindings_recipe':'ffmpeg-sys-next7.1.0官方crate，使用相同0.70 bindgen与固定fork Callbacks；指定ARM64 MSVC+原生SDK7头文件；不是复制x64 bindings',
 'upstream_crate_sha256':hashlib.sha256((OUT/'ffmpeg-sys-next-7.1.0.crate').read_bytes()).hexdigest(),
 'compiled':False,'functional_validation_completed':False}
(OUT/'remotion-native-preparation.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
print('已持久化5个隔离补丁及原生bindings配方，尚未声明编译通过',flush=True)
