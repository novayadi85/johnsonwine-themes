/**
 * JKL: sender hele kurven til Klaviyo som hændelsen "JKL Kurv", hver gang
 * kurven ændrer sig. Sender også "Viewed Product" på produktsider og
 * "Viewed Collection" på kategorisider (én pr. sidevisning). Bruger Klaviyos
 * Client API direkte med den offentlige nøgle, så Klaviyos eget onsite-script
 * (app embed) kan forblive slået fra.
 *
 * Kunden genkendes i denne rækkefølge:
 *   1. kunden er logget ind (e-mail fra Liquid),
 *   2. kunden er kommet ind via et link i en Klaviyo-mail (_kx i URL'en),
 *   3. kunden har tilmeldt sig nyhedsbrevet i denne browser
 *      (assets/jkl-signup-source.js gemmer e-mailen i localStorage),
 *   4. Klaviyo kender browseren: cookien __kla_id indeholder Klaviyos
 *      mail-id ($exchange_id), som sendes som _kx,
 *   5. _kx fra et tidligere mail-link (localStorage).
 * Et nyt mail-link sletter den gemte tilmeldings-e-mail, og en ny tilmelding
 * sletter det gemte _kx, så det altid er den seneste person, der gælder.
 * Ukendte besøgende sendes der intet for.
 *
 * Varer i "JKL Kurv": Sku, VariantID, ProductID, Quantity, itemPrice,
 * itemPrice_CompareAtPrice, lineTotal, lineTotal_CompareAtPrice, ImageURL,
 * ProductName, VariantName, ProductURL, Vendor og Size. itemPrice og
 * lineTotal er det, kunden betaler: kurvens final_price/final_line_price minus
 * varens del af en rabat på hele kurven (fx automatisk kassepris), så
 * linjerne tilsammen giver kurvens total. Førpris, størrelse og fordelingen af
 * kurvrabatten hentes fra sektionen sections/jkl-klaviyo-cart-prices.liquid,
 * som /cart.js ikke har.
 *
 * "JKL Checkout Started": når kunden klikker videre til kassen (/checkout, en
 * kurv-permalink eller en knap med name="checkout"), én gang pr. kurv
 * (kurvens token, indhold og person). Kun for kendte kunder. Shopifys
 * hurtigknapper (Shop Pay, PayPal) fanges ikke. Varerne er de samme som i
 * "JKL Kurv"; desuden $value, Currency, Country, ItemCount, ItemNames,
 * DiscountCodes, CartURL og CheckoutURL. Kunden findes på samme måde som
 * ovenfor, så en kunde, Klaviyo kender fra cookien __kla_id (fx efter klik i
 * en mail), også rammes uden login. Det er det samme id, klaviyo.js selv
 * bruger, men sendt med keepalive, så det ikke går tabt, når siden skifter.
 * Temaet noterer kurven i localStorage (jkl_klaviyo_theme_started), så
 * checkout-pixlen ikke sender den samme hændelse igen; pixlen sender kun for
 * kunder, temaet ikke kendte. ("JKL Checkout" er fjernet 2026-12-09.)
 *
 * "JKL Added to Cart": for hver vare, der lægges i kurven (POST /cart/add),
 * sendes varen med samme felter og priser som i "JKL Kurv", det antal, der
 * blev lagt i, og siden, det skete fra (AddedFromURL uden ?-parametre og
 * AddedFromPageType = Shopifys skabelon: product, collection, search, index
 * m.fl.). Kun for kendte kunder. Sendes, når kurven er hentet (ca. 1,5 sek.).
 *
 * Konfiguration kommer fra <script id="jkl-klaviyo-cart-config"> i
 * snippets/jkl-klaviyo-cart.liquid.
 */
