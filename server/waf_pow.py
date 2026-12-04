"""Shared Argon2id challenge pools, clearance, and browser-assisted API proof."""

import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
from dataclasses import dataclass
from ipaddress import IPv6Address, ip_address, ip_network
from typing import Literal
from urllib.parse import urlsplit

from cryptography.hazmat.primitives.kdf.argon2 import Argon2id
from fastapi import APIRouter, Request
from pydantic import BaseModel, Field
from redis.asyncio import Redis
from redis.backoff import NoBackoff
from redis.exceptions import RedisError
from redis.retry import Retry
from starlette.datastructures import Headers
from starlette.requests import cookie_parser
from starlette.responses import JSONResponse

PREFIX = '/api/waf-pow'
STATUS_PATH = PREFIX + '/status'
POW_ENDPOINTS = frozenset(PREFIX + '/' + name for name in ('challenge', 'verify', 'handoff', 'redeem'))
CLEARANCE_COOKIE = 'omp_pow'
SEED_COOKIE = 'omp_pow_seed'
PASS_HEADER = 'x-omp-pow'
CHALLENGE_TTL = 5 * 60
CLEARANCE_TTL = 12 * 60 * 60
HANDOFF_TTL = 10 * 60
TOKEN_PATTERN = r'^[A-Za-z0-9_-]{32}$'
TOKEN = re.compile(TOKEN_PATTERN)
PROOF_PATTERN = r'^[a-f0-9]{64}$'
NO_STORE = {'Cache-Control': 'private, no-store'}
LOGGER = logging.getLogger(__name__)
POOL_POLICY = 'omp:pow:v1:pool-policy'
PROFILES = ('quick', 'standard', 'strict')

# Check every bucket before spending any quota. Each bucket measures a fixed
# window from the first admitted request and cannot retain inactive identities.
_LIMIT = '''
for i = 1, #KEYS do
    if tonumber(redis.call('GET', KEYS[i]) or 0) >= tonumber(ARGV[2 * i - 1]) then
        return math.max(1, redis.call('TTL', KEYS[i]))
    end
end
for i = 1, #KEYS do
    if redis.call('INCR', KEYS[i]) == 1 then
        redis.call('EXPIRE', KEYS[i], tonumber(ARGV[2 * i]))
    end
end
return 0
'''
_ADD_TO_POOL = '''
if redis.call('LLEN', KEYS[1]) < tonumber(ARGV[1]) then
    redis.call('RPUSH', KEYS[1], ARGV[2])
    redis.call('EXPIRE', KEYS[1], 172800)
end
'''
_ASSIGN = '''
if redis.call('EXISTS', KEYS[2]) ~= 0 then return false end
local item = redis.call('LPOP', KEYS[1])
if not item then return false end
local challenge = cjson.decode(item)
challenge.binding = ARGV[1]
challenge.handoff = ARGV[2]
redis.call('SET', KEYS[2], cjson.encode(challenge), 'EX', tonumber(ARGV[3]))
return challenge.public
'''
_TAKE = '''
local item = redis.call('GET', KEYS[1])
if not item then return false end
local challenge = cjson.decode(item)
if challenge.binding ~= ARGV[1] or challenge.handoff ~= ARGV[2] then return false end
redis.call('DEL', KEYS[1])
return item
'''
_FINISH_HANDOFF = '''
local item = redis.call('GET', KEYS[1])
if not item then return 0 end
local handoff = cjson.decode(item)
if handoff.passed or tonumber(ARGV[1]) < handoff.level then return 0 end
handoff.passed = true
handoff.level = tonumber(ARGV[1])
redis.call('SET', KEYS[1], cjson.encode(handoff), 'KEEPTTL')
return 1
'''
_REDEEM = '''
local item = redis.call('GET', KEYS[1])
if not item then return 0 end
local handoff = cjson.decode(item)
if handoff.binding ~= ARGV[1] or handoff.poll ~= ARGV[2] then return 0 end
if not handoff.passed then return 1 end
local payload = cjson.encode({binding = handoff.binding, level = handoff.level})
if not redis.call('SET', KEYS[2], payload, 'NX', 'EX', tonumber(ARGV[3])) then return 0 end
redis.call('DEL', KEYS[1])
return 2
'''


