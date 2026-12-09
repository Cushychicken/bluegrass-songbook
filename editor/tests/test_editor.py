import hashlib
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

from werkzeug.security import generate_password_hash

from app import create_app
from store import Conflict, Invalid, Publisher, Store, encode

ROOT = Path(__file__).resolve().parents[2]


def git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), *args], stderr=subprocess.STDOUT).decode().strip()


class EditorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.data = self.directory / "data"
        self.data.mkdir()
        self.original = json.loads((ROOT / "songs.json").read_text())
        self.remote = self.directory / "remote"
        self.remote.mkdir()
        git(self.remote, "init", "-b", "main")
        git(self.remote, "config", "user.email", "test@example.test")
        git(self.remote, "config", "user.name", "Test")
        git(self.remote, "config", "receive.denyCurrentBranch", "updateInstead")
        self.write_upstream(self.original)
        self.store = Store(self.data / "catalog.sqlite3")
        self.publisher = Publisher(str(self.remote), self.store, self.data / "backups", "https://example.test")
        self.publisher.update("initialize")

    def write_upstream(self, songs):
        (self.remote / "songs.json").write_bytes(encode(songs))
        git(self.remote, "add", "songs.json")
        git(self.remote, "commit", "-m", "GitHub songbook")

    def test_lossless_import_save_restart_and_publish(self):
        state = self.store.snapshot()
        self.assertEqual(state["songs"], self.original)
        song = state["songs"][0]
        song.update(notes="Temporary", extension={"label": "keep this", "values": [None, 3]})
        self.store.save(song, state["version"], True)
        restarted = Store(self.store.path)
        self.assertTrue(restarted.snapshot()["dirty"])
        self.assertEqual(restarted.snapshot()["songs"][0], song)
        result = self.publisher.update("publish", restarted.snapshot()["version"])
        self.assertTrue(result["pushed"])
        self.assertEqual(result["revision"], git(self.remote, "rev-parse", "HEAD"))
        self.assertEqual((self.remote / "songs.json").read_bytes(), encode(restarted.snapshot()["songs"]))
        self.assertFalse(restarted.snapshot()["dirty"])
        repeated = self.publisher.update("publish", restarted.snapshot()["version"])
        self.assertFalse(repeated["pushed"])
        self.assertEqual(repeated["revision"], result["revision"])

    def test_concurrent_edit_and_remote_conflict(self):
        state = self.store.snapshot()
        song = dict(state["songs"][0], title="Temporary")
        self.store.save(song, state["version"], True)
        with self.assertRaises(Conflict):
            self.store.delete(song["id"], state["version"])
        changed = json.loads(encode(self.original))
        changed[0]["artist"] = "External edit"
        self.write_upstream(changed)
        version = self.store.snapshot()["version"]
        with self.assertRaises(Conflict):
            self.publisher.update("publish", version)
        with self.assertRaises(Conflict):
            self.publisher.update("sync", version)
        self.assertEqual(json.loads((self.remote / "songs.json").read_text()), changed)
        self.publisher.update("sync", version, discard=True)
        self.assertEqual(self.store.snapshot()["songs"], changed)
        self.assertEqual(len(list((self.data / "backups").glob("*.sqlite3"))), 1)

    def test_unrelated_git_change_and_validated_restore(self):
        first = self.store.snapshot()
        backup = self.store.backup(self.data / "backups")
        self.store.delete(first["songs"][0]["id"], first["version"])
        git(self.remote, "commit", "--allow-empty", "-m", "External maintenance")
        result = self.publisher.update("publish", self.store.snapshot()["version"])
        self.assertTrue(result["upstream_changed"])
        self.assertEqual(len(self.store.snapshot()["songs"]), len(first["songs"]) - 1)
        self.store.restore(backup, self.store.snapshot()["version"], self.data / "backups")
        self.assertTrue(self.store.snapshot()["dirty"])
        self.assertEqual(self.store.snapshot()["songs"], self.original)
        bad = self.data / "invalid.sqlite3"
        bad.write_text("invalid")
        with self.assertRaises(Invalid):
            self.store.restore(bad, self.store.snapshot()["version"], self.data / "backups")
        self.assertEqual(self.store.snapshot()["songs"], self.original)

    def test_login_csrf_and_crud(self):
        app = create_app({"TESTING": True, "SECRET_KEY": "test-only", "DATA": self.data,
                          "PASSWORD_HASH": generate_password_hash("test-pass"), "REMOTE": str(self.remote)})
        client = app.test_client()
        base = "https://localhost"
        self.assertEqual(client.get("/api/catalog", base_url=base).status_code, 401)
        self.assertEqual(client.post("/api/backup", base_url=base).status_code, 401)
        self.assertEqual(client.get("/static/editor.js", base_url=base).status_code, 302)
        self.assertEqual(client.post("/login", base_url=base, data={"password": "test-pass"}).status_code, 403)
        page = client.get("/login", base_url=base)
        csrf = re.search(r'name="csrf" value="([^"]+)"', page.get_data(as_text=True))[1]
        auth = client.post("/login", base_url=base, data={"password": "test-pass", "csrf": csrf})
        self.assertEqual(auth.status_code, 302)
        cookie = auth.headers["Set-Cookie"]
        for flag in ("Secure", "HttpOnly", "SameSite=Strict"):
            self.assertIn(flag, cookie)
        self.assertEqual(client.delete("/api/song", base_url=base).status_code, 403)
        self.assertEqual(client.post("/api/backup", base_url=base).status_code, 403)
        with client.session_transaction(base_url=base) as session:
            headers = {"X-CSRF-Token": session["csrf"]}
        catalog = client.get("/api/catalog", base_url=base).json
        new = dict(id="temporary", title="Temporary Song", key="G", sections=[], private_extension={"a": 1})
        response = client.put("/api/song", base_url=base, headers=headers,
                              json={"song": new, "version": catalog["version"], "existing": False})
        self.assertEqual(response.status_code, 200)
        self.assertIn(new, response.json["songs"])
        response = client.delete("/api/song", base_url=base, headers=headers,
                                 json={"id": new["id"], "version": response.json["version"]})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["songs"], self.original)
        self.assertFalse(response.json["dirty"])

    def test_chart_links_follow_lyric_section_ids(self):
        original = self.store.snapshot()
        song = dict(original["songs"][0], sections=[
            {"type": "chorus", "lyric_section_id": "first", "lines": [{"lyrics": "Same line"}]},
            {"type": "chorus", "lyric_section_id": "second", "lines": [{"lyrics": "Same line"}]}
        ], chord_charts=[
            {"type": "chorus", "lyric_section_id": "first", "measures": [["1", "4"]]},
            {"type": "chorus", "lyric_section_id": "second", "measures": [["1", "5"]]}
        ])
        song["sections"].reverse()
        self.store.save(song, original["version"], True)
        saved = self.store.snapshot()
        self.assertEqual(saved["songs"][0], song)
        song["sections"].pop()
        with self.assertRaises(Invalid):
            self.store.save(song, saved["version"], True)

    def test_song_publication_leaves_other_private_edits_unpublished(self):
        state = self.store.snapshot()
        first, second = state["songs"][:2]
        self.assertIn(first["id"], state["published_ids"])
        self.store.save(dict(first, notes="Public edit"), state["version"], True)
        self.store.save(dict(second, notes="Private edit"), state["version"] + 1, True)
        draft = {"id": "first-time", "title": "First time", "key": "G", "sections": []}
        self.store.save(draft, state["version"] + 2, False)
        version = state["version"] + 3
        with self.assertRaises(Conflict):
            self.publisher.update("publish", version, song_id=draft["id"], automatic=True)
        self.publisher.update("publish", version, song_id=first["id"], automatic=True)
        remote = json.loads((self.remote / "songs.json").read_text())
        self.assertEqual(remote[0]["notes"], "Public edit")
        self.assertEqual(remote[1], second)
        self.assertNotIn(draft, remote)
        self.assertTrue(self.store.snapshot()["dirty"])
        self.publisher.update("publish", version, song_id=draft["id"])
        self.assertIn(draft["id"], self.store.snapshot()["published_ids"])

    def test_agent_key_can_read_and_upload_unpublished_songs(self):
        key = "sbk_" + "A" * 43
        app = create_app({"TESTING": True, "SECRET_KEY": "browser-key", "DATA": self.data,
                          "PASSWORD_HASH": generate_password_hash("test-pass"),
                          "AGENT_KEY_HASH": hashlib.sha256(key.encode()).hexdigest(),
                          "REMOTE": str(self.remote)})
        client = app.test_client()
        api = "/api/v1/songs"
        headers = {"Authorization": "Bearer " + key}
        for bad in ({}, {"Authorization": "Bearer sbk_" + "Z" * 43}):
            response = client.get(api, headers=bad)
            self.assertEqual(response.status_code, 401)
            self.assertIn("Bearer", response.headers["WWW-Authenticate"])
        response = client.get(api, headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual({song["id"] for song in response.json["songs"]},
                         {song["id"] for song in self.original})
        entry = {"id": "agent-upload", "title": "Agent upload", "key": "G", "sections": [],
                 "chord_charts": [{"type": "verse", "measures": [["1", "4", "5", "%"]]}]}
        response = client.post(api, headers=headers, json=entry)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json, {"song": entry, "published": False})
        self.assertEqual(client.get(response.headers["Location"], headers=headers).json["song"], entry)
        self.assertEqual(client.get(api + "/missing", headers=headers).status_code, 404)
        self.assertEqual(client.post(api, headers=headers, json=dict(entry, title="Overwrite")).status_code, 409)
        self.assertEqual(client.post(api, headers=headers, json=dict(entry, id="../bad")).status_code, 400)
        self.assertEqual(client.post(api, headers=headers, json=dict(entry, id="bad-data", key="")).status_code, 400)
        self.assertEqual(client.post(api, headers=headers, data="song").status_code, 415)
        for private_path in ("/api/publish", "/api/backup", "/api/sync", "/api/restore"):
            self.assertEqual(client.post(private_path, headers=headers).status_code, 401)
        self.assertEqual(client.delete("/api/song", headers=headers).status_code, 401)
        self.assertEqual(self.store.get(entry["id"]), entry)
        self.assertNotIn(entry["id"], self.store.snapshot()["published_ids"])
        self.assertEqual(json.loads((self.remote / "songs.json").read_text()), self.original)

    def test_agent_updates_only_unpublished_drafts(self):
        key = "sbk_" + "U" * 43
        app = create_app({"TESTING": True, "SECRET_KEY": "browser-key", "DATA": self.data,
                          "PASSWORD_HASH": generate_password_hash("test-pass"),
                          "AGENT_KEY_HASH": hashlib.sha256(key.encode()).hexdigest(),
                          "REMOTE": str(self.remote)})
        client = app.test_client()
        headers = {"Authorization": "Bearer " + key}
        draft = {"id": "agent-draft", "title": "Agent draft", "key": "G", "sections": []}
        self.store.create(draft)
        path = "/api/v1/songs/agent-draft"
        revised = dict(draft, title="Revised draft",
                       chord_charts=[{"type": "verse", "measures": [["1", "4"]]}])
        self.assertEqual(client.put(path, json=revised).status_code, 401)
        self.assertEqual(client.put(path, headers=headers, data="song").status_code, 415)
        self.assertEqual(client.put(path, headers=headers, json=dict(revised, id="other")).status_code, 400)
        self.assertEqual(client.put(path, headers=headers, json=dict(revised, key="")).status_code, 400)
        missing = dict(revised, id="missing-song")
        self.assertEqual(client.put("/api/v1/songs/missing-song", headers=headers, json=missing).status_code, 404)
        self.assertIsNone(self.store.get("missing-song"))
        response = client.put(path, headers=headers, json=revised)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json, {"song": revised, "published": False})
        self.assertEqual(self.store.get("agent-draft"), revised)
        live = self.original[0]
        self.assertIn(live["id"], self.store.snapshot()["published_ids"])
        response = client.put(f"/api/v1/songs/{live['id']}", headers=headers, json=dict(live, title="Changed"))
        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.store.get(live["id"]), live)

    def test_agent_publishes_only_selected_drafts(self):
        agent_key = "sbk_" + "x" * 43
        app = create_app({"TESTING": True, "SECRET_KEY": "test-only", "DATA": self.data,
                          "PASSWORD_HASH": generate_password_hash("test-pass"), "REMOTE": str(self.remote),
                          "AGENT_KEY_HASH": hashlib.sha256(agent_key.encode()).hexdigest()})
        client = app.test_client()
        headers = {"Authorization": f"Bearer {agent_key}"}
        path = "/api/v1/songs/publish"
        drafts = [{"id": identifier, "title": identifier, "key": "G", "sections": []}
                  for identifier in ("draft-one", "private-draft", "draft-two")]
        for draft in drafts:
            self.store.create(draft)
        live = self.original[0]
        self.store.save(dict(live, notes="Private edit"), self.store.snapshot()["version"], True)
        baseline = git(self.remote, "rev-parse", "HEAD")
        self.assertEqual(client.post(path, json={"song_ids": ["draft-one"]}).status_code, 401)
        self.assertEqual(client.post(path, headers=headers, data="text").status_code, 415)
        for song_ids in ([], "draft-one", [{"id": "draft-one"}], ["draft-one", "missing"]):
            response = client.post(path, headers=headers, json={"song_ids": song_ids})
            self.assertEqual(response.status_code, 400)
        self.assertEqual(git(self.remote, "rev-parse", "HEAD"), baseline)

        selected = ["draft-two", live["id"], "draft-one"]
        response = client.post(path, headers=headers, json={"song_ids": selected})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["published_ids"], selected)
        self.assertTrue(response.json["result"]["pushed"])
        self.assertEqual(git(self.remote, "rev-list", "--count", f"{baseline}..HEAD"), "1")
        self.assertEqual(json.loads((self.remote / "songs.json").read_text()),
                         self.original + [drafts[0], drafts[2]])
        self.assertNotIn("private-draft", self.store.snapshot()["published_ids"])

        retry = client.post(path, headers=headers, json={"song_ids": selected})
        self.assertEqual(retry.status_code, 200)
        self.assertFalse(retry.json["result"]["pushed"])
        self.assertEqual(retry.json["result"]["revision"], response.json["result"]["revision"])

    def test_invalid_catalog_is_never_published(self):
        song = dict(self.original[0], chord_charts=[{"type": "verse", "measures": [[""]]}])
        with self.assertRaises(Invalid):
            self.store.save(song, self.store.snapshot()["version"], True)
        self.assertEqual(self.store.snapshot()["songs"], self.original)


if __name__ == "__main__":
    unittest.main()
