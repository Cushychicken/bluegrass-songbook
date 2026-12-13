export function validCatalog(songs) {
    const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const text = value => typeof value === 'string';
    const filled = value => text(value) && value.trim() !== '';
    const fields = (value, names) => names.every(name => !(name in value) || text(value[name]));
    const type = entry => object(entry) && filled(entry.type) && fields(entry, ['label']);
    const line = entry => object(entry) && fields(entry, ['lyrics', 'chords']) &&
        (!('segments' in entry) || (Array.isArray(entry.segments) && entry.segments.every(
            part => object(part) && text(part.text) && fields(part, ['chord']))));
    const section = entry => type(entry) && Array.isArray(entry.lines) && entry.lines.every(line) &&
        (!('chorus_placeholder' in entry) ||
            (entry.chorus_placeholder === true && entry.type === 'chorus' && !entry.lines.length));
    const chart = entry => type(entry) && fields(entry, ['notes']) && Array.isArray(entry.measures) && entry.measures.length > 0 &&
        entry.measures.every(row => Array.isArray(row) && row.length > 0 &&
            row.every(bar => filled(bar) && !bar.includes('\n')));
    const links = song => {
        const ids = song.sections.filter(entry => 'lyric_section_id' in entry).map(entry => entry.lyric_section_id);
        const unique = new Set(ids);
        return ids.every(filled) && unique.size === ids.length && (song.chord_charts || []).every(
            entry => !('lyric_section_id' in entry) || unique.has(entry.lyric_section_id));
    };
    return Array.isArray(songs) && songs.every(song => object(song) &&
        filled(song.id) && !/[\u0000-\u001f]/.test(song.id) && filled(song.title) && filled(song.key) &&
        fields(song, ['artist', 'album', 'songwriter', 'notes', 'time_signature', 'source_url', 'chord_source_url']) &&
        (!('favorite' in song) || typeof song.favorite === 'boolean') &&
        (!('album_track' in song) || (Number.isSafeInteger(song.album_track) && song.album_track > 0)) &&
        Array.isArray(song.sections) && song.sections.every(section) &&
        (!('chord_charts' in song) || (Array.isArray(song.chord_charts) && song.chord_charts.every(chart))) && links(song)) &&
        new Set(songs.map(song => song.id)).size === songs.length;
}
