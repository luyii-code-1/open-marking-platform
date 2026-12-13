from server.observability import activity_store
from server.observability.access_store import AccessStore


def event(ts, **changes):
    return {
        'kind': 'activity', 'actor': 'teacher', 'tab': 'first', 'session': 'signed',
        'seq': 1, 'ts': ts, 'view': 'dashboard', 'refs': {}, 'platform': 'desktop',
        'pwa': False, 'state': 'visible', 'last_action': None, 'visit': 'home', **changes,
    }


def test_visits_deduplicate_heartbeats_and_keep_order_across_workers(tmp_path):
    first, second = AccessStore(tmp_path), AccessStore(tmp_path)
    first.append([event(104, seq=3, visit='review', view='marking/review', refs={'question': 'a'}),
                  event(105, seq=4, visit='review', view='marking/review', refs={'question': 'a'})])
    second.append([event(100), event(103, seq=2, visit='review', view='marking/review', refs={'question': 'a'}),
                   event(106, seq=1), event(107, seq=4, state='closed', visit='review')])
    current, = activity_store.latest(first, 0)
    assert (current['view'], current['ts'], current['last_seen']) == ('marking/review', 103, 105)
    assert current['refs'] == {'question': 'a'}
    assert not {'session', 'tab', 'visit'} & current.keys()
    first.append([event(110, seq=5, visit='back'), event(110, seq=6, visit='settings', view='settings/title'),
                  event(111, actor='other')])
    history = activity_store.history
    page = history(second, 'teacher', 0, None, 2)
    assert [row['view'] for row in page] == ['settings/title', 'dashboard']
    older = history(first, 'teacher', 0, page[-1]['id'], 2)
    assert [row['ts'] for row in older] == [103, 100]
    assert history(first, 'teacher', 104, None, 10) == page
    assert history(first, 'teacher', 0, older[-1]['id'], 2) == []
    assert history(first, 'other', 0, page[0]['id'], 2) == []


def test_presence_prioritizes_active_tabs_and_honors_expiry(tmp_path, monkeypatch):
    store = AccessStore(tmp_path)
    now = 1000
    monkeypatch.setattr(activity_store.time, 'time', lambda: now)
    store.append([event(975, last_action=915), event(980, tab='second', last_action=900),
                  event(990, tab='third', state='hidden', last_action=988, platform='mobile', pwa=True),
                  event(995, tab='fourth', session='revoked', last_action=995),
                  event(986, tab='fifth', state='closed', last_action=986)])

    def current():
        row, = activity_store.latest(store, 0, {('teacher', 'signed')})
        return row['last_seen'], row['status'], row['pwa']

    assert current() == (975, 'active', False)
    now = 1006
    assert current() == (980, 'idle', False)
    store.append([event(1007, seq=2, state='closed'), event(1008, seq=2, tab='second', state='closed')])
    now = 1010
    assert current() == (990, 'background', True)
    assert activity_store.latest(store, 0, set())[0]['status'] == 'offline'
    now = 1130
    assert current() == (1008, 'offline', False)
    assert activity_store.latest(store, 1010) == []


def test_latest_interaction_survives_switching_to_a_new_tab(tmp_path, monkeypatch):
    store = AccessStore(tmp_path)
    monkeypatch.setattr(activity_store.time, 'time', lambda: 1000)
    store.append([event(980, state='hidden', last_action=975),
                  event(990, tab='second', visit='account', view='account')])
    current, = activity_store.latest(store, 0)
    assert (current['status'], current['view'], current['last_action']) == ('idle', 'account', 975)


def test_activity_retention_and_traffic_isolation(tmp_path, monkeypatch):
    store = AccessStore(tmp_path)
    now = 3 * 86400
    monkeypatch.setattr(activity_store.time, 'time', lambda: now)
    store.append([event(1, actor='old'), event(now - 10), event(now, seq=2)])
    assert store.analytics(1)['pv'] == 0
    assert store.events(1, '', '', None, 10)['items'] == []
    store.purge(1)
    assert activity_store.history(store, 'old', 0, None, 1) == []
    assert [row['actor'] for row in activity_store.latest(store, 0)] == ['teacher']
    with store.connection() as db:
        assert db.execute('SELECT count(*) FROM web_presence').fetchone()[0] == 1
