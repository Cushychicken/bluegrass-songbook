export function dragSection(handle, card, list, drop) {
    let active = null;
    let frame;

    function targetAt(y) {
        for (const item of list.querySelectorAll('.lyric-card')) {
            const rect = item.getBoundingClientRect();
            if (y < rect.top + rect.height / 2) return item;
        }
        return null;
    }

    function showTarget() {
        const edge = 70;
        const y = active.y;
        const speed = y < edge ? -Math.ceil((edge - y) / 6) :
            y > innerHeight - edge ? Math.ceil((y - innerHeight + edge) / 6) : 0;
        if (speed) window.scrollBy(0, speed);
        const before = targetAt(y);
        active.marker?.classList.remove('drop-before', 'drop-after');
        active.marker = before || list.lastElementChild;
        active.marker?.classList.add(before ? 'drop-before' : 'drop-after');
        frame = requestAnimationFrame(showTarget);
    }

    handle.onpointerdown = event => {
        if (event.button !== 0 || !event.isPrimary || active) return;
        active = {id: event.pointerId, start: event.clientY, y: event.clientY};
        handle.setPointerCapture(event.pointerId);
    };
    handle.onpointermove = event => {
        if (event.pointerId !== active?.id) return;
        active.y = event.clientY;
        if (!active.moving && Math.abs(active.y - active.start) >= 6) {
            active.moving = true;
            card.classList.add('dragging');
            frame = requestAnimationFrame(showTarget);
        }
    };

    function end(event) {
        if (event.pointerId !== active?.id) return;
        const {moving, marker} = active;
        active = null;
        cancelAnimationFrame(frame);
        card.classList.remove('dragging');
        marker?.classList.remove('drop-before', 'drop-after');
        if (moving && event.type === 'pointerup') drop(targetAt(event.clientY));
    }
    handle.onpointerup = end;
    handle.onpointercancel = end;
    handle.onlostpointercapture = end;
}
