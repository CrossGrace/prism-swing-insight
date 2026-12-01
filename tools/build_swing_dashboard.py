"""Publish the minute simulation workspace and optional historical OCI chart."""

from base64 import b64decode
import json
import os
from pathlib import Path
import shutil
from zlib import decompress

ROOT = Path(__file__).resolve().parents[1]


def render_fast_trade_chart(output: Path) -> None:
    """Render the OCI snapshot from Netlify build variables."""
    key = "PRISM_FAST_TRADES_20261127_ZLIB"
    encoded = os.environ.get(key)
    if not encoded:
        chunks = [os.environ.get(f"{key}_{i}", "") for i in range(1, 4)]
        if not any(chunks):
            return
        if not all(chunks):
            raise ValueError("Incomplete Netlify OCI chart snapshot.")
        encoded = "".join(chunks)
    rows = json.loads(decompress(b64decode(encoded, validate=True)))
    if len(rows) != 52 or sum(len(trades) for _, trades in rows) != 426:
        raise ValueError("Unexpected coverage for the OCI fast-trade chart.")
    data = json.dumps(rows, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    data = data.replace("<", "\\u003c")
    template = (ROOT / "dashboard/fast-trades.html").read_text(encoding="utf-8")
    chart = output / "fast-trades"
    chart.mkdir(parents=True, exist_ok=True)
    (chart / "index.html").write_text(
        template.replace("__PRISM_FAST_TRADES_DATA__", data), encoding="utf-8",
    )


if __name__ == "__main__":
    output = ROOT / "dist/swing-dashboard"
    shutil.copytree(ROOT / "dashboard/swing", output, dirs_exist_ok=True)
    render_fast_trade_chart(output)
