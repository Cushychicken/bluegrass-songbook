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
let dataReady = false;
let wakeLock = null;
let requestingWake = false;
let wakeMessage = '';

function get(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}

function put(key, value) {
    try { localStorage.setItem(key, value); } catch { /* Storage can be disabled. */ }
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
        if (!$('awake').checked) {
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
        wakeMessage = 'Wake lock unavailable';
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
    const list = $('songs');
    list.replaceChildren();
    const matches = songs.filter(song => [song.title, song.artist, song.songwriter].join(' ').toLowerCase().includes(query));
    for (const song of matches.sort((a, b) => a.title.localeCompare(b.title))) {
        const link = element('a', '', song.title);
        link.href = '#' + encodeURIComponent(song.id);
        link.append(element('small', '', [song.artist, 'Key ' + get('key:' + song.id, song.key),
            song.time_signature || 'Meter unspecified'].filter(Boolean).join(' · ')));
        list.append(link);
    }
    if (!list.children.length) list.append(element('p', '', 'No matching songs.'));
}

function render() {
    const song = selected();
    $('library').hidden = Boolean(song);
    $('song').hidden = !song;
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
window.addEventListener('hashchange', () => {
    if (pending && !selected()) applyUpdate();
    else render();
});
window.addEventListener('offline', status);

await readCached();
window.addEventListener('online', () => { status(); check(); });
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        wake();
        check();
    }
});
wake();
check();
if ('serviceWorker' in navigator) {
    try {
        await navigator.serviceWorker.register('./sw.js', {updateViaCache: 'none'});
        await navigator.serviceWorker.ready;
        shellReady = true;
        status();
    } catch { /* The status continues to show that offline access is unconfirmed. */ }
}
