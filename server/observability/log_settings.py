from pydantic import BaseModel, ConfigDict, Field
from ..db import get

SETTINGS_ID = 'a3485c46-d6da-48e4-8530-7f48d35b04b9'
SETTINGS_KIND = 'system-log-settings'


class LogSettings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    revision: int = Field(default=0, ge=0)
    request_retention_days: int = Field(default=0, ge=0, le=3650)


def read(db):
    stored = get(db, SETTINGS_ID, SETTINGS_KIND) or {}
    return LogSettings.model_validate({key: stored[key] for key in LogSettings.model_fields if key in stored})
