"""Synthetic DNS policy oracle; never performs a network lookup."""
import json
import socket
import sys
from unittest.mock import patch

from nanobot.security.network import configure_ssrf_whitelist, resolve_url_target

results = []
for case in json.load(sys.stdin):
    configure_ssrf_whitelist(case.get("allowed", []))
    infos = [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 0)) for ip in case["addresses"]]
    with patch("socket.getaddrinfo", return_value=infos):
        results.append(resolve_url_target(case["url"], allow_loopback=case.get("loopback", False))[0])
json.dump(results, sys.stdout)
