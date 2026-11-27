#!/usr/bin/env python3
"""Verify MTProxy candidates with a real MTProto handshake and resPQ reply."""

from __future__ import annotations

import json
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from urllib.parse import urlencode

from mtproxy_checker import CheckOptions, check_proxy

MAX_WORKERS = 100
CONNECT_TIMEOUT = 2.5
RESPONSE_TIMEOUT = 3.0


def check_one(proxy: dict[str, object]) -> dict[str, object] | None:
    server = str(proxy.get("server", ""))
    port = int(proxy.get("port", 0))
    secret = str(proxy.get("secret", ""))
    if not server or not (1 <= port <= 65535) or not secret:
        return None

    target = "https://t.me/proxy?" + urlencode(
        {"server": server, "port": port, "secret": secret}
    )
    result = check_proxy(
        target,
        CheckOptions(
            connect_timeout=CONNECT_TIMEOUT,
            response_timeout=RESPONSE_TIMEOUT,
        ),
    )
    if not result.ok or result.rtt_ms is None:
        return None

    return {
        "server": server,
        "port": port,
        "secret": secret,
        "ip": str(proxy.get("ip", server)),
        "ping": max(1, round(result.rtt_ms)),
        "mode": result.mode.value if result.mode else "unknown",
        "dc": result.dc,
    }


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: check.py INPUT.json OUTPUT.json", file=sys.stderr)
        return 2

    source = Path(sys.argv[1])
    target = Path(sys.argv[2])
    proxies = json.loads(source.read_text(encoding="utf-8"))
    results: list[dict[str, object]] = []

    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as executor:
        futures = [executor.submit(check_one, proxy) for proxy in proxies]
        for index, future in enumerate(as_completed(futures), start=1):
            try:
                item = future.result()
                if item:
                    results.append(item)
            except Exception as exc:  # Individual bad proxies must not abort a run.
                print(f"candidate check failed: {type(exc).__name__}", file=sys.stderr)
            if index % 50 == 0 or index == len(futures):
                print(f"checked {index}/{len(futures)} candidates; {len(results)} valid", flush=True)

    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(results), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
