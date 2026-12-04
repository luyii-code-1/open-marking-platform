"""Maintain a private, persistent back-to-origin credential on the deployment host."""
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile


def valid_token(value):
    if not re.fullmatch(r'[A-Za-z0-9_-]{32,128}', value):
        raise ValueError('Invalid CDN origin credential on the deployment host')
    return value


def initialize(base, active, domain):
    if not re.fullmatch(r'[a-z0-9-]+(?:\.[a-z0-9-]+)+', domain):
        raise ValueError('Invalid CDN credential hostname')
    directory = base / 'cdn-origin-credentials'
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink():
        raise ValueError('Unexpected CDN credential directory')
    directory.chmod(0o700)
    target = directory / domain
    if target.is_symlink():
        raise ValueError('Unexpected CDN credential path')
    if target.exists():
        target.chmod(0o600)
        valid_token(target.read_text().strip())
        return

    # First use after upgrade can follow a failed release whose credential has
    # already been configured at the CDN. Prefer the live matching deployment.
    candidates = sorted((base / 'releases').glob('*/.env'), key=lambda p: p.stat().st_mtime_ns, reverse=True)
    token = None
    for env in dict.fromkeys([active / '.env', *candidates]):
        if not env.is_file():
            continue
        values = dict(line.split('=', 1) for line in env.read_text().splitlines()
                      if line.startswith(('OMP_CDN_DOMAIN=', 'OMP_CDN_ORIGIN_TOKEN=')))
        if values.get('OMP_CDN_DOMAIN') == domain and values.get('OMP_CDN_ORIGIN_TOKEN'):
            token = valid_token(values['OMP_CDN_ORIGIN_TOKEN'])
            break
    if token is None:
        token = secrets.token_urlsafe(32)
    # Publish only a fully written secret. Concurrent publishers then read the
    # same winning file, without replacing an already distributed credential.
    stage = tempfile.NamedTemporaryFile(mode='w', dir=directory, delete=False)
    temporary = Path(stage.name)
    try:
        with stage:
            stage.write(token+'\n')
            stage.flush()
            os.fsync(stage.fileno())
        try:
            os.link(temporary, target)
        except FileExistsError:
            pass
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == '__main__':
    initialize(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3])
