"""Loopback-only JSON reader for registered symbols. No writer, broker or collection."""
from http.server import HTTPServer
import os

from mi_service.dbv1.api import Handler
from mi_service.dbv1.core import Store, check
from mi_service.store import token
from tools.watch_prices import HOME, latest_close
from tools.watchlist import active


def registered(symbol):
    check(symbol in active(), 'UNREGISTERED', 404)
    store = Store(HOME/'market')
    check(store.lane=='archive' and store.config.get('watch_prices')==1 and
          symbol in store.config['symbols'], 'WRONG_ARCHIVE',503)
    return store


def reader(key, port=18790):
    server = HTTPServer(('127.0.0.1',port),Handler)
    server.reader = token(key)
    server.writer = None
    server.watch = registered
    server.latest_close = latest_close
    return server


if __name__=='__main__':
    with reader(os.environ['PRISM_DB_READER']) as server:
        server.serve_forever()
