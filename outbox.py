"""Durable transfer metadata for a single paired workspace."""
import hashlib
import hmac
import time
import re
import uuid
import os
import sqlite3
from contextlib import closing
from pathlib import Path

MEDIA = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".mp4", ".mkv",
         ".webm", ".mov", ".wav", ".flac", ".mp3", ".ogg", ".m4a", ".opus"}


def artifacts(history, all_outputs):
    if not history["status"]["completed"]:
        return
    graph = history["prompt"][2]
    for node_id, output in history["outputs"].items():
        if not all_outputs and graph.get(str(node_id), {}).get("class_type") != "WiCiSaveImage":
            continue
        for items in output.values():
            if not isinstance(items, list):
                continue
            for item in items:
                if not isinstance(item, dict) or item.get("type") != "output":
                    continue
                name, folder = item.get("filename"), item.get("subfolder", "")
                if not isinstance(name, str) or not isinstance(folder, str):
                    continue
                if Path(name).name != name or Path(name).suffix.lower() not in MEDIA:
                    continue
                yield Path(folder) / name


def tag_editor(data, secret):
    """Called before enqueue. Only the paired proxy can opt a job into delivery."""
    extra = data.get("extra_data")
    if not isinstance(extra, dict):
        return data
    extra.pop("wici_delivery", None)
    signature = extra.pop("wici_ticket", None)
    job = data.get("prompt_id")
    if isinstance(job, str) and isinstance(signature, str) and signature.isascii():
        expected = hmac.new(secret.encode(), b"editor:" + job.encode(), "sha256").hexdigest()
        if hmac.compare_digest(expected, signature):
            extra["wici_delivery"] = "editor"
    return data


def editor_jobs(histories):
    for job, history in histories.items():
        prompt = history.get("prompt", ())
        if (len(prompt) >= 4 and prompt[1] == job and isinstance(prompt[3], dict)
                and prompt[3].get("wici_delivery") == "editor"):
            yield job, history


