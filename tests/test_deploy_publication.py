"""Local fault simulations for the cloud publisher. No SSH or Docker required."""
from contextlib import nullcontext
import io
import json
from pathlib import Path
import shlex
import sys
from types import SimpleNamespace

import pytest

from deploy import deploy_cloud as cloud


def test_all_preparation_runs_inside_connection_lock(monkeypatch):
    owned = set()
    attempts = []
    revision = 'a' * 40

    def check_output(args, **kwargs):
        return '' if args[1] == 'status' else revision

    def open_channel(script, timeout):
        assert cloud.BASE + '/.deploy.lock' in script
        assert 'LOCK_NB' in script
        compile(shlex.split(script)[-2], '<lock holder>', 'exec')
        output = io.StringIO('BUSY\n' if owned else 'LOCKED\n')
        channel = SimpleNamespace(closed=False, exit_status_ready=lambda: False)

        def close():
            channel.closed = True
            owned.discard(id(channel))

        channel.close = close
        output.channel = channel
        if not owned:
            owned.add(id(channel))
        return SimpleNamespace(close=close), output, io.StringIO()

    ssh = SimpleNamespace(exec_command=open_channel)

    def prepare(args, commit, connection, check):
        nonlocal revision
        check()
        attempts.append(commit)
        if len(attempts) == 1:
            for revision in ('a' * 40, 'b' * 40):
                monkeypatch.setattr(sys, 'argv', ['deploy_cloud.py', '--domain', 'other.example.org'])
                with pytest.raises(RuntimeError, match='already in progress'):
                    cloud.main()
            assert len(attempts) == 1
            check()
            raise KeyboardInterrupt

    monkeypatch.setattr(sys, 'argv', ['deploy_cloud.py'])
    monkeypatch.setattr(cloud.subprocess, 'check_output', check_output)
    monkeypatch.setattr(cloud, 'connect', lambda: nullcontext(ssh))
    monkeypatch.setattr(cloud, 'deploy_release', prepare)
    with pytest.raises(KeyboardInterrupt):
        cloud.main()
    assert not owned
    cloud.main()
    assert attempts == ['a' * 40, 'b' * 40]
    assert not owned


class Publication:
    previous = cloud.BASE + '/releases/old'
    current = previous
    release = cloud.BASE + '/releases/' + 'a' * 10
    recovery = 'b' * 40
    backup = '/data/backups/pre-deploy-' + recovery + '.ompdb'
    image = 'sha256:target'
    domain = 'one.example.org'
    rotations = 0
    connected = True

    def __init__(self, fail_at, disconnect):
        self.fail_at = fail_at
        self.disconnect = disconnect
        self.journal = {
            'metadata': {'release': self.release, 'previous_release': self.previous, 'commit': 'a'*40,
                         'images': {'api': self.image}, 'backup': self.backup, 'domains': [self.domain]},
            'build': {'commit': 'a' * 10},
            'recovery_id': self.recovery,
        }
        prior = json.dumps({'release': self.previous, 'backup': 'old.ompdb'})
        self.files = {
            self.release + '/deployment.before.json': prior,
            cloud.DEPLOYMENT_RECORD: prior,
            cloud.PUBLICATION_JOURNAL: json.dumps(self.journal),
        }

    def file(self, path, mode):
        if not self.connected:
            raise ConnectionError
        return io.StringIO(self.files[path])

    def write(self, path, value):
        self.files[path] = value

    def lose_reply(self, stage):
        if self.fail_at == stage:
            self.fail_at = None
            self.connected = not self.disconnect
            raise TimeoutError

    def command(self, cmd):
        if not self.connected:
            raise ConnectionError
        args = shlex.split(cmd)
        if cmd.startswith('docker inspect'):
            return '\n'.join([self.image + ' true'] * 3)
        if cmd.endswith('cat /app/web/dist/version.json'):
            return json.dumps(self.journal['build'])
        if 'OMP_DOMAIN_ALIASES' in cmd:
            return json.dumps([self.domain, ''])
        if cmd.startswith('docker cp'):
            return ''
        if cmd.startswith('readlink'):
            return self.current
        if cmd.startswith('ln -sfn'):
            self.current = args[2]
            self.lose_reply('link')
        elif cmd.startswith('mv -Tf'):
            self.files[args[-1]] = self.files.pop(args[-2])
            self.lose_reply('metadata')
        elif cmd.startswith('docker exec') and args[-1] == self.recovery:
            if args[-2] == 'complete':
                assert self.current == self.release
                assert json.loads(self.files[cloud.DEPLOYMENT_RECORD])['backup'] == self.backup
                self.rotations += 1
                self.lose_reply('rotation')
            else:
                assert args[-2] == 'status'
            return json.dumps({'backup': self.backup, 'current': self.rotations > 0,
                               'pending': False, 'removed': ['old.ompdb']})
        elif cmd.startswith('rm -f'):
            assert self.rotations == 1
            del self.files[args[-1]]
        else:
            pytest.fail(cmd)

    def finish(self):
        journal = cloud.read_record(self, cloud.PUBLICATION_JOURNAL)
        return cloud.finish_publication(self, self.command, self.write, journal)


