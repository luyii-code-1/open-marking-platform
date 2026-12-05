"""Use the local operator's provisioned SSH identity in every worktree."""
import json
import os
from pathlib import Path
import sys

import paramiko


def access_directory():
    if os.name == 'nt':
        local = os.environ.get('LOCALAPPDATA')
        if local:
            return Path(local) / 'OpenMarkingPlatform' / 'Deployment'
    config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
    return config / 'openmarkingplatform' / 'deployment'


def connect():
    private = os.getenv('OMP_DEPLOY_ACCESS_DIR')
    if private:
        sys.path.insert(0, private)
        try:
            from secure_access import connect as authenticated_connect
            return authenticated_connect()[0]
        finally:
            sys.path.remove(private)

    client = paramiko.SSHClient()
    try:
        if host := os.getenv('OMP_DEPLOY_HOST'):
            client.load_system_host_keys()
            client.connect(host, port=int(os.getenv('OMP_DEPLOY_PORT', '22')),
                           username=os.environ['OMP_DEPLOY_USER'], key_filename=os.getenv('OMP_DEPLOY_KEY'),
                           password=os.getenv('OMP_DEPLOY_PASSWORD'), timeout=20, auth_timeout=20)
        else:
            directory = access_directory()
            profile = directory / 'ssh-access.json'
            if not profile.is_file():
                raise RuntimeError(f'Provision an SSH deployment profile at {profile} or set OMP_DEPLOY_HOST.')
            settings = json.loads(profile.read_text(encoding='utf-8-sig'))
            key_file = Path(settings['key_file']).expanduser()
            client.load_host_keys(str(directory / 'production_known_hosts'))
            client.connect(settings['host'], port=int(settings.get('port', 22)), username=settings['username'],
                           key_filename=str(directory / key_file), look_for_keys=False, allow_agent=False,
                           timeout=20, auth_timeout=20)
    except Exception:
        client.close()
        raise
    return client
