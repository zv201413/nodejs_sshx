#!/usr/bin/env python3
"""Build a public deployment ZIP, or the local Altare profile with its configuration."""

import argparse
import os
from pathlib import Path
import tempfile
import zipfile


root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--profile', choices=['altare'], help='Build the local Altare package including its configuration')
args = parser.parse_args()
source = root / args.profile if args.profile else root
files = [
    "index.js", "log-limit.js", "runtime-files.js", "tls-cert.js",
    "tls-links.js", "hyp2p.js", "startup-command.js", "opencode-service.js", "opencode-cli.js", "package.json", "index.html", "docs/opencode-telegram.md",
]
if args.profile:
    files += ['application.properties', 'WEB-TERMINAL.md']
contents = [(name, (source / name).read_bytes()) for name in files]
bundle = source / 'integrations/opencode'
contents += [(file.relative_to(source).as_posix(), file.read_bytes()) for file in sorted(bundle.rglob('*')) if file.is_file()]
destination = root / 'deploy' / ('altare-web-terminal.zip' if args.profile else 'nodejs-sshx-pterodactyl.zip')
destination.parent.mkdir(parents=True, exist_ok=True)
with tempfile.NamedTemporaryFile(dir=destination.parent, suffix=".zip", delete=False) as temp:
    temporary = Path(temp.name)
try:
    with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in contents:
            entry = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.create_system = 3
            entry.external_attr = (0o100600 if name == 'application.properties' else 0o100644) << 16
            archive.writestr(entry, data)
    os.chmod(temporary, 0o600 if args.profile else 0o644)
    os.replace(temporary, destination)
finally:
    temporary.unlink(missing_ok=True)
policy = 'includes local configuration' if args.profile else 'existing application.properties is preserved'
print(f"Built {destination} ({len(contents)} files; {policy})")
