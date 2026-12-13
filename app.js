import {element, renderSong} from './presentation.js';
import {validCatalog} from './catalog.js';

const $ = id => document.getElementById(id);
const catalogURL = new URL('./songs.json', location.href);
const dataCache = 'bluegrass-data-' + new URL('./', location.href).href + '-v1';
let songs = null;
let checking = false;
let checkAgain = false;
let pending = null;
let lastSync = null;
let shellReady = false;
let shellUpdate = false;
const workers = navigator.serviceWorker;
let controller = workers?.controller;
let registration;

let dataReady = false;
let wakeLock = null;
let requestingWake = false;
let wakeMessage = '';
let jumpTargets = new Map();
let pointer = null;
const alphabetical = new Intl.Collator(undefined, {sensitivity: 'base'});
const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ#';


function get(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}

function put(key, value) {
    try { localStorage.setItem(key, value); } catch { /* Storage can be disabled. */ }
}

const viewButtons = [...$('song-view-control').querySelectorAll('button')];
const preferredView = get('songView', 'both');
setView(viewButtons.some(button => button.dataset.view === preferredView) ? preferredView : 'both');

function setView(view) {
    $('song').dataset.view = view;
    for (const button of viewButtons) {
        button.setAttribute('aria-pressed', button.dataset.view === view);
    }
}

let size = Number(get('fontSize', 26)) || 26;
function font(delta = 0) {
    size = Math.max(16, Math.min(48, size + delta));
    document.documentElement.style.setProperty('--lyric-size', size + 'px');
    put('fontSize', size);
}

function status() {
    $('status').textContent = [
        navigator.onLine ? 'Online' : 'Offline',
        shellReady && dataReady ? 'Songbook cached' : 'Offline cache not confirmed',
        lastSync && 'Last synced ' + new Date(lastSync).toLocaleString(),
        wakeMessage
    ].filter(Boolean).join(' · ');
    $('apply-update').hidden = !pending;
}

async function wake() {
    if (requestingWake || !$('awake').checked || document.visibilityState !== 'visible' ||
        (wakeLock && !wakeLock.released)) return;
    requestingWake = true;
    try {
        const next = await navigator.wakeLock.request('screen');
        if (!$('awake').checked || document.visibilityState !== 'visible') {
            await next.release();
            return;
        }
        wakeLock = next;
        wakeMessage = 'Screen wake lock active';
        next.addEventListener('release', () => {
            if (wakeLock !== next) return;
            wakeLock = null;
            wakeMessage = $('awake').checked ? 'Wake lock released by system' : '';
            status();
        });
    } catch {
        wakeMessage = !navigator.wakeLock ? 'Wake lock unsupported' :
            $('awake').checked ? 'Wake lock inactive · interact with the page to retry' : '';
    } finally {
        requestingWake = false;
        status();
    }
}

function selected() {
    try {
        const id = decodeURIComponent(location.hash.slice(1));
        return songs?.find(song => song.id === id);
    } catch {
        return undefined;
    }
}

