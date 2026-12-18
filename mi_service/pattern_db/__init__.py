"""Read-only technical-analysis knowledge module; no trading or DB writes on import."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import tempfile

SOURCE = "https://github.com/TA-Lib/ta-lib-python"
CORE = "https://github.com/TA-Lib/ta-lib"
SCHEMA_VERSION = 1


def collect_registry(*, expected_version: str, engine=None, function_factory=None):
    """Read metadata from a caller-pinned TA-Lib installation."""
    if engine is None:
        import talib as engine
        from talib import abstract
        function_factory = abstract.Function
    if function_factory is None:
        raise ValueError("function_factory required for injected engine")
    version = str(engine.__version__)
    if version != expected_version:
        raise ValueError(f"TA-Lib version mismatch: {version} != {expected_version}")
    core_version = getattr(engine, "__ta_version__", None)
    if isinstance(core_version, bytes):
        core_version = core_version.decode("utf-8")
    if not core_version:
        raise ValueError("TA-Lib core version unavailable")
    rows = {}
    for group, names in sorted(engine.get_function_groups().items()):
        for name in sorted(names):
            if not re.fullmatch(r"[A-Z][A-Z0-9_]*", name) or name in rows:
                raise ValueError(f"invalid or duplicate function: {name}")
            f = function_factory(name)
            rows[name] = {
                "id": "talib:" + name,
                "name": name,
                "group": group,
                "metadata": f.info,
                "lookback": int(f.lookback),
                "evidence_status": "UNVERIFIED_FOR_RETURNS",
                "probability": None,
                "source": SOURCE,
            }
    if not rows or set(rows) != set(engine.get_functions()):
        raise ValueError("incomplete TA-Lib registry")
    return {
        "schema_version": SCHEMA_VERSION,
        "wrapper_version": version,
        "core_version": str(core_version),
        "sources": [SOURCE, CORE],
        "functions": [rows[name] for name in sorted(rows)],
    }


def _json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2, allow_nan=False)


def publish_wiki(registry, output: Path) -> Path:
    """Create a deterministic versioned snapshot; never overwrite an existing wiki."""
    payload = _json(registry) + "\n"
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    target = output / digest
    if target.exists():
        if (target / "registry.json").read_text(encoding="utf-8") != payload:
            raise ValueError("existing snapshot does not match registry")
        return target
    with tempfile.TemporaryDirectory(dir=output) as tmp:
        stage = Path(tmp) / "snapshot"
        stage.mkdir()
        (stage / "registry.json").write_text(payload, encoding="utf-8")
        (stage / "SCHEMA.md").write_text(
            "# Pattern Wiki schema v1\n\n"
            "Generated function metadata is not a trading rule or a probability.\n"
            "Human/LLM research belongs in separately reviewed evidence pages.\n"
            "Unknown probabilities remain null. Raw pattern codes are not confidence scores.\n"
            f"Wrapper: {registry['wrapper_version']}; core: {registry['core_version']}.\n",
            encoding="utf-8",
        )
        (stage / "functions").mkdir()
        index = ["# TA-Lib function index", "", f"Functions: {len(registry['functions'])}", ""]
        for row in registry["functions"]:
            name = row["name"]
            if not re.fullmatch(r"[A-Z][A-Z0-9_]*", name):
                raise ValueError("unsafe function name")
            index.append(f"- [{name}](functions/{name}.md) — {row['group']}")
            (stage / "functions" / f"{name}.md").write_text(
                f"# {name}\n\nSource: {SOURCE}\n\n"
                f"Core version: {registry['core_version']}\n\n"
                "Return evidence: UNVERIFIED_FOR_RETURNS. Probability: unknown.\n\n"
                "## Machine metadata\n\n```json\n" + _json(row) + "\n```\n",
                encoding="utf-8",
            )
        (stage / "INDEX.md").write_text("\n".join(index) + "\n", encoding="utf-8")
        stage.rename(target)
    return target
