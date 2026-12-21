"""WSL service entry point. Run from a pinned, clean main or release checkout."""
import fcntl
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys


def require(condition):
    if not condition:
        raise ValueError("invalid configuration")


def git(*args):
    return subprocess.check_output(["git", *args], env={"PATH": os.environ["PATH"]},
                                   stderr=subprocess.DEVNULL, text=True, timeout=15).strip()


def start(role, action):
    branch, port = {"stage": ("main", "8284"), "prod": ("release", "8283")}[role]
    cwd = Path.cwd()
    env = os.environ
    require(env.get("PRISM_MI_ROLE", role) == role)
    archive = {}
    if action in ("dashboard", "midnight") and ("PRISM_MI_PORT" in env or "PRISM_MI_LANE" in env):
        api_port = env.get("PRISM_MI_PORT", "")
        require(env.get("PRISM_MI_LANE") == "archive" and re.fullmatch("[1-9][0-9]{0,4}", api_port)
                and int(api_port) <= 65535 and api_port != port)
        # Midnight selects its own active checkout. Check that reader at child launch.
        require(action == "midnight" or (cwd / "server/handlers/mi-reader.mjs").is_file())
        archive = dict(PRISM_MI_PORT=api_port, PRISM_MI_LANE="archive")
    require(cwd == Path(__file__).resolve().parents[1] == Path(git("rev-parse", "--show-toplevel")))
    require(cwd.name == branch and git("symbolic-ref", "HEAD") == "refs/heads/" + branch)
    sha = git("rev-parse", "HEAD")
    require(sha == env["PRISM_MI_SHA"] == git("rev-parse", "refs/remotes/origin/" + branch))
    require(not git("status", "--porcelain", "--ignored=matching", "--untracked-files=all"))
    require(env.get("PRISM_LOCAL_PORT", port) == port and env.get("PRISM_LOCAL_HOST", "127.0.0.1") == "127.0.0.1")
    require("PRISM_LOCAL_RELEASE_HOME" not in env and env.get("PRISM_LOCAL_MI_ENABLED", "0") == "0")
    prod = Path(env["PRISM_MI_PROD_ROOT"])
    base = cwd.parent
    require(str(prod.resolve(strict=True)) == env["PRISM_MI_PROD_ROOT"] and prod.is_dir())
    require(prod != base and base not in prod.parents and prod not in base.parents)
    root = base / "stage-data" if role == "stage" else prod
    require(str(root) == env.get("PRISM_STORAGE_ROOT", str(root)) and root.resolve() == root)
    directory = root / "4_local_database"
    db = directory / "prism.sqlite"
    require(directory.resolve() == directory)
    for suffix in ("", "-wal", "-shm", "-journal"):
        file = Path(str(db) + suffix)
        require(not file.is_symlink() and (not file.exists() or file.is_file() and file.stat().st_nlink == 1))
    child = dict(PATH=env["PATH"], PRISM_LOCAL_HOST="127.0.0.1", PRISM_LOCAL_PORT=port,
                 PRISM_STORAGE_ROOT=str(root))
    if role == "stage":
        for source, target in ((root, prod), (directory, prod / "4_local_database"),
                               (db, prod / "4_local_database/prism.sqlite")):
            require(not source.exists() or not target.exists() or not source.samefile(target))
        require(not any(env.get(k) for k in ("PRISM_LOCAL_PUBLIC_ORIGIN", "PRISM_MI_CUTOVER", "PRISM_MI_ACTIVATE")))
        require(action in ("dashboard", "fixture"))
    else:
        require(action in ("dashboard", "collect", "midnight") and db.is_file())
        with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as connection:
            connection.execute("SELECT table_name, record_key, value_json FROM prism_records LIMIT 1")
        connection.close()
    os.umask(0o077)
    if action in ("dashboard", "midnight"):
        child.update(archive)
        if role == "prod":
            require(env.get("PRISM_MI_ACTIVATE") == sha)
        if role == "prod" and env.get("PRISM_LOCAL_PUBLIC_ORIGIN"):
            child["PRISM_LOCAL_PUBLIC_ORIGIN"] = env["PRISM_LOCAL_PUBLIC_ORIGIN"]
        args = ["server/local-dashboard.mjs"]
        if action == "midnight":
            if env.get("PRISM_MI_GIT_ASKPASS"):
                helper = Path(env["PRISM_MI_GIT_ASKPASS"])
                require(helper.is_absolute() and helper.resolve(strict=True) == helper and helper.is_file()
                        and helper.stat().st_uid == os.getuid() and not helper.stat().st_mode & 0o077
                        and os.access(helper, os.X_OK) and base not in helper.parents)
                child["PRISM_MI_GIT_ASKPASS"] = str(helper)
            home = base / "prod-releases"
            require(home.resolve() == home)
            home.mkdir(exist_ok=True, mode=0o700)
            fd = os.open(home, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            os.set_inheritable(fd, True)
            child.update(PRISM_MI_DEPLOY_FD=str(fd), PRISM_MI_BOOTSTRAP=sha, PRISM_LOCAL_RELEASE_HOME=str(home))
            args = ["deploy/local-midnight.mjs"]
    elif action == "fixture":
        args = ["--test", "--experimental-test-isolation=none", "tests/local-mi-schedule.test.mjs"]
    else:
        require(env.get("PRISM_MI_CUTOVER") == sha)
        # Hold the directory lock through exec. No lease expiry during slow requests.
        fd = os.open(directory, os.O_DIRECTORY | os.O_RDONLY)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.set_inheritable(fd, True)
        for name in ("PRISM_MI_PYTHON", "FRED_API_KEY", "DART_API_KEY", "DART_CORP_CODE_010060",
                     "PERPLEXITY_API_KEY", "OPENAI_API_KEY", "PRISM_MI_DISPATCH_TOLERANCE_MS"):
            if name in env:
                child[name] = env[name]
        child["PRISM_MI_LOCK_FD"] = str(fd)
        args = ["deploy/local-mi-schedule.mjs"]
    print(role, action, branch, sha, flush=True)
    os.execvpe("node", ["node", *args], child)


if __name__ == "__main__":
    try:
        start(*sys.argv[1:])
    except Exception:
        sys.exit("MI service refused (check branch, pin, paths, role, database and lock)")
