# Songbook agent API

Base URL **https://www.nashreilly.com/songbook-editor/api/v1**.

Send the dedicated key as `Authorization: Bearer <key>` over HTTPS. Store the key in the agent's secret manager. The key grants catalog reads, draft uploads and edits, and publication of explicitly selected drafts. Uploads are saved privately for review.

## Endpoints

| Method and path | Result |
| --- | --- |
| `GET /songs` | Song summaries with `id`, `title`, `artist`, `key`, and `published`. |
| `GET /songs/{id}` | The full editable record in a `song` property. |
| `POST /songs` | Creates one unpublished song. Returns HTTP 201 with the saved `song` and a `Location` header. |
| `PUT /songs/{id}` | Replaces an unpublished draft with the full record in the body. Returns HTTP 200 with the saved `song`. |
| `POST /songs/publish` | Publishes the saved drafts named in `song_ids`. Returns HTTP 200 with the requested `published_ids` and the publication `result`, including its Git revision. |

Use HTTP 401 to detect a missing or invalid key, 404 for a missing song, 409 for an ID already in use, 400 for invalid song data, and 415 for a non-JSON upload. Use a stable lowercase slug for each song ID, up to 120 characters. Check the catalog for alternate recordings or confusing titles. If a POST times out, retrieve the song by its ID before retrying. A duplicate ID leaves the existing song intact.

## Update a draft

Send the complete song record to `PUT /songs/{id}`; the body's `id` must match the URL. Read the current record with `GET /songs/{id}` first and change only what you mean to, because the body replaces the whole draft. Published songs return HTTP 409 and stay unchanged: edit those in the editor. A missing song returns 404.

## Publish selected drafts

Post JSON such as `{"song_ids":["example-song","another-song"]}` to `/songs/publish`.
The endpoint publishes the selected drafts in one commit. Already published IDs are accepted without publishing private edits to those songs, so the same request can be retried. A missing draft rejects the entire request with HTTP 400. A conflicting change to the upstream catalog returns HTTP 409. Check `GET /songs` for publication status. The public site updates after its deployment finishes.

## Song payload

Supply `id`, `title`, `key`, and `sections`. Each section has a `type` and a `lines` array. An empty array is allowed for a song with chords only. Other metadata includes `artist`, `album`, `album_track`, `songwriter`, `time_signature`, `notes`, `source_url`, and `chord_source_url`. Use a positive integer for `album_track`.

Each measured chart has a `type` and a `measures` array. Each inner array is a row of Nashville measures. Use spaces for multiple chords in a measure and `%` for a repeat. Attach a chart to a specific lyric section by using the same `lyric_section_id` on both. A chorus placeholder is a chorus section with `"chorus_placeholder": true` and an empty `lines` array. Use `notes` on a chart for footnotes and `★` on marked measures. Supply a source reference when known and include lyrics only when authorized.

Example `song.json`:

```json
{
  "id": "example-song",
  "title": "Example Song",
  "artist": "Example Artist",
  "key": "G",
  "time_signature": "4/4",
  "sections": [],
  "chord_charts": [
    {
      "type": "verse",
      "measures": [["1", "1", "4", "1"], ["5", "5", "1", "%"]]
    }
  ]
}
```

From the deployment workstation:

```sh
api=https://www.nashreilly.com/songbook-editor/api/v1
key_file="$HOME/.config/bluegrass-songbook/agent-api-key"
printf 'Authorization: Bearer %s\n' "$(cat "$key_file")" |
  curl --fail-with-body -sS --header @- "$api/songs"
printf 'Authorization: Bearer %s\n' "$(cat "$key_file")" |
  curl --fail-with-body -sS --header @- --header 'Content-Type: application/json' \
    --data-binary @song.json "$api/songs"
```

## Key rotation

Run the following from the workstation to issue a replacement. The server stores the key's SHA-256 hash and discards the previous key when the service restarts. The plaintext replacement is written to a local file with mode 0600.

```sh
install -d -m 700 "$HOME/.config/bluegrass-songbook"
tmp_key=$(mktemp "$HOME/.config/bluegrass-songbook/.agent-key.XXXXXX")
if ssh -i ~/.ssh/id_ed25519_nashreilly_do_personal root@147.182.223.48 \
    /opt/songbook-editor/current/editor/deploy/agent-key issue >"$tmp_key"; then
  mv "$tmp_key" "$HOME/.config/bluegrass-songbook/agent-api-key"
else
  rm "$tmp_key"
fi
```

Use the same remote command with `revoke` to disable agent access.
