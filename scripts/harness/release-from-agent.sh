#!/bin/sh
# Runs `pnpm release` from an agent shell, where there is no terminal: npm's
# 2FA web login fails with EOTP without a TTY, and macOS `script` fails with
# `tcgetattr/ioctl: Operation not supported on socket` when stdin is a socket
# or FIFO. Using Python's `pty.openpty()` allocates a real pseudo-terminal
# regardless of the caller's stdin, opens npm's authentication URL in the
# browser as soon as it is printed, and leaves the approval to Joel.
#
# Usage: scripts/harness/release-from-agent.sh [log file]
set -eu
cd "$(git rev-parse --show-toplevel)"
log="${1:-.tmp/release-from-agent.log}"
mkdir -p "$(dirname "$log")"

exec python3 -u - "$log" <<'PY'
import os
import pty
import re
import select
import subprocess
import sys

log_path = sys.argv[1]
url_re = re.compile(r"https://www\.npmjs\.com/(?:auth/cli/|login\?next=/login/cli/)[0-9a-f-]{36}")

master, slave = pty.openpty()
proc = subprocess.Popen(
    ["pnpm", "release"],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    close_fds=True,
)
os.close(slave)

opened = set()
tail_buf = ""
summary_line = ""

with open(log_path, "wb") as log_file:
    while True:
        ready, _, _ = select.select([master], [], [], 0.5)
        if master in ready:
            try:
                chunk = os.read(master, 4096)
            except OSError:
                break
            if not chunk:
                break
            log_file.write(chunk)
            log_file.flush()
            text = chunk.decode("utf-8", "replace")
            tail_buf = (tail_buf + text)[-4096:]
            for match in url_re.finditer(tail_buf):
                url = match.group(0)
                if url not in opened:
                    opened.add(url)
                    subprocess.run(["open", url], check=False)
                    print(f"release-from-agent: approve npm 2FA in the browser: {url}", flush=True)
            for line in text.replace("\r", "").splitlines():
                if "release: done" in line or "release FAILED" in line:
                    summary_line = line
        if proc.poll() is not None:
            while True:
                r2, _, _ = select.select([master], [], [], 0.1)
                if master not in r2:
                    break
                try:
                    c2 = os.read(master, 4096)
                except OSError:
                    break
                if not c2:
                    break
                log_file.write(c2)
                log_file.flush()
                for line in c2.decode("utf-8", "replace").replace("\r", "").splitlines():
                    if "release: done" in line or "release FAILED" in line:
                        summary_line = line
            break

os.close(master)
status = proc.wait()
if summary_line:
    print(summary_line, flush=True)
sys.exit(status)
PY
