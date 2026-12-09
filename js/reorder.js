/* Drag to reorder the page grid. With a mouse, dragging starts as soon as the pointer
   moves; on touch, press and hold a page briefly first, so normal swipes still scroll. */
export function enableReorder(list, { onTap, onReorder }) {
  let drag = null;

  list.addEventListener('pointerdown', (e) => {
    const li = e.target.closest('.page');
    if (!li || !li.dataset.id || e.target.closest('button') || e.button > 0) return;
    const touch = e.pointerType !== 'mouse';
    drag = { li, id: e.pointerId, x: e.clientX, y: e.clientY, active: false, touch, timer: 0 };
    if (touch) drag.timer = setTimeout(() => begin(), 350);
  });

  function begin() {
    if (!drag || drag.active) return;
    drag.active = true;
    drag.li.classList.add('dragging');
    list.classList.add('reordering');
    if (navigator.vibrate) navigator.vibrate(15);
  }

  window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const moved = Math.hypot(e.clientX - drag.x, e.clientY - drag.y);
    if (!drag.active) {
      if (moved > 8) {
        if (drag.touch) { cancel(); return; }
        begin();
      } else {
        return;
      }
    }
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.page');
    if (!over || over === drag.li || !over.dataset.id || over.parentNode !== list) return;
    const items = [...list.children];
    if (items.indexOf(over) > items.indexOf(drag.li)) over.after(drag.li);
    else over.before(drag.li);
  });

  /* Stop the page scrolling while a touch drag is under way. */
  list.addEventListener('touchmove', (e) => { if (drag?.active) e.preventDefault(); }, { passive: false });

  const finish = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { li, active } = drag;
    cancel();
    if (active) {
      onReorder([...list.children].map((c) => c.dataset.id).filter(Boolean));
      li.addEventListener('click', (ev) => ev.stopPropagation(), { capture: true, once: true });
    } else if (e.type === 'pointerup' && !e.target.closest('button')) {
      onTap(li.dataset.id);
    }
  };
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);

  function cancel() {
    if (!drag) return;
    clearTimeout(drag.timer);
    drag.li.classList.remove('dragging');
    list.classList.remove('reordering');
    drag = null;
  }
}