(function () {
  'use strict';

  var API_URL = 'https://a.klaviyo.com/client/events/';
  var API_REVISION = '2026-10-15';
  var DEFAULT_METRIC = 'JKL Kurv';
  var VIEWED_PRODUCT_METRIC = 'Viewed Product';
  var VIEWED_COLLECTION_METRIC = 'Viewed Collection';
  var KX_STORAGE_KEY = 'jkl_klaviyo_kx';
  var EMAIL_STORAGE_KEY = 'jkl_klaviyo_email';
  var PRICE_SECTION = 'jkl-klaviyo-cart-prices';
  var PROPS_STORAGE_KEY = 'jkl_klaviyo_cart_props';
  // Hæves, når indholdet ændres, så gemte kurve fra en ældre version hentes igen.
  var PROPS_VERSION = 3;
  var CHECKOUT_STARTED_METRIC = 'JKL Checkout Started - keep';
  // Egen nøgle: checkout-pixlen bruger jkl_klaviyo_checkout_started_sent.
  var CHECKOUT_STARTED_SENT_KEY = 'jkl_klaviyo_theme_checkout_started_sent';
  // Læses af checkout-pixlen: {sig, ts} for den kurv, temaet har sendt for.
  var THEME_STARTED_KEY = 'jkl_klaviyo_theme_started';
  var CHECKOUT_STARTED_MEMORY = 20;
  var MAX_DISCOUNT_CODES = 20;
  var ADDED_TO_CART_METRIC = 'JKL Added to Cart';
  var MAX_ADDED_ITEMS = 50;
  // /checkout eller en kurv-permalink (/cart/123:1,456:2), evt. med sprog-rod (/sv-se).
  var CHECKOUT_PATH = /^(\/[a-z]{2}(-[a-z]{2})?)?\/(checkout|cart\/\d+:\d+(,\d+:\d+)*)\/?$/i;
  var MAX_TEXT = 300;
  var MAX_CATEGORIES = 20;
  var SENT_STORAGE_KEY = 'jkl_klaviyo_cart_sent';
  var DEBOUNCE_MS = 1500;
  var CART_CHANGE_PATH = /\/cart\/(add|change|update|clear)(\.js)?\/?(\?|#|$)/;

  /** Kurvens "fingeraftryk": variant og antal pr. linje, i rækkefølge. */
  function cartSignature(items) {
    if (!items || !items.length) return '';
    return items
      .map(function (item) {
        return item.variant_id + ':' + item.quantity;
      })
      .join(',');
  }

  /** Shopify giver beløb i øre/cent. */
  function toAmount(minorUnits) {
    var n = Number(minorUnits);
    if (!isFinite(n)) return 0;
    return Math.round(n) / 100;
  }

  function absoluteUrl(origin, path) {
    if (!path) return null;
    var p = String(path);
    if (/^https?:\/\//i.test(p)) return p;
    if (p.indexOf('//') === 0) return 'https:' + p;
    if (p.charAt(0) !== '/') p = '/' + p;
    return origin + p;
  }

  /**
   * Link, der genskaber kurven og sender kunden direkte til kassen
   * (Shopify cart permalink: /cart/<variant>:<antal>,...).
   */
  function checkoutPermalink(origin, items) {
    var sig = cartSignature(items);
    return sig ? origin + '/cart/' + sig : null;
  }

  /** Landekode fra Shopify (fx "SE"), kun to store bogstaver, ellers null. */
  function countryCode(code) {
    var c = typeof code === 'string' ? code.trim().toUpperCase() : '';
    return /^[A-Z]{2}$/.test(c) ? c : null;
  }

  /**
   * Førpris pr. flaske: enkeltflaskens normalpris fra prisdataen, men kun når
   * den er i kurvens valuta og højere end det, kunden betaler. Ellers null.
   * Samme overstregede pris, som kurv-draweren viser.
   */
  function compareAtPrice(extra, cartCurrency, itemPrice) {
    if (!extra || typeof extra !== 'object') return null;
    var single = displayAmount(extra.single);
    if (single === null || !(single > itemPrice)) return null;
    var cur = cleanCurrency(extra.currency);
    if (!cur || cur !== cleanCurrency(cartCurrency)) return null;
    return single;
  }

  /** Flaskestørrelse fra temaet (fx "75 cl"), ellers null. */
  function cleanSize(extra) {
    if (!extra || typeof extra !== 'object') return null;
    var s = cleanText(extra.size);
    return s && s.length <= 30 ? s : null;
  }

  /**
   * Det, kunden betaler pr. kurvlinje (øre): final_line_price minus linjens del
   * af kurvrabatten (rabat på hele kurven, fx automatisk kassepris), som
   * final_line_price ikke har med. Fordelingen kommer fra prisdataen
   * (extras._lines, Shopifys egen fordeling); passer den ikke med kurvens
   * total, eller mangler den, fordeles rabatten efter linjernes beløb. Summen
   * er altid kurvens total_price.
   */
  function paidLineTotals(cart, extras) {
    var items = (cart && cart.items) || [];
    var finals = items.map(function (item) {
      var n = Math.round(Number(item.final_line_price));
      return isFinite(n) && n > 0 ? n : 0;
    });
    var sum = finals.reduce(function (a, b) {
      return a + b;
    }, 0);
    var total = Math.round(Number(cart && cart.total_price));
    var gap = isFinite(total) && total >= 0 ? sum - total : 0;
    if (!(gap > 0) || gap > sum) return finals;

    var lines = extras && typeof extras === 'object' && extras._lines && typeof extras._lines === 'object' ? extras._lines : null;
    if (lines) {
      var alloc = items.map(function (item, i) {
        var n = Math.round(Number(lines[item.key]));
        return isFinite(n) && n > 0 ? Math.min(n, finals[i]) : 0;
      });
      var allocSum = alloc.reduce(function (a, b) {
        return a + b;
      }, 0);
      if (allocSum === gap) {
        return finals.map(function (f, i) {
          return f - alloc[i];
        });
      }
    }

    // Efter linjernes beløb. Afrundingen giver højst én øre for lidt pr. linje;
    // den lægges på de første linjer, der kan bære det (én runde er nok).
    var share = finals.map(function (f) {
      return Math.floor((gap * f) / sum);
    });
    var rest = gap - share.reduce(function (a, b) {
      return a + b;
    }, 0);
    for (var i = 0; rest > 0 && i < share.length; i++) {
      if (share[i] < finals[i]) {
        share[i] += 1;
        rest -= 1;
      }
    }
    return finals.map(function (f, i) {
      return f - share[i];
    });
  }

  /**
   * Linjens beløb (øre) til den pris, PDP'en viser (extras[variant].offer),
   * eller null. Kun når prisen er i kurvens valuta, antallet når op på
   * kasseprisens minQty, og en medlemspris kun for medlemmer.
   */
  function offerLineTotal(extra, cartCurrency, qty) {
    var o = extra && typeof extra === 'object' ? extra.offer : null;
    if (!o || typeof o !== 'object' || !(qty > 0)) return null;
    var price = displayAmount(o.price);
    if (price === null) return null;
    var cur = cleanCurrency(o.currency);
    if (!cur || cur !== cleanCurrency(cartCurrency)) return null;
    var minQty = Number(o.minQty);
    if (isFinite(minQty) && minQty > qty) return null;
    if (o.type === 'member' && extra.member !== true) return null;
    return Math.round(price * 100) * qty;
  }

  function buildProperties(cart, origin, rootUrl, country, extras) {
    var items = (cart && cart.items) || [];
    // Det, kunden betaler: kurvens pris efter rabatter, men aldrig over den
    // pris, siden viser (tilbuddet trækkes først fra i kassen).
    var paid = paidLineTotals(cart, extras).map(function (p, i) {
      var item = items[i];
      var offer = offerLineTotal(extras && extras[String(item.variant_id)], cart.currency, Number(item.quantity) || 0);
      return offer !== null && offer < p ? offer : p;
    });
    var paidSum = paid.reduce(function (a, b) {
      return a + b;
    }, 0);
    var root = rootUrl || '/';
    if (root.charAt(root.length - 1) !== '/') root += '/';

    return {
      // Varernes sum, så $value passer med linjerne; aldrig over kurvens total.
      $value: Math.min(toAmount(cart.total_price), toAmount(paidSum)),
      Currency: cart.currency || null,
      Country: countryCode(country),
      ItemCount: cart.item_count || 0,
      ItemNames: items.map(function (item) {
        return item.product_title || item.title;
      }),
      CartURL: absoluteUrl(origin, root + 'cart'),
      CheckoutURL: checkoutPermalink(origin, items),
      // Feltnavnene er Jeppes (2026-12-07). Priser er det, kunden betaler i
      // kurven, også efter kurvrabat (Jeppe 2026-12-08); førpriserne er null,
      // når der ikke er nogen rabat.
      Items: items.map(function (item, i) {
        var extra = extras && extras[String(item.variant_id)];
        var qty = Number(item.quantity) || 0;
        var lineTotal = toAmount(paid[i]);
        var itemPrice = qty > 0 ? Math.round(paid[i] / qty) / 100 : toAmount(item.final_price);
        var compare = compareAtPrice(extra, cart.currency, itemPrice);
        return {
          Sku: item.sku || null,
          VariantID: item.variant_id,
          ProductID: item.product_id,
          Quantity: item.quantity,
          itemPrice: itemPrice,
          itemPrice_CompareAtPrice: compare,
          lineTotal: lineTotal,
          lineTotal_CompareAtPrice: compare === null ? null : Math.round(compare * qty * 100) / 100,
          ImageURL: absoluteUrl(origin, item.image || (item.featured_image && item.featured_image.url)),
          ProductName: item.product_title || item.title,
          VariantName: item.variant_title || null,
          ProductURL: absoluteUrl(origin, item.url),
          Vendor: item.vendor || null,
          Size: cleanSize(extra),
        };
      }),
    };
  }

  /** Klaviyo-profil: e-mail for indloggede, ellers _kx fra Klaviyo-mails. */
  function buildProfile(email, kx) {
    if (email) return { email: String(email) };
    if (kx) return { _kx: String(kx) };
    return null;
  }

  /** E-mail, der ligner en e-mail (fx gemt ved tilmelding), ellers null. */
  function cleanEmail(value) {
    var mail = typeof value === 'string' ? value.trim() : '';
    if (!mail || mail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) return null;
    return mail;
  }

  /**
   * Hvem er kunden? Se rækkefølgen øverst i filen. Returnerer en
   * Klaviyo-profil ({email} eller {_kx}) eller null.
   */
  function pickProfile(ids) {
    var s = ids || {};
    if (s.loginEmail) return buildProfile(s.loginEmail, null);
    if (s.urlKx) return buildProfile(null, s.urlKx);
    var stored = cleanEmail(s.storedEmail);
    if (stored) return buildProfile(stored, null);
    return buildProfile(null, s.cookieKx || s.storedKx || null);
  }

  /** Tekst fra temaet: trimmet og kortet, tom bliver null. */
  function cleanText(value) {
    if (value === null || value === undefined) return null;
    var s = String(value).trim();
    if (!s) return null;
    return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) : s;
  }

  /** Shopify-id (tal), ellers null. */
  function cleanId(value) {
    var n = Number(value);
    return isFinite(n) && n > 0 ? n : null;
  }

  /**
   * Hændelsen for sidevisningen ("Viewed Product" eller "Viewed Collection")
   * ud fra "view" i konfigurationen, eller null hvis siden ikke er en af dem.
   * Felterne følger Klaviyos egne navne, så Browse Abandonment-skabeloner
   * (event.ProductName, event.ImageURL, event.URL ...) virker.
   */
  function buildViewEvent(view, origin, country, currency) {
    if (!view || typeof view !== 'object') return null;
    var name = cleanText(view.name);
    if (!name) return null;

    if (view.type === 'product') {
      var categories = Array.isArray(view.categories)
        ? view.categories.map(cleanText).filter(Boolean).slice(0, MAX_CATEGORIES)
        : [];
      var pf = priceFields(view.price);
      return {
        metric: VIEWED_PRODUCT_METRIC,
        properties: {
          ProductName: name,
          ProductID: cleanId(view.productId),
          VariantID: cleanId(view.variantId),
          SKU: cleanText(view.sku),
          Brand: cleanText(view.brand),
          ProductType: cleanText(view.productType),
          Categories: categories,
          Price: pf.Price,
          CompareAtPrice: pf.CompareAtPrice,
          PriceType: pf.PriceType,
          PriceMinQuantity: pf.PriceMinQuantity,
          Currency: pf.currency || cleanCurrency(currency),
          Country: countryCode(country),
          URL: absoluteUrl(origin, cleanText(view.url)),
          ImageURL: absoluteUrl(origin, cleanText(view.image)),
        },
      };
    }

    if (view.type === 'collection') {
      return {
        metric: VIEWED_COLLECTION_METRIC,
        properties: {
          CollectionName: name,
          CollectionID: cleanId(view.collectionId),
          CollectionHandle: cleanText(view.handle),
          Country: countryCode(country),
          URL: absoluteUrl(origin, cleanText(view.url)),
        },
      };
    }

    return null;
  }

  /**
   * Prisfelterne, som PDP'en viser dem (snippets/pdp-price.liquid,
   * output: 'data'), i hele kroner. Bruges både i "Viewed Product" og pr. vare
   * i "JKL Kurv", så de to altid har samme priser. Førprisen kun, når den er
   * højere end prisen.
   */
  function priceFields(data) {
    var p = data && typeof data === 'object' ? data : {};
    var price = displayAmount(p.price);
    var before = displayAmount(p.before);
    var compare = price !== null && before !== null && before > price ? before : null;
    var minQty = Number(p.minQty);
    return {
      Price: price,
      CompareAtPrice: compare,
      PriceType: compare === null ? 'normal' : p.type === 'member' ? 'member' : 'offer',
      PriceMinQuantity: isFinite(minQty) && minQty > 1 ? Math.floor(minQty) : 1,
      currency: cleanCurrency(p.currency),
    };
  }

  /**
   * Læser prisdataen fra sektionen jkl-klaviyo-cart-prices (HTML fra
   * ?section_id=...). Giver { "<variant-id>": {...} } eller null.
   */
  function parsePriceSection(html) {
    if (typeof html !== 'string' || html.length > 500000) return null;
    var match = /<script[^>]*data-jkl-klaviyo-prices[^>]*>([\s\S]*?)<\/script>/i.exec(html);
    if (!match) return null;
    try {
      var data = JSON.parse(match[1]);
      return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
    } catch (e) {
      return null;
    }
  }

  /** Beløb i hele kroner fra prisdataen (fx 899 eller "899.5"), ellers null. */
  function displayAmount(value) {
    if (value === null || value === undefined || value === '') return null;
    var n = Number(value);
    if (!isFinite(n) || n <= 0) return null;
    return Math.round(n * 100) / 100;
  }

  /** Valutakode (fx "SEK"), kun tre store bogstaver, ellers null. */
  function cleanCurrency(code) {
    var c = typeof code === 'string' ? code.trim().toUpperCase() : '';
    return /^[A-Z]{3}$/.test(c) ? c : null;
  }

  /** Klaviyos JSON:API-krop til "Create Event" (Client API). */
  function buildEvent(metricName, properties, profile, value, currency, uniqueId) {
    var attributes = {
      properties: properties,
      metric: {
        data: { type: 'metric', attributes: { name: metricName } },
      },
      profile: {
        data: { type: 'profile', attributes: profile },
      },
    };
    if (typeof value === 'number') {
      attributes.value = value;
      attributes.value_currency = currency || null;
    }
    // Klaviyo gemmer kun den første hændelse med samme unique_id pr. profil.
    if (uniqueId) attributes.unique_id = String(uniqueId);
    return { data: { type: 'event', attributes: attributes } };
  }

  function buildEventBody(cart, profile, origin, rootUrl, metricName, country, prices) {
    var properties = buildProperties(cart, origin, rootUrl, country, prices);
    return buildEvent(metricName || DEFAULT_METRIC, properties, profile, properties.$value, properties.Currency);
  }

  /** Rabatkoder, der virker på kurven (/cart.js discount_codes), uden dubletter. */
  function discountCodes(cart) {
    var list = cart && Array.isArray(cart.discount_codes) ? cart.discount_codes : [];
    var out = [];
    for (var i = 0; i < list.length && out.length < MAX_DISCOUNT_CODES; i++) {
      var d = list[i];
      if (!d || typeof d !== 'object' || d.applicable === false) continue;
      var code = cleanText(d.code);
      if (code && code.length <= 100 && out.indexOf(code) === -1) out.push(code);
    }
    return out;
  }

  /**
   * "JKL Checkout Started" ud fra den gemte "JKL Kurv": samme varer og
   * links, plus land og rabatkoderne. Kun de felter, Jeppe har bestilt.
   */
  function checkoutStartedProperties(props, codes) {
    var p = props && typeof props === 'object' ? props : {};
    return {
      $value: p.$value,
      Currency: p.Currency || null,
      Country: p.Country || null,
      ItemCount: p.ItemCount || 0,
      ItemNames: Array.isArray(p.ItemNames) ? p.ItemNames : [],
      DiscountCodes: Array.isArray(codes) ? codes.slice(0, MAX_DISCOUNT_CODES) : [],
      CartURL: p.CartURL || null,
      CheckoutURL: p.CheckoutURL || null,
      Items: Array.isArray(p.Items) ? p.Items : [],
    };
  }

  /** Kort, fast id ud fra en tekst (FNV-1a, 2 x 32 bit), så kurvens token ikke sendes. */
  function shortHash(text) {
    var s = String(text);
    var h1 = 0x811c9dc5;
    var h2 = 0x01000193 ^ s.length;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    }
    return ('00000000' + h1.toString(16)).slice(-8) + ('00000000' + h2.toString(16)).slice(-8);
  }

  /**
   * Nøglen for "én gang pr. kurv": kurvens id (kort hash af token uden
   * ?key=...), indhold og person. Samme kurv med andet indhold er en ny kurv
   * for flowet.
   */
  function checkoutStartedKey(cartId, sig, who) {
    return shortHash([typeof cartId === 'string' ? cartId : '', sig || '', who || ''].join('|'));
  }

  /** Ændrer dette kald kurven? Kun POST til /cart/add|change|update|clear. */
  function isCartChange(url, method) {
    if (!url) return false;
    if (String(method || 'GET').toUpperCase() !== 'POST') return false;
    var path = String(url);
    try {
      path = new URL(path, 'https://x.invalid').pathname;
    } catch (e) {
      /* brug strengen som den er */
    }
    return CART_CHANGE_PATH.test(path);
  }

  /** Lægger dette kald en vare i kurven? Kun POST til /cart/add. */
  function isCartAdd(url, method) {
    if (!isCartChange(url, method)) return false;
    var path = String(url);
    try {
      path = new URL(path, 'https://x.invalid').pathname;
    } catch (e) {
      /* brug strengen som den er */
    }
    return /\/cart\/add(\.js)?\/?$/.test(path);
  }

  /**
   * Hvilke varer (variant og antal) lægges i kurven? Læser kroppen af kaldet
   * til /cart/add: FormData/URLSearchParams (id, quantity, items[n][id]) eller
   * JSON ({id, quantity} eller {items: [...]}). Ukendt format giver [].
   */
  function parseAddedItems(body) {
    var out = [];
    function push(id, qty) {
      var vid = cleanId(id);
      var q = qty === undefined || qty === null || qty === '' ? 1 : Number(qty);
      if (vid && isFinite(q) && q > 0 && out.length < MAX_ADDED_ITEMS) out.push({ variantId: vid, quantity: Math.floor(q) });
    }
    try {
      if (!body) return out;
      if (typeof body === 'string') {
        var s = body.trim();
        if (s.charAt(0) === '{') {
          var json = JSON.parse(s);
          if (json && Array.isArray(json.items)) {
            json.items.forEach(function (it) {
              if (it && typeof it === 'object') push(it.id, it.quantity);
            });
          } else if (json && typeof json === 'object') {
            push(json.id, json.quantity);
          }
          return out;
        }
        if (typeof URLSearchParams !== 'function') return out;
        body = new URLSearchParams(s);
      }
      if (typeof body.get === 'function') {
        if (body.get('id') !== null) {
          push(body.get('id'), body.get('quantity'));
        } else {
          for (var i = 0; i < MAX_ADDED_ITEMS; i++) {
            var id = body.get('items[' + i + '][id]');
            if (id === null) break;
            push(id, body.get('items[' + i + '][quantity]'));
          }
        }
      }
    } catch (e) {
      return out;
    }
    return out;
  }

  /** Siden, varen blev lagt i kurven fra: kun domæne og sti (ingen _kx o.l.). */
  function pageUrl(origin, pathname) {
    var p = typeof pathname === 'string' && pathname.charAt(0) === '/' ? pathname : '/';
    return origin + (p.length > 500 ? p.slice(0, 500) : p);
  }

  /**
   * "JKL Added to Cart" for én tilføjet vare: samme varefelter og priser som
   * varen i "JKL Kurv" (kurvItem), men med det antal, der blev lagt i, og
   * siden, det skete fra. Null, hvis varen ikke findes i kurven.
   */
  function addedToCartProperties(kurvItem, quantity, currency, fromUrl, fromPageType) {
    if (!kurvItem || typeof kurvItem !== 'object') return null;
    var qty = Number(quantity) > 0 ? Math.floor(Number(quantity)) : 1;
    var price = typeof kurvItem.itemPrice === 'number' ? kurvItem.itemPrice : null;
    var compare = typeof kurvItem.itemPrice_CompareAtPrice === 'number' ? kurvItem.itemPrice_CompareAtPrice : null;
    var line = price === null ? null : Math.round(price * qty * 100) / 100;
    return {
      $value: line,
      Currency: currency || null,
      Sku: kurvItem.Sku || null,
      VariantID: kurvItem.VariantID,
      ProductID: kurvItem.ProductID,
      Quantity: qty,
      itemPrice: price,
      itemPrice_CompareAtPrice: compare,
      lineTotal: line,
      lineTotal_CompareAtPrice: compare === null ? null : Math.round(compare * qty * 100) / 100,
      ImageURL: kurvItem.ImageURL || null,
      ProductName: kurvItem.ProductName || null,
      VariantName: kurvItem.VariantName || null,
      ProductURL: kurvItem.ProductURL || null,
      Vendor: kurvItem.Vendor || null,
      Size: kurvItem.Size || null,
      AddedFromURL: fromUrl || null,
      AddedFromPageType: cleanText(fromPageType) || null,
    };
  }

  /** Fører denne sti til Shopifys kasse? */
  function isCheckoutPath(pathname) {
    return typeof pathname === 'string' && CHECKOUT_PATH.test(pathname);
  }

  /** _kx fra URL'en (Klaviyo tilføjer den til links i mails). */
  function readKx(search) {
    if (!search) return null;
    var match = /[?&]_kx=([^&#]*)/.exec(String(search));
    if (!match) return null;
    var value;
    try {
      value = decodeURIComponent(match[1].replace(/\+/g, ' '));
    } catch (e) {
      return null;
    }
    value = value.trim();
    if (!value || value.length > 300) return null;
    return value;
  }

  /**
   * Klaviyos mail-id ($exchange_id) fra cookien __kla_id, som Klaviyos
   * Shopify-pixel sætter på butikkens domæne. Cookien er base64-kodet JSON,
   * fx {"cid":"...","$exchange_id":"..."}. Kun "cid" betyder en ukendt
   * besøgende, og så returneres null.
   */
  function readKlaviyoCookieKx(cookieString) {
    if (!cookieString || typeof atob !== 'function') return null;
    var match = /(?:^|;\s*)__kla_id=([^;]*)/.exec(String(cookieString));
    if (!match) return null;
    try {
      var raw = decodeURIComponent(match[1]).trim().replace(/-/g, '+').replace(/_/g, '/');
      if (!raw || raw.length > 4000) return null;
      while (raw.length % 4) raw += '=';
      var data = JSON.parse(atob(raw));
      var value = data && data.$exchange_id;
      if (typeof value !== 'string') return null;
      value = value.trim();
      if (!value || value.length > 300) return null;
      return value;
    } catch (e) {
      return null;
    }
  }

  var api = {
    cartSignature: cartSignature,
    toAmount: toAmount,
    absoluteUrl: absoluteUrl,
    checkoutPermalink: checkoutPermalink,
    buildProperties: buildProperties,
    paidLineTotals: paidLineTotals,
    offerLineTotal: offerLineTotal,
    buildProfile: buildProfile,
    cleanEmail: cleanEmail,
    pickProfile: pickProfile,
    buildViewEvent: buildViewEvent,
    priceFields: priceFields,
    parsePriceSection: parsePriceSection,
    PRICE_SECTION: PRICE_SECTION,
    buildEvent: buildEvent,
    buildEventBody: buildEventBody,
    discountCodes: discountCodes,
    checkoutStartedProperties: checkoutStartedProperties,
    checkoutStartedKey: checkoutStartedKey,
    shortHash: shortHash,
    EMAIL_STORAGE_KEY: EMAIL_STORAGE_KEY,
    KX_STORAGE_KEY: KX_STORAGE_KEY,
    isCartChange: isCartChange,
    isCartAdd: isCartAdd,
    parseAddedItems: parseAddedItems,
    pageUrl: pageUrl,
    addedToCartProperties: addedToCartProperties,
    isCheckoutPath: isCheckoutPath,
    readKx: readKx,
    readKlaviyoCookieKx: readKlaviyoCookieKx,
    API_URL: API_URL,
    API_REVISION: API_REVISION,
  };

  // Node (tests): eksportér kun de rene funktioner, start ikke noget.
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
    return;
  }

  /* ---------------- I browseren ---------------- */

  var configEl = document.getElementById('jkl-klaviyo-cart-config');
  if (!configEl || typeof window.fetch !== 'function') return;

  var config;
  try {
    config = JSON.parse(configEl.textContent || '{}');
  } catch (e) {
    return;
  }
  if (!config || !config.publicKey) return;

  var nativeFetch = window.fetch;
  var origin = window.location.origin;
  var rootUrl = config.root || '/';
  var timer = null;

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
      /* privat tilstand o.l. */
    }
  }

  function storageRemove(key) {
    try {
      window.localStorage.removeItem(key);
    } catch (e) {
      /* privat tilstand o.l. */
    }
  }

  // Mail-link: husk _kx og glem en tidligere tilmeldings-e-mail, så det er
  // den seneste person, der gælder.
  var kxFromUrl = readKx(window.location.search);
  if (kxFromUrl) {
    storageSet(KX_STORAGE_KEY, kxFromUrl);
    storageRemove(EMAIL_STORAGE_KEY);
  }

  /** Hvem er kunden lige nu? Læses ved hvert kald, så en tilmelding på siden tæller med. */
  function currentProfile() {
    var cookieKx = null;
    try {
      cookieKx = readKlaviyoCookieKx(document.cookie);
    } catch (e) {
      /* cookies kan være blokeret */
    }
    return pickProfile({
      loginEmail: config.email,
      urlKx: kxFromUrl,
      storedEmail: storageGet(EMAIL_STORAGE_KEY),
      cookieKx: cookieKx,
      storedKx: storageGet(KX_STORAGE_KEY),
    });
  }

  function whoOf(profile) {
    if (!profile) return 'anon';
    return profile.email ? 'email' : 'kx';
  }

  function postEvent(body) {
    return nativeFetch.call(window, API_URL + '?company_id=' + encodeURIComponent(config.publicKey), {
      method: 'POST',
      headers: {
        accept: 'application/vnd.api+json',
        'content-type': 'application/vnd.api+json',
        revision: API_REVISION,
      },
      body: JSON.stringify(body),
      keepalive: true,
      credentials: 'omit',
    });
  }

  function lastSent() {
    try {
      return JSON.parse(storageGet(SENT_STORAGE_KEY) || 'null') || {};
    } catch (e) {
      return {};
    }
  }

  function rememberSent(sig, who) {
    storageSet(SENT_STORAGE_KEY, JSON.stringify({ sig: sig, who: who }));
  }

  function alreadySent(sig, who) {
    var last = lastSent();
    return last.sig === sig && (sig === '' || last.who === who);
  }

  // Seneste kendte kurv: fra Liquid ved sidevisning, derefter fra /cart.js.
  var knownSig = typeof config.cartSignature === 'string' ? config.cartSignature : null;
  // Kurvens total i øre (medlemspris og rabatkoder ændrer den uden nyt indhold).
  var knownTotal = typeof config.cartTotal === 'number' ? config.cartTotal : null;

  /** Valuta, land og person: gemt indhold gælder kun, når de er de samme. */
  function propsCtx(who) {
    return [config.currency || '', config.country || '', who || ''].join('|');
  }

  /**
   * Den senest byggede "JKL Kurv" ({sig, ctx, props, total, token, codes}),
   * så "JKL Checkout" og "JKL Checkout Started" kan sendes straks. Kun hvis
   * den passer til kurven (indhold og, når den kendes, total) og til
   * valuta/land/person.
   */
  function storedProps(sig, who, total) {
    try {
      var s = JSON.parse(storageGet(PROPS_STORAGE_KEY) || 'null');
      if (!s || typeof s.sig !== 'string' || !s.props || typeof s.props !== 'object') return null;
      if (typeof total === 'number' && s.total !== total) return null;
      // Gemt af en ældre version (andre priser) bygges forfra.
      if (s.v !== PROPS_VERSION) return null;
      return s.sig === sig && s.ctx === propsCtx(who) ? s : null;
    } catch (e) {
      return null;
    }
  }

  function sameCodes(a, b) {
    return JSON.stringify(Array.isArray(a) ? a : []) === JSON.stringify(Array.isArray(b) ? b : []);
  }

  /**
   * Bygger og gemmer kurvens indhold for alle besøgende (også ukendte), så
   * både "JKL Checkout" og checkout-pixlen ("JKL Checkout Started", se
   * pixels/jkl-klaviyo-checkout.js) kan bruge det. Sender kun "JKL Kurv" til
   * Klaviyo, når kunden er kendt.
   */
  function sendCart(cart) {
    var profile = currentProfile();
    var who = whoOf(profile);
    var sig = cartSignature(cart && cart.items);
    var total = cart && typeof cart.total_price === 'number' ? cart.total_price : null;
    var codes = discountCodes(cart);
    knownSig = sig;
    knownTotal = total;
    if (!sig) {
      storageRemove(PROPS_STORAGE_KEY);
      if (!profile || alreadySent(sig, who)) return Promise.resolve(false);
      // Tom kurv: ingen hændelse, men husk det, så næste vare sendes.
      rememberSent('', who);
      return Promise.resolve(false);
    }
    var needSend = !!profile && !alreadySent(sig, who);
    // Gemt indhold er kun godt nok, hvis også priser og rabatkoder er de samme
    // (fx medlemspris efter login eller en ny rabatkode).
    var stored = storedProps(sig, who, total);
    if (!needSend && stored && sameCodes(stored.codes, codes)) return Promise.resolve(false);

    // Hent førpris og størrelse for kurvens varer. Fejler det, sendes kurven
    // alligevel, bare uden de felter. Indholdet gemmes til checkout.
    return fetchPrices()
      .then(function (prices) {
        var props = buildProperties(cart, origin, rootUrl, config.country, prices);
        storageSet(
          PROPS_STORAGE_KEY,
          JSON.stringify({
            sig: sig,
            v: PROPS_VERSION,
            ctx: propsCtx(who),
            props: props,
            total: total,
            // Kun et kort id for kurven, ikke selve token.
            cartId: typeof cart.token === 'string' && cart.token ? shortHash(cart.token.split('?')[0]) : null,
            codes: codes,
          })
        );
        // "JKL Added to Cart" først, så "JKL Kurv" kommer bagefter i Klaviyo
        // (Jeppe 2026-12-09). Der ventes på Klaviyos svar, før kurven sendes.
        return sendAdded(cart).then(function () {
          if (!needSend) return { ok: false };
          return postEvent(buildEvent(config.metricName || DEFAULT_METRIC, props, profile, props.$value, props.Currency));
        });
      })
      .then(function (res) {
        if (res.ok) rememberSent(sig, who);
        return res.ok;
      })
      .catch(function () {
        return false; // Prøves igen ved næste ændring eller sidevisning.
      });
  }

  function rootPath() {
    return rootUrl.charAt(rootUrl.length - 1) === '/' ? rootUrl : rootUrl + '/';
  }

  /** Førpris og størrelse for kurvens varer fra sektionen jkl-klaviyo-cart-prices, eller null. */
  function fetchPrices() {
    return nativeFetch
      .call(window, rootPath() + '?section_id=' + PRICE_SECTION, { credentials: 'same-origin' })
      .then(function (res) {
        return res.ok ? res.text() : null;
      })
      .then(parsePriceSection)
      .catch(function () {
        return null;
      });
  }

  function syncCart() {
    timer = null;
    var root = rootPath();
    nativeFetch
      .call(window, root + 'cart.js', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (res) {
        if (!res.ok) throw new Error('cart.js ' + res.status);
        return res.json();
      })
      .then(function (cart) {
        return sendCart(cart).then(function () {
          return sendAdded(cart);
        });
      })
      .catch(function () {
        /* stille: må ikke forstyrre butikken */
      });
  }

  // Varer lagt i kurven siden sidste synk: [{variantId, quantity, url, pageType}].
  var pendingAdds = [];

  /**
   * "JKL Added to Cart": én hændelse pr. tilføjet vare, når kurven er hentet
   * og "JKL Kurv" er bygget (samme priser). Kun for kendte kunder.
   */
  function sendAdded(cart) {
    try {
      return sendAddedNow(cart);
    } catch (e) {
      return Promise.resolve(false); // må aldrig stoppe "JKL Kurv"
    }
  }

  function sendAddedNow(cart) {
    var adds = pendingAdds;
    pendingAdds = [];
    if (!adds.length) return Promise.resolve(false);
    var profile = currentProfile();
    if (!profile) return Promise.resolve(false);
    var sig = cartSignature(cart && cart.items);
    var total = cart && typeof cart.total_price === 'number' ? cart.total_price : null;
    var sp = storedProps(sig, whoOf(profile), total);
    var props = sp ? sp.props : buildProperties(cart, origin, rootUrl, config.country, null);
    var sends = [];
    adds.forEach(function (add) {
      var item = null;
      (props.Items || []).forEach(function (it) {
        if (!item && it && it.VariantID === add.variantId) item = it;
      });
      var p = addedToCartProperties(item, add.quantity, props.Currency, add.url, add.pageType);
      if (!p) return;
      sends.push(
        postEvent(buildEvent(ADDED_TO_CART_METRIC, p, profile, p.$value, p.Currency)).catch(function () {
          /* stille */
        })
      );
    });
    return Promise.all(sends);
  }

  function scheduleSync() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(syncCart, DEBOUNCE_MS);
  }

  // Fang alle kurv-ændringer, uanset hvilken del af temaet der laver dem.
  window.fetch = function (input, init) {
    var result = nativeFetch.apply(window, arguments);
    try {
      var url = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
      var method = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET';
      if (isCartChange(url, method)) {
        // Kurven er ved at ændre sig: indtil den er hentet igen, er det gemte
        // indhold forældet, så "JKL Checkout Started" sendes ikke i mellemtiden.
        knownSig = null;
        // Lægges en vare i kurven, huskes den og siden til "JKL Added to Cart",
        // men kun hvis Shopify sagde ja.
        var added = isCartAdd(url, method) ? parseAddedItems(init && init.body) : [];
        var fromUrl = pageUrl(origin, window.location.pathname);
        var fromType = config.template || null;
        // Også for ukendte: kurvens indhold gemmes til checkout-pixlen.
        result.then(function (res) {
          if (res && res.ok) {
            added.forEach(function (a) {
              pendingAdds.push({ variantId: a.variantId, quantity: a.quantity, url: fromUrl, pageType: fromType });
            });
          }
          scheduleSync();
        }, scheduleSync);
      }
    } catch (e) {
      /* må aldrig ødelægge temaets egne kald */
    }
    return result;
  };

  /**
   * Kunden går til kassen: "JKL Checkout Started" ud fra den gemte "JKL Kurv",
   * med keepalive, så den kommer frem, selv om siden skifter. Navigationen
   * røres ikke. Sendes ikke, hvis kurven lige er ændret (data kan være
   * forældet).
   */
  function sendCheckout() {
    try {
      var profile = currentProfile();
      if (!profile || timer || !knownSig) return false;
      var who = whoOf(profile);
      var sp = storedProps(knownSig, who, knownTotal);
      if (!sp) return false;
      return sendCheckoutStarted(sp, profile, who);
    } catch (e) {
      return false;
    }
  }

  /**
   * "JKL Checkout Started": én gang pr. kurv (id, indhold og person). Husker
   * de seneste kurve i localStorage og sender et unique_id, så Klaviyo også
   * selv afviser en gentagelse.
   */
  function sendCheckoutStarted(sp, profile, who) {
    try {
      var key = checkoutStartedKey(sp.cartId, sp.sig, who);
      // Til checkout-pixlen: temaet har sendt for denne kurv, så pixlen skal
      // ikke sende igen (pixels/jkl-klaviyo-checkout.js).
      storageSet(THEME_STARTED_KEY, JSON.stringify({ sig: sp.sig, ts: Date.now() }));
      var sent;
      try {
        sent = JSON.parse(storageGet(CHECKOUT_STARTED_SENT_KEY) || '[]');
      } catch (e) {
        sent = [];
      }
      if (!Array.isArray(sent)) sent = [];
      if (sent.indexOf(key) !== -1) return false;
      sent.push(key);
      storageSet(CHECKOUT_STARTED_SENT_KEY, JSON.stringify(sent.slice(-CHECKOUT_STARTED_MEMORY)));
      var props = checkoutStartedProperties(sp.props, sp.codes);
      postEvent(
        buildEvent(CHECKOUT_STARTED_METRIC, props, profile, props.$value, props.Currency, 'jkl-cs-' + key)
      ).catch(function () {
        /* stille: må aldrig stoppe kunden på vej til kassen */
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  // Lyt på window (sidst i boblen), så temaets egne tjek, fx accept af
  // handelsbetingelser, har nået at stoppe klikket først.
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('click', function (e) {
      try {
        if (e.defaultPrevented || (e.button && e.button !== 0)) return;
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a || (a.host && a.host !== window.location.host)) return;
        if (isCheckoutPath(a.pathname)) sendCheckout();
      } catch (err) {
        /* stille */
      }
    });
    window.addEventListener('submit', function (e) {
      try {
        if (e.defaultPrevented) return;
        if (e.submitter && e.submitter.name === 'checkout') sendCheckout();
      } catch (err) {
        /* stille */
      }
    });
  }

  var startProfile = currentProfile();
  var startWho = whoOf(startProfile);

  // Ændringer uden AJAX (fx formularer, der genindlæser siden): sammenlign
  // kurven fra Liquid med det, der sidst blev sendt. Hent også, hvis der ikke
  // er gemt indhold til checkout for kurven (gælder alle besøgende).
  if (typeof config.cartSignature === 'string') {
    if (config.cartSignature === '') storageRemove(PROPS_STORAGE_KEY);
    var needProps = config.cartSignature !== '' && !storedProps(config.cartSignature, startWho, knownTotal);
    var needSend = !!startProfile && !alreadySent(config.cartSignature, startWho);
    if (needSend || needProps) scheduleSync();
  }

  if (!startProfile) return; // Ukendt besøgende: ingen hændelser til Klaviyo.

  // Sidevisning: "Viewed Product" eller "Viewed Collection".
  try {
    var view = buildViewEvent(config.view, origin, config.country, config.currency);
    if (view) {
      postEvent(buildEvent(view.metric, view.properties, startProfile)).catch(function () {
        /* stille: må ikke forstyrre butikken */
      });
    }
  } catch (e) {
    /* stille */
  }
})();