class Outbox:
    def __init__(self, root, db, owner=None):
        self.owner = owner
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.db = db
        self.seen = set()
        self.output_hours = 24
        with closing(sqlite3.connect(db)) as con:
            con.execute("""CREATE TABLE IF NOT EXISTS pending (
                id TEXT PRIMARY KEY, path TEXT, size INTEGER, sha256 TEXT)""")

            con.execute("""CREATE TABLE IF NOT EXISTS delivered (
                id TEXT PRIMARY KEY, path TEXT, sha256 TEXT, expires INTEGER)""")

            if 'queued' not in {r[1] for r in con.execute('PRAGMA table_info(pending)')}:
                con.execute('ALTER TABLE pending ADD COLUMN queued INTEGER')
            con.execute('UPDATE pending SET queued=? WHERE queued IS NULL', (int(time.time()),))
            con.execute('CREATE INDEX IF NOT EXISTS pending_path ON pending(path)')
            con.execute('CREATE INDEX IF NOT EXISTS delivered_path ON delivered(path)')

    def source(self, relative):
        if relative.is_absolute() or ".." in relative.parts:
            return None
        path = self.root / relative
        if self.owner and (relative.parts[:2] != ("wici-client", self.owner) or path.resolve() != path):
            return None
        if not path.resolve().is_relative_to(self.root) or not path.is_file():
            return None
        return path

    def _register(self, job, relative, path):
        with path.open("rb") as stream:
            before = os.fstat(stream.fileno())
            sha = hashlib.file_digest(stream, "sha256").hexdigest()
        after = path.stat()
        if (not os.path.samestat(before, after) or before.st_mtime_ns != after.st_mtime_ns
                or before.st_size != after.st_size or not after.st_size):
            raise OSError("Output changed during registration")
        key = hashlib.sha256(f"{job}\0{relative}\0{sha}".encode()).hexdigest()
        with closing(sqlite3.connect(self.db)) as con, con:
            con.execute("""INSERT OR IGNORE INTO pending(id,path,size,sha256,queued)
                          SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM delivered WHERE id=?)""",
                        (key, str(relative), after.st_size, sha, int(time.time()), key))

    def collect(self, histories, all_outputs=False):
        # A failed snapshot must never grant a maintenance drain. Retry the entire
        # unfinished job on the next poll (registration is idempotent).
        self.seen.intersection_update(histories)
        for job, history in histories.items():
            if job in self.seen:
                continue
            for relative in set(artifacts(history, all_outputs)):
                path = self.source(relative)
                if path:
                    self._register(job, relative, path)
                elif self.owner and relative.parts[:2] == ('wici-client', self.owner) and not (
                        self.root / relative).is_symlink():
                    raise FileNotFoundError("Missing private output")
            self.seen.add(job)

    def reconcile(self):
        """Recover complete native images after history loss. Only the paired
        editor generates these job directories, never a bridge or vendor node."""
        if not self.owner:
            return 0
        from PIL import Image
        base = self.root / 'wici-client' / self.owner
        if not base.exists():
            return 0
        if base.resolve() != base:
            raise ValueError('Unsafe workspace')
        unresolved = 0
        with closing(sqlite3.connect(self.db)) as db:
            for folder in base.iterdir():
                if not re.fullmatch('[a-f0-9]{32}', folder.name) or folder.is_symlink() or not folder.is_dir():
                    continue
                for file in folder.iterdir():
                    rel = file.relative_to(self.root)
                    if file.suffix.lower() not in MEDIA or not self.source(rel):
                        continue
                    if db.execute("""SELECT 1 FROM pending WHERE path=?
                                     UNION ALL SELECT 1 FROM delivered WHERE path=? LIMIT 1""",
                                  (str(rel), str(rel))).fetchone():
                        continue
                    if file.suffix.lower() != '.png' or file.stat().st_nlink != 1:
                        unresolved += 1
                        continue
                    try:
                        with Image.open(file, formats=['PNG']) as image:
                            image.verify()
                        with Image.open(file, formats=['PNG']) as image:
                            image.load()
                    except (OSError, SyntaxError, ValueError):
                        unresolved += 1
                        continue
                    self._register(str(uuid.UUID(hex=folder.name)), rel, file)
                try:
                    folder.rmdir()
                except OSError:
                    pass
        return unresolved

    def summary(self):
        with closing(sqlite3.connect(self.db)) as db:
            count, size, oldest = db.execute(
                "SELECT count(*),coalesce(sum(size),0),min(queued) FROM pending").fetchone()
        return dict(pending=count, pendingBytes=size,
                    oldestSeconds=max(0, int(time.time()) - oldest) if oldest is not None else 0)

    def pending(self, after=0):
        with closing(sqlite3.connect(self.db)) as con:
            rows = con.execute("""SELECT rowid,id,path,size,sha256 FROM pending
                                  WHERE rowid > ? ORDER BY rowid LIMIT 32""", (after,))
            return [dict(cursor=i, id=k, name=Path(p).name, size=s, sha256=h)
                    for i, k, p, s, h in rows]

    def file(self, key):
        with closing(sqlite3.connect(self.db)) as con:
            row = con.execute("SELECT path FROM pending WHERE id=?", (key,)).fetchone()
            return self.source(Path(row[0])) if row else None

    def acknowledge(self, key, sha):
        with closing(sqlite3.connect(self.db)) as con, con:
            con.execute("""INSERT OR IGNORE INTO delivered
                           SELECT id,path,sha256,? FROM pending WHERE id=? AND sha256=?""",
                        (int(time.time()) + self.output_hours * 3600, key, sha))
            return con.execute("DELETE FROM pending WHERE id=? AND sha256=?", (key, sha)).rowcount == 1

    def expire(self, now, pressure=False):
        # Only delete private, immutable editor artifacts after a verified receipt.
        with closing(sqlite3.connect(self.db)) as con, con:
            rows = con.execute("""SELECT id,path,sha256 FROM delivered d WHERE expires>0 AND (expires<=? OR ?)
                              AND NOT EXISTS(SELECT 1 FROM pending p WHERE p.path=d.path)
                              AND NOT EXISTS(SELECT 1 FROM delivered r WHERE r.path=d.path AND r.expires>? AND NOT ?)
                              ORDER BY expires LIMIT 64""", (now, pressure, now, pressure))
            for key, name, sha in rows.fetchall():
                path = self.source(Path(name))
                if name.startswith("wici-client/") and path and not path.is_symlink():
                    if path.resolve() == path and path.stat().st_nlink == 1:
                        with path.open("rb") as stream:
                            if hashlib.file_digest(stream, "sha256").hexdigest() == sha:
                                path.unlink(missing_ok=True)
                # Retain evidence for modified or linked files. Never rediscover
                # them as fresh output and later delete them under a new hash.
                if not path or not path.exists():
                    con.execute("DELETE FROM delivered WHERE id=?", (key,))
                else:
                    con.execute("UPDATE delivered SET expires=0 WHERE id=?", (key,))


def paired_markers(state):
    """The public marker identifies a pairing, independent of its private key."""
    markers = {}
    for folder in (state / "clients").iterdir():
        if folder.is_symlink() or not re.fullmatch("[a-f0-9]{32}", folder.name):
            continue
        source = folder / "instance"
        if source.is_symlink() or not source.is_file():
            raise ValueError("Missing or unsafe pairing marker")
        marker = source.read_text(encoding="ascii").strip()
        if not re.fullmatch("[a-f0-9]{32}", marker) or marker in markers.values():
            raise ValueError("Invalid or duplicate pairing marker")
        markers[folder.name] = marker
    return markers
