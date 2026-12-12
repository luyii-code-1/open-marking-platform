import hashlib
import json
from pathlib import Path
import shlex
import shutil

import httpx
from packaging.requirements import Requirement
from packaging.tags import compatible_tags, cpython_tags
from packaging.utils import canonicalize_name, parse_wheel_filename
import pytest

from deploy import cloud_wheels as wheels


def test_linux_lock_covers_requirements_and_matches_target():
    platforms = [f'manylinux_2_{minor}_x86_64' for minor in range(5, 35)]
    tags = set(cpython_tags((3, 13), abis=['cp313'], platforms=platforms))
    tags.update(compatible_tags((3, 13), 'cp313', platforms=platforms))
    versions = {}
    for filename in wheels.read_lock():
        name, version, _, wheel_tags = parse_wheel_filename(filename)
        assert wheel_tags.intersection(tags), filename
        versions[name] = version
    entries = wheels.LOCK.read_text(encoding='utf-8').splitlines()
    locked = [Requirement(line.split()[0]) for line in entries if line and not line.startswith('#')]
    extras = {canonicalize_name(dep.name): dep.extras for dep in locked}
    requirements = wheels.LOCK.parents[1] / 'requirements.txt'
    for line in requirements.read_text(encoding='utf-8').splitlines():
        if not line or line.startswith('#'):
            continue
        dep = Requirement(line)
        if dep.marker and not dep.marker.evaluate({'sys_platform': 'linux'}):
            continue
        name = canonicalize_name(dep.name)
        assert versions[name] in dep.specifier
        assert dep.extras.issubset(extras[name])


def test_build_stages_only_verified_wheels_and_reuses_cache(tmp_path, monkeypatch):
    name = 'sample-1.0-py3-none-any.whl'
    content = b'test artifact'
    digest = hashlib.sha256(content).hexdigest()
    files = {name: (digest, 'sample')}
    build = tmp_path / 'build'
    build.mkdir()
    cache = tmp_path / 'remote'
    local = tmp_path / 'local'
    local.mkdir()
    (local / name).write_bytes(content)
    (local / 'old-1.0-py3-none-any.whl').write_bytes(b'stale')
    monkeypatch.setattr(wheels, 'read_lock', lambda: files)

    def command(value):
        _, _, root, *target = shlex.split(value)
        return json.dumps(wheels.prepare_remote(Path(root), files, Path(target[0]) if target else None))

    class SFTP:
        put = staticmethod(shutil.copyfile)

    def stage():
        stats = wheels.stage_cloud_wheels(command, SFTP(), str(build), str(cache), local)
        assert [p.name for p in (build / 'wheels').iterdir()] == [name]
        assert (build / 'wheels' / name).read_bytes() == content
        return stats['uploaded']

    assert stage() == 1
    (cache / 'stale').write_bytes(b'stale')
    (build / 'wheels' / 'old.whl').write_bytes(b'stale')
    assert stage() == 0
    (cache / digest).write_bytes(b'corrupt')
    assert stage() == 1
    (cache / digest).unlink()
    (cache / (digest + '.part')).write_bytes(b'truncated')
    with pytest.raises(RuntimeError, match='invalid wheel'):
        wheels.prepare_remote(cache, files, build / 'wheels')


def test_bad_download_cannot_replace_a_wheel(tmp_path):
    name = 'sample-1.0-py3-none-any.whl'
    transport = httpx.MockTransport(lambda request: httpx.Response(200, content=b'truncated'))
    with httpx.Client(transport=transport) as client, pytest.raises(RuntimeError, match='checksum mismatch'):
        wheels.fetch_wheel(client, tmp_path, name, ('0' * 64, name))
    assert not (tmp_path / name).exists()
