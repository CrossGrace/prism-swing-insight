"""Supervise a single Quick Tunnel without printing URLs, headers or bodies."""
import argparse
import asyncio
from datetime import datetime, timedelta, timezone
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import socket

import httpx
import uvicorn

from .gateway import CONFIG, STATE, HOST, Gateway, local_client, web_token
from tools.status_mcp.server import access_token, monitor_token

PORT = 18797
KST = timezone(timedelta(hours=9))


def write(path, text):
    tmp = path.with_suffix(".new")
    with tmp.open("w") as out:
        out.write(text)
    os.replace(tmp,path)


def publish(host, ok, mode):
    stamp = datetime.now(KST).isoformat(timespec="seconds")
    write(STATE,json.dumps({"host":host, "at":stamp, "ok":ok, "mode":mode}))
    suffix = "/mcp" if mode == "mcp" else ""
    write(CONFIG/"url", ("https://"+host+suffix+"\n") if ok else "")


async def probe(client, gateway, path, method, expected, *, ip=None):
    # A status alone could be a response from a different proxy.
    nonce = secrets.token_hex(16)
    headers = {"X-Prism-Challenge":nonce}
    extensions = {}
    if ip:
        # Pin the TCP destination, preserve TLS verification and exercise Serve header replacement.
        headers.update({"Host":gateway.host, "X-Forwarded-For":"192.0.2.1",
                        "Tailscale-User-Login":"invalid@invalid.test", "X-Forwarded-Host":"invalid.test"})
        extensions["sni_hostname"] = gateway.host
    r = await client.request(method, "https://"+(ip or gateway.host)+path,
                             headers=headers, extensions=extensions)
    return r.status_code == expected and hmac.compare_digest(r.headers.get("x-prism-proof",""),
        hmac.digest(gateway.proof, nonce.encode(), "sha256").hex())


async def verify(gateway):
    # Neither the browser secret nor the MCP bearer is sent to an unverified hostname.
    async with httpx.AsyncClient(timeout=7,trust_env=False,follow_redirects=False) as client:
        status = 404 if gateway.mode == "mcp" else 401
        return (await probe(client, gateway, "/api/gui/v1/health", "GET", status)
                and await probe(client, gateway, "/mcp", "POST", 401))


async def drain(pipe):
    while await pipe.readline():
        pass


async def main(mode):
    os.umask(0o077)
    web, token = (None if mode == "mcp" else web_token()), access_token()
    publish("",False,mode)
    binary = Path.home()/".local/bin/cloudflared"
    listener = socket.socket()
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1",PORT))
    listener.listen(64)
    proc = await asyncio.create_subprocess_exec(str(binary),"tunnel","--no-autoupdate",
        "--protocol","http2","--url",f"http://127.0.0.1:{PORT}",
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        env={"HOME":str(Path.home()),"PATH":"/usr/bin:/bin"})
    try:
        async with asyncio.timeout(55):
            while line := await proc.stdout.readline():
                match = re.search(rb"https://([a-z0-9-]+\.trycloudflare\.com)\s",line)
                if match:
                    host = match[1].decode()
                    break
            else:
                raise RuntimeError("quick tunnel startup failed")
        if not HOST.fullmatch(host):
            raise RuntimeError("invalid host")
        reader = asyncio.create_task(drain(proc.stdout))
        async with local_client() as client:
            gateway = Gateway(host,web,token,client,monitor_token(),mode=mode)
            server = uvicorn.Server(uvicorn.Config(gateway,host="127.0.0.1",port=PORT,proxy_headers=False,
                access_log=False,log_level="warning",ws="none",lifespan="off",limit_concurrency=32))
            serving = asyncio.create_task(server.serve(sockets=[listener]))
            failures = 0
            while not serving.done() and not reader.done():
                done,_ = await asyncio.wait([serving,reader],timeout=5 if failures or not server.started else 60)
                if done:
                    break
                try:
                    ok = await verify(gateway)
                except httpx.HTTPError:
                    ok = False
                publish(host,ok,mode)
                failures = 0 if ok else failures+1
                if failures >= 8:
                    break
            server.should_exit = True
            await serving
    finally:
        publish("",False,mode)
        if proc.returncode is None:
            proc.terminate()
            await proc.wait()
        listener.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--mcp-only", action="store_true")
    asyncio.run(main("mcp" if parser.parse_args().mcp_only else "combined"))