@dataclass(frozen=True, slots=True)
class Difficulty:
    level: int
    estimated_seconds: int
    search_space: int
    memory_kib: int = 32768
    time_cost: int = 2
    parallelism: int = 1

    @property
    def pool_key(self):
        return f'omp:pow:v1:pool:{self.level}:{self.search_space}:{self.memory_kib}:{self.time_cost}:{self.parallelism}'

    def entry(self):
        salt = secrets.token_bytes(16)
        candidate = secrets.randbelow(self.search_space).to_bytes(4, 'big')
        proof = Argon2id(salt=salt, length=32, iterations=self.time_cost,
                         lanes=self.parallelism, memory_cost=self.memory_kib).derive(candidate)
        public = {
            'salt': salt.hex(), 'target': hashlib.sha256(proof).hexdigest(),
            'memory_kib': self.memory_kib, 'time_cost': self.time_cost,
            'parallelism': self.parallelism, 'search_space': self.search_space,
            'estimated_seconds': self.estimated_seconds,
        }
        return json.dumps({'answer': proof.hex(), 'public': json.dumps(public), 'level': self.level})


def _integer(name, default, minimum, maximum):
    value = int(os.getenv(name, default))
    if not minimum <= value <= maximum:
        raise ValueError(f'{name} must be between {minimum} and {maximum}')
    return value


def _token():
    return secrets.token_urlsafe(24)


def _looks_like_token(value):
    return isinstance(value, str) and bool(TOKEN.fullmatch(value))


def _digest(value):
    return hashlib.sha256(value.encode('utf-8', 'surrogatepass')).hexdigest()


def _tier(scope):
    return int(scope.get('state', {}).get('pow_tier') == 'elevated')


def _ip(scope):
    address = scope.get('state', {}).get('pow_ip') or (scope.get('client') or ('', 0))[0]
    try:
        ip = ip_address(address)
        return str(ip.ipv4_mapped or ip) if isinstance(ip, IPv6Address) else str(ip)
    except ValueError:
        return ''


def _network(scope):
    address = _ip(scope)
    return str(ip_network(f'{address}/64', strict=False)) if ':' in address else address


def _binding(scope, client, *, seed=''):
    user_agent = Headers(scope=scope).get('user-agent', '')[:512]
    return _digest(json.dumps([client, _ip(scope) if client == 'api' or seed else '', user_agent, seed]))


def _cookies(scope):
    return cookie_parser('; '.join(Headers(scope=scope).getlist('cookie')))


def clearance_kind(scope):
    headers = Headers(scope=scope)
    if PASS_HEADER in headers:
        return 'api'
    if CLEARANCE_COOKIE in _cookies(scope):
        return 'browser'
    return None


def _pool_config():
    normal = _integer('OMP_POW_STANDARD_SEARCH', 240, 16, 2048)
    elevated = _integer('OMP_POW_ELEVATED_SEARCH', 960, normal, 8192)
    return (Difficulty(0, 5, normal), Difficulty(1, 20, elevated))


