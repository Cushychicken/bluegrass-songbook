export function words(line) {
    return line.segments ? line.segments.map(part => part.text).join('') : line.lyrics || '';
}

export function hasPhrase(line) {
    return Boolean(line.chords || line.segments?.some(part => part.chord));
}

function withWords(line, text) {
    if (words(line) === text) return line;
    if (!line.segments?.length) {
        const updated = {...line, lyrics: text};
        if (updated.segments) updated.segments = [{text}];
        return updated;
    }
    let start = 0;
    const segments = line.segments.map((part, index) => {
        const end = index === line.segments.length - 1 ? text.length : start + part.text.length;
        const updated = {...part, text: text.slice(start, end)};
        start = end;
        return updated;
    });
    return {...line, segments};
}

export function updateLyrics(before, text) {
    const after = text === '' ? [] : text.split('\n');
    const used = new Set();
    // Keep untouched lines and their extensions aligned when lyrics are inserted or removed.
    const matches = after.map(value => {
        const index = before.findIndex((line, i) => !used.has(i) && words(line) === value);
        if (index !== -1) used.add(index);
        return index;
    });
    const changes = before.map((line, index) => [line, index]).filter(([line, index]) =>
        !used.has(index) && (words(line) || !hasPhrase(line)));
    const edited = after.map((value, index) => {
        if (matches[index] !== -1) return before[matches[index]];
        const prior = changes.shift();
        if (!prior) return {lyrics: value};
        used.add(prior[1]);
        return withWords(prior[0], value);
    });
    for (const [index, line] of before.entries()) {
        if (!used.has(index) && (hasPhrase(line) || Object.keys(line).some(key => key !== 'lyrics'))) {
            edited.splice(Math.min(index, edited.length), 0, withWords(line, ''));
        }
    }
    return edited;
}

export function phraseOnly(section) {
    return section.lines.some(hasPhrase) && section.lines.every(line => !words(line).trim());
}

function withoutChords(line) {
    const {chords, ...lyric} = line;
    if (lyric.segments) lyric.segments = lyric.segments.map(({chord, ...text}) => text);
    return lyric;
}

export function lyricOnly(section) {
    const copy = structuredClone(section);
    delete copy.lyric_section_id;
    copy.lines = copy.lines.map(withoutChords);
    return copy;
}

export function separatePhrases(sections) {
    const mixed = section => section.lines.some(hasPhrase) && !phraseOnly(section);
    if (!sections.some(mixed)) return false;
    const lyrics = [];
    const phrases = [];
    let verse = 0;
    for (const section of sections) {
        const label = section.label || (section.type === 'verse' ? 'Verse ' + ++verse : undefined);
        if (section.lines.some(hasPhrase)) {
            const phrase = {...section, lines: section.lines.map(line => withWords(line, ''))};
            delete phrase.lyric_section_id;
            if (label) phrase.label = label;
            phrases.push(phrase);
        }
        if (!phraseOnly(section)) {
            if (mixed(section)) section.lines = section.lines.map(withoutChords);
            lyrics.push(section);
        }
    }
    sections.splice(0, sections.length, ...lyrics, ...phrases);
    return true;
}
