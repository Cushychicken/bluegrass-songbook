# Songbook editor

The editor runs on the existing DigitalOcean host at https://www.nashreilly.com/songbook-editor/. The public catalog is at https://cushychicken.github.io/bluegrass-songbook/. The GitHub repository is public. The Pages workflow uploads only the public songbook assets listed in the workflow.

## Editing and publishing

- Use **Details**, **Lyrics** and **Chord charts** to edit a song. Local drafts are stored in the current browser. Valid edits save to SQLite after five seconds of inactivity. **Save now** saves immediately. Use **Preview** to check the same renderer the public site uses.
- Type chords into the selected measure or use the keypad. **Enter** commits and advances to the next measure. Use arrow keys on the grid to navigate. The trailing **+** is the next available measure. Buttons insert, duplicate, remove or move measures. Insert and remove measures within the selected row. Use **Add row after** to start another row. Chart rows share a four-measure baseline. Extra measures extend to the right, and short rows end early. Mark a measure with **★** and add the explanation under **Chart notes**. Undo and redo cover measured chart edits in the current session.
- For chart import use vertical bars to delimit measures and spaces to separate chords in one measure. Review the converted values before adding a chart or replacing the selected one. A line with no bars is one measure. The mode picker lets you resolve ambiguous notation. Absolute chord names use the selected tonic and preserve note spelling. Minor keys use the same Nashville reference intervals as major keys, so Dm–F–A7 in Dm displays as 1m–♭3–5⁷.
- Drag the handle next to a lyric section’s name to change the lineup, or use its Up and Down buttons. **Add chorus** puts the first chorus after the first verse and adds later choruses at the end of the lineup. **Chorus placeholder** inserts an indented Chorus bullet in the public lyrics. Use **Add chords** on a lyric section to attach a measured chart to that occurrence, or select a lyric section from an existing chart. Identical lyric choruses with the same chords display once. Alternate lyrics or different attached charts display individually. Imported phrase chords stay with the legacy data, including when their lyrics are deleted. Adding a measured chart of that type displays the measured chart in place of the phrase chart. Delete the measured chart to show the retained phrases again.
- Use **Publish song** to publish a song for the first time. Saved changes to an already published song publish automatically and update only that song. The top-level **Publish** button publishes the saved catalog. Publication validates the data and pushes a fast-forward commit containing only `songs.json`. It reports the commit before the Pages workflow finishes. An unrelated upstream commit can coexist with a publish. An upstream `songs.json` change with different song data blocks the push.
- **Sync from GitHub** imports upstream song data. If both copies changed, it asks before it replaces the saved catalog, and it first saves a server backup. Download a backup before resolving a conflict. Reapply only the intended edits after synchronizing. Full backup restore replaces the whole saved catalog.

## Agent uploads

See the [private agent API](AGENT_API.md) for authentication, song payloads, and key rotation.

## Backups

**Catalog maintenance → Download database backup** creates a consistent SQLite snapshot and downloads it. **Restore backup** validates the uploaded snapshot, backs up the current catalog and restores saved songs in one transaction. It retains the live GitHub baseline so that historical songs can be reviewed before republishing. To keep an off-server copy, store the downloaded file with your other private backups.

The systemd timer creates a local snapshot daily. The server retains the latest 14 snapshots in `/var/lib/songbook-editor/backups/`. Manual downloads and pre-restore snapshots share that rotation. To run a backup immediately:

```sh
sudo systemctl start songbook-backup.service
sudo journalctl -u songbook-backup.service -n 20
```

For disaster recovery on a fresh host, initialize from GitHub first and restore the downloaded snapshot through the editor. Credentials and Caddy configuration are managed separately.

## Install or update

Use Ubuntu with Python 3.12 and venv, git, Caddy with a TLS site, and systemd. The existing deployment uses personal droplet `589461865` and Caddy’s HTTPS site for `www.nashreilly.com`. The app binds to `127.0.0.1:8083`. The release tree is root-owned. The unprivileged `songbook` service owns its state.

