import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {convertMeasure, importChart} from '../static/music.js';
import {phraseOnly, separatePhrases, updateLyrics} from '../static/lyrics.js';
import {validCatalog} from '../../catalog.js';

test('Roman and Nashville chart import, repeats, qualities and bass', () => {
    assert.deepEqual(importChart('| IV | IV | I | I |\n| V | vi | I7 | % |', 'D', 'auto'),
        [['4', '4', '1', '1'], ['5', '6m', '1⁷', '%']]);
    assert.equal(convertMeasure('b3dim 5aug 4sus2 1/3 #4m7', 'G'),
        '♭3dim 5aug 4sus2 1/3 ♯4m⁷');
    assert.equal(convertMeasure('i iv vii° V7/II', 'Dm'), '1m 4m 7° 5⁷/2');
    assert.throws(() => importChart('| I | | V |', 'G', 'auto'), /Row 1, measure 2/);
    assert.throws(() => convertMeasure('bogus', 'G'));
});

test('absolute chords use the tonic and preserve diatonic spelling', () => {
    assert.equal(convertMeasure('D D/F# Bm G A7', 'D'), '1 1/3 6m 4 5⁷');
    assert.equal(convertMeasure('Dm F Bb C A7', 'Dm'), '1m ♭3 ♭6 ♭7 5⁷');
    assert.equal(convertMeasure('Gb Abm Db7/F', 'Gb'), '1 2m 5⁷/7');
    assert.equal(convertMeasure('C#m E G#7', 'C#m'), '1m ♭3 5⁷');
    assert.throws(() => convertMeasure('G', 'Unspecified'), /Set a performance key/);
});

test('lyric edits preserve phrase chords and old extensions', () => {
    const rows = [{lyrics: 'First', chords: '1 4', extra: true}, {lyrics: 'Last', chords: '5 1'}];
    assert.deepEqual(updateLyrics(rows, 'First\nInserted\nLast'),
        [rows[0], {lyrics: 'Inserted'}, rows[1]]);
    assert.deepEqual(updateLyrics(rows, ''), rows.map(row => ({...row, lyrics: ''})));
});

test('offline validator rejects malformed or duplicate records', () => {
    const songs = JSON.parse(readFileSync(new URL('../../songs.json', import.meta.url)));
    assert.equal(validCatalog(songs), true);
    assert.equal(validCatalog([...songs, songs[0]]), false);
    assert.equal(validCatalog([{...songs[0], sections: null}]), false);
    assert.equal(validCatalog([{...songs[0], chord_charts: [{type: 'verse', measures: [['']]}]}]), false);
});

test('legacy phrase charts remain independent of lyric edits and section order', () => {
    const sections = [
        {type: 'verse', lines: [{lyrics: 'First', chords: '1 4', extension: true}]},
        {type: 'chorus', lines: [{segments: [{text: 'Second', chord: '5', extension: 'keep'}]}]}
    ];
    assert.equal(separatePhrases(sections), true);
    assert.deepEqual(sections.map(phraseOnly), [false, false, true, true]);
    const [first, second, verseChart, chorusChart] = sections;
    first.type = 'bridge';
    second.lines = updateLyrics(second.lines, 'Reworded');
    sections.splice(0, 2, second, first);
    assert.deepEqual(verseChart, {type: 'verse', label: 'Verse 1',
        lines: [{lyrics: '', chords: '1 4', extension: true}]});
    assert.deepEqual(chorusChart.lines, [{segments: [{text: '', chord: '5', extension: 'keep'}]}]);
    assert.equal(separatePhrases(sections), false);
});

test('catalog accepts distinct chord charts linked to separate chorus occurrences', () => {
    const songs = [{id: 'test', title: 'Test', key: 'G', sections: [
        {type: 'chorus', lyric_section_id: 'first', lines: [{lyrics: 'Same line'}]},
        {type: 'chorus', lyric_section_id: 'second', lines: [{lyrics: 'Same line'}]}
    ], chord_charts: [
        {type: 'chorus', lyric_section_id: 'first', measures: [['1', '4']]},
        {type: 'chorus', lyric_section_id: 'second', measures: [['1', '5']]}
    ]}];
    assert.equal(validCatalog(songs), true);
    songs[0].sections.reverse();
    assert.equal(validCatalog(songs), true);
    songs[0].sections.pop();
    assert.equal(validCatalog(songs), false);
});

test('text import keeps explicit short and long rows and measure stars', () => {
    assert.deepEqual(importChart('| I | IV | V | I | I* |\n| IV | V | I |', 'G', 'auto'),
        [['1', '4', '5', '1', '1★'], ['4', '5', '1']]);
    assert.equal(convertMeasure('%★', 'G'), '%★');
});
