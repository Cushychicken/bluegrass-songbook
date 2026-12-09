"""Transactional SQLite storage and validated, fast-forward Git publication."""

import hashlib
import json
import logging
import os
import sqlite3
import subprocess
import tempfile
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path


class Invalid(ValueError):
    pass


class Conflict(ValueError):
    pass


class Upstream(RuntimeError):
    pass


def validate(songs):
    def require(condition, message):
        if not condition:
            raise Invalid(message)

    def strings(obj, fields):
        return all(field not in obj or isinstance(obj[field], str) for field in fields)

    require(isinstance(songs, list), "The catalog must be an array of songs.")
    seen = set()
    for song in songs:
        require(isinstance(song, dict), "Each song must be an object.")
        require(all(isinstance(song.get(key), str) and song[key].strip()
                    for key in ("id", "title", "key")), "Song ID, title and key are required.")
        song_id = song["id"]
        require(song_id not in seen and not any(ord(char) < 32 for char in song_id),
                f"Duplicate or invalid song ID: {song_id}")
        seen.add(song_id)
        require(strings(song, ("artist", "album", "songwriter", "time_signature", "notes",
                               "source_url", "chord_source_url")),
                f"{song_id}: Metadata must be text.")
        if "album_track" in song:
            track = song["album_track"]
            require(type(track) is int and 0 < track <= (2**53 - 1),
                    f"{song_id}: Album track must be a positive integer.")
        require(isinstance(song.get("sections"), list), f"{song_id}: Sections must be an array.")
        section_ids = set()
        for section in song["sections"]:
            require(isinstance(section, dict) and strings(section, ("label",)) and
                    isinstance(section.get("type"), str) and section["type"].strip() and
                    isinstance(section.get("lines"), list), f"{song_id}: Invalid lyric section.")
            if "lyric_section_id" in section:
                section_id = section["lyric_section_id"]
                require(isinstance(section_id, str) and section_id.strip() and section_id not in section_ids,
                        f"{song_id}: Invalid or duplicate lyric section ID.")
                section_ids.add(section_id)
            if "chorus_placeholder" in section:
                require(section["chorus_placeholder"] is True and section["type"] == "chorus"
                        and not section["lines"], f"{song_id}: A chorus placeholder has no lyrics.")
            for line in section["lines"]:
                require(isinstance(line, dict) and strings(line, ("lyrics", "chords")),
                        f"{song_id}: Invalid lyric line.")
                if "segments" in line:
                    require(isinstance(line["segments"], list), f"{song_id}: Invalid segments.")
                    for segment in line["segments"]:
                        require(isinstance(segment, dict) and isinstance(segment.get("text"), str)
                                and strings(segment, ("chord",)), f"{song_id}: Invalid segment.")
        charts = song.get("chord_charts", [])
        require(isinstance(charts, list), f"{song_id}: Charts must be an array.")
        for chart in charts:
            require(isinstance(chart, dict) and strings(chart, ("label", "notes")) and
                    isinstance(chart.get("type"), str) and chart["type"].strip(),
                    f"{song_id}: Each chart needs a type.")
            if "lyric_section_id" in chart:
                section_id = chart["lyric_section_id"]
                require(isinstance(section_id, str) and section_id in section_ids,
                        f"{song_id}: A chord chart refers to a missing lyric section.")
            rows = chart.get("measures")
            require(isinstance(rows, list) and rows, f"{song_id}: Each chart needs measures.")
            for row in rows:
                require(isinstance(row, list) and row and
                        all(isinstance(bar, str) and bar.strip() and "\n" not in bar for bar in row),
                        f"{song_id}: Every measure needs a chord or repeat sign.")
    try:
        encode(songs)
    except (TypeError, ValueError, UnicodeError, RecursionError) as exc:
        raise Invalid("The catalog contains invalid JSON values.") from exc
    return songs


