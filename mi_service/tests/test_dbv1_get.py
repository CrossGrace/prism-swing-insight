"""Decision audit CLI over the real HTTP client and handler, with in-memory wires."""
import hashlib
import io
import json
import sys
from urllib.parse import parse_qs, urlsplit

import pytest

from test_dbv1 import Handler, Lab, Socket, T, seed, shift
from tools import dbv1_get


def attach_wire(monkeypatch,lab,requests):
    class Wire(Socket):
        def makefile(self, *args):
            method, url, _ = self.output.split(b'\r\n', 1)[0].decode().split()
            assert method == 'GET'
            requests.append(url)
            server = Socket(self.output)
            Handler(server, ('127.0.0.1', 0), lab.server)
            return io.BytesIO(server.output)

        def close(self):
            pass

    monkeypatch.setattr(dbv1_get.HTTPConnection, 'connect', lambda c: setattr(c, 'sock', Wire(b'')))


def test_decision_manifest_requests(monkeypatch, tmp_path):
    lab = Lab(tmp_path/'fixture')
    seed(lab)
    times = [shift(T, i) for i in range(-1, 21)]
    lab.t = times[-1]
    manifest = tmp_path/'sample.json'
    manifest.write_text(json.dumps(dict(symbol='010060', as_of=times)))
    sha = hashlib.sha256(manifest.read_bytes()).hexdigest()
    output = tmp_path/'audit.jsonl'
    requests = []

    attach_wire(monkeypatch,lab,requests)
    monkeypatch.setenv('PRISM_DB_READER', 'read')
    monkeypatch.setattr(sys, 'argv', ['dbv1_get', str(manifest), sha, '12345', str(output)])
    dbv1_get.main()
    assert not output.stat().st_mode & 0o077
    rows = [json.loads(line) for line in output.read_text().splitlines()]
    assert hashlib.sha256(manifest.read_bytes()).hexdigest() == sha
    assert len(requests) == len(rows) == 44
    assert [r['request'] for r in rows] == requests
    for i, row in enumerate(rows):
        url = urlsplit(row['request'])
        params = parse_qs(url.query)
        chart = i % 2
        assert params['as_of'] == [times[i//2]]
        assert url.path == ('/api/market/read' if chart else '/api/intelligence/read')
        assert params.get('format') == ['json' if chart else 'markdown']
        assert set(row) == {'request','code','headers','length','sha256','ms'}
        assert 'Authorization' not in row['headers']
        if i < 2:  # Both series precede the first fixture write by one second.
            assert row['code'] == 404 and row['headers']['Content-Type'] == 'application/json'
        else:
            assert row['code'] == 200
            assert row['headers']['Content-Type'] == ('application/json' if chart else 'text/markdown; charset=utf-8')
    assert rows[2]['headers']['X-Data-Status'] == 'partial'
    _, _, raw = lab.http(requests[2])
    assert rows[2]['sha256'] == hashlib.sha256(raw).hexdigest()
    assert rows[2]['length'] == len(raw) and 'alpha' not in output.read_text()


@pytest.mark.parametrize('fmt, mime', [('markdown','application/json'), ('json','text/markdown'),
                                       ('markdown',None)])
def test_reject_wrong_media_type(monkeypatch, fmt, mime):
    class Wrong(Socket):
        def makefile(self, *args):
            header = f'Content-Type: {mime}\r\n' if mime else ''
            return io.BytesIO(f'HTTP/1.0 200 OK\r\n{header}\r\nprivate'.encode())

        def close(self):
            pass

    monkeypatch.setattr(dbv1_get.HTTPConnection, 'connect', lambda c: setattr(c, 'sock', Wrong(b'')))
    with pytest.raises(ValueError, match='media type'):
        dbv1_get.fetch(12345, 'read', 'market' if fmt=='json' else 'intelligence', format=fmt)


def test_checkpoint_requests_without_socket(monkeypatch,tmp_path):
    from types import SimpleNamespace
    from mi_service.dbv1.core import Store
    from mi_service.store import backup
    from tools.dbv1_evidence import check_requests, INPUT, sha

    lab = Lab(tmp_path/'fixture')
    assert seed(lab)['status']=='SUCCEEDED'
    root = tmp_path/'checkpoint'
    backup(lab.root,root)
    file = root/'mi.sqlite3'
    before = sha(file)
    lab.server = SimpleNamespace(store=Store(root,lambda:T),reader='read',worker=None,writer=None)
    urls = []
    attach_wire(monkeypatch,lab,urls)
    output = tmp_path/'local.jsonl'
    monkeypatch.setenv('PRISM_DB_READER','read')
    monkeypatch.setattr(sys,'argv',['dbv1_get',str(INPUT),sha(INPUT),'12345',str(output)])
    dbv1_get.main()
    records = [json.loads(s) for s in output.read_text().splitlines()]
    assert urls==[r['request'] for r in records]
    assert check_requests(records)==[]
    assert before==sha(file) and len(lab.calls)==3 and len(lab.answers)==2
    print('LOCAL_CHECKPOINT',json.dumps(dict(sha256=before,codes=[r['code'] for r in records],
          input_hash=records[4]['headers']['X-Data-Inputs'],symbol='010060',as_of=T)))
    records[4]['headers']['X-Data-Inputs'] = 'f'*64
    assert check_requests(records)