For a new install, create the service user and directories on the droplet:

```sh
sudo useradd --system --user-group --home-dir /var/lib/songbook-editor --shell /usr/sbin/nologin songbook
sudo install -d -m 0755 /opt/songbook-editor/releases
sudo install -d -m 0700 -o songbook -g songbook /var/lib/songbook-editor
sudo install -d -m 0750 -o root -g songbook /etc/songbook-editor
sudo python3 -m venv /opt/songbook-editor/venv
```

Generate a dedicated Ed25519 key at `/etc/songbook-editor/github`, owned by root with group `songbook` and mode 0640. Register its public key as a write-enabled **Deploy key** on this repository. Install a verified GitHub SSH host key in `/etc/songbook-editor/github_known_hosts`. Create `/etc/songbook-editor/environment` owned by root, mode 0600, with these settings:

```sh
SONGBOOK_SECRET='<random session secret>'
SONGBOOK_PASSWORD_HASH='<Werkzeug scrypt hash>'
SONGBOOK_HOST='www.nashreilly.com'
SONGBOOK_PREFIX='/songbook-editor'
GIT_SSH_COMMAND='ssh -i /etc/songbook-editor/github -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/songbook-editor/github_known_hosts'
```

Generate the secret with `openssl rand -hex 32`. After installing the Python dependencies, run the following on a private terminal to generate the password hash interactively. To change the password, replace the hash and the session secret, then restart the service.

```sh
/opt/songbook-editor/venv/bin/python -c 'from getpass import getpass; from werkzeug.security import generate_password_hash; print(generate_password_hash(getpass()))'
```

From a local, up-to-date checkout, stage a committed release. Set `host` to the droplet’s authorized SSH destination.

```sh
host=root@147.182.223.48
release=$(git rev-parse --short HEAD)
git archive HEAD editor presentation.js style.css |
  ssh -i ~/.ssh/id_ed25519_nashreilly_do_personal "$host" "install -d /opt/songbook-editor/releases/$release &&
    tar -xf - -C /opt/songbook-editor/releases/$release"
```

On the droplet, replace `<release>` with that SHA. For updates, take a backup first and retain the previous release until the new one is verified.

```sh
release='<release>'
base=/opt/songbook-editor
sudo "$base/venv/bin/pip" install -r "$base/releases/$release/editor/requirements.txt"
sudo ln -sfn "$base/releases/$release" "$base/current"
cd "$base/current/editor/deploy"
sudo install -m 0644 songbook-editor.service songbook-backup.service songbook-backup.timer /etc/systemd/system/
sudo install -m 0644 songbook-editor.logrotate /etc/logrotate.d/songbook-editor
sudo ./initialize
sudo systemctl daemon-reload
sudo systemctl enable --now songbook-editor.service songbook-backup.timer
sudo systemctl restart songbook-editor.service
```

Install `editor/deploy/Caddyfile` as `/etc/caddy/songbook-editor.caddy`. Add `import /etc/caddy/songbook-editor.caddy` inside the existing `www.nashreilly.com` HTTPS site block. Run `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`. Verify the login page, authentication and the personal site. Leave the GitHub Pages source set to **GitHub Actions**.

Check `systemctl status songbook-editor songbook-backup.timer`, `/var/log/songbook-editor/error.log`, and `journalctl -u caddy` when troubleshooting. The application’s error log rotates weekly. To roll back a code-only update, point `current` at the previous release and restart the service.

## Tests

From the repository root:

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install -r editor/requirements.txt
PYTHONPATH=editor python -m unittest discover -s editor/tests -v
node --experimental-default-type=module --test editor/tests/music.test.mjs
```

For browser checks, install `playwright` and run `PYTHONPATH=editor python editor/tests/browser.py --workflow --chrome /path/to/chrome`. The workflow check uses a temporary Git repository. The optional `--editor` and `--password-file` arguments exercise an editor instance with temporary saved data. Run that check when nobody else is editing.
