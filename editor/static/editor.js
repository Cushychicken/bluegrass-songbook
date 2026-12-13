import {element, keys, lineupNames, renderSong} from '../presentation/presentation.js';
import {dragSection} from './section-drag.js';
import {convertMeasure, importChart, measureLocation} from './music.js';
import {hasPhrase, lyricOnly, phraseOnly, separatePhrases, updateLyrics, words} from './lyrics.js';

const $ = id => document.getElementById(id);
const csrf = document.querySelector('meta[name="csrf-token"]').content;
const clone = value => structuredClone(value);
const jsonContent = value => JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
const same = (first, second) => jsonContent(first) === jsonContent(second);
const tabButtons = [...document.querySelectorAll('[data-tab]')];
const fields = [...document.querySelectorAll('[data-field]')];
const blankSong = () => ({id: '', title: '', artist: '', key: 'G', sections: []});
const draftKey = 'bluegrass-editor:v1:' + location.pathname;
let catalog;
let drafts = {};
let current = null;
let song;
let base;
let tab = 'details';
let chartIndex = 0;
let measureIndex = 0;
let undo = [];
let redo = [];
let conversion = null;
let busy = false;
let storageFailed = false;
let keypadFresh = true;
const autosaves = new Map();

try {
    drafts = JSON.parse(localStorage.getItem(draftKey)) || {};
} catch {
    storageFailed = true;
}

function stash() {
    try {
        localStorage.setItem(draftKey, JSON.stringify(drafts));
        storageFailed = false;
    } catch {
        storageFailed = true;
    }
}

function notify(text, error = false, result) {
    const box = $('message');
    box.classList.toggle('error', error);
    box.textContent = text;
    if (result) {
        const commit = element('a', '', result.revision.slice(0, 12));
        commit.href = 'https://github.com/Cushychicken/bluegrass-songbook/commit/' + result.revision;
        const publicLink = element('a', '', 'Public songbook');
        publicLink.href = result.site;
        for (const link of [commit, publicLink]) {
            link.target = '_blank';
            link.rel = 'noopener';
        }
        box.append(' ', commit, ' · ', publicLink);
    }
}

