/**
 * <multipurpose-listing> custom element
 *
 * - One instance per section; every query is scoped to `this`, so several
 *   sections on one page never interfere.
 * - The definition is guarded, so including the script once per section
 *   instance does not register handlers twice.
 * - Listeners are bound with an AbortController and removed in
 *   disconnectedCallback, so the theme editor's section reloads
 *   (which replace the DOM) do not leak or duplicate handlers.
 */
(() => {
  if (customElements.get('multipurpose-listing')) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  class MultipurposeListing extends HTMLElement {
    connectedCallback() {
      this.track = this.querySelector('[data-mpl-track]');
      if (!this.track || this.classList.contains('mpl--grid')) return;

      this.nav = this.querySelector('[data-mpl-nav]');
      this.prevButton = this.querySelector('[data-mpl-prev]');
      this.nextButton = this.querySelector('[data-mpl-next]');
      this.frame = 0;

      this.abort = new AbortController();
      const { signal } = this.abort;

      this.prevButton?.addEventListener('click', () => this.scrollByPage(-1), { signal });
      this.nextButton?.addEventListener('click', () => this.scrollByPage(1), { signal });
      this.track.addEventListener('scroll', this.onScroll, { passive: true, signal });

      // Theme editor: bring the selected Page block into view.
      document.addEventListener(
        'shopify:block:select',
        (event) => {
          if (this.contains(event.target)) {
            event.target.scrollIntoView({ block: 'nearest', inline: 'start', behavior: 'smooth' });
          }
        },
        { signal }
      );

      this.resizeObserver = new ResizeObserver(() => this.updateState());
      this.resizeObserver.observe(this.track);

      this.updateState();
    }

    disconnectedCallback() {
      this.abort?.abort();
      this.resizeObserver?.disconnect();
      if (this.frame) cancelAnimationFrame(this.frame);
    }

    onScroll = () => {
      if (this.frame) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.updateState();
      });
    };

    get isRtl() {
      return getComputedStyle(this.track).direction === 'rtl';
    }

    /** Distance of one "page": the number of fully visible cards times card + gap. */
    pageWidth() {
      const item = this.track.firstElementChild;
      if (!item) return this.track.clientWidth;
      const gap = parseFloat(getComputedStyle(this.track).columnGap) || 0;
      const step = item.getBoundingClientRect().width + gap;
      const perView = Math.max(1, Math.floor((this.track.clientWidth + gap) / step));
      return perView * step;
    }

    scrollByPage(direction) {
      const sign = this.isRtl ? -1 : 1;
      this.track.scrollBy({
        left: direction * sign * this.pageWidth(),
        behavior: reducedMotion.matches ? 'auto' : 'smooth',
      });
    }

    updateState() {
      const { scrollWidth, clientWidth } = this.track;
      const max = scrollWidth - clientWidth;
      // In RTL scrollLeft runs from 0 to -max, so use the absolute value.
      const position = Math.abs(this.track.scrollLeft);
      // Scroll snapping + the track's small padding can leave the row a few
      // pixels from the exact edge, so treat anything within EDGE px as "at the edge".
      const EDGE = 8;
      const overflowing = max > EDGE;

      this.toggleAttribute('data-overflowing', overflowing);
      if (this.nav) this.nav.hidden = !overflowing;
      if (this.prevButton) this.prevButton.disabled = !overflowing || position <= EDGE;
      if (this.nextButton) this.nextButton.disabled = !overflowing || position >= max - EDGE;
    }
  }

  customElements.define('multipurpose-listing', MultipurposeListing);
})();
