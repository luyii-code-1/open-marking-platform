"""Archive expired log batches to a configured destination with readback verification."""
import ftplib
import gzip
import hashlib
import base64
import json
import logging
from pathlib import Path
import ssl
import tempfile
import time
from urllib.parse import urlsplit

from ..db import connect, get
from ..storage import safe_key, Storage
from ..storage_connections import cipher
from .log_settings import SETTINGS_ID, SETTINGS_KIND

log = logging.getLogger(__name__)


def validate(config, db, prior):
    from fastapi import HTTPException
    from ..dependencies import require
    if config.archive_target == 's3':
        connection = require(db, config.archive_connection_id, 'storage-connections')
        if connection.get('kind') not in ('s3', 'ros'):
            raise HTTPException(422, '请选择 S3 存储连接')
    if config.archive_target == 'ftp':
        try:
            parsed = urlsplit(config.archive_ftp_url)
            port = parsed.port
        except ValueError:
            raise HTTPException(422, 'FTP 地址或端口无效')
        if parsed.scheme not in ('ftp', 'ftps') or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise HTTPException(422, '填写不含凭据的 FTP 或 FTPS 地址')
        if not config.archive_ftp_user or not (config.archive_ftp_password or prior):
            raise HTTPException(422, '请填写 FTP 用户名和密码')
        if parsed.path.strip('/'):
            try:
                safe_key(parsed.path.strip('/'))
            except ValueError as error:
                raise HTTPException(422, str(error))


def _ftp(config, stored, path, key, expected):
    parsed = urlsplit(config.archive_ftp_url)
    password = cipher().decrypt(stored['archive_ftp_password_ciphertext'].encode()).decode()
    ftp = ftplib.FTP_TLS(context=ssl.create_default_context()) if parsed.scheme == 'ftps' else ftplib.FTP()
    try:
        ftp.connect(parsed.hostname, parsed.port or 21, timeout=20)
        ftp.login(config.archive_ftp_user, password)
        if isinstance(ftp, ftplib.FTP_TLS):
            ftp.prot_p()
        for element in '/'.join(filter(None, (parsed.path.strip('/'), 'omp-logs'))).split('/'):
            try:
                ftp.cwd(element)
            except ftplib.error_perm:
                ftp.mkd(element)
                ftp.cwd(element)
        name = safe_key(key)
        with path.open('rb') as source:
            ftp.storbinary('STOR ' + name, source)
        actual = hashlib.sha256()
        ftp.retrbinary('RETR ' + name, actual.update)
        if actual.hexdigest() != expected:
            raise IOError('FTP 归档回读校验失败')
    finally:
        ftp.close()


def archive_rows(root, config, table, rows):
    if not rows or config.archive_target == 'none':
        return None
    # Each batch is deterministic, so a successful upload followed by a crash
    # can be retried without creating another archive for identical contents.
    def encode(value):
        if isinstance(value, bytes):
            return {'base64': base64.b64encode(value).decode('ascii')}
        return str(value)
    data = '\n'.join(json.dumps(dict(row), ensure_ascii=False, default=encode, sort_keys=True) for row in rows).encode('utf-8')
    content = gzip.compress(data, compresslevel=3, mtime=0)
    digest = hashlib.sha256(content).hexdigest()
    return _upload(root, config, f'{table}-{digest}.jsonl.gz', content, digest)


def archive_file(root, config, path):
    if config.archive_target == 'none':
        return None
    content = gzip.compress(path.read_bytes(), compresslevel=3, mtime=0)
    digest = hashlib.sha256(content).hexdigest()
    return _upload(root, config, f'runtime-{digest}.log.gz', content, digest)


def _upload(root, config, name, content, digest):
    from ..scan_files import write_atomic
    if config.archive_target == 'none':
        return
    try:
        if config.archive_target == 'local':
            target = Path(root) / 'log-archives' / name
            write_atomic(target, content)
            if hashlib.sha256(target.read_bytes()).hexdigest() != digest:
                raise IOError('本地归档回读校验失败')
        else:
            with tempfile.TemporaryDirectory(prefix='omp-log-archive-') as tmp:
                source = Path(tmp) / name
                source.write_bytes(content)
                if config.archive_target == 's3':
                    provider = Storage(connection_id=config.archive_connection_id)
                    key = 'log-archives/' + name
                    provider.upload(source, key)
                    provider.download(key, Path(tmp) / 'verified', expected=digest)
                else:
                    with connect() as db:
                        stored = get(db, SETTINGS_ID, SETTINGS_KIND) or {}
                    _ftp(config, stored, source, name, digest)
        log.info('日志归档完成：%s，SHA-256=%s，%s 字节', name, digest, len(content))
        status = {'status': 'archived', 'name': name, 'sha256': digest, 'bytes': len(content)}
    except Exception as error:
        # The operator selected expiry even when an optional archive fails.
        log.error('日志归档失败，按保留策略清理：%s (%s)', name, type(error).__name__)
        status = {'status': 'failed', 'name': name, 'sha256': digest, 'error': type(error).__name__}
    # Record an export receipt directly in objects so it never writes recursive audit rows.
    from ..cache import mark_db_dirty
    from uuid import NAMESPACE_URL, uuid5
    identifier = str(uuid5(NAMESPACE_URL, 'omp:log-archive:' + name))
    receipt_body = json.dumps({'id': identifier, **status, 'at': time.time()}, ensure_ascii=False)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        existing = db.execute('SELECT 1 FROM objects WHERE id=?', (identifier,)).fetchone()
        if existing:
            db.execute('UPDATE objects SET body=?, deleted=0 WHERE id=?', (receipt_body, identifier))
        else:
            db.execute('INSERT INTO objects(id,kind,body) VALUES(?,?,?)', (identifier, 'log-archive-receipts', receipt_body))
        mark_db_dirty(db, 'log-archive-receipts')
    return status
