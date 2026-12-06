#!/usr/bin/env python3
"""Assemble a Windows offline ZIP on a build machine, never on the target."""
import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import tarfile
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def export_commit(repo, commit, target):
    if not re.fullmatch(r'[0-9a-f]{40}', commit):
        raise ValueError('provide a full immutable Git commit SHA')
    git = ['git', '-C', str(repo)]
    if subprocess.check_output([*git, 'cat-file', '-t', commit], text=True).strip() != 'commit':
        raise ValueError('source must be a Git commit')
    target.mkdir()
    with tempfile.TemporaryFile() as spool:
        subprocess.run([*git, 'archive', '--format=tar', commit], stdout=spool, check=True)
        spool.seek(0)
        with tarfile.open(fileobj=spool) as archive:
            members = archive.getmembers()
            if any(not (member.isfile() or member.isdir()) or member.name.startswith('/')
                   or '..' in Path(member.name).parts for member in members):
                raise ValueError('unsafe entry in committed source')
            # Only regular files/directories and relative non-traversing names were accepted.
            archive.extractall(target, members=members)


NODE_ROOT = 'node-v22.23.4-win-x64'
NODE_SHA = 'cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20'
SQLITE_SHA = 'd279ce668f5714ce78798f8743b85474a057bf7d1d6284884244c2898572f6d9'
NATIVE = Path('node_modules/better-sqlite3/build/Release/better_sqlite3.node')


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def is_windows_x64_pe(blob, *, dll):
    if len(blob) < 64 or blob[:2] != b'MZ':
        return False
    offset, = struct.unpack_from('<I', blob, 60)
    if offset < 64 or len(blob) < offset + 26 or blob[offset:offset+4] != b'PE\0\0':
        return False
    machine, = struct.unpack_from('<H', blob, offset + 4)
    flags, magic = struct.unpack_from('<HH', blob, offset + 22)
    return machine == 0x8664 and magic == 0x20b and bool(flags & 2) and bool(flags & 0x2000) == dll


def copy_tree(source, target):
    if not source.is_dir() or source.is_symlink():
        raise ValueError('missing package directory or unexpected symbolic link')
    for directory, directories, files in os.walk(source):
        base = Path(directory)
        if base.name == 'node_modules' and '.bin' in directories:
            directories.remove('.bin')  # npm's build-machine executable shims are not runtime modules.
        if any((base / name).is_symlink() for name in [*directories, *files]):
            raise ValueError('unexpected symbolic link in packaged tree')
        for name in files:
            path = base / name
            if not path.is_file() or path.suffix.lower() in {'.node', '.exe', '.dll', '.so', '.dylib', '.jar'}:
                raise ValueError('unexpected native binary or game asset in packaged tree')
            dest = target / path.relative_to(source)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, dest)


