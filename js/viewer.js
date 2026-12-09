/* Full-screen look at one page, with the actions for it. */
export class PageViewer {
  constructor(root, { getPages, onRotate, onDelete, onRetake }) {
    this.root = root;
    this.img = root.querySelector('.pv-image');
    this.title = root.querySelector('.pv-title');
    this.origBtn = root.querySelector('[data-act="original"]');
    Object.assign(this, { getPages, onRotate, onDelete, onRetake });
    this.id = null;
    this.url = null;
    this.showOriginal = false;

    root.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (!act) return;
      const page = this.page;
      if (act === 'close') this.close();
      else if (act === 'prev') this.step(-1);
      else if (act === 'next') this.step(1);
      else if (!page) return;
      else if (act === 'left') this.busy(this.onRotate(page, -1));
      else if (act === 'right') this.busy(this.onRotate(page, 1));
      else if (act === 'original') { this.showOriginal = !this.showOriginal; this.render(); }
      else if (act === 'delete') this.remove(page);
      else if (act === 'retake') { this.close(); this.onRetake(page); }
    });
    document.addEventListener('keydown', (e) => {
      if (this.root.hidden) return;
      if (e.key === 'Escape') this.close();
      else if (e.key === 'ArrowLeft') this.step(-1);
      else if (e.key === 'ArrowRight') this.step(1);
    });

    let startX = null;
    this.img.addEventListener('touchstart', (e) => { startX = e.touches[0].clientX; }, { passive: true });
    this.img.addEventListener('touchend', (e) => {
      if (startX === null) return;
      const dx = e.changedTouches[0].clientX - startX;
      startX = null;
      if (Math.abs(dx) > 50) this.step(dx < 0 ? 1 : -1);
    });
  }

  get page() {
    return this.getPages().find((p) => p.id === this.id) || null;
  }

  open(id) {
    this.id = id;
    this.showOriginal = false;
    this.root.hidden = false;
    this.render();
  }

  close() {
    this.root.hidden = true;
    this.id = null;
    this.setUrl(null);
  }

  step(d) {
    const pages = this.getPages();
    const i = pages.findIndex((p) => p.id === this.id);
    const next = pages[i + d];
    if (next) { this.id = next.id; this.showOriginal = false; this.render(); }
  }

  async busy(promise) {
    this.root.classList.add('busy');
    try { await promise; } finally { this.root.classList.remove('busy'); this.render(); }
  }

  async remove(page) {
    const pages = this.getPages();
    const i = pages.indexOf(page);
    const neighbour = pages[i + 1] || pages[i - 1];
    await this.onDelete(page);
    if (neighbour) this.open(neighbour.id);
    else this.close();
  }

  setUrl(blob) {
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = blob ? URL.createObjectURL(blob) : null;
    if (this.url) this.img.src = this.url;
    else this.img.removeAttribute('src');
  }

  render() {
    const page = this.page;
    if (!page) { this.close(); return; }
    const pages = this.getPages();
    this.title.textContent = `Page ${pages.indexOf(page) + 1} of ${pages.length}`;
    const original = this.showOriginal || !page.cleaned;
    this.setUrl(original ? page.original : page.cleaned);
    this.origBtn.setAttribute('aria-pressed', String(this.showOriginal));
    this.root.querySelector('[data-act="prev"]').disabled = pages[0] === page;
    this.root.querySelector('[data-act="next"]').disabled = pages[pages.length - 1] === page;
  }
}
