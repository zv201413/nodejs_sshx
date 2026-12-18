#!/usr/bin/env python3
"""Vendor the native TG plugin and launcher from the sibling docker-opencode repository."""
from pathlib import Path
import hashlib
import json
import re

root = Path(__file__).resolve().parents[1]
source = root.parent / 'docker-opencode'
version = re.search(r'ARG OPENCODE_VERSION=([^\s]+)', (source / 'Dockerfile').read_text()).group(1)
sdk = json.loads((source / 'package.json').read_text())['dependencies']['@opencode-ai/sdk']
files = {f'telegram/{file.name}': file.read_bytes() for file in (source / 'telegram').glob('*.mjs')}
files['scripts/install-telegram.mjs'] = (source / 'scripts/install-telegram.mjs').read_bytes()
files['scripts/start-opencode.sh'] = (source / 'scripts/start-opencode.sh').read_bytes()
metadata = {'opencode': version, 'sdk': sdk,
    'source': 'https://github.com/zv201413/docker-opencode',
    'sha256': {name: hashlib.sha256(data).hexdigest() for name, data in sorted(files.items())}}
files['versions.json'] = (json.dumps(metadata, indent=2) + '\n').encode()
for target in [root / 'integrations/opencode', root / 'altare/integrations/opencode']:
    for name, data in files.items():
        destination = target / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(data)
print(f'Bundled native TG plugin: OpenCode {version}, SDK {sdk}, {len(files)} files; root and Altare synced.')
