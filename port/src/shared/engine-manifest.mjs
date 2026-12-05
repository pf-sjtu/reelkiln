// 引擎启动与打包共用的兼容性规则，避免‘包能生成但运行时必拒绝’。
export const MIN_PLAN_FREE_ENGINE_APP_VERSION = "0.0.11";
export function compareEngineVersions(a, b) {
  const parse = (v) => {
    const m = /^v?(\d+(?:\.\d+)*)(?:-(.+))?$/.exec(String(v).trim());
    return m ? { core: m[1].split('.').map(Number), pre: m[2] ?? null } : null;
  };
  const pa=parse(a), pb=parse(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  for (let i=0; i<Math.max(pa.core.length,pb.core.length); i++) {
    const d=(pa.core[i]??0)-(pb.core[i]??0); if(d!==0)return d;
  }
  if(pa.pre===pb.pre)return 0;
  if(pa.pre===null)return 1;
  if(pb.pre===null)return -1;
  return pa.pre<pb.pre?-1:1;
}
export function engineManifestCompatibility(manifest, appVersion) {
  if(!manifest || typeof manifest!=='object' || Array.isArray(manifest))return {compatible:false,reason:'engine manifest is not an object'};
  if(typeof manifest.version!=='string' || !manifest.version.trim())return {compatible:false,reason:'engine manifest has no version'};
  if(typeof manifest.minAppVersion!=='string' || !manifest.minAppVersion.trim())return {compatible:false,reason:'engine manifest has no minAppVersion'};
  const re=/^v?\d+(?:\.\d+)*(?:-[A-Za-z0-9.-]+)?$/;
  if(!re.test(manifest.minAppVersion)||typeof appVersion!=='string'||!re.test(appVersion))return {compatible:false,reason:'engine manifest has an invalid app version'};
  if(compareEngineVersions(manifest.minAppVersion,MIN_PLAN_FREE_ENGINE_APP_VERSION)<0)return {compatible:false,reason:`engine ${manifest.version} predates the plan-free contract epoch`};
  if(compareEngineVersions(appVersion,manifest.minAppVersion)<0)return {compatible:false,reason:`engine ${manifest.version} requires app ${manifest.minAppVersion} or newer`};
  return {compatible:true,manifest};
}
