"""Open the trial's current DSH launch URL locally without printing its token."""

import re
import subprocess
from pathlib import Path

compose = Path(__file__).with_name("compose.yaml")
container = subprocess.check_output(
    ["docker", "compose", "-f", str(compose), "ps", "-q", "superagent"], text=True
).strip()
if not container:
    raise SystemExit("Superagent is not running.")

url = None
with subprocess.Popen(
    ["docker", "logs", container], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
) as logs:
    for line in logs.stdout:
        match = re.fullmatch(r"dsh web: (http://127\.0\.0\.1:3082/\?token=[A-Za-z0-9_.~%=-]+)", line.strip())
        if match:
            url = match.group(1)
if not url:
    raise SystemExit("The service has not printed its local launch URL yet.")
subprocess.run(["open", url], check=True)
