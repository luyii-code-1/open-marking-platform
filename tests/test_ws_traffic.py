"""WebSocket lifetimes and HTTP response times have separate sample sets."""
import time

import pytest

from server.observability.access_store import AccessStore
from server.observability.timeline import timeline


@pytest.fixture(autouse=True)
def database_environment():
    # Only the local traffic store participates in these aggregations.
    pass


def event(ts, method, route, status, duration):
    return {'ts': ts, 'ip': '192.0.2.10', 'country': '', 'method': method, 'route': route,
            'status': status, 'duration_ms': duration, 'bytes_out': 0, 'decision': 'pass',
            'reason': '', 'actor': 'teacher', 'actor_kind': 'user'}


def test_socket_lifetimes_do_not_affect_http_metrics(tmp_path, monkeypatch):
    start = 1800000000
    monkeypatch.setattr(time, 'time', lambda: start + 240)
    store = AccessStore(tmp_path)
    store.append([
        event(start + .5, 'GET', '/api/v1/tasks', 200, 10),
        event(start + 59.9, 'WS', '/api/v1/events', 101, 2736657),
        event(start + 60, 'WS', '/api/v1/events', 101, 3001),
        event(start + 61, 'WS', '<unmatched>', 403, 5000),
        event(start + 120, 'GET', '/api/v1/tasks', 503, 20),
        event(start + 125, 'GET', '/api/v1/tasks', 200, 30),
    ])
    with store.connection() as db:
        assert db.execute("SELECT count(*) FROM web_route WHERE method='WS'").fetchone()[0] == 0
        # A pre-upgrade histogram can still contain a long-lived socket.
        db.execute("INSERT INTO web_route VALUES (?, '/api/v1/events', 'WS', 16, 1, 0, 2736657, 2736657)", (start,))
    report = store.analytics(1)
    assert report['routes'] == [{'route': '/api/v1/tasks', 'method': 'GET', 'requests': 3,
                                 'errors': 1, 'avg_ms': 20, 'p95_ms': 30, 'max_ms': 30}]
    assert [row['method'] for row in report['error_routes']] == ['GET']
    assert report['accounts'][0]['avg_ms'] == 20
    assert report['websocket'] == {'connections': 2, 'avg_ms': 1369829, 'max_ms': 2736657}
    overview = store.overview(1)
    assert (overview['requests'], overview['avg_ms']) == (6, 20)
    result = timeline(store, start, start + 180, 'minute')
    assert [row['avg_ms'] for row in result['series']] == [10, None, 25]
    assert result['totals']['avg_ms'] == 20
    assert timeline(store, start + 60, start + 120)['totals']['avg_ms'] is None
    raw = store.events(1, '', '', None, 20, filters={'method': 'WS'})
    assert [row['duration_ms'] for row in raw['items']] == [5000, 3001, 2736657]


def test_rejected_socket_has_neither_http_nor_connection_duration(tmp_path):
    store = AccessStore(tmp_path)
    store.append([event(time.time(), 'WS', '/api/v1/events', 403, 63000)])
    report = store.analytics(1)
    assert not report['routes'] and not report['error_routes']
    assert report['websocket'] == {'connections': 0, 'avg_ms': 0, 'max_ms': 0}
    assert report['accounts'][0]['avg_ms'] == store.overview(1)['avg_ms'] == 0


def test_download_routes_do_not_affect_http_metrics(tmp_path, monkeypatch):
    start = 1800000000
    monkeypatch.setattr(time, 'time', lambda: start + 180)
    store = AccessStore(tmp_path)
    store.append([
        event(start + 10, 'GET', '/api/v1/tasks', 200, 20),
        event(start + 20, 'GET', '/api/v1/scanner/download/{token}', 200, 84982.92),
        event(start + 70, 'GET', '/api/v1/archive-download/{token}', 200, 42000),
        event(start + 80, 'GET', '/api/v1/archives/{identifier}/download', 200, 15000),
        event(start + 90, 'GET', '/api/v1/system/backups/{identifier}/download', 200, 30000),
        event(start + 125, 'GET', '/api/v1/tasks', 200, 40),
    ])
    with store.connection() as db:
        assert db.execute(
            "SELECT count(*) FROM web_route WHERE route IN ("
            "'/api/v1/scanner/download/{token}','/api/v1/archive-download/{token}',"
            "'/api/v1/archives/{identifier}/download','/api/v1/system/backups/{identifier}/download')"
        ).fetchone()[0] == 0
        # Pre-upgrade rows already stored in web_route must also stay hidden from performance analytics.
        db.execute("INSERT INTO web_route VALUES (?, '/api/v1/scanner/download/{token}', 'GET', 15, 1, 0, 84982.92, 84982.92)", (start,))
        db.execute("INSERT INTO web_route VALUES (?, '/api/v1/archive-download/{token}', 'GET', 14, 1, 0, 42000, 42000)", (start,))
    report = store.analytics(1)
    assert report['routes'] == [{'route': '/api/v1/tasks', 'method': 'GET', 'requests': 2,
                                 'errors': 0, 'avg_ms': 30, 'p95_ms': 40, 'max_ms': 40}]
    assert report['accounts'][0]['requests'] == 6
    assert report['accounts'][0]['avg_ms'] == 30
    overview = store.overview(1)
    assert (overview['requests'], overview['avg_ms']) == (6, 30)
    result = timeline(store, start, start + 180, 'minute')
    assert [row['avg_ms'] for row in result['series']] == [20, None, 40]
    assert result['totals']['avg_ms'] == 30
    raw = store.events(1, '', '', None, 20, filters={'route': 'download'})
    assert len(raw['items']) == 4
