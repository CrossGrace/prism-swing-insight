import json
from types import SimpleNamespace

import pytest

from mi_service.pattern_db import collect_registry, publish_wiki


def fake():
    return SimpleNamespace(
        __version__="test",
        __ta_version__=b"core-test",
        get_function_groups=lambda: {"Pattern Recognition": ["CDLDOJI"], "Momentum Indicators": ["RSI"]},
        get_functions=lambda: ["RSI", "CDLDOJI"],
    )


def factory(name):
    return SimpleNamespace(info={"name": name, "parameters": {}}, lookback=10)


def test_seed_wiki(tmp_path):
    registry = collect_registry(expected_version="test", engine=fake(), function_factory=factory)
    assert len(registry["functions"]) == 2
    assert registry["core_version"] == "core-test"
    assert all(row["probability"] is None for row in registry["functions"])
    path = publish_wiki(registry, tmp_path)
    assert publish_wiki(registry, tmp_path) == path
    assert json.loads((path / "registry.json").read_text()) == registry
    assert (path / "functions/CDLDOJI.md").is_file()
    assert "CDLDOJI" in (path / "INDEX.md").read_text()


def test_version_mismatch():
    with pytest.raises(ValueError, match="version mismatch"):
        collect_registry(expected_version="wrong", engine=fake(), function_factory=factory)


def test_incomplete_registry():
    engine = fake()
    engine.get_functions = lambda: ["RSI", "CDLDOJI", "SMA"]
    with pytest.raises(ValueError, match="incomplete"):
        collect_registry(expected_version="test", engine=engine, function_factory=factory)