def encode(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2, allow_nan=False)
            + "\n").encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Store:
    def __init__(self, path):
        self.path = Path(path)
        with self.connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS songs (
                    id TEXT PRIMARY KEY, position INTEGER NOT NULL, data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS catalog (
                    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                    version INTEGER NOT NULL, revision TEXT, upstream_hash TEXT,
                    published_hash TEXT
                );
                CREATE TABLE IF NOT EXISTS publication (
                    id TEXT PRIMARY KEY
                );
                INSERT OR IGNORE INTO catalog VALUES (1, 0, NULL, NULL, NULL);
            """)

    @contextmanager
    def connect(self, write=False):
        with closing(sqlite3.connect(self.path, timeout=33)) as db, db:
            db.row_factory = sqlite3.Row
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db

    @staticmethod
    def songs(db):
        return [json.loads(row[0]) for row in db.execute("SELECT data FROM songs ORDER BY position")]

    @staticmethod
    def state(db):
        return db.execute("SELECT * FROM catalog WHERE singleton = 1").fetchone()

    def snapshot(self):
        with self.connect() as db:
            db.execute("BEGIN")
            state = self.state(db)
            songs = self.songs(db)
            published_ids = [row[0] for row in db.execute("SELECT id FROM publication ORDER BY id")]
            return dict(songs=songs, published_ids=published_ids, version=state["version"], revision=state["revision"],
                        dirty=sha(encode(songs)) != state["published_hash"])

    def check(self, db, version):
        if type(version) is not int or self.state(db)["version"] != version:
            raise Conflict("The saved catalog changed. Reload before applying this edit.")

    @staticmethod
    def replace(db, songs):
        db.execute("DELETE FROM songs")
        db.executemany("INSERT INTO songs VALUES (?, ?, ?)",
                       [(song["id"], i, encode(song)) for i, song in enumerate(songs)])
        db.execute("UPDATE catalog SET version = version + 1")

    @staticmethod
    def insert(db, song):
        if db.execute("SELECT 1 FROM songs WHERE id = ?", (song["id"],)).fetchone():
            raise Conflict("A song with this ID already exists.")
        db.execute("INSERT INTO songs SELECT ?, COALESCE(MAX(position) + 1, 0), ? FROM songs",
                   (song["id"], encode(song)))

    def get(self, song_id):
        with self.connect() as db:
            row = db.execute("SELECT data FROM songs WHERE id = ?", (song_id,)).fetchone()
            return json.loads(row[0]) if row else None

    def create(self, song):
        validate([song])
        with self.connect(write=True) as db:
            self.insert(db, song)
            db.execute("UPDATE catalog SET version = version + 1")

    def update_draft(self, song):
        """Replace an unpublished song in place. Returns False when the song does not exist."""
        validate([song])
        with self.connect(write=True) as db:
            if not db.execute("SELECT 1 FROM songs WHERE id = ?", (song["id"],)).fetchone():
                return False
            if db.execute("SELECT 1 FROM publication WHERE id = ?", (song["id"],)).fetchone():
                raise Conflict("This song is published. Edit it in the editor instead.")
            db.execute("UPDATE songs SET data = ? WHERE id = ?", (encode(song), song["id"]))
            db.execute("UPDATE catalog SET version = version + 1")
            return True

    def save(self, song, version, existing):
        validate([song])
        with self.connect(write=True) as db:
            self.check(db, version)
            if existing:
                if not db.execute("UPDATE songs SET data = ? WHERE id = ?",
                                  (encode(song), song["id"])).rowcount:
                    raise Conflict("This song has been deleted.")
            else:
                self.insert(db, song)
            db.execute("UPDATE catalog SET version = version + 1")

    def delete(self, song_id, version):
        with self.connect(write=True) as db:
            self.check(db, version)
            if not db.execute("DELETE FROM songs WHERE id = ?", (song_id,)).rowcount:
                raise Conflict("This song was already deleted.")
            db.execute("UPDATE catalog SET version = version + 1")

    def backup(self, directory, retain=14):
        directory = Path(directory)
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        target = directory / f"songbook-{stamp}.sqlite3"
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as temp:
            staging = Path(temp.name)
        try:
            with self.connect() as source, closing(sqlite3.connect(staging)) as dest:
                source.backup(dest)
                if dest.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                    raise Invalid("Backup integrity check failed.")
            staging.replace(target)
        finally:
            staging.unlink(missing_ok=True)
        for old in sorted(directory.glob("songbook-*.sqlite3"), reverse=True)[retain:]:
            old.unlink(missing_ok=True)
        return target

    def restore(self, path, version, backup_dir):
        try:
            uri = Path(path).resolve().as_uri() + "?mode=ro&immutable=1"
            with closing(sqlite3.connect(uri, uri=True)) as source:
                # Restrict untrusted backup files to the song table and disable schema functions.
                source.execute("PRAGMA trusted_schema=OFF")
                if source.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                    raise Invalid("Backup integrity check failed.")
                self.state(source)
                rows = source.execute("SELECT id, data FROM songs ORDER BY position").fetchall()
                songs = validate([json.loads(data) for _, data in rows])
                if any(song["id"] != row[0] for song, row in zip(songs, rows)):
                    raise Invalid("Backup song IDs are inconsistent.")
        except (sqlite3.Error, ValueError, RecursionError) as exc:
            raise Invalid("Upload a valid Songbook Editor SQLite backup.") from exc
        with self.connect(write=True) as db:
            self.check(db, version)
            self.backup(backup_dir)
            self.replace(db, songs)


class Publisher:
    def __init__(self, remote, store, backup_dir, site, branch="main"):
        self.remote = remote
        self.store = store
        self.backup_dir = backup_dir
        self.site = site
        self.branch = branch

    def git(self, cwd, *args):
        env = dict(os.environ, GIT_TERMINAL_PROMPT="0",
                   GIT_AUTHOR_NAME="Bluegrass Songbook Editor",
                   GIT_AUTHOR_EMAIL="songbook-editor@users.noreply.github.com",
                   GIT_COMMITTER_NAME="Bluegrass Songbook Editor",
                   GIT_COMMITTER_EMAIL="songbook-editor@users.noreply.github.com")
        try:
            return subprocess.run(["git", *args], cwd=cwd, env=env, check=True,
                                  capture_output=True, timeout=15).stdout.strip()
        except subprocess.CalledProcessError as exc:
            logging.warning("Git %s failed: %s", args[0], exc.stderr.decode(errors="replace").strip())
            if args[0] == "push" and any(mark in exc.stderr for mark in (b"fetch first", b"non-fast-forward", b"failed to update ref")):
                raise Conflict("GitHub changed during publication. Synchronize before retrying.") from exc
        except subprocess.TimeoutExpired:
            logging.warning("Git %s timed out", args[0])
        raise Upstream("GitHub could not complete the request. Local songs remain saved.")

    def update(self, operation, version=None, discard=False, song_id=None, automatic=False,
               draft_ids=None):
        with self.store.connect(write=True) as db, tempfile.TemporaryDirectory() as directory:
            state = self.store.state(db)
            if version is not None:
                self.store.check(db, version)
            self.git(directory, "clone", "--quiet", "--depth=1", "--single-branch",
                     "--branch", self.branch, "--", self.remote, ".")
            revision = self.git(directory, "rev-parse", "HEAD").decode()
            path = Path(directory) / "songs.json"
            try:
                raw = path.read_bytes()
                upstream = validate(json.loads(raw))
            except (ValueError, OSError, RecursionError) as exc:
                raise Upstream(f"GitHub songs.json could not be imported: {exc}") from exc
            upstream_hash = sha(raw)
            published_hash = sha(encode(upstream))
            local = self.store.songs(db)
            changed_upstream = revision != state["revision"]
            pushed = False
            if operation == "initialize" and state["revision"]:
                # Seed publication status for pre-existing databases without overwriting local edits.
                if upstream_hash != state["upstream_hash"]:
                    return
            elif operation == "publish":
                if draft_ids is not None:
                    missing = draft_ids.difference(song["id"] for song in local)
                    if missing:
                        raise Invalid("Unknown saved song IDs: " + ", ".join(sorted(missing)))
                    public_songs = list(upstream)
                    following = set()
                    public_ids = {song["id"] for song in upstream}
                    for draft in reversed(local):
                        identifier = draft["id"]
                        if identifier in draft_ids and identifier not in public_ids:
                            position = next((i for i, entry in enumerate(public_songs)
                                             if entry["id"] in following), len(public_songs))
                            public_songs.insert(position, draft)
                        following.add(identifier)
                elif song_id is not None:
                    edited = next((song for song in local if song["id"] == song_id), None)
                    if edited is None:
                        raise Conflict("Save the song before publishing.")
                    index = next((i for i, song in enumerate(upstream) if song["id"] == song_id), None)
                    if automatic and index is None:
                        raise Conflict("Publish this song manually the first time.")
                    public_songs = list(upstream)
                    if index is None:
                        following = {song["id"] for song in local[local.index(edited) + 1:]}
                        position = next((i for i, song in enumerate(upstream) if song["id"] in following), len(upstream))
                        public_songs.insert(position, edited)
                    else:
                        public_songs[index] = edited
                else:
                    public_songs = local
                candidate = encode(validate(public_songs))
                if not state["revision"]:
                    raise Conflict("Import the current GitHub songbook before publishing.")
                if upstream_hash != state["upstream_hash"] and sha(candidate) != published_hash:
                    raise Conflict(f"GitHub songs.json changed at {revision[:12]}. Synchronize first.")
                if candidate != raw:
                    path.write_bytes(candidate)
                    self.git(directory, "add", "--", "songs.json")
                    self.git(directory, "commit", "--quiet", "-m", "Publish Bluegrass Songbook")
                    revision = self.git(directory, "rev-parse", "HEAD").decode()
                    self.git(directory, "push", "origin", f"HEAD:refs/heads/{self.branch}")
                    pushed = True
                    upstream_hash = sha(candidate)
                published_hash = sha(candidate)
                upstream = public_songs
            elif not state["revision"] or upstream_hash != state["upstream_hash"]:
                if state["revision"] and sha(encode(local)) != state["published_hash"]:
                    if sha(encode(local)) != published_hash and not discard:
                        raise Conflict("GitHub and the saved catalog both changed. Back up your edits before replacing them.")
                    if sha(encode(local)) != published_hash:
                        self.store.backup(self.backup_dir)
                if local != upstream or not state["revision"]:
                    self.store.replace(db, upstream)
            db.execute("DELETE FROM publication")
            db.executemany("INSERT INTO publication VALUES (?)", [(song["id"],) for song in upstream])
            db.execute("UPDATE catalog SET revision=?, upstream_hash=?, published_hash=?",
                       (revision, upstream_hash, published_hash))
            return dict(revision=revision, site=self.site, upstream_changed=changed_upstream, pushed=pushed)