function library() {
    if (!songs) return;
    const query = $('search').value.toLowerCase().trim();
    const albumPicker = $('album');
    const albums = [...new Set(songs.map(song => song.album).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b));
    const album = albums.includes(albumPicker.value) ? albumPicker.value : '';
    const options = Array.from(albumPicker.options, option => option.value);
    if (options.length !== albums.length + 1 || albums.some((name, i) => name !== options[i + 1])) {
        albumPicker.replaceChildren(new Option('All songs', ''), ...albums.map(name => new Option(name, name)));
        albumPicker.value = album;
    }
    albumPicker.disabled = albums.length === 0;
    const sortPicker = $('sort');
    sortPicker.querySelector('[value="track"]').hidden = !album;
    if (!album && sortPicker.value === 'track') sortPicker.value = 'title';
    const sort = sortPicker.value;
    const repertoire = $('repertoire').value;
    const list = $('songs');
    list.replaceChildren();
    jumpTargets = new Map();
    const matches = songs.filter(song => {
        const group = song.artist?.trim().toLowerCase() === 'grateful dead' ? 'dead' : 'bluegrass';
        return (!repertoire || group === repertoire) && (!album || song.album === album) &&
            [song.title, song.artist, song.songwriter, song.album].join(' ').toLowerCase().includes(query);
    });
    const sortName = song => song[sort]?.trim() || '';
    const letterOf = song => {
        const initial = sortName(song).normalize('NFD').charAt(0).toUpperCase();
        return /^[A-Z]$/.test(initial) ? initial : '#';
    };
    matches.sort((a, b) => {
        if (sort === 'track') {
            const aTrack = a.album_track ?? Infinity;
            const bTrack = b.album_track ?? Infinity;
            if (aTrack !== bTrack) return aTrack - bTrack;
        } else {
            const group = letters.indexOf(letterOf(a)) - letters.indexOf(letterOf(b));
            const order = group || alphabetical.compare(sortName(a), sortName(b));
            if (order) return order;
            if (sort === 'album' && a.album && a.album === b.album) {
                const aTrack = a.album_track ?? Infinity;
                const bTrack = b.album_track ?? Infinity;
                if (aTrack !== bTrack) return aTrack - bTrack;
            }
        }
        return alphabetical.compare(a.title, b.title);
    });
    const favoriteTargets = new Map();
    const favorites = element('div', 'favorites');
    const regular = element('div');
    for (const song of matches) {
        const link = element('a', '', song.title);
        link.href = '#' + encodeURIComponent(song.id);
        const release = album ? (song.album_track ? 'Track ' + song.album_track : '') : song.album;
        link.append(element('small', '', [
            song.artist, release,
            'Key ' + get('key:' + song.id, song.key),
            song.time_signature || 'Meter unspecified'].filter(Boolean).join(' · ')));
        const group = song.favorite ? favorites : regular;
        const targets = song.favorite ? favoriteTargets : jumpTargets;
        group.append(link);
        const letter = letterOf(song);
        if (!targets.has(letter)) targets.set(letter, link);
    }
    if (favorites.children.length) {
        favorites.prepend(element('h2', '', 'Favorites'));
        list.append(favorites);
    }
    list.append(regular);
    if (!matches.length) list.append(element('p', '', 'No matching songs.'));

    for (const [letter, link] of favoriteTargets) {
        if (!jumpTargets.has(letter)) jumpTargets.set(letter, link);
    }
    const alphabet = $('alphabet');
    alphabet.hidden = sort === 'track' || !jumpTargets.size;
    for (const button of alphabet.children) button.disabled = !jumpTargets.has(button.textContent);
    $('library').classList.toggle('with-alphabet', !alphabet.hidden);
}

function jump(letter) {
    jumpTargets.get(letter)?.scrollIntoView({block: 'start'});
}

function dragAlphabet(event) {
    const button = document.elementFromPoint(event.clientX, event.clientY)?.closest('#alphabet button');
    if (button) jump(button.textContent);
}

function render() {
    const song = selected();
    $('library').hidden = Boolean(song);
    $('song').hidden = !song;
    $('song-view-control').hidden = !song;
    if (song) {
        renderSong($('song'), song, {
            back: true, keyValue: get('key:' + song.id, song.key),
            onKey: key => put('key:' + song.id, key)
        });
    } else {
        library();
    }
    window.scrollTo(0, 0);
}

function applyUpdate() {
    if (!pending) return;
    songs = pending;
    pending = null;
    render();
    status();
}

async function readCached() {
    try {
        const cache = await caches.open(dataCache);
        const cached = await cache.match(catalogURL);
        if (!cached) return;
        const record = await cached.json();
        if (validCatalog(record.songs) && Number.isFinite(record.synced)) {
            songs = record.songs;
            lastSync = record.synced;
            dataReady = true;
            render();
        }
    } catch { /* Initial loading can still succeed without offline storage. */ }
}

function content(value) {
    return JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
        ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
}

