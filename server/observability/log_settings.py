from ipaddress import ip_address
import re
import ssl
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from ..db import get


SETTINGS_ID = 'a3485c46-d6da-48e4-8530-7f48d35b04b9'
SETTINGS_KIND = 'system-log-settings'
STATE_ID = 'bb0aadf6-491c-43c9-b2be-0055d22b207d'
STATE_KIND = 'system-log-delivery'
SEVERITIES = {'error': 3, 'warning': 4, 'notice': 5, 'info': 6}
HOSTNAME = re.compile(r'(?=.{1,253}\.?$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$', re.I)


class SyslogConfig(BaseModel):
    enabled: bool = False
    host: str = Field(default='', max_length=254)
    port: int = Field(default=6514, ge=1, le=65535)
    transport: Literal['tls', 'tcp'] = 'tls'
    facility: int = Field(default=16, ge=0, le=23)
    minimum_level: Literal['error', 'warning', 'notice', 'info'] = 'info'
    sources: set[Literal['audit', 'requests']] = Field(default_factory=lambda: {'audit', 'requests'})
    ca_pem: str = Field(default='', max_length=32_768)

    @field_validator('host')
    @classmethod
    def validate_host(cls, value):
        value = value.strip()
        if value:
            try:
                return str(ip_address(value)) if '%' not in value else cls.invalid_host()
            except ValueError:
                if not HOSTNAME.fullmatch(value):
                    raise ValueError('请输入主机名或 IP 地址') from None
        return value

    @staticmethod
    def invalid_host():
        raise ValueError('请输入主机名或 IP 地址')

    @model_validator(mode='after')
    def validate_target(self):
        if self.enabled and (not self.host or not self.sources):
            raise ValueError('启用转发时请选择接收地址和日志来源')
        if self.ca_pem and self.transport == 'tls':
            try:
                tls_context(self)
            except (ValueError, ssl.SSLError):
                raise ValueError('CA 证书不是有效的 PEM 格式') from None
        return self


class LogSettings(BaseModel):
    revision: int = Field(default=0, ge=0)
    request_retention_days: int = Field(default=0, ge=0, le=3650)
    syslog: SyslogConfig = Field(default_factory=SyslogConfig)


def tls_context(config):
    context = ssl.create_default_context(cadata=config.ca_pem.strip() or None)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context


def read(db):
    return LogSettings.model_validate(get(db, SETTINGS_ID, SETTINGS_KIND) or {})


def delivery_state(db):
    return get(db, STATE_ID, STATE_KIND) or {'id': STATE_ID}
