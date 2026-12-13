"""Optional Chromium checks using the deployed editor and a local Pages fixture."""

import argparse
import hashlib
import json
import shutil
import subprocess
import tempfile
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ("index.html", "style.css", "app.js", "presentation.js", "catalog.js",
          "songs.json", "sw.js", "manifest.webmanifest", "icon.svg")


def catalog(page):
    return page.evaluate("fetch('api/catalog').then(r => r.json())")


def editor(browser, url, password, restart_host):
    context = browser.new_context(viewport={"width": 1440, "height": 960})
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda exception: errors.append(str(exception)))
    expect(context.request.get(url + "api/catalog")).not_to_be_ok()
    page.goto(url)
    password_field = page.get_by_label("Password", exact=True)
    toggle = page.get_by_role("button", name="Show password")
    expect(password_field).to_have_attribute("type", "password")
    toggle.click()
    expect(password_field).to_have_attribute("type", "text")
    password_field.fill(password)
    toggle.click()
    expect(password_field).to_have_attribute("type", "password")
    page.get_by_role("button", name="Sign in").click()
    expect(page.get_by_text("GitHub revision", exact=False)).to_be_visible()
    token = page.locator("meta[name=csrf-token]").get_attribute("content")
    baseline = catalog(page)["songs"]
    name = "Temporary editor verification " + uuid4().hex[:10]
    assert baseline == json.loads((ROOT / "songs.json").read_text())
    section1 = page.locator(".lyric-card").nth(0)
    section2 = page.locator(".lyric-card").nth(1)
    try:
        page.get_by_role("button", name="New song").click()
        page.get_by_label("Title", exact=True).fill(name)
        page.get_by_label("Default performance key").fill("Dm")
        page.get_by_role("button", name="Lyrics", exact=True).click()
        page.get_by_role("button", name="Add section").click()
        section1.get_by_label("Lyrics", exact=True).fill("A temporary verse\nSecond line")
        page.get_by_role("button", name="Add section").click()
        section2.get_by_label("Section type").fill("chorus")
        section2.get_by_label("Lyrics", exact=True).fill("A temporary chorus")
        section2.get_by_role("button", name="↑ Up").click()
        expect(section1.get_by_label("Lyrics", exact=True)).to_have_value("A temporary chorus")
        page.reload()
        expect(page.get_by_role("heading", name=name)).to_be_visible()
        page.set_viewport_size({"width": 820, "height": 1180})
        page.get_by_role("button", name="Chord charts", exact=True).click()
        page.get_by_text("Import a plain-text chart", exact=True).click()
        page.get_by_label("Chart text").fill("| Dm | F | Bb | A7 |\n| i | iv | V | % |")
        page.get_by_role("button", name="Review conversion").click()
        expect(page.locator("#import-result")).to_contain_text("1m | ♭3 | ♭6 | 5⁷")
        page.get_by_role("button", name="Add as chart").click()
        page.get_by_label("Chart name").fill("Instrumental test")
        page.get_by_role("button", name="Insert before").click()
        page.get_by_label("Selected measure chords").fill("1m 5/7")
        page.locator("#enter-measure button").click()
        expect(page.get_by_label("Selected measure chords")).to_have_value("1m")
        page.get_by_role("button", name="Move measure later").click()
        expect(page.locator("#measure-grid button").nth(1)).to_have_text("♭3")
        page.get_by_role("button", name="Delete measure").click()
        page.get_by_role("button", name="Undo", exact=True).click()
        page.get_by_role("button", name="Redo", exact=True).click()
        page.get_by_role("button", name="Duplicate chart").click()
        expect(page.get_by_role("button", name="Instrumental test copy")).to_be_visible()
        page.get_by_role("button", name="Move chart earlier").click()
        page.once("dialog", lambda dialog: dialog.accept())
        page.get_by_role("button", name="Delete chart", exact=True).click()
        page.get_by_role("button", name="Preview", exact=True).click()
        expect(page.locator("#preview .measure")).to_have_count(8)
        expect(page.locator("#preview .chorus .line")).to_have_text("A temporary chorus")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.get_by_role("button", name="Save now").click()
        expect(page.get_by_text("Song saved.", exact=False)).to_be_visible()
        if restart_host:
            subprocess.run(["ssh", "-o", "BatchMode=yes", restart_host,
                            "systemctl restart songbook-editor.service"], check=True)
            for _ in range(30):
                if context.request.get(url + "api/catalog").ok:
                    break
                time.sleep(0.3)
        page.reload()
        page.get_by_role("searchbox").fill(name)
        page.get_by_role("button", name=name, exact=False).click()
        page.get_by_role("button", name="Preview", exact=True).click()
        expect(page.locator("#preview .measure")).to_have_count(8)
        page.get_by_text("Catalog maintenance", exact=True).click()
        with page.expect_download() as download:
            page.get_by_role("button", name="Download database backup").click()
        snapshot = download.value.path()
        page.once("dialog", lambda dialog: dialog.accept())
        page.get_by_role("button", name="Delete song", exact=True).click()
        expect(page.get_by_text("Song deleted", exact=False)).to_be_visible()
        assert all(song["title"] != name for song in catalog(page)["songs"])
        page.locator("#restore input").set_input_files(snapshot)
        page.once("dialog", lambda dialog: dialog.accept())
        page.get_by_role("button", name="Restore backup").click()
        expect(page.get_by_text("Backup restored", exact=False)).to_be_visible()
        assert any(song["title"] == name for song in catalog(page)["songs"])
        assert not errors, errors
    finally:
        state = context.request.get(url + "api/catalog").json()
        temp_song = next((entry for entry in state["songs"] if entry["title"] == name), None)
        if temp_song:
            response = context.request.delete(url + "api/song", headers={"X-CSRF-Token": token},
                                              data={"id": temp_song["id"], "version": state["version"]})
            assert response.ok
        assert context.request.get(url + "api/catalog").json()["songs"] == baseline
        context.close()
    print("Editor: HTTPS authentication, desktop/iPad sizes, local drafts, lyrics, chart editing, restart, backup and restore")


