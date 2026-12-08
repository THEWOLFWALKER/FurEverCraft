import importlib.util
import io
import json
import re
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
            source, target = base / 'source', base / '测试 带空格'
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
            # Export the launch sources through the same immutable Git rule as the builder.
            repo = base / 'fixture-repo'
            entries = repo / 'packaging/windows-offline'
            entries.mkdir(parents=True)
            for path in list(pack.HERE.glob('*.cmd')) + [pack.HERE / 'launcher.mjs']:
                (entries / path.name).write_bytes(path.read_bytes())
            def git(*args):
                return subprocess.check_output(['git', '-C', str(repo), *args], text=True).strip()
            git('init', '-q')
            git('-c', 'core.autocrlf=false', 'add', 'packaging')
            git('-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
            commit = git('rev-parse', 'HEAD')
            exported = base / 'exported'
            pack.export_commit(repo, commit, exported)
            (exported / 'packaging').rename(source / 'packaging')
            put('docs/user-testing/windows-offline.md', 'guide fixture')
            target.mkdir()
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
            entry = target / '开始离线测试.cmd'
            self.assertTrue(entry.is_file(), 'Chinese double-click entry must be staged')
            self.assertEqual(info['start_cmd_zh_sha256'], pack.sha(entry))
            # Parse this narrow CMD invocation contract, then execute its real staged JS target.
            # Linux does not execute CMD or the synthetic PE; Node below is the Linux test host.
            packaged = base / 'fixture.zip'
            pack.write_archive(target, packaged)
            with zipfile.ZipFile(packaged) as archive:
                info_zh = archive.getinfo(f'{target.name}/{entry.name}')
                self.assertTrue(info_zh.flag_bits & 0x800, 'ZIP must signal UTF-8 names')
                self.assertEqual(archive.read(info_zh), entry.read_bytes())
                self.assertIn(f'{target.name}/Start offline test.cmd', archive.namelist())
                self.assertEqual(json.loads(archive.read(f'{target.name}/BUILD-INFO.json')), info)
            raw_cmd = entry.read_bytes()
            self.assertTrue(raw_cmd.endswith(b'\r\n'))
            cmd = raw_cmd.decode('ascii').replace('\r\n', '\n')
            self.assertNotIn('\n', raw_cmd.replace(b'\r\n', b'').decode('ascii'), 'CMD must use CRLF consistently')
            self.assertNotIn('\r', cmd, 'CMD must not contain bare CR')
            launch = re.search(r'^"%~dp0node\.exe" "%~dp0(launcher\.mjs)" (--lang=zh)$', cmd, re.M)
            self.assertIsNotNone(launch)
            def run_menu(text, *, english=False):
                return subprocess.run(['node', str(target / launch[1]), *([] if english else [launch[2]])],
                                      input=text, cwd=base, timeout=8, capture_output=True, encoding='utf-8')
            exited = run_menu('\n')
            self.assertEqual(exited.returncode, 0)
            for label in ('自检', '回环', '只读诊断', '退出'):
                self.assertIn(label, exited.stdout)
            self.assertFalse((target / 'runs').exists())
            for text in ('', '9\n', ' 1 \n', '1\n2\n', '1 2\n'):
                self.assertEqual(run_menu(text).returncode, 0)
                self.assertFalse((target / 'runs').exists(), repr(text))
            english = run_menu('3\n', english=True)
            self.assertEqual(english.returncode, 0)
            self.assertIn('Read-only diagnostics', english.stdout)
            self.assertNotIn('只读诊断', english.stdout)
            self.assertFalse((target / 'runs').exists())
            preflight = run_menu('3\n')
            self.assertEqual(preflight.returncode, 1)
            self.assertIn('PLATFORM_MISMATCH', preflight.stdout)
            run, = (target / 'runs').iterdir()
            report, = run.iterdir()
            self.assertEqual(report.name, 'report.log')
            self.assertIn('PLATFORM_MISMATCH', report.read_text())
            self.assertNotIn('START_', report.read_text())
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