async function api(path, method = 'GET', data) {
    const headers = {'X-CSRF-Token': csrf};
    if (data && !(data instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
        data = JSON.stringify(data);
    }
    const response = await fetch('api/' + path, {method, headers, body: data});
    if (response.status === 401) throw Error('Your session expired. Reload and sign in to continue.');
    const responseData = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(
        Error(responseData.error || 'Request failed (' + response.status + ').'), {status: response.status});
    return responseData;
}

async function task(action, quiet = false) {
    if (busy) return;
    busy = true;
    const work = $('song-editor');
    if (!quiet) work.inert = true;
    dashboard();
    try {
        await action();
    } catch (error) {
        notify(error.message, true);
    } finally {
        busy = false;
        work.inert = false;
        dashboard();
    }
}

function dashboard() {
    const sha = catalog?.revision?.slice(0, 12);
    const count = Object.keys(drafts).length;
    if (catalog) {
        $('publication-state').textContent = (catalog.dirty ? 'Saved changes awaiting publication' :
            sha ? 'GitHub revision ' + sha : 'Awaiting initial import') + (count ? ' · ' + count + ' local draft' + (count === 1 ? '' : 's') : '');
    }
    for (const id of ['publish', 'sync', 'new-song', 'restore-button']) $(id).disabled = busy || !catalog;
    if (song) heading();
    else {
        $('save').hidden = true;
        $('publish').textContent = 'Publish catalog';
    }
    library();
}

function library() {
    if (!catalog) return;
    const query = $('library-search').value.toLowerCase().trim();
    const songs = catalog.songs.filter(entry => [entry.title, entry.artist, entry.songwriter, entry.album]
        .join(' ').toLowerCase().includes(query)).sort((a, b) => a.title.localeCompare(b.title));
    const list = $('song-list');
    list.replaceChildren();
    const records = [...songs];
    if (drafts.new) records.unshift({id: null, title: drafts.new.song.title || 'New song', key: drafts.new.song.key});
    for (const entry of records) {
        const record = entry.id === null ? 'new' : 'song:' + entry.id;
        const item = element('button', '', entry.title);
        item.type = 'button';
        item.setAttribute('aria-current', record === current);
        item.append(element('small', '', [entry.artist, entry.album, entry.key, drafts[record] && 'Draft'].filter(Boolean).join(' · ')));
        item.onclick = () => {
            if (!busy && current !== record) open(record);
        };
        list.append(item);
    }
    if (!records.length) list.append(element('p', 'hint', 'No matching songs.'));
}

function saved(record = current) {
    return !record || record === 'new' ? null : catalog.songs.find(entry => 'song:' + entry.id === record);
}

function open(record) {
    current = record;
    const stored = record && drafts[record];
    base = stored ? stored.base : saved();
    song = record ? clone(stored?.song || saved() || blankSong()) : null;
    chartIndex = stored?.scratch?.chartIndex ?? 0;
    measureIndex = stored?.scratch?.measureIndex ?? 0;
    undo = [];
    redo = [];
    conversion = null;
    $('chart-text').value = stored?.scratch?.chartText || '';
    $('import-result').replaceChildren();
    $('empty').hidden = Boolean(song);
    $('song-editor').hidden = !song;
    if (song) {
        for (const input of fields) input.value = song[input.dataset.field] || '';
        renderLyrics();
        renderCharts();
        if (stored?.scratch?.entry !== undefined) {
            $('measure').value = stored.scratch.entry;
            keypadFresh = $('measure').value === (selectedBar() || '');
        }
        heading();
        selectTab(tab);
        if (record !== 'new' && !same(base, saved())) {
            notify('The saved version changed. Use Save now to review and save this draft.', true);
        }
    }
    dashboard();
}

function heading() {
    $('editor-title').textContent = song.title || 'New song';
    const draft = drafts[current];
    const changed = songChanged(draft);
    const published = catalog.published_ids.includes(song.id);
    const stale = changed && current !== 'new' && !same(base, saved());
    $('draft-state').textContent = storageFailed ? 'Local draft storage unavailable' :
        stale ? 'Saved version changed · use Save now' :
        changed ? (readyToSave(song) ? 'Autosave pending' : 'Finish required fields and empty measures to autosave') :
        draft ? 'Unapplied chart entry on this device' :
        current === 'new' ? 'New song' : published ? 'Previously published · edits publish automatically' : 'Saved · ready to publish';
    $('discard').hidden = !draft;
    $('delete-song').hidden = current === 'new';
    $('save').hidden = false;
    $('save').disabled = busy;
    $('favorite').disabled = busy;
    $('favorite').setAttribute('aria-pressed', song.favorite === true);
    $('favorite').textContent = song.favorite ? '★ Favorite' : '☆ Favorite';
    $('publish').textContent = needsSave(draft) ? 'Publish selected song' : 'Publish catalog';
    $('publish-song').disabled = busy;
}

function persist() {
    const entry = $('measure').value;
    const chartText = $('chart-text').value;
    const scratch = {chartIndex, measureIndex, entry, chartText};
    if (same(song, base || blankSong()) && entry === (selectedBar() || '') && !chartText) delete drafts[current];
    else drafts[current] = {song: clone(song), base, scratch};
    stash();
    heading();
    $('publication-state').textContent = catalog.dirty ? 'Saved changes awaiting publication' :
        catalog.revision ? 'GitHub revision ' + catalog.revision.slice(0, 12) : 'Awaiting initial import';
    if (Object.keys(drafts).length) $('publication-state').append(' · Local drafts');
}

function modified() {
    persist();
    scheduleSave(current);
    preview();
}

function selectTab(next) {
    tab = next;
    for (const button of tabButtons) {
        const active = button.dataset.tab === next;
        button.setAttribute('aria-pressed', active);
        $(button.dataset.tab).hidden = !active;
    }
    if (next === 'lyrics') renderLyrics();
    if (next === 'charts') {
        renderChartLinks();
        charts().forEach((chart, index) => {
            $('chart-list').children[index].textContent = chartName(chart);
        });
    }
    preview();
}

function preview() {
    if (!song || !['charts', 'preview'].includes(tab)) return;
    const target = tab === 'preview' ? $('preview') : element('div');
    renderSong(target, {...song, title: song.title || 'Untitled song'});
    if (tab === 'charts') $('live-chart').replaceChildren(target.querySelector('.chart-column'));
}

function button(label, action, description) {
    const item = element('button', '', label);
    item.type = 'button';
    item.onclick = action;
    if (description) item.setAttribute('aria-label', description);
    return item;
}

function labeled(name, input) {
    const label = element('label', '', name);
    label.append(input);
    return label;
}

function move(list, from, to) {
    if (to < 0 || to >= list.length) return false;
    [list[from], list[to]] = [list[to], list[from]];
    return true;
}

const lyricSections = () => song.sections.filter(section => !phraseOnly(section));

function clearMissingLinks() {
    const ids = new Set(lyricSections().map(section => section.lyric_section_id));
    for (const chart of charts()) {
        if (chart.lyric_section_id && !ids.has(chart.lyric_section_id)) delete chart.lyric_section_id;
    }
}

function sectionChange(action) {
    separatePhrases(song.sections);
    action(song.sections);
    clearMissingLinks();
    renderLyrics();
    modified();
}

function renderLyrics() {
    const list = $('section-list');
    list.replaceChildren();
    const sections = lyricSections();
    const names = lineupNames(sections);
    sections.forEach((section, position) => {
        const card = element('div', 'lyric-card');
        card.dataset.position = position;
        const heading = element('div', 'lyric-card-heading');
        const title = element('h4', '', names[position]);
        const handle = button('↕', () => {}, 'Reorder ' + names[position]);
        handle.classList.add('lyric-drag');
        handle.title = 'Drag to reorder';
        const reorder = (before, refocus = false) => {
            if (before === section) return;
            sectionChange(items => {
                items.splice(items.indexOf(section), 1);
                const next = before ? items.indexOf(before) : items.findIndex(phraseOnly);
                items.splice(next < 0 ? items.length : next, 0, section);
            });
            if (refocus) list.children[lyricSections().indexOf(section)]?.querySelector('.lyric-drag').focus();
        };
        handle.onkeydown = event => {
            const up = event.key === 'ArrowUp' && position > 0;
            const down = event.key === 'ArrowDown' && position + 1 < sections.length;
            if (!up && !down) return;
            event.preventDefault();
            reorder(sections[position + (up ? -1 : 2)], true);
        };
        dragSection(handle, card, list, before => reorder(sections[before?.dataset.position]));
        heading.append(handle, title);
        const refreshName = () => {
            const label = lineupNames(lyricSections())[position];
            title.textContent = label;
            handle.setAttribute('aria-label', 'Reorder ' + label);
        };
        const meta = element('div', 'metadata');
        const type = element('input');
        type.setAttribute('list', 'section-types');
        type.value = section.type;
        type.oninput = () => {
            separatePhrases(song.sections);
            section.type = type.value;
            refreshName();
            modified();
        };
        const name = element('input');
        name.value = section.label || '';
        name.oninput = () => {
            separatePhrases(song.sections);
            section.label = name.value;
            refreshName();
            modified();
        };
        meta.append(labeled('Section type', type), labeled('Section name', name));
        const lyrics = element('textarea');
        lyrics.rows = Math.max(3, Math.min(8, section.lines.length));
        lyrics.value = section.lines.filter(line => words(line) || !hasPhrase(line)).map(words).join('\n');
        let original = clone(section.lines);
        lyrics.oninput = () => {
            separatePhrases(song.sections);
            if (original.some(hasPhrase)) original = lyricOnly({lines: original}).lines;
            section.lines = updateLyrics(original, lyrics.value);
            modified();
        };
        const controls = element('div', 'actions');
        const linkedIndex = section.lyric_section_id ? charts().findIndex(chart =>
            chart.lyric_section_id === section.lyric_section_id) : -1;
        controls.append(
            button(linkedIndex < 0 ? 'Add chords' : 'Edit chords', () => {
                if (!finishEntry()) {
                    selectTab('charts');
                    return;
                }
                if (linkedIndex < 0) addChart([['']], section);
                else {
                    chartIndex = linkedIndex;
                    measureIndex = 0;
                    renderCharts();
                    persist();
                }
                selectTab('charts');
            }),
            button('↑ Up', () => sectionChange(list => {
                const index = list.indexOf(section);
                if (index > 0 && !phraseOnly(list[index - 1])) move(list, index, index - 1);
            })),
            button('↓ Down', () => sectionChange(list => {
                const index = list.indexOf(section);
                if (index + 1 < list.length && !phraseOnly(list[index + 1])) move(list, index, index + 1);
            })),
            button('Insert after', () => sectionChange(list => list.splice(list.indexOf(section) + 1, 0,
                {type: 'verse', lines: []}))),
            button('Duplicate', () => sectionChange(list => list.splice(list.indexOf(section) + 1, 0, lyricOnly(section)))),
            button('Delete', () => {
                if (confirm('Delete this lyric section?')) sectionChange(list => list.splice(list.indexOf(section), 1));
            })
        );
        card.append(heading);
        if (!section.chorus_placeholder) card.append(meta, labeled('Lyrics', lyrics));
        card.append(controls);
        list.append(card);
    });
    if (!list.children.length) list.append(element('p', 'hint', 'No lyric sections yet.'));
}

const charts = () => song.chord_charts || [];
const selectedChart = () => charts()[chartIndex];
const measures = () => selectedChart()?.measures.flat() || [];
const selectedBar = () => measures()[measureIndex];

function chartSnapshot() {
    return {charts: clone(song.chord_charts), chartIndex, measureIndex};
}

function chartChange(change) {
    const before = chartSnapshot();
    change();
    if (!same(before.charts, song.chord_charts)) {
        undo.push(before);
        if (undo.length > 100) undo.shift();
        redo = [];
    }
    renderCharts();
    modified();
}

function travel(from, to) {
    if (!from.length) return;
    to.push(chartSnapshot());
    const previous = from.pop();
    if (previous.charts === undefined) delete song.chord_charts;
    else song.chord_charts = previous.charts;
    clearMissingLinks();
    chartIndex = previous.chartIndex;
    measureIndex = previous.measureIndex;
    renderCharts();
    modified();
}

function addChart(rows = [['']], section = null) {
    chartChange(() => {
        if (!song.chord_charts) song.chord_charts = [];
        const chart = {type: section?.type || 'instrumental', label: '', measures: rows};
        if (section) chart.lyric_section_id = section.lyric_section_id ||= crypto.randomUUID();
        charts().push(chart);
        chartIndex = charts().length - 1;
        measureIndex = 0;
    });
}

function enter({advance = true} = {}) {
    const bar = convertMeasure($('measure').value, song.key);
    chartChange(() => {
        const chart = selectedChart();
        if (measureIndex === measures().length) {
            const row = chart.measures.at(-1);
            if (row.length < 4) row.push(bar);
            else chart.measures.push([bar]);
        } else {
            const [row, col] = measureLocation(chart.measures, measureIndex);
            chart.measures[row][col] = bar;
        }
        if (advance) measureIndex++;
    });
}

function finishEntry() {
    if (!selectedChart() || $('measure').value === (selectedBar() || '')) return true;
    try {
        enter({advance: false});
        return true;
    } catch (error) {
        notify(error.message, true);
        return false;
    }
}

function selectBar(index, focusGrid = false) {
    if (!finishEntry()) return;
    measureIndex = Math.min(Math.max(index, 0), measures().length);
    renderGrid();
    persist();
    if (focusGrid) $('measure-grid').querySelector('[aria-pressed=true]')?.focus();
}

function renderGrid() {
    const grid = $('measure-grid');
    grid.replaceChildren();
    const chart = selectedChart();
    if (!chart) return;
    const columns = 'repeat(' + Math.max(4, ...chart.measures.map(row => row.length)) + ', minmax(0, 1fr))';
    let index = 0;
    const next = button('+', () => selectBar(index, true), 'Enter next measure');
    next.setAttribute('aria-pressed', measureIndex === measures().length);
    for (const row of chart.measures) {
        const container = element('div', 'editor-measure-row');
        for (const value of row) {
            const position = index++;
            const cell = button(value || '—', () => selectBar(position, true), 'Measure ' + (position + 1) + ', ' + (value || 'empty'));
            cell.setAttribute('aria-pressed', position === measureIndex);
            cell.dataset.measure = position;
            container.append(cell);
        }
        container.style.gridTemplateColumns = columns;
        grid.append(container);
    }
    if (chart.measures.at(-1).length < 4) {
        grid.lastChild.append(next);
    } else {
        const row = element('div', 'editor-measure-row');
        row.style.gridTemplateColumns = columns;
        row.append(next);
        grid.append(row);
    }
    next.dataset.measure = index;
    $('measure').value = selectedBar() || '';
    keypadFresh = true;
    $('measure-number').textContent = measureIndex + 1;
    const exists = measureIndex < index;
    $('measure-copy').disabled = !exists;
    $('measure-star').disabled = !exists || !selectedBar();
    $('measure-star').setAttribute('aria-pressed', Boolean(selectedBar()?.endsWith('★')));
    $('measure-delete').disabled = !exists || index < 2;
    $('measure-left').disabled = !exists || measureIndex < 1;
    $('measure-right').disabled = !exists || measureIndex + 1 >= index;
}

function renderChartLinks() {
    const input = $('chart-section');
    const selected = selectedChart();
    if (!selected) return;
    const sections = lyricSections();
    const names = lineupNames(sections);
    const general = element('option', '', 'General chart');
    general.value = '';
    input.replaceChildren(general);
    sections.forEach((section, index) => {
        const option = element('option', '', names[index]);
        option.value = String(index);
        input.append(option);
        if (section.lyric_section_id && section.lyric_section_id === selected.lyric_section_id) {
            input.value = option.value;
        }
    });
}

function chartName(chart) {
    const sections = lyricSections();
    const index = chart.lyric_section_id ? sections.findIndex(section =>
        section.lyric_section_id === chart.lyric_section_id) : -1;
    if (index < 0) return chart.label || chart.type || 'Unnamed chart';
    const name = lineupNames(sections)[index];
    return chart.label ? name + ' · ' + chart.label : name;
}

function renderCharts() {
    const list = $('chart-list');
    list.replaceChildren();
    chartIndex = Math.max(0, Math.min(chartIndex, charts().length - 1));
    charts().forEach((chart, index) => {
        const item = button(chartName(chart), () => {
            if (!finishEntry()) return;
            chartIndex = index;
            measureIndex = 0;
            renderCharts();
            persist();
        });
        item.setAttribute('aria-pressed', chartIndex === index);
        list.append(item);
    });
    $('phrase-help').hidden = !song.sections.some(section => section.lines.some(hasPhrase));
    $('chart-editor').hidden = !selectedChart();
    $('import-new').disabled = !conversion;
    $('import-replace').disabled = !conversion || !selectedChart();
    $('undo').disabled = !undo.length;
    $('redo').disabled = !redo.length;
    if (!selectedChart()) {
        $('measure').value = '';
        return;
    }
    $('chart-name').value = selectedChart().label || '';
    $('chart-type').value = selectedChart().type;
    $('chart-notes').value = selectedChart().notes || '';
    renderChartLinks();
    $('chart-left').disabled = chartIndex === 0;
    $('chart-right').disabled = chartIndex + 1 >= charts().length;
    measureIndex = Math.min(measureIndex, measures().length);
    renderGrid();
}

function changeBars(action) {
    if (!finishEntry()) return;
    chartChange(() => {
        const rows = selectedChart().measures;
        action(rows, ...measureLocation(rows, measureIndex));
    });
}

function moveChart(delta) {
    if (!finishEntry()) return;
    chartChange(() => {
        if (move(charts(), chartIndex, chartIndex + delta)) chartIndex += delta;
    });
}

function insertBar(delta) {
    changeBars((rows, row, col) => {
        const offset = Math.min(delta, rows[row].length - col);
        rows[row].splice(col + offset, 0, '');
        measureIndex += offset;
        $('measure').focus();
    });
}

function keypad(token) {
    const input = $('measure');
    const replace = keypadFresh && /^[1-7♭♯%]$/.test(token);
    const start = replace ? 0 : input.selectionStart ?? input.value.length;
    const end = replace ? input.value.length : input.selectionEnd ?? start;
    keypadFresh = false;
    if (token === '⌫') {
        input.setRangeText('', start === end ? Math.max(0, start - 1) : start, end, 'end');
    } else {
        input.setRangeText(token, start, end, 'end');
    }
    persist();
}

function clearConversion() {
    conversion = null;
    $('import-result').replaceChildren();
    $('import-new').disabled = true;
    $('import-replace').disabled = true;
}

function previewConversion() {
    try {
        conversion = importChart($('chart-text').value, song.key, $('import-mode').value);
        $('import-result').classList.remove('error');
        $('import-result').textContent = conversion.map(row => '| ' + row.join(' | ') + ' |').join('\n');
        $('import-new').disabled = false;
        $('import-replace').disabled = !selectedChart();
    } catch (error) {
        clearConversion();
        $('import-result').classList.add('error');
        $('import-result').textContent = error.message;
    }
}

function useConversion(replace) {
    if (!conversion || !finishEntry()) return;
    const result = conversion;
    clearConversion();
    $('chart-text').value = '';
    if (replace) {
        chartChange(() => {
            selectedChart().measures = result;
            measureIndex = 0;
        });
    } else {
        addChart(result);
    }
}

$('favorite').onclick = () => {
    if (song.favorite) delete song.favorite;
    else song.favorite = true;
    modified();
};

for (const key of [...keys, 'Unspecified']) $('performance-keys').append(element('option', '', key));
for (const input of fields) {
    input.oninput = () => {
        const field = input.dataset.field;
        if (field === 'album_track') {
            if (input.value) song[field] = input.valueAsNumber;
            else delete song[field];
        } else {
            song[field] = input.value;
        }
        if (field === 'key') clearConversion();
        modified();
    };
}
for (const [id, field] of [['chart-name', 'label'], ['chart-type', 'type'], ['chart-notes', 'notes']]) {
    const input = $(id);
    let start;
    input.onfocus = () => { start = chartSnapshot(); };
    input.oninput = () => {
        selectedChart()[field] = field === 'type' ? input.value.trim().toLowerCase() : input.value;
        if (start) {
            undo.push(start);
            redo = [];
            start = null;
            $('undo').disabled = false;
            $('redo').disabled = true;
        }
        $('chart-list').children[chartIndex].textContent = chartName(selectedChart());
        modified();
    };
}
for (const item of tabButtons) item.onclick = () => selectTab(item.dataset.tab);
$('library-search').oninput = library;
$('add-section').onclick = () => sectionChange(list => {
    const firstPhrase = list.findIndex(phraseOnly);
    list.splice(firstPhrase === -1 ? list.length : firstPhrase, 0, {type: 'verse', lines: []});
});
$('add-chorus').onclick = () => sectionChange(list => {
    const verse = list.findIndex(section => section.type === 'verse' && !phraseOnly(section));
    const firstPhrase = list.findIndex(phraseOnly);
    const firstChorus = list.findIndex(section => section.type === 'chorus' && !phraseOnly(section));
    const end = firstPhrase < 0 ? list.length : firstPhrase;
    const index = firstChorus < 0 && verse >= 0 ? verse + 1 : end;
    list.splice(index, 0, {type: 'chorus', lines: []});
});
$('add-chorus-placeholder').onclick = () => sectionChange(list => {
    const firstPhrase = list.findIndex(phraseOnly);
    list.splice(firstPhrase < 0 ? list.length : firstPhrase, 0, {
        type: 'chorus', label: 'Chorus placeholder', chorus_placeholder: true, lines: []
    });
});
$('chart-section').onchange = event => {
    const value = event.target.value;
    if (!finishEntry()) {
        renderChartLinks();
        return;
    }
    chartChange(() => {
        if (value === '') delete selectedChart().lyric_section_id;
        else {
            const section = lyricSections()[Number(value)];
            selectedChart().lyric_section_id = section.lyric_section_id ||= crypto.randomUUID();
        }
    });
};
$('add-chart').onclick = () => { if (finishEntry()) addChart(); };
$('chart-left').onclick = () => moveChart(-1);
$('chart-right').onclick = () => moveChart(1);
$('chart-copy').onclick = () => {
    if (!finishEntry()) return;
    chartChange(() => {
        const copied = clone(selectedChart());
        copied.label = (copied.label || copied.type) + ' copy';
        charts().splice(++chartIndex, 0, copied);
    });
};
$('chart-delete').onclick = () => {
    if (!confirm('Delete this chord chart?')) return;
    chartChange(() => { charts().splice(chartIndex, 1); measureIndex = 0; });
};
$('undo').onclick = () => travel(undo, redo);
$('redo').onclick = () => travel(redo, undo);
$('measure-insert').onclick = () => insertBar(0);
$('measure-add').onclick = () => insertBar(1);
$('measure-new-row').onclick = () => changeBars((rows, row, col) => {
    measureIndex += rows[row].length - col;
    rows.splice(row + 1, 0, ['']);
    $('measure').focus();
});
$('measure-star').onclick = () => changeBars((rows, row, col) => {
    const value = rows[row][col];
    rows[row][col] = value.endsWith('★') ? value.slice(0, -1) : value + '★';
});
$('measure-copy').onclick = () => changeBars((rows, row, col) => {
    rows[row].splice(col + 1, 0, rows[row][col]);
    measureIndex++;
});
$('measure-delete').onclick = () => {
    chartChange(() => {
        const rows = selectedChart().measures;
        const [row, col] = measureLocation(rows, measureIndex);
        rows[row].splice(col, 1);
        if (!rows[row].length) rows.splice(row, 1);
        measureIndex = Math.min(measureIndex, measures().length - 1);
    });
};
for (const [id, delta] of [['measure-left', -1], ['measure-right', 1]]) {
    $(id).onclick = () => changeBars((rows, row, col) => {
        const [nextRow, nextCol] = measureLocation(rows, measureIndex + delta);
        [rows[row][col], rows[nextRow][nextCol]] = [rows[nextRow][nextCol], rows[row][col]];
        measureIndex += delta;
    });
}
$('measure-grid').onkeydown = event => {
    const {key} = event;
    const focused = Number(event.target.dataset.measure);
    if (!Number.isFinite(focused)) return;
    const all = [...$('measure-grid').querySelectorAll('button')];
    const origin = event.target.parentElement;
    const row = Array.from(origin.children);
    let target;
    if (key === 'ArrowLeft') target = all[focused - 1];
    if (key === 'ArrowRight') target = all[focused + 1];
    if (key === 'ArrowUp') target = origin.previousElementSibling?.children[row.indexOf(event.target)];
    if (key === 'ArrowDown') target = origin.nextElementSibling?.children[row.indexOf(event.target)];
    if (target) {
        event.preventDefault();
        selectBar(Number(target.dataset.measure), true);
    }
};
$('charts').onkeydown = event => {
    if (event.target.matches('input,textarea,select') || !(event.ctrlKey || event.metaKey)) return;
    if (event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) travel(redo, undo);
        else travel(undo, redo);
    }
    if (event.key.toLowerCase() === 'y') {
        event.preventDefault();
        travel(redo, undo);
    }
};
$('measure').oninput = () => { keypadFresh = false; persist(); };
$('enter-measure').onsubmit = event => {
    event.preventDefault();
    try {
        enter();
        notify('');
    } catch (error) {
        notify(error.message, true);
    }
};
for (const [label, token] of [
    ...['1', '2', '3', '4', '5', '6', '7', '♭', '♯', 'm', '⁷', 'dim', 'aug', 'sus4', 'sus2', '/', '%', '⌫']
        .map(value => [value, value]),
    ['Space', ' ']
]) {
    const item = button(label, () => keypad(token), label === '⌫' ? 'Backspace' : label);
    item.onpointerdown = event => event.preventDefault();
    $('keypad').append(item);
}
$('chart-text').oninput = () => { clearConversion(); persist(); };
$('import-mode').onchange = clearConversion;
$('convert').onclick = previewConversion;
$('import-new').onclick = () => useConversion(false);
$('import-replace').onclick = () => useConversion(true);