async function check() {
    if (checking) {
        checkAgain = true;
        return;
    }
    checking = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
        const response = await fetch(catalogURL, {cache: 'no-store', signal: controller.signal});
        if (!response.ok) throw Error('Catalog unavailable');
        const received = await response.json();
        if (!validCatalog(received)) throw Error('Invalid catalog');
        lastSync = Date.now();
        try {
            const cache = await caches.open(dataCache);
            await cache.put(catalogURL, new Response(JSON.stringify({songs: received, synced: lastSync})));
            dataReady = true;
        } catch { /* Keep the valid online data even if the device is out of storage. */ }
        if (content(received) === content(songs)) {
            pending = null;
        } else {
            pending = received;
            if (!selected()) applyUpdate();
        }
    } catch {
        if (!songs) $('songs').textContent = 'Could not load songs. Open the songbook online first.';
    } finally {
        clearTimeout(timeout);
        checking = false;
        status();
        if (checkAgain) {
            checkAgain = false;
            check();
        }
    }
}

$('search').oninput = library;
$('album').onchange = () => {
    const sort = $('sort');
    sort.querySelector('[value="track"]').hidden = !$('album').value;
    sort.value = $('album').value ? 'track' : 'title';
    library();
};
$('sort').onchange = library;
$('repertoire').value = get('repertoire', '');
$('repertoire').onchange = () => {
    put('repertoire', $('repertoire').value);
    library();
};
for (const button of viewButtons) button.onclick = () => {
    const view = button.dataset.view;
    setView(view);
    put('songView', view);
};
const alphabet = $('alphabet');
for (const letter of letters) {
    const button = element('button', '', letter);
    if (letter === '#') button.setAttribute('aria-label', 'Other titles or missing metadata');
    button.onclick = () => jump(letter);
    alphabet.append(button);
}
alphabet.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    pointer = event.pointerId;
    dragAlphabet(event);
    alphabet.setPointerCapture(pointer);
};
alphabet.onpointermove = event => {
    if (event.pointerId === pointer) dragAlphabet(event);
};
alphabet.onlostpointercapture = () => { pointer = null; };

$('smaller').onclick = () => font(-2);
$('larger').onclick = () => font(2);
$('apply-update').onclick = applyUpdate;
$('awake').checked = get('awake', '0') === '1';
$('awake').onchange = async () => {
    put('awake', $('awake').checked ? '1' : '0');
    if ($('awake').checked) {
        await wake();
    } else {
        await wakeLock?.release();
        wakeMessage = '';
        status();
    }
};
font();
status();
if ('ResizeObserver' in window) {
    const header = document.querySelector('header');
    new ResizeObserver(() => document.documentElement.style.setProperty(
        '--library-header', (header.offsetHeight + 8) + 'px'
    )).observe(header);
}
window.addEventListener('hashchange', () => {
    if (shellUpdate && !location.hash) location.reload();
    else if (pending && !selected()) applyUpdate();
    else render();
});
window.addEventListener('offline', status);

function checkShell() {
    if (navigator.onLine) registration?.update().catch(() => {});
}

window.addEventListener('online', () => { status(); check(); checkShell(); });
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        wake();
        check();
        checkShell();
    }
});
// Start listening before any cache reads so the first interaction can retry.
window.addEventListener('pageshow', () => { wake(); checkShell(); });
window.addEventListener('focus', wake);
for (const type of ['pointerup', 'keydown', 'click']) window.addEventListener(type, wake);
wake();

async function connectShell() {
    if (!workers) return;
    $('update-app').onclick = () => location.reload();
    workers.addEventListener('controllerchange', () => {
        const next = workers.controller;
        if (controller && next && next !== controller) {
            if (location.hash) {
                shellUpdate = true;
                $('update-app').hidden = false;
            } else {
                location.reload();
            }
        }
        controller = next;
    });
    try {
        registration = await workers.register('./sw.js', {updateViaCache: 'none'});
        await workers.ready;
        shellReady = true;
        status();
    } catch { /* The status continues to show that offline access is unconfirmed. */ }
}

connectShell();
await readCached();
check();