def stage(node_zip, sqlite_tar, source, target, commit):
    dist = source / 'dist'
    if not (dist / 'cli/main.js').is_file():
        raise ValueError('missing compiled CLI')
    if sha(node_zip) != NODE_SHA or sha(sqlite_tar) != SQLITE_SHA:
        raise ValueError('Windows input SHA-256 mismatch')
    with zipfile.ZipFile(node_zip) as archive:
        node = archive.read(f'{NODE_ROOT}/node.exe')
        license_text = archive.read(f'{NODE_ROOT}/LICENSE')
    with tarfile.open(sqlite_tar, 'r:gz') as archive:
        member = archive.getmember('build/Release/better_sqlite3.node')
        if not member.isfile():
            raise ValueError('SQLite archive missing regular native addon')
        with archive.extractfile(member) as stream:
            native = stream.read()
    if not is_windows_x64_pe(node, dll=False) or not is_windows_x64_pe(native, dll=True):
        raise ValueError('Windows x64 PE executable/addon verification failed')
    lock = json.loads((source / 'package-lock.json').read_text())['packages']
    production = [(name, info) for name, info in lock.items() if name and not info.get('dev')]
    top_level = {name.split('/node_modules/')[0] for name, _ in production}
    for name, info in production:
        p = source / name / 'package.json'
        if json.loads(p.read_text()).get('version') != info['version']:
            raise ValueError(f'wrong locked dependency version: {name}')
    for name in sorted(top_level):
        copy_tree(source / name, target / name)
    manifest = target / 'node_modules/better-sqlite3/LICENSE'; manifest.stat()
    for child in sorted(dist.iterdir()):
        if child.is_dir() and child.name != 'web':
            copy_tree(child, target / 'dist' / child.name)
    binary = target / NATIVE
    binary.parent.mkdir(parents=True, exist_ok=True)
    binary.write_bytes(native)
    (target / 'node.exe').write_bytes(node)
    (target / 'NODE-LICENSE.txt').write_bytes(license_text)
    for name in ('package.json', 'package-lock.json'):
        shutil.copyfile(source / name, target / name)
    entry_dir = source / 'packaging/windows-offline'
    for name in ('launcher.mjs', 'Start offline test.cmd'):
        shutil.copyfile(entry_dir / name, target / name)
    # Git may export LF even on Windows. Normalize only the new CMD, hashing the shipped bytes.
    chinese_cmd = '开始离线测试.cmd'
    script = (entry_dir / chinese_cmd).read_bytes().decode('ascii')
    (target / chinese_cmd).write_bytes(script.replace('\r\n', '\n').replace('\n', '\r\n').encode('ascii'))
    shutil.copyfile(source / 'docs/user-testing/windows-offline.md', target / 'README.md')
    evidence = {
        'platform': 'win32-x64', 'node': '22.23.4', 'abi': 127, 'better-sqlite3': '11.8.1',
        'node_source': f'https://nodejs.org/dist/v22.23.4/{NODE_ROOT}.zip', 'node_archive_sha256': NODE_SHA,
        'sqlite_source': 'https://github.com/WiseLibs/better-sqlite3/releases/download/v11.8.1/better-sqlite3-v11.8.1-node-v127-win32-x64.tar.gz',
        'sqlite_archive_sha256': SQLITE_SHA, 'lock_sha256': sha(source / 'package-lock.json'), 'packages': len(production),
        'source_commit': commit, 'builder_node': '22.23.4', 'build': 'git archive; npm ci --ignore-scripts; npm run build; npm ci --omit=dev --ignore-scripts',
        'launcher_sha256': sha(target / 'launcher.mjs'), 'start_cmd_sha256': sha(target / 'Start offline test.cmd'),
        'start_cmd_zh_sha256': sha(target / '开始离线测试.cmd'),
        'dist_sha256': {p.relative_to(target).as_posix(): sha(p) for p in sorted((target / 'dist').rglob('*')) if p.is_file()},
        'node_exe_sha256': hashlib.sha256(node).hexdigest(), 'sqlite_node_sha256': hashlib.sha256(native).hexdigest(),
    }
    (target / 'BUILD-INFO.json').write_text(json.dumps(evidence, indent=2) + '\n')


def write_archive(target, spool):
    with zipfile.ZipFile(spool, 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=4) as archive:
        for path in sorted(target.rglob('*')):
            if path.is_file():
                archive.write(path, path.relative_to(target.parent))
    with zipfile.ZipFile(spool) as archive:
        if archive.testzip() is not None:
            raise ValueError('archive CRC verification failed')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('node-zip', 'sqlite-tar', 'output'):
        parser.add_argument('--' + name, type=Path, required=True)
    parser.add_argument('--commit', required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error('output must not already exist')
    if subprocess.check_output(['node', '--version'], text=True).strip() != 'v22.23.4':
        parser.error('build requires Node v22.23.4 on PATH')
    with tempfile.TemporaryDirectory(prefix='fec-win-pack-') as temporary:
        source = Path(temporary) / 'source'
        export_commit(ROOT, args.commit, source)
        if (source / 'dist').exists() or (source / 'node_modules').exists():
            raise ValueError('committed tree must not include dist or node_modules')
        if sha(args.node_zip) != NODE_SHA or sha(args.sqlite_tar) != SQLITE_SHA:
            raise ValueError('Windows input SHA-256 mismatch')
        subprocess.run(['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], cwd=source, check=True)
        subprocess.run(['npm', 'run', 'build'], cwd=source, check=True)
        subprocess.run(['npm', 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], cwd=source, check=True)
        target = Path(temporary) / 'FurEverCraft-offline-win-x64'
        target.mkdir()
        stage(args.node_zip, args.sqlite_tar, source, target, args.commit)
        # First assemble to a fresh file and verify the actual archive before publishing it.
        spool = Path(temporary) / 'package.zip'
        write_archive(target, spool)
        with args.output.open('xb') as output, spool.open('rb') as stream:
            shutil.copyfileobj(stream, output)
    print(f'{sha(args.output)}  {args.output.name}')


if __name__ == '__main__':
    main()
