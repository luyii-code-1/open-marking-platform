"""Keep the installer selected by each scanner client's release manifest."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re


PACKAGE = re.compile(r'OMP-Scanner-(?:Plugin-|Bridge-|Electron-)?[0-9][A-Za-z0-9.+-]*-win-x64-Setup\.exe', re.I)


@contextmanager
def release_lock(root):
    with (root / '.release.lock').open('a+b') as lock:
        if os.name == 'nt':
            import msvcrt
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def current_package(directory):
    manifest = directory / 'release.json'
    if not manifest.is_file():
        return None
    if manifest.is_symlink():
        raise ValueError(f'Unexpected release manifest link: {manifest}')
    release = json.loads(manifest.read_text(encoding='utf-8'))
    name = release['file']
    if not isinstance(name, str) or Path(name).name != name or not name.lower().endswith('.exe'):
        raise ValueError(f'Invalid installer filename in {manifest}')
    current = directory / name
    if current.is_symlink() or not current.is_file() or current.stat().st_size != release['size']:
        raise ValueError(f'Current installer missing or incomplete: {current}')
    with current.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != release['sha256']:
            raise ValueError(f'Current installer hash mismatch: {current}')
    return current


def remove_old_installers(current):
    removed = []
    reclaimed = 0
    for path in sorted(current.parent.iterdir()):
        if path == current or not PACKAGE.fullmatch(path.name) or path.is_symlink() or not path.is_file():
            continue
        size = path.stat().st_size
        path.unlink()
        removed.append(path.name)
        reclaimed += size
    return removed, reclaimed


def prune(root):
    if root.is_symlink():
        raise ValueError(f'Unexpected distribution directory link: {root}')
    if not root.is_dir():
        return {'kept': [], 'removed': [], 'bytes_reclaimed': 0}
    with release_lock(root):
        directories = (root, root / 'plugin')
        if any(directory.is_symlink() for directory in directories):
            raise ValueError('Unexpected installer variant directory link')
        packages = [current_package(directory) for directory in directories]
        result = {'kept': [], 'removed': [], 'bytes_reclaimed': 0}
        for current in filter(None, packages):
            removed, reclaimed = remove_old_installers(current)
            result['kept'].append(current.name)
            result['removed'].extend(removed)
            result['bytes_reclaimed'] += reclaimed
        legacy_electron = root / 'electron'
        if legacy_electron.is_symlink():
            raise ValueError('Unexpected installer variant directory link')
        if legacy_electron.is_dir():
            for path in sorted(legacy_electron.iterdir()):
                if path.is_symlink() or not path.is_file():
                    continue
                if PACKAGE.fullmatch(path.name) or path.name == 'release.json':
                    size = path.stat().st_size
                    path.unlink()
                    result['removed'].append(f'electron/{path.name}')
                    result['bytes_reclaimed'] += size
            try:
                legacy_electron.rmdir()
            except OSError:
                pass
    return result


if __name__ == '__main__':
    data = Path(os.environ.get('OMP_DATA', '/data'))
    root = Path(os.environ.get('OMP_SCANNER_DISTRIBUTION', data / 'scanner-distribution'))
    print(json.dumps(prune(root), ensure_ascii=False))
