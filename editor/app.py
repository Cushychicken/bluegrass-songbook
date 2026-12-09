"""Authenticated Songbook Editor and maintenance commands."""

import hashlib
import hmac
import os
import re
import secrets
import tempfile
from collections import deque
from datetime import timedelta
from pathlib import Path
from threading import Lock
from time import monotonic

import click
from flask import (Flask, abort, jsonify, redirect, render_template, request,
                   send_file, session, url_for)
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import check_password_hash

from store import Conflict, Invalid, Publisher, Store, Upstream


def create_app(config=None):
    app = Flask(__name__)
    directory = Path(os.environ.get("SONGBOOK_DATA", "/var/lib/songbook-editor"))
    prefix = os.environ.get("SONGBOOK_PREFIX", "")
    app.config.update(
        SECRET_KEY=os.environ.get("SONGBOOK_SECRET"),
        PASSWORD_HASH=os.environ.get("SONGBOOK_PASSWORD_HASH"),
        AGENT_KEY_HASH=os.environ.get("SONGBOOK_AGENT_KEY_HASH", ""),
        SESSION_COOKIE_NAME="songbook_editor",
        SESSION_COOKIE_PATH=prefix + "/",
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SECURE=True,
        SESSION_COOKIE_SAMESITE="Strict",
        PERMANENT_SESSION_LIFETIME=timedelta(hours=12),
        MAX_CONTENT_LENGTH=4 * 1024 * 1024,
        TRUSTED_HOSTS=os.environ.get("SONGBOOK_HOST", "").split(",") if os.environ.get("SONGBOOK_HOST") else None,
        DATA=directory,
        REMOTE=os.environ.get("SONGBOOK_REMOTE", "git@github.com:Cushychicken/bluegrass-songbook.git"),
        SITE="https://cushychicken.github.io/bluegrass-songbook/",
    )
    app.config.update(config or {})
    if not app.config["SECRET_KEY"] or not app.config["PASSWORD_HASH"]:
        raise RuntimeError("Configure the server-side session secret and password hash.")
    directory = Path(app.config["DATA"])
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_prefix=1)
    store = Store(directory / "catalog.sqlite3")
    backups = directory / "backups"
    publisher = Publisher(app.config["REMOTE"], store, backups, app.config["SITE"])

    login_attempts = {}
    login_lock = Lock()

    def allow_login(address):
        cutoff = monotonic() - 60
        with login_lock:
            for key, attempts in list(login_attempts.items()):
                while attempts and attempts[0] <= cutoff:
                    attempts.popleft()
                if not attempts:
                    del login_attempts[key]
            if address not in login_attempts and len(login_attempts) >= 1024:
                return False
            attempts = login_attempts.setdefault(address, deque())
            if len(attempts) >= 8:
                return False
            attempts.append(monotonic())
            return True

    @app.before_request
    def authorize():
        if request.path == "/api/v1" or request.path.startswith("/api/v1/"):
            scheme, _, token = request.headers.get("Authorization", "").partition(" ")
            if (scheme.lower() == "bearer" and re.fullmatch(r"sbk_[A-Za-z0-9_-]{43}", token)
                    and hmac.compare_digest(hashlib.sha256(token.encode()).hexdigest(), app.config["AGENT_KEY_HASH"])):
                return
            return jsonify(error="A valid songbook API key is required."), 401, {
                "WWW-Authenticate": 'Bearer realm="songbook-agent"'
            }
        login_asset = request.endpoint == "static" and request.view_args.get("filename") in {"editor.css", "login.js"}
        if request.endpoint != "login" and not login_asset and not session.get("authenticated"):
            if request.path.startswith("/api/"):
                return jsonify(error="Sign in again to continue."), 401
            return redirect(url_for("login"))
        if request.method in ("POST", "PUT", "DELETE"):
            token = request.headers.get("X-CSRF-Token") or request.form.get("csrf", "")
            known = session.get("csrf")
            if not known or not hmac.compare_digest(known.encode(), token.encode()):
                abort(403)

    @app.after_request
    def protect(response):
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Robots-Tag"] = "noindex, nofollow"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; "
            "base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
        )
        return response

    @app.route("/login", methods=["GET", "POST"])
    def login():
        if session.get("authenticated"):
            return redirect(url_for("home"))
        if request.method == "POST":
            if not allow_login(request.remote_addr):
                return render_template("login.html", csrf=session["csrf"], limited=True), 429, {"Retry-After": "60"}
            password = request.form.get("password", "")
            if len(password) < 512 and check_password_hash(app.config["PASSWORD_HASH"], password):
                session.clear()
                session.update(authenticated=True, csrf=secrets.token_urlsafe(32))
                session.permanent = True
                return redirect(url_for("home"))
            return render_template("login.html", csrf=session["csrf"], invalid=True), 401
        if "csrf" not in session:
            session["csrf"] = secrets.token_urlsafe(32)
        return render_template("login.html", csrf=session["csrf"])

    @app.post("/logout")
    def logout():
        session.clear()
        return redirect(url_for("login"))

    @app.get("/")
    def home():
        return render_template("editor.html", csrf=session["csrf"], site=app.config["SITE"])

    @app.get("/presentation/<asset>")
    def presentation(asset):
        if asset not in ("style.css", "presentation.js"):
            abort(404)
        return send_file(Path(__file__).resolve().parent.parent / asset)

    @app.get("/api/catalog")
    def catalog():
        return jsonify(store.snapshot())

    def body():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise Invalid("Supply a JSON object.")
        return data

    @app.get("/api/v1/songs")
    def agent_catalog():
        snapshot = store.snapshot()
        published = set(snapshot["published_ids"])
        return jsonify(songs=[
            {"id": song["id"], "title": song["title"], "artist": song.get("artist", ""),
             "key": song["key"], "published": song["id"] in published,
             **{field: song[field] for field in ("album", "album_track") if field in song}}
            for song in snapshot["songs"]
        ])

    @app.get("/api/v1/songs/<song_id>")
    def agent_song(song_id):
        song = store.get(song_id)
        if song is None:
            return jsonify(error="Song not found."), 404
        return jsonify(song=song)

    def valid_agent_song_id(song_id):
        return (isinstance(song_id, str) and len(song_id) <= 120
                and re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", song_id))

    @app.post("/api/v1/songs")
    def agent_create_song():
        if not request.is_json:
            return jsonify(error="Use Content-Type: application/json."), 415
        song = body()
        song_id = song.get("id")
        if not valid_agent_song_id(song_id):
            raise Invalid("Song ID must be a lowercase hyphen-separated slug of at most 120 characters.")
        store.create(song)
        return jsonify(song=song, published=False), 201, {"Location": url_for("agent_song", song_id=song_id)}

    @app.put("/api/v1/songs/<song_id>")
    def agent_update_song(song_id):
        if not request.is_json:
            return jsonify(error="Use Content-Type: application/json."), 415
        song = body()
        if not valid_agent_song_id(song_id) or song.get("id") != song_id:
            raise Invalid("The song ID in the body must match the URL.")
        if not store.update_draft(song):
            return jsonify(error="Song not found."), 404
        return jsonify(song=song, published=False)

    @app.post("/api/v1/songs/publish")
    def agent_publish_songs():
        if not request.is_json:
            return jsonify(error="Use Content-Type: application/json."), 415
        song_ids = body().get("song_ids")
        if (not isinstance(song_ids, list) or not song_ids
                or not all(valid_agent_song_id(song_id) for song_id in song_ids)):
            raise Invalid("Supply a nonempty song_ids array of lowercase song slugs.")
        result = publisher.update("publish", draft_ids=set(song_ids))
        return jsonify(published_ids=list(dict.fromkeys(song_ids)), result=result)

    @app.put("/api/song")
    def save_song():
        data = body()
        song = data.get("song")
        store.save(song, data.get("version"), data.get("existing") is True)
        snapshot = store.snapshot()
        if data.get("auto_publish") is True and song["id"] in snapshot["published_ids"]:
            try:
                result = publisher.update("publish", snapshot["version"], song_id=song["id"], automatic=True)
                return jsonify(result=result, **store.snapshot())
            except (Invalid, Conflict, Upstream) as exc:
                return jsonify(publish_error=str(exc), **store.snapshot())
        return jsonify(snapshot)

    @app.delete("/api/song")
    def delete_song():
        data = body()
        store.delete(data.get("id"), data.get("version"))
        return jsonify(store.snapshot())

    @app.post("/api/publish")
    @app.post("/api/sync")
    def update():
        data = body()
        if type(data.get("version")) is not int:
            raise Invalid("A saved catalog version is required.")
        operation = "publish" if request.path.endswith("/publish") else "sync"
        song_id = data.get("song_id") if operation == "publish" else None
        automatic = data.get("automatic") is True
        if song_id is not None and (not isinstance(song_id, str) or not song_id):
            raise Invalid("Select a saved song.")
        if automatic and song_id is None:
            raise Invalid("Automatic publication requires a saved song.")
        result = publisher.update(operation, data["version"], discard=data.get("discard") is True,
                                  song_id=song_id, automatic=automatic)
        return jsonify(result=result, **store.snapshot())

    @app.post("/api/backup")
    def backup():
        path = store.backup(backups)
        return send_file(path, as_attachment=True)

    @app.post("/api/restore")
    def restore():
        upload = request.files.get("backup")
        version = request.form.get("version", type=int)
        if not upload or version is None:
            raise Invalid("Choose a backup and supply the current catalog version.")
        with tempfile.NamedTemporaryFile(dir=directory) as temp:
            upload.save(temp.name)
            store.restore(temp.name, version, backups)
        return jsonify(store.snapshot())

    @app.errorhandler(Invalid)
    @app.errorhandler(Conflict)
    @app.errorhandler(Upstream)
    def failure(exc):
        return jsonify(error=str(exc)), {Invalid: 400, Conflict: 409, Upstream: 502}[type(exc)]

    @app.cli.command("initialize")
    def initialize():
        publisher.update("initialize")
        click.echo(f"{len(store.snapshot()['songs'])} saved songs")

    @app.cli.command("backup")
    def backup_command():
        click.echo(store.backup(backups))

    return app