$('new-song').onclick = () => {
    tab = 'details';
    open('new');
    document.querySelector('[data-field=title]').focus();
};
$('discard').onclick = () => {
    if (!confirm('Discard this browser draft?')) return;
    delete drafts[current];
    stash();
    open(saved() || current === 'new' ? current : null);
    notify('Local draft discarded.');
};

function newID(title) {
    const slug = title.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 100) || 'song';
    const taken = new Set(catalog.songs.map(entry => entry.id));
    let id = slug;
    let suffix = 2;
    while (taken.has(id)) id = slug + '-' + suffix++;
    return id;
}

function songChanged(draft) {
    return Boolean(draft && !same(draft.song, draft.base || blankSong()));
}

function readyToSave(entry) {
    return entry.title.trim() && entry.key.trim() && entry.sections.every(section => section.type.trim()) &&
        (entry.album_track === undefined || (Number.isSafeInteger(entry.album_track) && entry.album_track > 0)) &&
        (entry.chord_charts || []).every(chart => chart.type.trim() &&
            chart.measures.every(row => row.every(bar => bar.trim())));
}

function scheduleSave(record) {
    clearTimeout(autosaves.get(record));
    autosaves.delete(record);
    if (!songChanged(drafts[record])) return;
    const run = () => {
        if (busy) {
            autosaves.set(record, setTimeout(run, 300));
            return;
        }
        autosaves.delete(record);
        task(() => saveDraft(record, {automatic: true}), true);
    };
    autosaves.set(record, setTimeout(run, 5000));
}

