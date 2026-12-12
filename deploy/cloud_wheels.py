"""Stage the locked CPython 3.13 Linux wheels, reusing verified remote files.

The remote cache only needs the Python standard library. The lock travels with
the code bundle, independently of this workstation's Python and architecture.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor


LOCK = Path(__file__).with_name('cloud-wheels.txt')
WHEEL = re.compile(
    r'([a-z0-9-]+)(?:\[[a-z,]+\])?==([\w.]+) --hash=sha256:([a-f0-9]{64})'
    r'\s+# ([a-f0-9]{2}/[a-f0-9]{2}/[a-f0-9]{60}/([\w.-]+\.whl))'
)


def read_lock(path=LOCK):
    files = {}
    names = set()
    for line, entry in enumerate(path.read_text(encoding='utf-8').splitlines(), 1):
        if not entry or entry.startswith('#'):
            continue
        match = WHEEL.fullmatch(entry)
        if not match:
            raise ValueError(f'Invalid wheel lock at {path.name}:{line}')
        name, version, digest, source, filename = match.groups()
        if name in names or not filename.lower().startswith(name.replace('-', '_') + '-' + version + '-'):
            raise ValueError(f'Conflicting wheel lock at {path.name}:{line}')
        names.add(name)
        files[filename] = (digest, source)
    if not files:
        raise ValueError('Empty cloud wheel lock')
    return files


def matches(path, digest):
    if path.is_symlink() or not path.is_file():
        return False
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest() == digest


def prepare_remote(cache, files, stage=None):
    """Probe or finalize a content-addressed cache under the deployment lock."""
    cache.mkdir(parents=True, exist_ok=True)
    if stage is None:
        return [name for name, (digest, _) in files.items() if not matches(cache / digest, digest)]

    stage.mkdir(exist_ok=True)
    if stage.is_symlink() or stage.name != 'wheels' or stage.resolve() == cache.resolve():
        raise RuntimeError('Invalid cloud wheel staging path')
    # An interrupted build of the same commit can leave a partial set of links.
    for old in stage.iterdir():
        if old.suffix != '.whl':
            raise RuntimeError(f'Unexpected wheel staging entry: {old.name}')
        old.unlink()
    for name, (digest, _) in files.items():
        wheel = cache / digest
        incoming = cache / (digest + '.part')
        if not matches(wheel, digest):
            if not matches(incoming, digest):
                raise RuntimeError(f'Missing or invalid wheel: {name}')
            incoming.replace(wheel)
        os.link(wheel, stage / name)


def fetch_wheel(client, cache, name, item):
    digest, source = item
    target = cache / name
    if matches(target, digest):
        return target
    with tempfile.TemporaryDirectory(dir=cache) as tmp:
        download = Path(tmp) / name
        with client.stream('GET', 'https://files.pythonhosted.org/packages/' + source) as response:
            response.raise_for_status()
            with download.open('wb') as output:
                for block in response.iter_bytes():
                    output.write(block)
        if not matches(download, digest):
            raise RuntimeError(f'Wheel download checksum mismatch: {name}')
        download.replace(target)
    return target


def stage_cloud_wheels(command, sftp, build, remote_cache, local_cache):
    """Send only the missing wheels. A cache hit requires no PyPI connection."""
    import httpx
    files = read_lock()
    tool = ['python3', build + '/deploy/cloud_wheels.py', remote_cache]
    missing = json.loads(command(shlex.join(tool)))
    sent = 0
    if missing:
        local_cache.mkdir(parents=True, exist_ok=True)
        with httpx.Client(timeout=60, transport=httpx.HTTPTransport(retries=2)) as client, ThreadPoolExecutor(6) as pool:
            jobs = {name: pool.submit(fetch_wheel, client, local_cache, name, files[name]) for name in missing}
            for name, job in jobs.items():
                path = job.result()
                sftp.put(str(path), remote_cache + '/' + files[name][0] + '.part')
                sent += path.stat().st_size
    command(shlex.join([*tool, build + '/wheels']))
    return {'locked': len(files), 'uploaded': len(missing), 'uploaded_bytes': sent}


if __name__ == '__main__':
    print(json.dumps(prepare_remote(Path(sys.argv[1]), read_lock(), Path(sys.argv[2]) if len(sys.argv) > 2 else None)))
