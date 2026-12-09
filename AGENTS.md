# Bluegrass Songbook agent instructions

## Upload songs for review

Use the private songbook API when the user asks to add a song. The base URL is
`https://www.nashreilly.com/songbook-editor/api/v1`.

- Send the dedicated key as `Authorization: Bearer <key>`. Use the agent's secret manager or the deployment workstation's `~/.config/bluegrass-songbook/agent-api-key` file. Keep the key out of prompts, command output, commits, and song payloads.
- Check `GET /songs` for duplicates. Use `GET /songs/{id}` to read the full record for an existing song.
- Upload one JSON song with `POST /songs`. Include a stable lowercase slug as `id`, along with `title`, `key`, and `sections`. Preserve the supplied source references and use Nashville numbers for measured charts. Include lyrics only when authorized.
- HTTP 201 means the upload is saved as an unpublished draft. Direct the user to the [private editor](https://www.nashreilly.com/songbook-editor/) to review it and select **Publish song** when ready.
- When the user requests publication, send the selected song IDs in `{"song_ids":[...]}` to `POST /songs/publish`. Confirm the response and check `GET /songs` for published status.
- To correct an unpublished draft, `GET /songs/{id}`, edit the record and send the whole record with `PUT /songs/{id}`. Published songs cannot be changed through the API.
- If a POST times out, look up the same ID before retrying. HTTP 409 means the ID already exists. Confirm the existing record with the user before attempting an update or choosing a different ID.

See [editor/AGENT_API.md](editor/AGENT_API.md) for payload examples, status codes,
and key rotation. Use the API for song intake so the user's saved work goes
through the editor's review and publication workflow.
