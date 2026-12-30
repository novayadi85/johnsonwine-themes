/**
 * JKL: vinene fra Meta-annoncen vises først i produktbåndet.
 *
 * Shop-Helper-appen opretter et metaobjekt af typen meta_ad for hver aktiv
 * Facebook/Instagram-annonce med de vine, annoncen viser. Metaobjektets handle
 * er annoncens utm_term-værdi (annoncenavnet) omskrevet med adKey() nedenfor.
 * Appen skal bruge præcis samme omskrivning (se docs/meta-ad-produkter-app.md).
 *
 * Sådan virker det:
 *   1. Kommer besøget fra Meta (samme regel som jkl-signup-source.js) og har
 *      linket utm_term, gemmes nøglen og tidspunktet i localStorage i 5 dage.
 *   2. Har besøget en nøgle, og står der et produktbånd på siden, hentes
 *      metaobjektets vine fra /pages/meta-ad/<nøgle>?section_id=jkl-meta-ad-products.
 *      Findes metaobjektet ikke, eller er det en kladde, svarer Shopify 404,
 *      og båndet bliver som det er.
 *   3. Annoncens vine sættes forrest i båndet. Båndet har stadig højst 5 vine,
 *      og en vin står der ikke to gange.
 *
 * Kun annoncens nøgle og tidspunktet gemmes, intet om personen.
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'jkl_meta_ad';
  var MAX_AGE_MS = 5 * 24 * 60 * 60 * 1000;
  // Samme regel som META_SOURCE i jkl-signup-source.js (en test holder dem ens).
  var META_SOURCE = /^(facebook|instagram|meta|fb|ig|an|msg)([^a-z0-9]|$)/i;
  var URL_PREFIX = 'pages/meta-ad/';
  var SECTION_ID = 'jkl-meta-ad-products';
  var MAX_CARDS = 5;
  var KEY_PATTERN = /^[a-z0-9-]{1,100}$/;
  var CHANGED_EVENT = 'jkl:product-carousel:changed';

  // Bogstaver, som Unicode ikke deler op i grundbogstav + accent.
  var LETTERS = { 'æ': 'ae', 'ø': 'o', 'œ': 'oe', 'ß': 'ss', 'ł': 'l', 'đ': 'd', 'ð': 'd', 'þ': 'th' };

  /**
   * Annoncens utm_term-værdi som metaobjekt-handle, eller null.
   * "B03_Amarone" → "b03-amarone", "Château Stjärn (A)" → "chateau-stjarn-a".
   * Appen skal give præcis samme resultat (testeksempler i appbeskrivelsen).
   */
  function adKey(value) {
    if (typeof value !== 'string') return null;
    var s = value.normalize('NFKD').toLowerCase();
    s = s.replace(/[æøœßłđðþ]/g, function (c) { return LETTERS[c]; });
    s = s.replace(/\p{M}+/gu, '');
    s = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    s = s.slice(0, 100).replace(/-+$/, '');
    return s ? s : null;
  }

  /** Nøglen fra et Meta-besøgs URL (?query), eller null. */
  function keyFromUrl(search) {
    var params;
    try {
      params = new URLSearchParams(search || '');
    } catch (e) {
      return null;
    }
    var source = params.get('utm_source');
    var fromMeta = !!params.get('fbclid') || (!!source && META_SOURCE.test(source.trim()));
    if (!fromMeta) return null;
    return adKey(params.get('utm_term'));
  }

  function serialize(key, now) {
    return JSON.stringify({ k: key, t: now });
  }

  /** Den gemte nøgle, hvis den er gyldig og højst 5 dage gammel, ellers null. */
  function parseStored(raw, now) {
    if (typeof raw !== 'string' || raw.length > 300) return null;
    var data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return null;
    }
    if (!data || typeof data.k !== 'string' || !KEY_PATTERN.test(data.k)) return null;
    if (typeof data.t !== 'number' || !isFinite(data.t)) return null;
    var age = now - data.t;
    return age >= 0 && age <= MAX_AGE_MS ? data.k : null;
  }

  /**
   * Den nye rækkefølge i båndet. ad og band er lister af
   * { product: '<produkt-id>', variant: '<variant-id>' }.
   * Annoncens vine først (uden dubletter), så båndets egne vine, som ikke
   * allerede er med, alt i alt højst MAX_CARDS.
   * Svarer med [{ from: 'ad' | 'band', index }].
   */
  function planBand(ad, band) {
    var plan = [];
    var seenVariants = {};
    var adProducts = {};
    (ad || []).forEach(function (item, index) {
      if (!item || !item.variant || seenVariants[item.variant]) return;
      seenVariants[item.variant] = true;
      adProducts[item.product] = true;
      plan.push({ from: 'ad', index: index });
    });
    (band || []).forEach(function (item, index) {
      if (!item || adProducts[item.product]) return;
      plan.push({ from: 'band', index: index });
    });
    return plan.slice(0, MAX_CARDS);
  }

  var api = {
    adKey: adKey,
    keyFromUrl: keyFromUrl,
    serialize: serialize,
    parseStored: parseStored,
    planBand: planBand,
    META_SOURCE: META_SOURCE,
    STORAGE_KEY: STORAGE_KEY,
    MAX_AGE_MS: MAX_AGE_MS,
    MAX_CARDS: MAX_CARDS,
  };

  // Node (tests): eksportér kun de rene funktioner, start ikke noget.
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
    return;
  }

  /* ---------------- I browseren ---------------- */

  // Hver båndsektion indlæser filen, så den kan køre flere gange på en side.
  if (window.__jklMetaAdInit) return;
  window.__jklMetaAdInit = true;

  function storageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (e) {
      /* privat vindue o.l.: så gælder det kun den aktuelle side */
    }
  }

  function currentKey() {
    var now = Date.now();
    var fromUrl = keyFromUrl(window.location.search);
    if (fromUrl) {
      storageSet(STORAGE_KEY, serialize(fromUrl, now));
      return fromUrl;
    }
    return parseStored(storageGet(STORAGE_KEY), now);
  }

  function describe(card) {
    return {
      product: card.getAttribute('data-product-id') || '',
      variant: card.getAttribute('data-variant-id') || '',
    };
  }

  // Kortenes id'er skal være unikke på siden, også når samme kort sættes i
  // flere bånd. Formularens id bruges af form=, label for= og aria-*.
  function makeIdsUnique(card, suffix) {
    var map = {};
    var withId = card.querySelectorAll('[id]');
    Array.prototype.forEach.call(withId, function (el) {
      map[el.id] = el.id + suffix;
      el.id = el.id + suffix;
    });
    ['form', 'for', 'aria-controls', 'aria-labelledby', 'aria-describedby'].forEach(function (attr) {
      Array.prototype.forEach.call(card.querySelectorAll('[' + attr + ']'), function (el) {
        var ids = el.getAttribute(attr).split(/\s+/).map(function (id) { return map[id] || id; });
        el.setAttribute(attr, ids.join(' '));
      });
    });
  }

  function applyToBand(section, adCards, bandNumber) {
    var list = section.querySelector('.product-list');
    if (!list) return false;
    var bandCards = Array.prototype.filter.call(list.children, function (el) {
      return el.classList.contains('product-card');
    });
    var plan = planBand(adCards.map(describe), bandCards.map(describe));
    var fragment = document.createDocumentFragment();
    plan.forEach(function (step) {
      if (step.from === 'band') {
        fragment.appendChild(bandCards[step.index]);
      } else {
        var card = document.importNode(adCards[step.index], true);
        card.setAttribute('data-jkl-meta-ad', '');
        makeIdsUnique(card, '-band' + bandNumber);
        fragment.appendChild(card);
      }
    });
    bandCards.forEach(function (card) {
      if (card.parentNode === list) list.removeChild(card);
    });
    list.insertBefore(fragment, list.firstChild);
    section.dispatchEvent(new CustomEvent(CHANGED_EVENT, { bubbles: true }));
    return true;
  }

  function run() {
    var key = currentKey();
    if (!key) return;
    var bands = document.querySelectorAll('.product-carousel');
    if (!bands.length || !window.fetch || !window.DOMParser) return;

    var root = (window.Shopify && window.Shopify.routes && window.Shopify.routes.root) || '/';
    var url = root + URL_PREFIX + encodeURIComponent(key) + '?section_id=' + SECTION_ID;

    window.fetch(url, { credentials: 'same-origin', headers: { Accept: 'text/html' } })
      .then(function (response) {
        return response.ok ? response.text() : null;
      })
      .then(function (html) {
        if (!html) return;
        var doc = new window.DOMParser().parseFromString(html, 'text/html');
        var holder = doc.querySelector('[data-jkl-meta-ad-products]');
        if (!holder) return;
        var adCards = Array.prototype.slice.call(holder.querySelectorAll('.product-card[data-variant-id]'));
        if (!adCards.length) return;
        var changed = false;
        Array.prototype.forEach.call(bands, function (section, i) {
          if (applyToBand(section, adCards, i + 1)) changed = true;
        });
        // Hjertet på de nye kort skal vise, om vinen er på ønskelisten.
        if (changed) document.dispatchEvent(new CustomEvent('jkl:wishlist:changed'));
      })
      .catch(function () {
        /* netværksfejl: båndet bliver som det er */
      });
  }

  run();
})();