def lineup(browser, url, password):
    context = browser.new_context(viewport={"width": 820, "height": 1180}, has_touch=True)
    try:
        page = context.new_page()
        page.goto(url)
        page.get_by_label("Password", exact=True).fill(password)
        page.get_by_role("button", name="Sign in").click()
        page.get_by_role("button", name="New song").click()
        page.get_by_label("Title", exact=True).fill("Temporary lineup preview")
        page.get_by_role("button", name="Lyrics", exact=True).click()
        cards = page.locator(".lyric-card")
        for index, text in enumerate(("First verse", "Second verse")):
            page.get_by_role("button", name="Add section").click()
            cards.nth(index).get_by_label("Lyrics", exact=True).fill(text)
        page.get_by_role("button", name="Add chorus").click()
        expect(cards.nth(1).get_by_role("heading")).to_have_text("Chorus 1")
        cards.nth(1).get_by_label("Lyrics", exact=True).fill("Shared chorus")
        handle = cards.nth(1).get_by_role("button", name="Reorder Chorus 1")
        handle.evaluate("(node) => node.scrollIntoView({block: 'start'})")
        start = handle.bounding_box()
        last = cards.nth(2).bounding_box()
        x = start["x"] + start["width"] / 2
        y = start["y"] + start["height"] / 2
        end = min(last["y"] + last["height"] * 0.75, 1100)
        assert end > last["y"] + last["height"] / 2, (start, last, end)
        cdp = context.new_cdp_session(page)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
        for step in range(1, 9):
            cdp.send("Input.dispatchTouchEvent", {"type": "touchMove",
                     "touchPoints": [{"x": x, "y": y + step * (end - y) / 8}]})
        cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        expect(cards.nth(1).get_by_label("Lyrics", exact=True)).to_have_value("Second verse")
        expect(cards.nth(2).get_by_label("Lyrics", exact=True)).to_have_value("Shared chorus")

        page.get_by_role("button", name="Add chorus").click()
        cards.nth(3).get_by_label("Lyrics", exact=True).fill("Shared chorus")
        for index, chord in ((2, "4"), (3, "5")):
            cards.nth(index).get_by_role("button", name="Add chords").click()
            expect(page.get_by_label("Lyric section").locator("option:checked")).to_have_text(f"Chorus {index - 1}")
            field = page.get_by_label("Selected measure chords")
            field.fill("1")
            field.press("Enter")
            field.fill(chord)
            field.press("Enter")
            page.get_by_role("button", name="Lyrics", exact=True).click()
        page.get_by_role("button", name="Preview", exact=True).click()
        expect(page.locator("#preview .lyrics-column .line")).to_have_text(
            ["First verse", "Second verse", "Shared chorus", "Shared chorus"])
        expect(page.locator("#preview .chart-section h2")).to_have_text(["Chorus 1", "Chorus 2"])
        expect(page.locator("#preview .measure")).to_have_text(["1", "4", "1", "5"])
    finally:
        context.close()
    print("Lineup: iPad-size touch drag, first-chorus default and different charts for identical chorus lyrics")


