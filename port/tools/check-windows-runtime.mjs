// 与安装器/打包门禁复用同一校验器；不执行profile中的代码。
import { readProfile, digest } from '../src/shared/runtime-profile.mjs';
const [directory, engineDirectory] = process.argv.slice(2);
if (!directory) throw new Error('用法：node tools/check-windows-runtime.mjs <profile目录> [原版engine目录]');
const { profile, bytes } = readProfile(directory, engineDirectory ? { engineDirectory } : {});
console.log(JSON.stringify({ targetId: profile.targetId, pythonVersion: profile.pythonVersion, files: profile.files.length, profileSha256: digest(bytes) }));