function pendingMeasure(draft) {
    const {chartIndex, measureIndex, entry} = draft.scratch || {};
    const bar = draft.song.chord_charts?.[chartIndex]?.measures.flat()[measureIndex] || '';
    return typeof entry === 'string' && entry !== bar;
}

function pendingChartInput(draft) {
    return Boolean(draft.scratch?.chartText || pendingMeasure(draft));
}

function needsSave(draft) {
    return Boolean(draft && (songChanged(draft) || pendingMeasure(draft)));
}

async function publishSaved(id) {
    catalog = await api('publish', 'POST', {version: catalog.version, song_id: id});
    notify(catalog.result.pushed ? 'Song published to GitHub.' :
        'This song already matches GitHub.', false, catalog.result);
}

function mergeDraft(draft, latest, automatic) {
    if (!latest) throw Error('This song was deleted elsewhere. Your browser draft is still available.');
    if (automatic || !draft.base) throw Error('The saved version changed. Use Save now to review your draft.');
    const merged = {...latest};
    const conflicts = [];
    const labels = {sections: 'lyric sections', chord_charts: 'chord charts', key: 'performance key',
        time_signature: 'time signature', source_url: 'lyrics source', chord_source_url: 'chord source'};
    for (const field of new Set([...Object.keys(draft.base), ...Object.keys(draft.song)])) {
        if (same(draft.base[field], draft.song[field])) continue;
        if (!same(draft.base[field], latest[field]) && !same(draft.song[field], latest[field])) {
            conflicts.push(labels[field] || field);
        }
        if (Object.hasOwn(draft.song, field)) merged[field] = draft.song[field];
        else delete merged[field];
    }
    if (conflicts.length && !confirm(
        'Both versions changed these fields: ' + conflicts.join(', ') +
        '. Save your draft version of those fields? Cancel to keep the draft for review.'
    )) return null;
    return merged;
}

