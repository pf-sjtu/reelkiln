"""只校验保存的原生渲染配方/实测报告；不编译、联网或重跑渲染。"""
import hashlib
import json
from pathlib import Path
import sys
import unittest
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
ROOT=Path(__file__).resolve().parents[2]
class NativeRendererRecipe(unittest.TestCase):
    def test_recipe_hashes_and_no_binaries(self):
        folder=ROOT/'tests/tour/native-renderer-build'
        meta=json.loads((folder/'case-manifest.json').read_text(encoding='utf-8'))
        self.assertEqual(meta['preparedBy'],'reelkiln.native-renderer-recipe')
        for item in meta['files']:
            with self.subTest(path=item['path']):
                p=folder/item['path'];self.assertEqual(hashlib.sha256(p.read_bytes()).hexdigest(),item['sha256'])
                self.assertNotIn(p.suffix.lower(),{'.exe','.dll','.lib','.whl','.crate','.zip'})
        self.assertEqual(hashlib.sha256((folder/'Cargo.lock').read_bytes()).hexdigest(),meta['cargo_lock_sha256'])
    def test_sdk_coff_and_matching_build(self):
        data=json.loads((ROOT/'tests/tour/remotion-native-sdk-arm64-audit.json').read_text(encoding='utf-8'))
        self.assertTrue(data['ok']);self.assertTrue(data['same_build_inputs_verified']);self.assertFalse(data['render_passed'])
        self.assertEqual(len(data['import_libraries']),7)
        for library in data['import_libraries'].values():self.assertEqual(library['machines'],['0xaa64'])
        self.assertEqual(len(data['files']),152)
    def test_real_render_is_not_full_application(self):
        data=json.loads((ROOT/'tests/tour/remotion-native-render-arm64-audit.json').read_text(encoding='utf-8'))
        self.assertTrue(data['ok']);self.assertTrue(data['render_smoke_passed']);self.assertFalse(data['full_application_ok'])
        self.assertEqual(data['render']['node_arch'],'arm64')
        self.assertEqual(data['decoded_video']['frames'],12);self.assertTrue(data['decoded_video']['different_frames'])
        self.assertGreater(data['decoded_audio']['rms'],0.001)
        streams=data['media']['streams'];self.assertTrue(any(x['codec_name']=='h264' for x in streams))
        self.assertTrue(any(x['codec_name']=='aac' and x['profile']=='LC' for x in streams))
        self.assertEqual(data['render']['compatibility']['aacEncoder'],'aac')
        self.assertFalse(data['security_audit_performed']);self.assertFalse(data['redistribution_approval_performed'])

    def test_product_entry_scope_and_real_audio_video(self):
        data=json.loads((ROOT/'tests/tour/remotion-product-entry-arm64-audit.json').read_text(encoding='utf-8'))
        self.assertTrue(data['ok']);self.assertFalse(data['full_application_ok']);self.assertEqual(data['paid_calls'],0)
        self.assertEqual({x['kind'] for x in data['records']},{'direct-cli','npx','worker-python-npx'})
        for entry in data['records']:
            self.assertGreater(entry['audioRms'],0.001);self.assertTrue(entry['differentFrames'])
            self.assertTrue(any(s['codec']=='h264' and s['frames']=='12' for s in entry['streams']))
            self.assertTrue(any(s['codec']=='aac' and s['profile']=='LC' for s in entry['streams']))
    def test_packaged_default_discovery_is_not_full_app(self):
        data=json.loads((ROOT/'tests/tour/remotion-packaged-defaults-arm64-audit.json').read_text(encoding='utf-8'))
        self.assertTrue(data['ok']);self.assertFalse(data['full_application_ok']);self.assertFalse(data['default_path_override_used'])
        self.assertTrue(data['cli']['ok']);self.assertEqual(data['native_resource_files'],14)
    def test_final_package_install_stops_only_at_account(self):
        data=json.loads((ROOT/'tests/tour/packaged-full-install-arm64-audit.json').read_text(encoding='utf-8'))
        self.assertFalse(data['ok']);self.assertFalse(data['full_application_ok']);self.assertEqual(data['paid_calls'],0)
        self.assertTrue(data['only_account_blocked']);self.assertEqual(data['workspace_not_ported'],[])
        self.assertTrue(data['doctor_deep']['ok']);self.assertEqual(data['steps'][-1]['failing'],[{'check':'gateway','detail':'no VIDEOCLAW_API_KEY (env or engine .env)','fix':'enter the key in the app (AccountModal) — bootstrap writes .env'}])
        self.assertIn('release-arm64-guards-final-smoke',data['packagedApp'].replace('\\','/'))
if __name__=='__main__':unittest.main(verbosity=2)