def autosave_workflow(browser):
    from werkzeug.serving import make_server
    from werkzeug.security import generate_password_hash
    from app import create_app
    from store import Publisher, Store

    with tempfile.TemporaryDirectory() as folder:
        directory = Path(folder)
        remote = directory / "remote"
        remote.mkdir()
        data = directory / "data"
        data.mkdir()

        def git(*args):
            subprocess.run(["git", "-C", str(remote), *args], check=True, capture_output=True)

        git("init", "-b", "main")
        git("config", "user.email", "test@example.test")
        git("config", "user.name", "Test")
        git("config", "receive.denyCurrentBranch", "updateInstead")
        (remote / "songs.json").write_text("[]\n")
        git("add", "songs.json")
        git("commit", "-m", "Empty test catalog")
        store = Store(data / "catalog.sqlite3")
        Publisher(str(remote), store, data / "backups", "https://example.test").update("initialize")
        agent_key = "sbk_" + "A" * 43
        app = create_app({"DATA": data, "REMOTE": str(remote), "SECRET_KEY": "test-only",
                          "PASSWORD_HASH": generate_password_hash("fixture"), "SESSION_COOKIE_SECURE": False,
                          "AGENT_KEY_HASH": hashlib.sha256(agent_key.encode()).hexdigest()})
        server = make_server("127.0.0.1", 0, app, threaded=True)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        context = browser.new_context(viewport={"width": 820, "height": 1180}, has_touch=True)
        try:
            page = context.new_page()
            page.goto(f"http://127.0.0.1:{server.server_port}/")
            page.get_by_label("Password", exact=True).fill("fixture")
            page.get_by_role("button", name="Sign in").click()
            page.get_by_role("button", name="New song").click()
            started = time.monotonic()
            page.get_by_label("Title", exact=True).fill("Autosave fixture")
            agent_song = {"id": "agent-fixture", "title": "Agent fixture", "key": "G", "sections": []}
            upload = context.request.post(f"http://127.0.0.1:{server.server_port}/api/v1/songs",
                                          headers={"Authorization": "Bearer " + agent_key}, data=agent_song)
            assert upload.status == 201
            expect(page.get_by_text("Song autosaved.", exact=False)).to_be_visible(timeout=9000)
            assert time.monotonic() - started >= 4.8
            assert json.loads((remote / "songs.json").read_text()) == []
            page.get_by_role("button", name="Publish song", exact=True).click()
            expect(page.get_by_text("Song published to GitHub.", exact=False)).to_be_visible()
            favorite = page.locator("#favorite")
            favorite.click()
            expect(favorite).to_have_attribute("aria-pressed", "true")
            page.get_by_label("Notes", exact=True).fill("Automatically published edit")
            expect(page.get_by_text("Autosaved and published", exact=False)).to_be_visible(timeout=10000)
            published = json.loads((remote / "songs.json").read_text())
            assert published[0]["notes"] == "Automatically published edit"
            assert published[0]["favorite"] is True
            assert agent_song not in published

            song_id = published[0]["id"]
            page.get_by_role("button", name="Lyrics", exact=True).click()
            page.get_by_role("button", name="Add chorus", exact=True).click()
            page.locator(".lyric-card").last.get_by_label("Lyrics", exact=True).fill("Chorus from the local draft")
            newer = dict(store.get(song_id), artist="Artist saved elsewhere")
            store.save(newer, store.snapshot()["version"], True)
            page.reload()
            page.locator("#song-list").get_by_role("button", name="Autosave fixture", exact=False).click()
            expect(page.get_by_text("Saved version changed · use Save now")).to_be_visible()
            save = page.get_by_role("button", name="Save now", exact=True)
            expect(save).to_be_enabled()
            save.click()
            expect(page.get_by_text("Saved and published to GitHub.", exact=False)).to_be_visible()
            published = json.loads((remote / "songs.json").read_text())
            assert published[0]["artist"] == "Artist saved elsewhere"
            assert published[0]["sections"][0]["lines"] == [{"lyrics": "Chorus from the local draft"}]

            page.get_by_role("button", name="Details", exact=True).click()
            page.get_by_label("Notes", exact=True).fill("Local notes")
            other_notes = dict(store.get(song_id), notes="Notes saved elsewhere")
            store.save(other_notes, store.snapshot()["version"], True)
            page.reload()
            page.locator("#song-list").get_by_role("button", name="Autosave fixture", exact=False).click()
            publish_selection = page.get_by_role("button", name="Publish selected song", exact=True)
            page.once("dialog", lambda dialog: dialog.dismiss())
            publish_selection.click()
            assert store.get(song_id)["notes"] == "Notes saved elsewhere"
            expect(page.get_by_label("Notes", exact=True)).to_have_value("Local notes")
            page.once("dialog", lambda dialog: dialog.accept())
            publish_selection.click()
            expect(page.get_by_text("Song published to GitHub.", exact=False)).to_be_visible()
            published = json.loads((remote / "songs.json").read_text())
            assert published[0]["notes"] == "Local notes"
            expect(favorite).to_have_attribute("aria-pressed", "true")
            favorite.click()
            expect(favorite).to_have_attribute("aria-pressed", "false")
            expect(page.get_by_text("Autosaved and published", exact=False)).to_be_visible(timeout=10000)
            assert "favorite" not in json.loads((remote / "songs.json").read_text())[0]
            assert agent_song not in published

            page.get_by_role("button", name="Lyrics", exact=True).click()
            page.get_by_role("button", name="Chorus placeholder").click()
            page.get_by_role("button", name="Chord charts", exact=True).click()
            page.get_by_text("Import a plain-text chart", exact=True).click()
            page.get_by_label("Chart text").fill("| I | IV | V | I |\n| I | V | IV | I |")
            page.get_by_role("button", name="Review conversion").click()
            page.get_by_role("button", name="Add as chart").click()
            page.get_by_role("button", name="Measure 4, 1", exact=True).click()
            page.get_by_role("button", name="Insert after", exact=True).click()
            entry = page.get_by_label("Selected measure chords")
            entry.fill("1*")
            entry.press("Enter")
            page.get_by_role("button", name="Measure 9, 1", exact=True).click()
            page.get_by_role("button", name="Delete measure", exact=True).click()
            page.get_by_label("Chart notes").fill("Extra measure during vocals only.")
            page.get_by_role("button", name="Preview", exact=True).click()
            expect(page.locator("#preview .chorus-cue li")).to_have_text("Chorus")
            rows = page.locator("#preview .measure-row")
            expect(rows.nth(0).locator(".measure")).to_have_count(5)
            expect(rows.nth(1).locator(".measure")).to_have_count(3)
            expect(rows.nth(0).locator(".measure").nth(4)).to_have_text("1★")
            for i in range(3):
                assert abs(rows.nth(0).locator(".measure").nth(i).bounding_box()["x"] -
                           rows.nth(1).locator(".measure").nth(i).bounding_box()["x"]) < 1
            expect(page.locator("#preview .measure-notes")).to_have_text("★ Extra measure during vocals only.")
        finally:
            context.close()
            server.shutdown()
            worker.join()
            server.server_close()
    print("Workflow: autosave, stale chorus draft recovery, conflict confirmation, song publication, chorus cue and chart layout")


class FixtureHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def copyfile(self, source, output):
        try:
            super().copyfile(source, output)
        except (BrokenPipeError, ConnectionResetError):
            pass  # The fixture deliberately disconnects the browser mid-request.

    def log_message(self, *_args):
        pass


def performance(browser):
    with tempfile.TemporaryDirectory() as folder:
        public = Path(folder)
        for asset in ASSETS:
            shutil.copyfile(ROOT / asset, public / asset)
        server = ThreadingHTTPServer(("127.0.0.1", 0), partial(FixtureHandler, directory=folder))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        worker_source = (public / "sw.js").read_text()
        (public / "sw.js").write_text(worker_source.replace("SHELL_VERSION", "old-release")
                                     .replace(".then(() => self.skipWaiting())", ""))
        context = browser.new_context(viewport={"width": 390, "height": 844}, has_touch=True)
        try:
            page = context.new_page()
            site = f"http://127.0.0.1:{server.server_port}/"
            original = json.loads((public / "songs.json").read_text())
            song = next(entry for entry in original if entry["id"] == "my-sweet-love-aint-around")
            page.goto(site + "#" + song["id"])
            expect(page.locator("#song h1")).to_have_text(song["title"])
            expect(page.locator("#status")).to_contain_text("Songbook cached")
            expect(page.locator("#status")).to_contain_text("Last synced")
            page.wait_for_function("navigator.serviceWorker.controller")
            views = page.get_by_role("group", name="Song view")
            both = views.get_by_role("button", name="Both", exact=True)
            expect(both).to_have_attribute("aria-pressed", "true")
            views.get_by_role("button", name="Just lyrics").tap()
            expect(page.locator("#song .chart-column")).to_be_hidden()
            expect(page.locator("#song .lyrics-column")).to_be_visible()
            views.get_by_role("button", name="Just chords").tap()
            expect(page.locator("#song .lyrics-column")).to_be_hidden()
            expect(page.locator("#song .chart-column")).to_be_visible()
            page.locator("#larger").tap()
            both.tap()
            expect(page.locator("#song .lyrics-column")).to_be_visible()
            expect(page.locator("#song .chart-column")).to_be_visible()
            page.get_by_label("Performance key").select_option("G")
            context.set_offline(True)
            page.reload()
            expect(page.locator("#song h1")).to_have_text(song["title"])
            expect(page.get_by_label("Performance key")).to_have_value("G")
            assert page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--lyric-size').trim()") == "28px"
            assert page.locator("#song .measure").count() == 16

            (public / "songs.json").write_text('{"invalid":true}')
            with page.expect_response(lambda response: response.url.endswith("/songs.json")):
                context.set_offline(False)
            expect(page.locator("#apply-update")).to_be_hidden()
            expect(page.locator("#song h1")).to_have_text(song["title"])
            context.set_offline(True)
            page.reload()
            expect(page.locator("#song h1")).to_have_text(song["title"])
            context.set_offline(False)
            changed = json.loads(json.dumps(original))
            updated = song["title"] + " (fixture update)"
            next(entry for entry in changed if entry["id"] == song["id"])["title"] = updated
            (public / "songs.json").write_text(json.dumps(changed))
            with page.expect_response(lambda response: response.url.endswith("/songs.json")):
                page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            expect(page.locator("#apply-update")).to_be_visible()
            expect(page.locator("#song h1")).to_have_text(song["title"])
            page.locator("#apply-update").click()
            expect(page.locator("#song h1")).to_have_text(updated)
            # A second open tab kept older workers waiting indefinitely.
            library = context.new_page()
            library.goto(site)
            (public / "index.html").write_text(
                (public / "index.html").read_text().replace("Song library</h1>", "Updated library</h1>"))
            (public / "sw.js").write_text(worker_source.replace("SHELL_VERSION", "new-release"))
            page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            expect(library.get_by_role("heading", name="Updated library")).to_be_visible(timeout=10000)
            expect(page.locator("#update-app")).to_be_visible()
            expect(page.locator("#song h1")).to_have_text(updated)
            page.locator("#update-app").tap()
            expect(page.locator("#update-app")).to_be_hidden()
            expect(page.locator("#song h1")).to_have_text(updated)
            context.set_offline(True)
            page.goto(site)
            expect(page.get_by_role("heading", name="Updated library")).to_be_visible()
            expect(page.locator("#songs a")).to_have_count(len(original))
        finally:
            context.close()
            server.shutdown()
            thread.join()
            server.server_close()
    print("Performance: offline reload, preferences, reconnection, malformed data, foreground check and deferred update")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--chrome", default="/usr/bin/google-chrome")
    parser.add_argument("--editor")
    parser.add_argument("--workflow", action="store_true")
    parser.add_argument("--password-file", type=Path)
    parser.add_argument("--restart-host")
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chrome)
        if args.editor:
            password = args.password_file.read_text().strip()
            lineup(browser, args.editor, password)
            editor(browser, args.editor, password, args.restart_host)
        if args.workflow:
            autosave_workflow(browser)
        performance(browser)