async function submitDraft(draft, record, publish, automatic) {
    const existing = record !== 'new';
    let checkedBase;
    let entry;
    const send = async () => {
        const latest = existing ? saved(record) : null;
        const merged = existing && !same(draft.base, latest);
        if (!entry || !same(checkedBase, latest)) {
            entry = merged ? mergeDraft(draft, latest, automatic) : draft.song;
            checkedBase = latest;
        }
        if (!entry) return null;
        if (!readyToSave(entry)) throw Error('Fill the title, key, section types and empty measures before saving.');
        const id = existing ? entry.id : newID(entry.title.trim());
        if (merged && same(entry, latest)) return {id, merged};
        const response = await api('song', 'PUT', {
            song: {...entry, id}, existing, version: catalog.version, auto_publish: publish
        });
        catalog = response;
        return {id, merged, response};
    };
    try {
        return await send();
    } catch (error) {
        if (error.status !== 409) throw error;
        catalog = await api('catalog');
        return send();
    }
}

async function saveDraft(record, {automatic = false, publish = true} = {}) {
    const draft = drafts[record];
    if (automatic && !songChanged(draft)) return;
    const entry = draft?.song || saved(record);
    if (!entry || !readyToSave(entry)) {
        if (automatic) return;
        throw Error('Fill the title, key, section types and empty measures before saving.');
    }
    if (!songChanged(draft)) {
        if (publish) notify(draft?.scratch?.chartText ?
            'Use Review conversion and add or replace the chart before saving pasted chart text.' :
            'There are no song changes to save.');
        return entry.id;
    }

    let savedDraft;
    try {
        savedDraft = await submitDraft(draft, record, publish, automatic);
    } catch (error) {
        if (automatic) throw Error('Autosave paused. Your browser draft is still available. ' + error.message);
        throw error;
    }
    if (!savedDraft) return;
    const {id, merged, response} = savedDraft;
    const next = 'song:' + id;
    const latest = drafts[record];
    delete drafts[record];
    if (current === record && merged) {
        const synced = saved(next);
        const chartText = latest?.scratch?.chartText;
        if (chartText) drafts[next] = {song: synced, base: synced, scratch: {chartText}};
        stash();
        open(next);
    } else if (current === record) {
        current = next;
        song.id = id;
        base = saved(next);
        persist();
    } else if (latest) {
        latest.song.id = id;
        latest.base = saved(next);
        if (songChanged(latest) || pendingChartInput(latest)) drafts[next] = latest;
        stash();
    }
    if (next !== record && songChanged(drafts[next])) scheduleSave(next);

    if (response?.publish_error) {
        notify('Song saved. Automatic publication failed. ' + response.publish_error, true);
    } else if (response?.result) {
        notify(automatic ? 'Autosaved and published to GitHub.' : 'Saved and published to GitHub.', false, response.result);
    } else {
        notify((automatic ? 'Song autosaved.' : 'Song saved.') + ' Publish the song when it is ready.');
    }
    return id;
}

