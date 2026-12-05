// 固定原文字节随所有bundle发布；不能使用function.toString()，它会受esbuild标识符重命名影响。
export const REMOTION_PRELOAD_SOURCE = String.raw`(function preload(targetModule, require) {
  'use strict';
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  const fail = (message) => { throw new Error('原生 Remotion：' + message); };
  const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const owner = 'reelkiln.install-remotion-native';
  function plain(file, directory) {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())) fail('路径不是非链接普通文件/目录：' + file);
    return stat;
  }
  function tree(file, directory) {
    if (!path.isAbsolute(file)) fail('路径必须是绝对路径');
    if (file.split(/[\\/]/).some((part) => part === '.' || part === '..')) fail('路径不得含相对分段');
    const normalized = path.resolve(file);
    const anchor = path.parse(normalized).root;
    let current = anchor;
    const parts = normalized.slice(anchor.length).split(path.sep).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      plain(current, i < parts.length - 1 || directory);
    }
    return normalized;
  }
  function below(root, file) {
    const relative = path.relative(root, file);
    return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }
  function pe(bytes, label) {
    if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') fail('PE非法：' + label);
    const offset = bytes.readUInt32LE(60);
    if (offset < 64 || offset + 24 > bytes.length || bytes.toString('ascii', offset, offset + 4) !== 'PE\0\0' || bytes.readUInt16LE(offset + 4) !== 0xaa64) fail('不是原生ARM64：' + label);
  }
  function apply(force) {
    const bindingFile = process.env.VIDEOCLAW_PORT_REMOTION_BINDING;
    if (!bindingFile) return null;
    // npm/npx父进程、SDK及其他Node脚本不读取/加载Remotion，子CLI继承环境后再配置。
    if (!force && (!process.argv[1] || !/^(?:remotion(?:-cli)?)(?:\.js)?$/i.test(path.basename(process.argv[1])))) return null;
    const file = tree(bindingFile, false);
    const root = path.dirname(file);
    const binding = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (binding.schemaVersion !== 1 || binding.preparedBy !== owner || !hash(binding.profileSha256)
      || !Array.isArray(binding.files) || !Array.isArray(binding.rendererFiles)) fail('绑定格式非法');
    const engine = tree(binding.enginePath, true);
    const installRoot = path.join(engine, '.port-remotion');
    if (path.dirname(root) !== installRoot || !/^[a-f0-9]{64}$/.test(path.basename(root)) || path.basename(file) !== 'binding.json') fail('绑定不在受控引擎目录');
    const modules = tree(path.join(engine, 'remotion', 'node_modules'), true);
    const entry = tree(path.join(modules, '@remotion', 'cli', 'remotion-cli.js'), false);
    if (!force && fs.realpathSync(process.argv[1]) !== fs.realpathSync(entry)) return null;
    if (process.platform !== 'win32' || process.arch !== 'arm64') fail('只允许原生Windows ARM64 Node');
    const declaredDirs = new Set();
    const expected = new Map();
    for (const item of binding.files) {
      if (!item || typeof item.path !== 'string' || !hash(item.sha256) || item.path.includes('\\')
        || item.path.split('/').some((part) => !part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part))) fail('绑定文件路径/SHA非法');
      const target = path.resolve(root, ...item.path.split('/'));
      if (!below(root, target) || expected.has(item.path.toLowerCase())) fail('绑定文件越界/重复');
      expected.set(item.path.toLowerCase(), item);
      const parts = item.path.split('/');
      for (let i = 1; i < parts.length; i++) declaredDirs.add(parts.slice(0, i).join('/'));
      const bytes = fs.readFileSync(tree(target, false));
      if (sha(bytes) !== item.sha256) fail('安装文件SHA变化：' + item.path);
      if (/\.(exe|dll)$/i.test(item.path)) pe(bytes, item.path);
    }
    function walk(directory, prefix) {
      for (const name of fs.readdirSync(directory)) {
        const relative = prefix ? prefix + '/' + name : name;
        const full = path.join(directory, name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) fail('安装树含链接');
        if (stat.isDirectory()) { if (!declaredDirs.has(relative)) fail('未声明安装目录：' + relative); walk(full, relative); }
        else if (!stat.isFile() || (relative !== 'binding.json' && !expected.has(relative.toLowerCase()))) fail('未声明安装文件：' + relative);
      }
    }
    walk(root, '');
    if (sha(fs.readFileSync(path.join(root, 'profile.json'))) !== binding.profileSha256) fail('原生profile变化');
    const profile = JSON.parse(fs.readFileSync(path.join(root, 'profile.json'), 'utf8'));
    if (profile.rendererVersion !== '4.0.505' || profile.aacEncoder !== 'aac' || profile.targetId !== 'win32-arm64' || profile.status !== 'ready'
      || JSON.stringify(profile.rendererFiles) !== JSON.stringify(binding.rendererFiles) || !Array.isArray(profile.files)) fail('绑定与profile不符');
    for (const item of profile.files) {
      const relative = !item.path.includes('/') && item.path !== 'provenance.json' ? 'bin/' + item.path : item.path;
      if (!expected.has(relative.toLowerCase()) || expected.get(relative.toLowerCase()).sha256 !== item.sha256.toLowerCase()) fail('原生资源与profile字节不符');
    }
    const requiredRefs = ['@remotion/renderer/package.json', '@remotion/cli/package.json', '@remotion/cli/remotion-cli.js', '@remotion/renderer/dist/options/audio-codec.js', '@remotion/renderer/dist/options/browser-executable.js', '@remotion/renderer/dist/options/binaries-directory.js', '@remotion/renderer/dist/options/chrome-mode.js'];
    if (binding.rendererFiles.length !== requiredRefs.length || requiredRefs.some((name) => !binding.rendererFiles.some((item) => item.path === name))) fail('npm锁定引用不完整');
    const refs = new Map();
    for (const item of binding.rendererFiles) {
      if (!item || typeof item.path !== 'string' || !hash(item.sha256) || refs.has(item.path)) fail('npm引用非法');
      const target = path.resolve(modules, ...item.path.split('/'));
      if (!below(modules, target) || sha(fs.readFileSync(tree(target, false))) !== item.sha256) fail('锁定npm文件已改变：' + item.path);
      refs.set(item.path, target);
    }
    for (const pkg of ['@remotion/renderer/package.json', '@remotion/cli/package.json']) {
      if (!refs.has(pkg) || JSON.parse(fs.readFileSync(refs.get(pkg), 'utf8')).version !== '4.0.505') fail('Remotion版本不是4.0.505');
    }
    const browser = tree(binding.browser.path, false);
    const browserBytes = fs.readFileSync(browser);
    if (sha(browserBytes) !== binding.browser.sha256) fail('浏览器已改变，请重新验收');
    pe(browserBytes, browser);
    const binaries = tree(path.join(root, 'bin'), true);
    const required = ['remotion.exe', 'avcodec-61.dll', 'avformat-61.dll', 'avfilter-10.dll', 'avdevice-61.dll', 'avutil-59.dll', 'swresample-5.dll', 'swscale-8.dll', 'ffmpeg.exe', 'ffprobe.exe'];
    for (const name of required) if (!expected.has('bin/' + name)) fail('安装树缺少二进制：' + name);
    const option = (name, key, value) => {
      const relative = '@remotion/renderer/dist/options/' + name + '.js';
      if (!refs.has(relative)) fail('缺少锁定option：' + name);
      const object = require(refs.get(relative))[key];
      if (!object || typeof object.getValue !== 'function' || typeof object.setConfig !== 'function') fail('option接口漂移：' + name);
      const original = object.getValue;
      // 保留显式CLI/config优先级，但拒绝与本次已验证绑定冲突，绝不静默覆写用户设置。
      object.getValue = (args) => {
        const result = original(args);
        if (result.source !== 'default' && result.value !== value) fail('显式 ' + name + ' 配置与已验证运行时冲突');
        return result.source === 'default' ? { source: 'config', value } : result;
      };
    };
    option('binaries-directory', 'binariesDirectoryOption', binaries);
    option('browser-executable', 'browserExecutableOption', browser);
    option('chrome-mode', 'chromeModeOption', 'chrome-for-testing');
    const audioPath = '@remotion/renderer/dist/options/audio-codec.js';
    if (!refs.has(audioPath)) fail('缺少音频映射');
    const audio = require(refs.get(audioPath));
    const originalAudio = audio.mapAudioCodecToFfmpegAudioCodecName;
    if (typeof originalAudio !== 'function' || originalAudio('aac') !== 'libfdk_aac') fail('AAC映射接口漂移');
    audio.mapAudioCodecToFfmpegAudioCodecName = (codec) => codec === 'aac' ? 'aac' : originalAudio(codec);
    return { browserExecutable: browser, binariesDirectory: binaries, chromeMode: 'chrome-for-testing', aacEncoder: 'aac' };
  }
  let applied;
  const once = (force = false) => applied || (applied = apply(force));
  targetModule.exports = { apply: once };
  once(false);
})(module, require);
`;
