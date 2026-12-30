(() => {
  if (new URLSearchParams(window.location.search).get('jkl_offer_debug') === '1') {
    const reportOfferPreview = () => {
      const section = document.querySelector('[data-offer-debug-section]');
      if (!section) {
        console.info('[JKL offer debug] Wishlist section not found. Check the collection template.');
        return;
      }
      console.info('[JKL offer debug] Wishlist section', {
        loggedIn: section.dataset.offerDebugLoggedIn,
        bronzeMember: section.dataset.offerDebugMember,
        scriptLoaded: true,
      });
      const cards = Array.from(section.querySelectorAll('[data-offer-debug-product]'))
        .filter((card) => !card.hidden)
        .map((card) => ({
          product: card.dataset.offerDebugProduct,
          productId: card.dataset.productId,
          variantId: card.dataset.variantId,
          metafieldType: card.dataset.offerDebugType,
          metafieldValue: card.dataset.offerDebugEnabled,
          buttonRendered: card.dataset.offerDebugRendered,
        }));
      console.table(cards);
    };
    window.jklOfferDebug = reportOfferPreview;
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', reportOfferPreview, { once: true });
    } else {
      reportOfferPreview();
    }
    document.addEventListener('jkl:wishlist:changed', reportOfferPreview);
  }

  let drag = null;

  function turnCard(card, turned, focusTarget) {
    const back = card.querySelector('[data-offer-preview-back]');
    if (!back) return;
    card.classList.remove('is-offer-flipping');
    void card.offsetWidth;
    card.classList.add('is-offer-flipping');
    card.classList.toggle('is-offer-turned', turned);
    for (const child of card.children) {
      if (child !== back) child.inert = turned;
    }
    back.inert = !turned;
    focusTarget?.focus({ preventScroll: true });
  }

  async function showPreview(slider) {
    const card = slider.closest('.product-card--offer-preview');
    const result = card?.querySelector('[data-offer-preview-result]');
    const status = card?.querySelector('[data-offer-preview-status]');
    const originalPrice = card?.querySelector('[data-offer-original-price]');
    const error = card?.querySelector('[data-offer-preview-error]');
    const progress = card?.querySelector('[data-offer-preview-progress]');
    if (!card || !result || !originalPrice || !status || !error || slider.disabled) return;
    slider.style.removeProperty('--jkl-offer-drag');
    slider.disabled = true;
    slider.setAttribute('aria-busy', 'true');
    if (progress) progress.textContent = slider.dataset.loadingMessage || '';
    error.hidden = true;
    try {
      const response = await fetch('/apps/communication', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ method: 'activate_personal_offer', product_id: card.dataset.productId,
          variant_id: card.dataset.variantId, country: card.dataset.offerCountry }),
      });
      const payload = await response.json();
      if (!response.ok || payload.success !== true) throw new Error('Activation failed');
      if (!card.isConnected) return;
      document.querySelectorAll('[data-wishlist-card][data-variant-id]').forEach((matchingCard) => {
        if (matchingCard.dataset.variantId !== card.dataset.variantId) return;
        const matchingResult = matchingCard.querySelector('[data-offer-preview-result]');
        const matchingOriginal = matchingCard.querySelector('[data-offer-original-price]');
        if (!matchingResult || !matchingOriginal) return;
        matchingResult.hidden = false;
        matchingOriginal.hidden = true;
        matchingCard.classList.add('product-card--offer-active');
      });
      document.dispatchEvent(new CustomEvent('jkl:personal-offer:changed'));
      turnCard(card, false, result);
      status.textContent = status.dataset.activatedMessage || '';
    } catch {
      error.textContent = status.dataset.errorMessage || '';
      error.hidden = false;
    } finally {
      slider.setAttribute('aria-busy', 'false');
      if (progress) progress.textContent = '';
      slider.disabled = false;
    }
  }

  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const slider = event.target.closest('[data-offer-preview-slider]');
    if (slider && event.detail === 0) {
      showPreview(slider);
      return;
    }
    const button = event.target.closest('[data-offer-preview-open], [data-offer-preview-close]');
    const card = button?.closest('.product-card--offer-preview');
    if (!card) return;
    const open = card.querySelector('[data-offer-preview-open]');
    const close = card.querySelector('[data-offer-preview-close]');
    if (!open || !close) return;
    const turned = button === open;
    turnCard(card, turned, turned ? card.querySelector('[data-offer-preview-slider]') || close : open);
  });

  document.addEventListener('pointerdown', (event) => {
    if (!(event.target instanceof Element) || !event.isPrimary || event.button !== 0) return;
    const slider = event.target.closest('[data-offer-preview-slider]');
    const handle = slider?.querySelector('.jkl-offer-preview__handle');
    if (!slider || !handle || slider.disabled) return;
    const distance = Math.max(0, slider.clientWidth - handle.offsetWidth - 8);
    if (!distance) return;
    drag = { slider, pointerId: event.pointerId, startX: event.clientX, distance, progress: 0,
      direction: getComputedStyle(slider).direction === 'rtl' ? -1 : 1 };
    slider.setPointerCapture(event.pointerId);
  });

  document.addEventListener('pointermove', (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.progress = Math.max(0, Math.min(1, (event.clientX - drag.startX) * drag.direction / drag.distance));
    drag.slider.style.setProperty('--jkl-offer-drag', `${drag.progress * drag.distance * drag.direction}px`);
  });

  function endDrag(event, cancelled) {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const { slider, progress } = drag;
    drag = null;
    slider.style.removeProperty('--jkl-offer-drag');
    if (!cancelled && progress >= 0.86 && slider.isConnected) showPreview(slider);
  }

  document.addEventListener('pointerup', (event) => endDrag(event, false));
  document.addEventListener('pointercancel', (event) => endDrag(event, true));
})();
