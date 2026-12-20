import json
from typing import Literal
from uuid import NAMESPACE_URL, uuid5
from pydantic import BaseModel, ConfigDict, Field, SecretStr
from ..cache import mark_db_dirty
from ..db import add_audit, get

SETTINGS_ID = 'a3485c46-d6da-48e4-8530-7f48d35b04b9'
SETTINGS_KIND = 'system-log-settings'
LEGACY_RETENTION_ID = str(uuid5(NAMESPACE_URL, 'omp:system-log-retention'))


class LogSettings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    revision: int = Field(default=0, ge=0)
    request_retention_days: int = Field(default=30, ge=0, le=3650)
    archive_target: Literal['none', 'local', 's3', 'ftp'] = 'none'
    archive_connection_id: str = ''
    archive_ftp_url: str = ''
    archive_ftp_user: str = ''
    archive_ftp_password: SecretStr | None = Field(default=None, exclude=True)
    delete_on_archive_failure: bool = True


def public(db):
    value = read(db).model_dump(mode='json')
    stored = get(db, SETTINGS_ID, SETTINGS_KIND) or {}
    value['archive_ftp_password_saved'] = bool(stored.get('archive_ftp_password_ciphertext'))
    return value


def read(db):
    stored = get(db, SETTINGS_ID, SETTINGS_KIND)
    if stored is None:
        legacy = get(db, LEGACY_RETENTION_ID, 'system-settings') or {}
        if isinstance(legacy.get('retention_days'), int):
            return LogSettings(request_retention_days=legacy['retention_days'])
        return LogSettings()
    return LogSettings.model_validate({key: stored[key] for key in LogSettings.model_fields if key in stored})


def save(db, config: LogSettings, actor: str, password_ciphertext: str | None) -> dict:
    """Persist log settings without leaking encrypted FTP credentials into audit."""
    public_body = config.model_dump(mode='json')
    stored_body = {'id': SETTINGS_ID, **public_body, 'archive_ftp_password_ciphertext': password_ciphertext}
    encoded = json.dumps(stored_body, ensure_ascii=False)
    existing = db.execute('SELECT 1 FROM objects WHERE id=?', (SETTINGS_ID,)).fetchone()
    if existing:
        db.execute('UPDATE objects SET body=?, deleted=0 WHERE id=?', (encoded, SETTINGS_ID))
    else:
        db.execute('INSERT INTO objects(id,kind,body) VALUES(?,?,?)', (SETTINGS_ID, SETTINGS_KIND, encoded))
    add_audit(
        db,
        actor,
        'logging.configure',
        SETTINGS_ID,
        {**public_body, 'archive_ftp_password_saved': bool(password_ciphertext)},
    )
    mark_db_dirty(db, SETTINGS_KIND)
    return public(db)
