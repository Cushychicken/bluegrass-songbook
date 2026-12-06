const romanDegrees = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'];
const notes = 'CDEFGAB';
const pitches = [0, 2, 4, 5, 7, 9, 11];
const signs = {'b': -1, '#': 1};
const digits = {'⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4',
    '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9'};
const qualityPattern = /^(?:(?:m|min|maj|M|dim|aug|sus[24]?|add|no|dom|ø|°|o|\+|-)|(?:[b#]?(?:1[013]|[245679]))|[()])*$/;
const modulo = (value, base) => (value % base + base) % base;

function clean(text) {
    return text.replace(/♭/g, 'b').replace(/♯/g, '#')
        .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, digit => digits[digit]);
}

function note(text) {
    const match = /^([A-Ga-g])([b#]{0,2})$/.exec(text);
    if (!match) throw Error('Invalid note “' + text + '”.');
    const letter = notes.indexOf(match[1].toUpperCase());
    return {letter, pitch: pitches[letter] + [...match[2]].reduce((sum, sign) => sum + signs[sign], 0)};
}

function absoluteDegree(root, key) {
    const tonicText = clean(key.trim()).replace(/(?:minor|major|min|maj|m)$/i, '').trim();
    if (!/^[A-Ga-g][b#]{0,2}$/.test(tonicText)) {
        throw Error('Set a performance key such as G or Dm to convert chord names.');
    }
    const tonic = note(tonicText);
    const chord = note(root);
    const degree = modulo(chord.letter - tonic.letter, 7);
    const offset = modulo(chord.pitch - tonic.pitch - pitches[degree] + 6, 12) - 6;
    if (Math.abs(offset) > 2) throw Error('Respell “' + root + '” for the selected key.');
    return (offset < 0 ? '♭' : '♯').repeat(Math.abs(offset)) + (degree + 1);
}

function rootAndSuffix(word, mode, key) {
    let match;
    if (mode === 'number' || mode === 'auto') {
        match = /^([b#]{0,2})([1-7])(.*)$/.exec(word);
        if (match) return [accidental(match[1]) + match[2], match[3], false];
    }
    if (mode === 'roman' || mode === 'auto') {
        match = /^([b#]{0,2})(VII|III|VI|IV|II|V|I)(.*)$/i.exec(word);
        if (match) {
            const degree = romanDegrees.indexOf(match[2].toUpperCase()) + 1;
            return [accidental(match[1]) + degree, match[3], match[2] === match[2].toLowerCase()];
        }
    }
    if (mode === 'absolute' || mode === 'auto') {
        match = /^([A-Ga-g][b#]{0,2})(.*)$/.exec(word);
        if (match) return [absoluteDegree(match[1], key), match[2], false];
    }
    throw Error('Unknown chord “' + word + '”.');
}

function accidental(value) {
    return value.replace(/b/g, '♭').replace(/#/g, '♯');
}

function chord(token, key, mode) {
    const parts = clean(token).split('/');
    if (parts.length > 2 || parts.some(part => !part)) throw Error('Invalid slash chord “' + token + '”.');
    const [root, supplied, minor] = rootAndSuffix(parts[0], mode, key);
    if (!qualityPattern.test(supplied)) throw Error('Unknown chord quality in “' + token + '”.');
    let quality = supplied;
    if (minor && (!quality || /^\d/.test(quality))) quality = 'm' + quality;
    quality = quality.replace(/^min/, 'm').replace(/^(?:-|−)/, 'm').replace(/^o/, 'dim');
    quality = accidental(quality).replace(/(?<!\d)7(?!\d)/g, '⁷');
    let bass = '';
    if (parts.length === 2) {
        // Nashville slash chords may use a scale degree even when imported in Roman mode.
        const bassMode = mode === 'roman' && /^[b#]*[1-7]$/.test(parts[1]) ? 'number' : mode;
        const [degree, suffix] = rootAndSuffix(parts[1], bassMode, key);
        if (suffix) throw Error('Use a note or scale degree after “/” in “' + token + '”.');
        bass = '/' + degree;
    }
    return root + quality + bass;
}

export function convertMeasure(text, key, mode = 'auto') {
    const starred = /[*★]$/.test(text.trim());
    const value = text.trim().replace(/[*★]$/, '').trim();
    const mark = starred ? '★' : '';
    if (!value) throw Error('Enter a chord or % for this measure.');
    if (value === '%' || /^N\.?C\.?$/i.test(value)) return (value === '%' ? '%' : 'N.C.') + mark;
    return value.replace(/\s*\/\s*/g, '/').split(/[\s,]+/).map(token => chord(token, key, mode)).join(' ') + mark;
}

export function measureLocation(rows, index) {
    for (const [number, row] of rows.entries()) {
        if (index < row.length) return [number, index];
        index -= row.length;
    }
    return [rows.length - 1, rows.at(-1).length];
}

export function importChart(text, key, mode) {
    const rows = text.trim().split(/\r?\n/).map(row => row.trim()).filter(Boolean);
    if (!rows.length) throw Error('Paste a chord chart first.');
    return rows.map((row, rowIndex) => {
        const bars = row.replace(/^\|/, '').replace(/\|$/, '').split('|');
        const converted = bars.map((bar, index) => {
            try { return convertMeasure(bar, key, mode); }
            catch (error) { throw Error('Row ' + (rowIndex + 1) + ', measure ' + (index + 1) + '. ' + error.message); }
        });
        return converted;
    });
}