function finishSelectedMeasure() {
    if (finishEntry()) return true;
    selectTab('charts');
    requestAnimationFrame(() => $('measure').focus());
    return false;
}

$('save').onclick = () => task(async () => {
    if (finishSelectedMeasure()) await saveDraft(current);
});

async function publishCurrent() {
    if (!finishSelectedMeasure()) return;
    const id = await saveDraft(current, {publish: false});
    if (id) await publishSaved(id);
}

$('publish-song').onclick = () => task(publishCurrent);
$('delete-song').onclick = () => task(async () => {
    if (!confirm('Delete “' + song.title + '” from the saved catalog?')) return;
    catalog = await api('song', 'DELETE', {id: song.id, version: catalog.version});
    delete drafts[current];
    stash();
    open(null);
    notify('Song deleted from the saved catalog.');
});
$('publish').onclick = () => task(async () => {
    if (needsSave(drafts[current])) return publishCurrent();
    const pending = Object.keys(drafts).find(record => needsSave(drafts[record]));
    if (pending) {
        open(pending);
        notify('This song has unsaved edits. Use Save now or Publish selected song.', true);
        return;
    }
    catalog = await api('publish', 'POST', {version: catalog.version});
    notify(catalog.result.pushed ? 'Pushed to GitHub. Pages updates after its deployment completes.' :
        'The saved catalog already matches GitHub.', false, catalog.result);
});
$('sync').onclick = () => task(async () => {
    if (Object.keys(drafts).length) throw Error('Save or discard the local drafts before synchronizing.');
    try {
        catalog = await api('sync', 'POST', {version: catalog.version});
    } catch (error) {
        if (!error.message.startsWith('GitHub and the saved catalog both changed')) throw error;
        if (!confirm(error.message + '\n\nReplace saved songs with GitHub’s catalog? The server will back up your saved songs first.')) return;
        catalog = await api('sync', 'POST', {version: catalog.version, discard: true});
    }
    open(saved() ? current : null);
    notify('Synchronized with GitHub.', false, catalog.result);
});
$('restore').onsubmit = event => {
    event.preventDefault();
    task(async () => {
        if (Object.keys(drafts).length) throw Error('Save or discard the local drafts before restoring.');
        if (!confirm('Replace the saved catalog with this backup? The public songbook updates only when you publish.')) return;
        const form = new FormData(event.target);
        form.set('version', catalog.version);
        catalog = await api('restore', 'POST', form);
        event.target.reset();
        open(saved() ? current : null);
        notify('Backup restored to the saved catalog.');
    });
};

task(async () => {
    catalog = await api('catalog');
    const first = catalog.songs[0];
    open(drafts.new ? 'new' : first ? 'song:' + first.id : null);
    for (const record of Object.keys(drafts)) scheduleSave(record);
});
window.addEventListener('online', () => {
    if (catalog) for (const record of Object.keys(drafts)) scheduleSave(record);
});
