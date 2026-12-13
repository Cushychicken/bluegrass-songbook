export const keys = [
    'C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B',
    'Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'
];

export function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export function lineText(line) {
    return line.segments ? line.segments.map(part => part.text).join('') : line.lyrics || '';
}

export function phraseChords(line) {
    return line.segments ? line.segments.map(part => part.chord).filter(Boolean).join('  ') : line.chords || '';
}

const titleCase = type => type.charAt(0).toUpperCase() + type.slice(1);

export function lineupNames(sections) {
    const counts = new Map();
    return sections.map(section => {
        const type = titleCase(section.type) || 'Section';
        const number = (counts.get(type) || 0) + 1;
        counts.set(type, number);
        const numbered = type + ' ' + number;
        return section.label && section.label !== type && section.label !== numbered
            ? numbered + ' · ' + section.label : numbered;
    });
}

export function renderSong(target, song, {keyValue = song.key, onKey, back = false} = {}) {
    target.replaceChildren();
    if (back) {
        const link = element('a', 'back', '← Song library');
        link.href = '#';
        target.append(link);
    }
    target.append(element('h1', '', song.title));
    const meta = element('div', 'meta', [song.artist, song.album, 'Key '].filter(Boolean).join(' · '));
    if (onKey) {
        const key = element('select');
        key.setAttribute('aria-label', 'Performance key');
        for (const value of new Set([...keys, song.key, keyValue])) {
            key.append(element('option', '', value));
        }
        key.value = keyValue;
        key.onchange = () => onKey(key.value);
        meta.append(key);
    } else {
        meta.append(keyValue);
    }
    meta.append(' · ' + (song.time_signature || 'Meter unspecified') + ' · Nashville numbers');
    target.append(meta);

    const layout = element('div', 'song-layout');
    const lyrics = element('div', 'lyrics-column');
    const chart = element('aside', 'chart-column');
    chart.setAttribute('aria-label', 'Nashville chord chart');
    chart.append(element('h2', 'chart-heading', 'Chord chart'));
    const patterns = new Map();
    const choruses = new Set();
    const measured = song.chord_charts || [];
    const lineup = song.sections.filter(section =>
        section.lines.some(line => lineText(line).trim()) || !section.lines.some(phraseChords));
    const names = new Map(lineup.map((section, index) => [section, index]));
    const labels = lineupNames(lineup);
    const linkedNames = new Map();
    let verse = 0;
    for (const section of song.sections) {
        const type = section.type;
        const name = section.label || (type === 'verse' ? 'Verse ' + ++verse : titleCase(type));
        const words = section.lines.map(lineText);
        const linked = section.lyric_section_id
            ? measured.filter(entry => entry.lyric_section_id === section.lyric_section_id) : [];
        const linkedName = labels[names.get(section)];
        if (linked.length && linkedName) linkedNames.set(section.lyric_section_id, linkedName);
        const lyricsID = JSON.stringify([words.map(line => line.trim()).filter(Boolean),
            linked.map(entry => entry.measures)]);
        if (section.chorus_placeholder) {
            const bullet = element('ul', 'chorus-cue');
            bullet.append(element('li', '', 'Chorus'));
            lyrics.append(bullet);
        } else if (words.some(line => line.trim()) && !(type === 'chorus' && choruses.has(lyricsID))) {
            const block = element('section', 'section');
            if (['verse', 'chorus', 'bridge'].includes(type)) block.classList.add(type);
            if (type !== 'verse' || linked.length) block.append(element('h2', '', linked.length ? linkedName || name : name));
            for (const line of words) if (line) block.append(element('div', 'line', line));
            lyrics.append(block);
            if (type === 'chorus') choruses.add(lyricsID);
        }
        const numbers = section.lines.map(line => phraseChords(line).trim());
        if (numbers.some(Boolean)) {
            const signature = JSON.stringify(numbers.map(line => line.replace(/\s+/g, ' ')));
            if (!patterns.has(type)) patterns.set(type, new Map());
            const variants = patterns.get(type);
            if (!variants.has(signature)) variants.set(signature, {numbers, labels: []});
            variants.get(signature).labels.push(name);
        }
    }

    for (const entry of measured) {
        const linkedName = linkedNames.get(entry.lyric_section_id);
        const name = linkedName && entry.label ? linkedName + ' · ' + entry.label :
            linkedName || entry.label || titleCase(entry.type);
        const block = chartBlock(entry.type, name, true);
        const bars = element('div', 'measure-chart');
        bars.style.setProperty('--chart-slots', Math.max(4, ...entry.measures.map(row => row.length)));
        for (const measures of entry.measures) {
            const row = element('div', 'measure-row');
            for (const measure of measures) row.append(element('span', 'measure', measure));
            bars.append(row);
        }
        block.append(bars);
        if (entry.notes?.trim()) block.append(element('p', 'measure-notes', '★ ' + entry.notes.trim()));
        chart.append(block);
    }
    for (const [type, variants] of patterns) {
        if (measured.some(entry => entry.type === type && !entry.lyric_section_id)) continue;
        for (const variant of variants.values()) {
            const block = chartBlock(type, variants.size === 1 ? titleCase(type) : variant.labels.join(' / '));
            block.append(element('p', 'chart-note', 'Phrase chart · bar lengths unverified'));
            for (const line of variant.numbers) block.append(element('div', 'chords', line || ' '));
            chart.append(block);
        }
    }
    if (!patterns.size && !measured.length) chart.append(element('p', 'meta', 'No chord chart available.'));
    if (!lyrics.children.length) lyrics.append(element('p', 'meta', 'No lyrics available.'));
    layout.append(lyrics, chart);
    target.append(layout);
    if (song.songwriter) target.append(element('p', 'meta', 'Written by ' + song.songwriter));
    for (const [field, label] of [['source_url', 'Lyrics source (online)'], ['chord_source_url', 'Chord reference (online)']]) {
        if (!song[field]) continue;
        try {
            const url = new URL(song[field]);
            if (!['http:', 'https:'].includes(url.protocol)) continue;
            const link = element('a', 'back', label);
            link.href = url.href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            target.append(element('p'));
            target.lastChild.append(link);
        } catch {
            // Older catalogs can contain an invalid source link.
        }
    }
}

function chartBlock(type, label, measured = false) {
    const block = element('section', 'section chart-section');
    if (['verse', 'chorus', 'bridge'].includes(type)) block.classList.add(type);
    if (measured) block.classList.add('measured-chart');
    block.append(element('h2', '', label));
    return block;
}
