from contextlib import AbstractContextManager
from typing import Protocol
from urllib.parse import urlsplit


class Connection(Protocol):
    """The transaction and parameter conventions shared by data repositories."""

    @property
    def in_transaction(self) -> bool: ...
    def execute(self, statement, params=None): ...
    def executemany(self, statement, parameters): ...
    def pipeline(self) -> AbstractContextManager: ...
    def service_lock(self, name: int) -> AbstractContextManager[bool]: ...
    def commit(self): ...
    def rollback(self): ...
    def close(self): ...
    def __enter__(self): ...
    def __exit__(self, exc_type, exc_value, traceback): ...


class DatabaseAdapter(Protocol):
    def connect(self, url: str) -> Connection: ...
    def initialize(self, db: Connection): ...


class PostgreSQL:
    def connect(self, url):
        from ..postgres import open_connection
        return open_connection(url)

    def initialize(self, db):
        from ..postgres_schema import initialize
        initialize(db)


ADAPTERS: dict[str, DatabaseAdapter] = {'postgresql': PostgreSQL()}


def adapter_for(url: str) -> DatabaseAdapter:
    # psycopg accepts a libpq connection string as well as a URL.
    scheme = urlsplit(url).scheme.lower() if '://' in url else 'postgresql'
    if scheme == 'postgres':
        scheme = 'postgresql'
    try:
        return ADAPTERS[scheme]
    except KeyError:
        raise RuntimeError(f'未安装数据库适配器：{scheme}') from None