def profile_tiers(profile, baseline):
    normal, elevated = baseline
    if profile == 'standard':
        return baseline
    def resize(tier, size):
        seconds = max(1, round(tier.estimated_seconds * size / tier.search_space))
        return Difficulty(tier.level, seconds, size, tier.memory_kib, tier.time_cost, tier.parallelism)
    if profile == 'quick':
        return (resize(normal, max(16, normal.search_space // 4)), elevated)
    return (resize(normal, min(2048, normal.search_space * 2)), resize(elevated, min(8192, elevated.search_space * 2)))


async def pool_policy(redis):
    active, requested, capacity, revision = await redis.hmget(POOL_POLICY, 'active', 'requested', 'capacity', 'revision')
    return {
        'active': active.decode() if active else 'quick',
        'requested': requested.decode() if requested else 'quick',
        'capacity': int(capacity) if capacity else _integer('OMP_POW_POOL_SIZE', 512, 16, 10000),
        'revision': int(revision or 0),
    }


async def pool_status(service):
    policy = await pool_policy(service.redis)
    tiers = profile_tiers(policy['active'], service.difficulties)
    counts = await asyncio.gather(*(service.redis.llen(t.pool_key) for t in tiers))
    return {**policy, 'available': True, 'counts': counts, 'estimates': [t.estimated_seconds for t in tiers]}


async def set_pool_policy(redis, profile, capacity, revision):
    return await redis.eval("""
        if tonumber(redis.call('HGET',KEYS[1],'revision') or 0) ~= tonumber(ARGV[3]) then return 0 end
        redis.call('HSET',KEYS[1],'requested',ARGV[1],'capacity',ARGV[2])
        return redis.call('HINCRBY',KEYS[1],'revision',1)
    """, 1, POOL_POLICY, profile, capacity, revision)


class Pow:
    def __init__(self, redis, difficulties=None):
        self.redis = redis
        self.difficulties = difficulties or _pool_config()

    @staticmethod
    def redis_from_env():
        return Redis.from_url(os.getenv('OMP_REDIS_URL', 'redis://127.0.0.1:6379/0'),
                              socket_connect_timeout=0.35, socket_timeout=0.4,
                              retry=Retry(NoBackoff(), 0))

    @classmethod
    def from_env(cls):
        if os.getenv('OMP_POW_ENABLED', '').strip().lower() not in ('1', 'true', 'on'):
            return None
        return cls(cls.redis_from_env())

    async def close(self):
        await self.redis.aclose()

    async def read_clearance(self, scope):
        client = clearance_kind(scope)
        if client is None:
            return None, 0
        if client == 'api':
            token = Headers(scope=scope).get(PASS_HEADER, '')
        else:
            token = _cookies(scope).get(CLEARANCE_COOKIE, '')
        if not _looks_like_token(token):
            return None, 0
        key = self.pass_key(token)
        async with self.redis.pipeline(transaction=False) as pipe:
            raw, remaining_ms = await pipe.get(key).pttl(key).execute()
        if raw is None or not 0 < remaining_ms <= CLEARANCE_TTL * 1000:
            return None, 0
        data = json.loads(raw)
        if (data['level'] >= _tier(scope)
                and hmac.compare_digest(data['binding'], _binding(scope, client))):
            return client, (remaining_ms + 999) // 1000
        return None, 0

    async def clearance(self, scope):
        try:
            kind, _ = await self.read_clearance(scope)
            return kind
        except RedisError:
            return None

    @staticmethod
    def pass_key(token):
        return 'omp:pow:v1:pass:' + _digest(token)

    @staticmethod
    def challenge_key(identifier):
        return 'omp:pow:v1:challenge:' + identifier

    @staticmethod
    def handoff_key(identifier):
        return 'omp:pow:v1:handoff:' + identifier

    async def rate(self, action, scope, global_limit, source_limit, *, identity='', identity_limit=10):
        base = f'omp:pow:v1:limit:{action}:'
        keys = [base + 'global', base + 'ip:' + _digest(_network(scope))]
        limits = [global_limit, 60, source_limit, 60]
        if identity:
            keys.append(base + 'identity:' + identity)
            limits.extend([identity_limit, 60])
        return await self.redis.eval(_LIMIT, len(keys), *keys, *limits)

    async def assign(self, level, binding, handoff=''):
        identifier = _token()
        policy = await pool_policy(self.redis)
        difficulty = profile_tiers(policy['active'], self.difficulties)[level]
        payload = await self.redis.eval(_ASSIGN, 2, difficulty.pool_key, self.challenge_key(identifier),
                                        binding, handoff, CHALLENGE_TTL)
        if not payload:
            # Give the CPU-limited producer time to refill after a burst.
            await asyncio.sleep(0.15)
            payload = await self.redis.eval(_ASSIGN, 2, difficulty.pool_key, self.challenge_key(identifier),
                                            binding, handoff, CHALLENGE_TTL)
        if not payload:
            return None
        return {'id': identifier, **json.loads(payload), 'expires_in': CHALLENGE_TTL}

    async def take(self, identifier, binding, handoff=''):
        raw = await self.redis.eval(_TAKE, 1, self.challenge_key(identifier), binding, handoff)
        return json.loads(raw) if raw else None

    async def mint(self, scope, client, level):
        token = _token()
        payload = json.dumps({'binding': _binding(scope, client), 'level': level})
        if not await self.redis.set(self.pass_key(token), payload, nx=True, ex=CLEARANCE_TTL):
            raise RedisError('PoW clearance identifier allocation failed')
        return token

    async def provision_handoff(self, identifier, poll_token, scope):
        payload = json.dumps({'poll': _digest(poll_token), 'binding': _binding(scope, 'api'),
                              'level': _tier(scope), 'passed': False})
        if not await self.redis.set(self.handoff_key(identifier), payload, nx=True, ex=HANDOFF_TTL):
            raise RedisError('PoW handoff identifier allocation failed')


class ChallengeInput(BaseModel):
    client: Literal['browser', 'api'] = 'browser'
    handoff_id: str | None = Field(default=None, pattern=TOKEN_PATTERN, min_length=32, max_length=32)


class ProofInput(ChallengeInput):
    id: str = Field(pattern=TOKEN_PATTERN, min_length=32, max_length=32)
    proof: str = Field(pattern=PROOF_PATTERN, min_length=64, max_length=64)


class RedeemInput(BaseModel):
    handoff_id: str = Field(pattern=TOKEN_PATTERN, min_length=32, max_length=32)
    poll_token: str = Field(pattern=TOKEN_PATTERN, min_length=32, max_length=32)


router = APIRouter(prefix=PREFIX, include_in_schema=False)


def _response(request, result, body, status=200, retry=None):
    request.scope.setdefault('state', {})['pow_result'] = result
    headers = {**NO_STORE, 'X-Content-Type-Options': 'nosniff'}
    if retry is not None:
        headers['Retry-After'] = str(retry)
    return JSONResponse(body, status_code=status, headers=headers)


def _unavailable(request):
    return _response(request, 'unavailable', {'code': 'pow_unavailable'}, 503, 3)


def _throttled(request, retry):
    return _response(request, 'throttled', {'code': 'pow_throttled'}, 429, retry)


def _expired(request):
    return _response(request, 'expired', {'code': 'pow_expired'}, 403)


def _is_cross_origin(request):
    origin = request.headers.get('origin')
    if request.headers.get('sec-fetch-site') in ('cross-site', 'same-site'):
        return True
    if not origin:
        return False
    try:
        source = urlsplit(origin)
    except ValueError:
        return True
    return source.scheme not in ('https', 'http') or source.netloc.lower() != request.headers.get('host', '').lower()


def _cookie(response, request, name, value, ttl):
    local = request.url.hostname in ('127.0.0.1', '::1', 'localhost')
    response.set_cookie(name, value, max_age=ttl, secure=not local or request.url.scheme == 'https',
                        httponly=True, samesite='lax', path='/')


def _service(request):
    service = getattr(request.app.state, 'waf_pow', None)
    if service is None:
        return _response(request, 'disabled', {'code': 'pow_disabled'}, 404)
    if _is_cross_origin(request):
        return _response(request, 'failed', {'code': 'pow_origin_rejected'}, 403)
    return service


@router.get('/status')
async def clearance_status(request: Request):
    if getattr(request.app.state, 'waf_pow', None) is None:
        return JSONResponse({'status': 'disabled'}, headers=NO_STORE)
    pow = _service(request)
    if isinstance(pow, JSONResponse):
        return pow
    try:
        kind, ttl = await pow.read_clearance(request.scope)
    except RedisError:
        return _unavailable(request)
    return JSONResponse({'status': 'passed' if kind else 'required', 'expires_in': ttl}, headers=NO_STORE)


@router.post('/challenge')
async def issue(body: ChallengeInput, request: Request):
    pow = _service(request)
    if isinstance(pow, JSONResponse):
        return pow
    scope = request.scope
    browser = body.client == 'browser'
    if body.handoff_id and not browser:
        return _response(request, 'failed', {'code': 'pow_invalid_client'}, 422)
    seed = request.cookies.get(SEED_COOKIE, '') if browser else ''
    if browser and not _looks_like_token(seed):
        seed = _token()
    identity = _binding(scope, body.client, seed=seed)
    level = _tier(scope)
    try:
        if retry := await pow.rate('issue', scope, 1600, 180, identity=identity,
                                   identity_limit=10 if browser else 60):
            return _throttled(request, retry)
        if body.handoff_id:
            raw = await pow.redis.get(pow.handoff_key(body.handoff_id))
            if not raw:
                return _expired(request)
            handoff = json.loads(raw)
            if handoff['passed']:
                return _expired(request)
            level = max(level, handoff['level'])
        payload = await pow.assign(level, identity, body.handoff_id or '')
    except RedisError:
        return _unavailable(request)
    if payload is None:
        return _unavailable(request)
    response = _response(request, 'issued', payload)
    if browser:
        _cookie(response, request, SEED_COOKIE, seed, max(CHALLENGE_TTL, HANDOFF_TTL))
    return response


@router.post('/verify')
async def verify(body: ProofInput, request: Request):
    pow = _service(request)
    if isinstance(pow, JSONResponse):
        return pow
    scope = request.scope
    browser = body.client == 'browser'
    if body.handoff_id and not browser:
        return _response(request, 'failed', {'code': 'pow_invalid_client'}, 422)
    seed = request.cookies.get(SEED_COOKIE, '') if browser else ''
    if browser and not _looks_like_token(seed):
        return _expired(request)
    identity = _binding(scope, body.client, seed=seed)
    try:
        if retry := await pow.rate('verify', scope, 1600, 180, identity=identity,
                                   identity_limit=10 if browser else 60):
            return _throttled(request, retry)
        entry = await pow.take(body.id, identity, body.handoff_id or '')
        if entry is None:
            return _expired(request)
        if entry['level'] < _tier(scope):
            return _response(request, 'failed', {'code': 'pow_higher_risk'}, 403)
        if not hmac.compare_digest(entry['answer'], body.proof):
            return _response(request, 'failed', {'code': 'pow_invalid_proof'}, 403)
        if body.handoff_id and not await pow.redis.eval(
                _FINISH_HANDOFF, 1, pow.handoff_key(body.handoff_id), entry['level']):
            return _expired(request)
        token = await pow.mint(scope, body.client, entry['level'])
    except RedisError:
        return _unavailable(request)
    payload = {'status': 'passed', 'expires_in': CLEARANCE_TTL}
    if not browser:
        payload['pass_token'] = token
    response = _response(request, 'passed', payload)
    if browser:
        _cookie(response, request, CLEARANCE_COOKIE, token, CLEARANCE_TTL)
    return response


@router.post('/handoff')
async def handoff(request: Request):
    pow = _service(request)
    if isinstance(pow, JSONResponse):
        return pow
    identifier, poll_token = _token(), _token()
    try:
        if retry := await pow.rate('handoff', request.scope, 600, 60):
            return _throttled(request, retry)
        await pow.provision_handoff(identifier, poll_token, request.scope)
    except RedisError:
        return _unavailable(request)
    return _response(request, 'handoff_created', {
        'handoff_id': identifier, 'poll_token': poll_token,
        'verification_url': PREFIX + '/?handoff=' + identifier, 'expires_in': HANDOFF_TTL,
        'interval': 5,
    })


@router.post('/redeem')
async def redeem(body: RedeemInput, request: Request):
    pow = _service(request)
    if isinstance(pow, JSONResponse):
        return pow
    scope = request.scope
    token = _token()
    try:
        if retry := await pow.rate('redeem', scope, 3000, 360, identity=_digest(body.handoff_id), identity_limit=24):
            return _throttled(request, retry)
        result = await pow.redis.eval(_REDEEM, 2, pow.handoff_key(body.handoff_id), pow.pass_key(token),
                                      _binding(scope, 'api'), _digest(body.poll_token), CLEARANCE_TTL)
    except RedisError:
        return _unavailable(request)
    if result == 1:
        return _response(request, 'pending', {'status': 'pending'}, 202, 5)
    if result != 2:
        return _expired(request)
    return _response(request, 'redeemed', {'status': 'passed', 'pass_token': token, 'expires_in': CLEARANCE_TTL})


async def refill_pools(redis, baseline):
    policy = await pool_policy(redis)
    active = profile_tiers(policy['active'], baseline)
    requested = profile_tiers(policy['requested'], baseline)
    capacity = policy['capacity']
    reserve = min(16, max(4, capacity // 16))
    targets = {tier: capacity for tier in active}
    for tier in requested:
        targets.setdefault(tier, reserve)
    counts = await asyncio.gather(*(redis.llen(t.pool_key) for t in targets))
    produced = False
    for tier, count in sorted(zip(targets, counts), key=lambda item: item[1]):
        if count > capacity:
            await redis.ltrim(tier.pool_key, 0, capacity - 1)
        elif count and await redis.ttl(tier.pool_key) < 86400:
            await redis.expire(tier.pool_key, 172800)
        for _ in range(min(4, targets[tier] - count)):
            entry = await asyncio.to_thread(tier.entry)
            await redis.eval(_ADD_TO_POOL, 1, tier.pool_key, targets[tier], entry)
            produced = True
    if policy['active'] != policy['requested']:
        await redis.eval("""
            if redis.call('HGET',KEYS[1],'requested') == ARGV[1]
               and tonumber(redis.call('HGET',KEYS[1],'revision')) == tonumber(ARGV[2])
               and redis.call('LLEN',KEYS[2]) >= tonumber(ARGV[3]) and redis.call('LLEN',KEYS[3]) >= tonumber(ARGV[3]) then
                redis.call('HSET',KEYS[1],'active',ARGV[1])
            end
        """, 3, POOL_POLICY, *(t.pool_key for t in requested), policy['requested'], policy['revision'], reserve)
    return produced


async def _produce():
    baseline = _pool_config()
    redis = Pow.redis_from_env()
    try:
        while True:
            try:
                produced = await refill_pools(redis, baseline)
            except RedisError:
                LOGGER.warning('PoW producer could not reach Redis')
                await asyncio.sleep(3)
                continue
            await asyncio.sleep(0.005 if produced else 0.5)
    finally:
        await redis.aclose()


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO)
    if hasattr(os, 'nice'):
        os.nice(10)
    asyncio.run(_produce())
