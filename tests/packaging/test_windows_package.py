import importlib.util
import io
import json
import struct
import subprocess
import tarfile
import zipfile
from unittest.mock import patch
import tempfile
import unittest
from pathlib import Path

module_path = Path(__file__).resolve().parents[2] / 'packaging/windows-offline/package.py'
spec = importlib.util.spec_from_file_location('offline_package', module_path)
pack = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pack)


def pe(machine, flags):
    blob = bytearray(256)
    blob[:2] = b'MZ'
    struct.pack_into('<I', blob, 60, 64)
    blob[64:68] = b'PE\0\0'
    struct.pack_into('<H', blob, 68, machine)
    struct.pack_into('<H', blob, 86, flags)
    struct.pack_into('<H', blob, 88, 0x20b)
    return bytes(blob)


class WindowsPackageTest(unittest.TestCase):
    def test_stage_copies_locked_runtime_and_records_payload_hashes(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            source, target = base / 'source', base / 'staged'
            node_zip, sqlite_tar = base / 'node.zip', base / 'sqlite.tgz'
            executable, addon = pe(0x8664, 2), pe(0x8664, 0x2002)
            with zipfile.ZipFile(node_zip, 'w') as archive:
                archive.writestr(f'{pack.NODE_ROOT}/node.exe', executable)
                archive.writestr(f'{pack.NODE_ROOT}/LICENSE', 'Node license fixture')
            with tarfile.open(sqlite_tar, 'w:gz') as archive:
                member = tarfile.TarInfo('build/Release/better_sqlite3.node')
                member.size = len(addon)
                archive.addfile(member, io.BytesIO(addon))

            def put(name, text):
                path = source / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text)

            put('package.json', '{}')
            sqlite_meta = { 'version': '11.8.1' }
            put('package-lock.json', json.dumps({'packages': {'': {}, 'node_modules/better-sqlite3': sqlite_meta, 'node_modules/dev-example': {'version': '1.0.0', 'dev': True}}}))
            put('node_modules/better-sqlite3/package.json', json.dumps(sqlite_meta))
            put('node_modules/better-sqlite3/LICENSE', 'SQLite license fixture')
            put('node_modules/dev-example/index.js', 'not packaged')
            put('dist/cli/main.js', 'CLI fixture')
            put('dist/web/index.html', 'not packaged')
            put('packaging/windows-offline/launcher.mjs', 'launcher fixture')
            put('packaging/windows-offline/Start offline test.cmd', 'menu fixture')
            put('docs/user-testing/windows-offline.md', 'guide fixture')
            target.mkdir()
            commit = 'a' * 40
            # Substitute only vendor pins; ZIP, tar, PE, lock and stage I/O are real.
            with patch.multiple(pack, NODE_SHA=pack.sha(node_zip), SQLITE_SHA=pack.sha(sqlite_tar)):
                wrong_version = base / 'wrong-version'
                wrong_version.mkdir()
                pack.stage(node_zip, sqlite_tar, source, target, commit)
                put('node_modules/better-sqlite3/package.json', '{"version":"0.0.0"}')
                with self.assertRaisesRegex(ValueError, 'wrong locked dependency version'):
                    pack.stage(node_zip, sqlite_tar, source, wrong_version, commit)
            info = json.loads((target / 'BUILD-INFO.json').read_text())
            self.assertEqual(info['source_commit'], commit)
            self.assertEqual(info['lock_sha256'], pack.sha(source / 'package-lock.json'))
            self.assertEqual(info['packages'], 1)
            self.assertEqual(info['launcher_sha256'], pack.sha(target / 'launcher.mjs'))
            self.assertEqual(info['start_cmd_sha256'], pack.sha(target / 'Start offline test.cmd'))
            self.assertEqual(info['dist_sha256'], {'dist/cli/main.js': pack.sha(target / 'dist/cli/main.js')})
            self.assertEqual((target / pack.NATIVE).read_bytes(), addon)
            self.assertEqual((target / 'node.exe').read_bytes(), executable)
            self.assertEqual((target / 'NODE-LICENSE.txt').read_text(), 'Node license fixture')
            self.assertEqual((target / 'README.md').read_text(), 'guide fixture')
            self.assertFalse((target / 'node_modules/dev-example').exists())
            self.assertFalse((target / 'dist/web').exists())

    def test_isolated_committed_export_ignores_dirty_source_and_local_dist(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = base / 'repo'
            repo.mkdir()
            def git(*args):
                return subprocess.check_output(['git', '-C', str(repo), *args], text=True).strip()
            git('init', '-q')
            (repo / 'source').write_text('committed')
            git('add', 'source')
            git('-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
            sha = git('rev-parse', 'HEAD')
            (repo / 'source').write_text('dirty')
            (repo / 'dist').mkdir()
            target = base / 'isolated'
            pack.export_commit(repo, sha, target)
            self.assertEqual((target / 'source').read_text(), 'committed')
            self.assertFalse((target / 'dist').exists())
            with self.assertRaises(ValueError):
                pack.export_commit(repo, 'HEAD', base / 'not-a-sha')

    def test_rejects_elf_and_windows_arm_or_wrong_kind(self):
        self.assertTrue(pack.is_windows_x64_pe(pe(0x8664, 2), dll=False))
        self.assertTrue(pack.is_windows_x64_pe(pe(0x8664, 0x2002), dll=True))
        self.assertFalse(pack.is_windows_x64_pe(pe(0x8664, 2), dll=True))
        self.assertFalse(pack.is_windows_x64_pe(pe(0xaa64, 2), dll=False))
        self.assertFalse(pack.is_windows_x64_pe(b'\x7fELF' + bytes(300), dll=True))


if __name__ == '__main__':
    unittest.main()
