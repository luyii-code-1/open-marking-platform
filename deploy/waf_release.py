"""Deployment probes for the WAF entry policy and challenge producer."""

import hashlib
import re
import shlex
import time
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id

PAGE = '/api/waf-pow/'
HEALTH = '/api/v1/health'
PASS_HEADER = 'X-OMP-PoW'
ASSET = re.compile(r'/api/waf-pow/assets/[A-Za-z0-9_-]+(?:\.worker-[A-Za-z0-9_-]+)?\.(?:css|js|wasm)\b')
TOKEN = re.compile(r'[A-Za-z0-9_-]{32}\Z')

_POOL_CHECK = """
import asyncio
from server.waf_pow import Pow

async def check():
    service = Pow.from_env()
    if service is None:
        raise SystemExit('PoW is disabled in the API container')
    try:
        print(*(await asyncio.gather(*(service.redis.llen(tier.pool_key) for tier in service.difficulties))))
    finally:
        await service.close()

asyncio.run(check())
"""


def wait_for_pow_pool(command, compose_prefix, timeout=45):
    """Wait for both tiers to have enough challenges for release checks."""
    probe = compose_prefix + 'exec -T -e OMP_POW_ENABLED=1 pow-pool ' + shlex.join(['python', '-c', _POOL_CHECK])
    deadline = time.monotonic() + timeout
    while True:
        counts = tuple(int(value) for value in command(probe, timeout=10).split())
        if len(counts) != 2:
            raise RuntimeError('Unexpected PoW producer readiness result')
        if min(counts) >= 4:
            return counts
        if time.monotonic() >= deadline:
            raise RuntimeError('PoW producer did not warm both challenge tiers')
        time.sleep(1)


def _public_health(http, url):
    deadline = time.monotonic() + 25
    while True:
        try:
            response = http.get(url + HEALTH, headers={'Accept': 'application/json'}, follow_redirects=False)
            if response.status_code not in (502, 503, 504) or time.monotonic() >= deadline:
                return response
        except httpx.TransportError:
            if time.monotonic() >= deadline:
                raise
        time.sleep(1)


def _verify_entry(http, url):
    response = http.get(url + '/', headers={'Accept': 'text/html'}, follow_redirects=False)
    target = urlsplit(response.headers.get('Location', ''))
    if response.status_code != 303 or target.path != PAGE or target.scheme or target.netloc:
        raise RuntimeError('Anonymous site navigation did not enter PoW')
    if 'no-store' not in response.headers.get('Cache-Control', ''):
        raise RuntimeError('Anonymous site redirect is cacheable')
    page = http.get(url + PAGE, follow_redirects=False).raise_for_status()
    if ('text/html' not in page.headers.get('Content-Type', '')
            or 'no-store' not in page.headers.get('Cache-Control', '')):
        raise RuntimeError('PoW verification document has incorrect response headers')
    scripts = set(ASSET.findall(page.text))
    if not scripts or not any(path.endswith('.js') for path in scripts):
        raise RuntimeError('PoW verification document is missing compiled scripts')
    checked = set()
    while scripts:
        path = scripts.pop()
        if path in checked:
            continue
        checked.add(path)
        asset = http.get(url + path, follow_redirects=False).raise_for_status()
        if path.endswith('.js'):
            if 'javascript' not in asset.headers.get('Content-Type', ''):
                raise RuntimeError('PoW verification script has incorrect MIME type')
            scripts.update(set(ASSET.findall(asset.text)) - checked)
    if not any(re.search(r'[.-]worker-', path) for path in checked):
        raise RuntimeError('PoW verification worker is missing')


def _solve(challenge):
    memory_kib = challenge['memory_kib']
    time_cost = challenge['time_cost']
    search_space = challenge['search_space']
    parallelism = challenge['parallelism']
    salt = bytes.fromhex(challenge['salt'])
    target = bytes.fromhex(challenge['target'])
    if (memory_kib != 32768 or time_cost != 2 or parallelism != 1
            or not 16 <= search_space <= 8192 or len(salt) != 16 or len(target) != 32):
        raise RuntimeError('Unexpected PoW challenge parameters')
    deadline = time.monotonic() + min(115, int(challenge['expires_in']) - 3)
    for candidate in range(search_space):
        if time.monotonic() >= deadline:
            raise RuntimeError('PoW smoke challenge exceeded its validity window')
        proof = Argon2id(salt=salt, length=32, iterations=time_cost, lanes=parallelism,
                         memory_cost=memory_kib).derive(candidate.to_bytes(4, 'big'))
        if hashlib.sha256(proof).digest() == target:
            return proof.hex()
    raise RuntimeError('PoW smoke challenge could not be solved')


def verify_pow(http, url):
    """Verify unauthenticated boundaries, then install an API pass in the HTTP client."""
    http.headers.pop(PASS_HEADER, None)
    public_health = _public_health(http, url)
    if (public_health.status_code != 401 or public_health.json().get('code') != 'pow_required'
            or 'no-store' not in public_health.headers.get('Cache-Control', '')):
        raise RuntimeError('Anonymous health API request did not receive a PoW challenge')
    _verify_entry(http, url)
    challenge = http.post(url + PAGE + 'challenge', json={'client': 'api'},
                          follow_redirects=False).raise_for_status().json()
    proof = {'client': 'api', 'id': challenge['id'], 'proof': _solve(challenge)}
    verified = http.post(url + PAGE + 'verify', json=proof, follow_redirects=False).raise_for_status().json()
    token = verified.get('pass_token', '')
    if verified.get('status') != 'passed' or not TOKEN.fullmatch(token):
        raise RuntimeError('PoW verification did not issue a usable API pass')
    replay = http.post(url + PAGE + 'verify', json=proof, follow_redirects=False)
    if replay.status_code != 403 or replay.json().get('code') != 'pow_expired':
        raise RuntimeError('PoW challenge was not consumed after successful verification')
    http.headers[PASS_HEADER] = token
    http.get(url + HEALTH, follow_redirects=False).raise_for_status()