@pytest.mark.parametrize('stage', ['link', 'metadata', 'rotation'])
@pytest.mark.parametrize('disconnect', [False, True])
def test_lost_rename_or_rotation_reply(stage, disconnect):
    publication = Publication(stage, disconnect)
    if disconnect:
        with pytest.raises(ConnectionError):
            publication.finish()
        assert cloud.PUBLICATION_JOURNAL in publication.files
        publication.connected = True
    result = publication.finish()
    assert result == {'backup': publication.backup, 'removed': ['old.ompdb']}
    assert publication.current == publication.release
    assert publication.rotations == 1
    assert cloud.PUBLICATION_JOURNAL not in publication.files
    assert json.loads(publication.files[cloud.DEPLOYMENT_RECORD]) == publication.journal['metadata']


def test_pending_publication_cannot_rotate_for_another_running_image():
    publication = Publication(None, False)
    publication.image = 'sha256:different'
    with pytest.raises(RuntimeError, match='running application'):
        publication.finish()
    assert publication.current == publication.previous
    assert publication.rotations == 0
    assert cloud.PUBLICATION_JOURNAL in publication.files


def test_pending_publication_requires_matching_domains_even_when_image_is_unchanged():
    publication = Publication(None, False)
    publication.domain = 'two.example.org'
    with pytest.raises(RuntimeError, match='site domains'):
        publication.finish()
    assert publication.current == publication.previous
    assert publication.rotations == 0


def test_interrupted_backup_retirement_keeps_a_verified_current(tmp_path, monkeypatch):
    if sys.platform == 'win32':
        # The backup helper runs only on Linux in the API container.
        monkeypatch.setitem(sys.modules, 'fcntl', SimpleNamespace(flock=lambda *args: None, LOCK_EX=1))
    from deploy import database_backup as backup
    if sys.platform == 'win32':
        monkeypatch.setattr(backup, 'write_json', lambda path, data: path.write_text(json.dumps(data)))
        monkeypatch.setattr(backup, 'sync_directory', lambda path: None)
        monkeypatch.setattr(backup.os, 'fsync', lambda fd: None)
    monkeypatch.setattr(backup, 'rotation_transaction', nullcontext)
    monkeypatch.setattr(backup, 'export', lambda path: path.write_bytes(b'fake dump'))
    old, new = 'a' * 40, 'b' * 40
    run = lambda action, release: backup.deployment_backup(tmp_path, action, release)
    old_path = Path(run('prepare', old)['backup'])
    run('complete', old)
    new_path = Path(run('prepare', new)['backup'])
    original = Path.unlink

    def interrupt(path, *args, **kwargs):
        original(path, *args, **kwargs)
        if path == old_path:
            raise OSError('interrupted')

    with monkeypatch.context() as point:
        point.setattr(Path, 'unlink', interrupt)
        with pytest.raises(OSError, match='interrupted'):
            run('complete', new)
    state = run('status', new)
    assert state['current'] and state['pending'] and new_path.exists() and not old_path.exists()
    assert run('complete', new)['removed'] == [old_path.name]
    assert not run('status', new)['pending']
    new_path.write_bytes(b'changed')
    with pytest.raises(ValueError, match='校验失败'):
        run('status', new)
