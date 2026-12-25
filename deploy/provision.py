"""Provision one private editor workspace on an idle Box. Never print secrets."""
import argparse
import os
from pathlib import Path
import re
import secrets
import tempfile


def provision(state):
    clients = Path(state) / "clients"
    clients.mkdir(mode=0o700, parents=True, exist_ok=True)
    if clients.is_symlink() or clients.stat().st_mode & 0o077:
        raise ValueError("clients must be a private directory (0700)")
    owner = secrets.token_hex(16)
    with tempfile.TemporaryDirectory(dir=clients) as staging:
        for name, size in (("receiver.key", 32), ("instance", 16)):
            with open(Path(staging) / name, "x", encoding="ascii",
                      opener=lambda p, flags: os.open(p, flags, 0o600)) as file:
                file.write(secrets.token_hex(size) + "\n")
        destination = clients / owner
        if destination.exists():
            raise FileExistsError(destination)
        Path(staging).rename(destination)
    return owner


def check(state):
    """Read-only audit before a relay restart. Never display key material."""
    from outbox import paired_markers
    clients = Path(state) / "clients"
    if clients.is_symlink() or clients.stat().st_mode & 0o077:
        raise ValueError("Unsafe clients directory")
    keys = set()
    for owner in paired_markers(Path(state)):
        folder = clients / owner
        if folder.stat().st_mode & 0o077:
            raise ValueError("Unsafe pairing directory")
        for name in ("receiver.key", "instance"):
            path = folder / name
            if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077:
                raise ValueError("Unsafe pairing file")
        key = (folder / "receiver.key").read_text(encoding="ascii").strip()
        if not re.fullmatch("[a-f0-9]{64}", key) or key in keys:
            raise ValueError("Invalid or duplicate receiver key")
        keys.add(key)
    return len(keys)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", type=Path, help="private WICI_TRANSFER_STATE directory")
    parser.add_argument("--check", action="store_true", help="audit without provisioning")
    args = parser.parse_args(argv)
    print(check(args.state) if args.check else provision(args.state))


if __name__ == "__main__":
    main()
