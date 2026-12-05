// 真实Python/FS、模拟Popen命令边界；不能冒充原生渲染或ARM进程验收。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { WIN_EXEC_PY } from "../src/main/engine/win-exec-shim";

test("固定引擎 Remotion 深检映射、参数原样和旁路边界", { timeout: 30000 }, (t) => {
  try { execFileSync("python", ["--version"], { timeout: 5000, stdio: "pipe" }); }
  catch { t.skip("缺少Python，不能执行子进程适配协议测试"); return; }
  const root = mkdtempSync(join(tmpdir(), "win-remotion-中文 空格-"));
  const engine = join(root, "engine"); const node = join(engine, ".port-node", "node.exe");
  const cli = join(engine, "remotion", "node_modules", "@remotion", "cli", "remotion-cli.js");
  const target = join(engine, "remotion", "node_modules", ".bin", "remotion");
  for (const path of [node, cli, target]) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "fixture"); }
  const module = join(root, "hook.py");
  writeFileSync(module, WIN_EXEC_PY.replace('if sys.platform == "win32":', "if True:"));
  const script = join(root, "probe.py");
  writeFileSync(script, `import json,os,sys,subprocess,shutil\nsys.stdout.reconfigure(encoding='utf-8',errors='replace')\nengine,node,cli,target,hook=sys.argv[1:]\nsys.prefix=os.path.join(engine,'.venv')\nos.environ['VIDEOCLAW_ENGINE']=os.path.join(engine,'foreign-engine')\ncalls=[]\ndef capture(self,args,*a,**kw):\n    self._child_created=False\n    calls.append({'args':list(args) if isinstance(args,(list,tuple)) else args,'shell':kw.get('shell',False),'executable':kw.get('executable')})\nsubprocess.Popen.__init__=capture\nexec(compile(open(hook,encoding='utf-8').read(),hook,'exec'),{})\nprops='--props={"title":"用户 & b | 100% ^x","p":"C:/x y"}'\nsubprocess.Popen([target,'versions',props])\nsubprocess.Popen([target,'versions'],shell=True)\nsubprocess.Popen([target,'versions'],executable=node)\nsubprocess.Popen([os.path.join(engine,'foreign-engine','remotion','node_modules','.bin','remotion'),'versions'])\nsubprocess.Popen(['remotion','versions'])\nsubprocess.Popen([os.path.join('remotion','node_modules','.bin','remotion'),'versions'])\nsubprocess.Popen([target,'versions'],0)\nos.remove(node)\nsubprocess.Popen([target,'versions'])\nopen(node,'w').close()\nos.remove(cli)\nsubprocess.Popen([target,'versions'])\nprint(json.dumps({'calls':calls,'props':props},ensure_ascii=False))\n`);
  try {
    const output = execFileSync("python", [script, engine, node, cli, target, module], { encoding: "utf8", timeout: 20000, env: { ...process.env, PYTHONUTF8: "1" } });
    const data = JSON.parse(output.trim()); const calls = data.calls;
    assert.equal(calls.length, 9);
    assert.deepEqual(calls[0].args, [node, cli, "versions", data.props]);
    assert.equal(calls[0].shell, false);
    assert.deepEqual(calls[1].args, [target, "versions"]); assert.equal(calls[1].shell, true);
    assert.deepEqual(calls[2].args, [target, "versions"]); assert.equal(calls[2].executable, node);
    assert.notEqual(calls[3].args[0], node); assert.equal(calls[4].args[0], "remotion");
    assert.notEqual(calls[5].args[0], node);
    for (const index of [6,7,8]) assert.deepEqual(calls[index].args, [target,"versions"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
