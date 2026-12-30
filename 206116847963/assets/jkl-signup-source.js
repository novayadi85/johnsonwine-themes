/**
 * JKL: husker, om besøget kom fra Facebook eller Instagram, så
 * tilmeldingsformularen (snippets/jkl-signup-form.liquid) kan sætte tagget
 * signup-meta på kunden. Tagget kommer med til Klaviyo under "Shopify Tags".
 *
 * Et Meta-besøg genkendes på
 *   - fbclid i URL'en (Meta sætter det selv på klik fra annoncer og opslag), eller
 *   - utm_source = facebook, instagram, meta, fb, ig, an eller msg
 *     (også med endelse, fx fb_ads).
 * Kun tidspunktet for klikket gemmes (localStorage), intet om personen.
 * Et Meta-klik tæller i 5 dage, så tagget også kommer med, når kunden
 * klikker rundt og tilmelder sig senere.
 *
 * Ved tilmelding sendes også Shopify-hændelsen "jkl_newsletter_signup"
 * (Shopify.analytics.publish) med email, kilde og Meta-flag. Tracklution-pixlen
 * (Shopify admin › Customer events › tracklution) lytter på den og sætter
 * ContactInfo, så Tracklution kan koble Shopifys Lead til besøget.
 *
 * Annoncens UTM-felter (utm_source, utm_medium, utm_campaign, utm_content,
 * utm_term) og landingssiden gemmes også i 5 dage (seneste link med
 * utm_source vinder). Ved tilmelding sendes de til kundens Klaviyo-profil som
 * "Signup Source", "Signup Campaign", "Signup Ad" osv. via Klaviyos Client API
 * med den offentlige nøgle fra snippets/jkl-klaviyo-cart.liquid. Er nøglen
 * ikke sat, sendes intet.
 *
 * Samtidig gemmes e-mailen i localStorage (jkl_klaviyo_email), så
 * assets/jkl-klaviyo-cart.js kan genkende kunden ved senere besøg og sende
 * "Viewed Product", "Viewed Collection" og "JKL Kurv" på profilen. Et gemt
 * _kx fra et ældre mail-link slettes, så den nye tilmelding gælder.
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'jkl_meta_click';
  var UTM_STORAGE_KEY = 'jkl_signup_utm';
  var MAX_AGE_MS = 5 * 24 * 60 * 60 * 1000;
  var META_SOURCE = /^(facebook|instagram|meta|fb|ig|an|msg)([^a-z0-9]|$)/i;
  var EVENT_NAME = 'jkl_newsletter_signup';
  var MAX_VALUE_LENGTH = 150;
  var KLAVIYO_PROFILE_URL = 'https://a.klaviyo.com/client/profiles/';
  var KLAVIYO_REVISION = '2026-10-15';
  // Samme nøgler som i assets/jkl-klaviyo-cart.js.
  var KLAVIYO_EMAIL_KEY = 'jkl_klaviyo_email';
  var KLAVIYO_KX_KEY = 'jkl_klaviyo_kx';
  var UTM_FIELDS = [
    ['utm_source', 'source', 'Signup Source'],
    ['utm_medium', 'medium', 'Signup Medium'],
    ['utm_campaign', 'campaign', 'Signup Campaign'],
    ['utm_content', 'content', 'Signup Ad'],
    ['utm_term', 'term', 'Signup Term'],
  ];

  /**
   * Gør en UTM-værdi læsbar og ufarlig: Metas links er ofte kodet to gange
   * (fx "JKL+%7C+SE"), så der afkodes op til to gange. Kontroltegn fjernes,
   * og værdien kortes til 150 tegn. Tom eller ubrugelig værdi giver null.
   */
  function cleanValue(value) {
    if (typeof value !== 'string') return null;
    var s = value;
    for (var i = 0; i < 2 && /%[0-9a-f]{2}|\+/i.test(s); i++) {
      try {
        s = decodeURIComponent(s.replace(/\+/g, ' '));
      } catch (e) {
        break;
      }
    }
    s = s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s) return null;
    return s.length > MAX_VALUE_LENGTH ? s.slice(0, MAX_VALUE_LENGTH) : s;
  }

  /**
   * UTM-felterne fra en URL (?query) plus landingssiden, eller null hvis der
   * ikke er nogen utm_source.
   */
  function readUtm(search, pathname, now) {
    var params;
    try {
      params = new URLSearchParams(search || '');
    } catch (e) {
      return null;
    }
    var source = cleanValue(params.get('utm_source'));
    if (!source) return null;
    var utm = { ts: String(now) };
    for (var i = 0; i < UTM_FIELDS.length; i++) {
      var v = cleanValue(params.get(UTM_FIELDS[i][0]));
      if (v) utm[UTM_FIELDS[i][1]] = v;
    }
    var landing = typeof pathname === 'string' ? cleanValue(pathname) : null;
    if (landing && landing.charAt(0) === '/') utm.landing = landing;
    return utm;
  }

  /** Læser gemte UTM-felter; kun hvis de er gyldige og under 5 dage gamle. */
  function parseStoredUtm(stored, now) {
    var utm;
    try {
      utm = JSON.parse(stored);
    } catch (e) {
      return null;
    }
    if (!utm || typeof utm !== 'object' || !isRecent(utm.ts, now)) return null;
    var clean = { ts: utm.ts };
    for (var i = 0; i < UTM_FIELDS.length; i++) {
      var key = UTM_FIELDS[i][1];
      var v = cleanValue(utm[key]);
      if (v) clean[key] = v;
    }
    var landing = cleanValue(utm.landing);
    if (landing && landing.charAt(0) === '/') clean.landing = landing;
    return clean.source ? clean : null;
  }

  /**
   * Felterne til Klaviyo-profilen. Siden og Meta-flaget sendes altid, UTM
   * kun når der er en gyldig annonce inden for 5 dage.
   */
  function klaviyoProperties(source, fromMeta, utm) {
    var props = {
      'Signup Page': /^[a-z0-9-]{1,100}$/.test(source || '') ? source : 'ukendt',
      'Signup From Meta': fromMeta === true,
    };
    if (utm) {
      for (var i = 0; i < UTM_FIELDS.length; i++) {
        var v = utm[UTM_FIELDS[i][1]];
        if (v) props[UTM_FIELDS[i][2]] = v;
      }
      if (utm.landing) props['Signup Landing Page'] = utm.landing;
    }
    return props;
  }

  /** Klaviyos JSON:API-krop til "Create or Update Profile" (Client API). */
  function klaviyoProfileBody(email, properties) {
    return {
      data: {
        type: 'profile',
        attributes: { email: email, properties: properties },
      },
    };
  }

  /** Kom denne URL (dens ?query) fra Facebook/Instagram? */
  function isMetaUrl(search) {
    var params;
    try {
      params = new URLSearchParams(search || '');
    } catch (e) {
      return false;
    }
    if (params.get('fbclid')) return true;
    var source = params.get('utm_source');
    return !!source && META_SOURCE.test(source.trim());
  }

  /** Er det gemte tidspunkt et gyldigt klik inden for de sidste 5 dage? */
  function isRecent(stored, now) {
    if (typeof stored !== 'string' || !/^\d{1,15}$/.test(stored)) return false;
    var age = now - parseInt(stored, 10);
    return age >= 0 && age <= MAX_AGE_MS;
  }

  /** Lægger et tag til en kommasepareret liste, uden dubletter. */
  function addTag(tags, tag) {
    var list = String(tags || '')
      .split(',')
      .map(function (t) { return t.trim(); })
      .filter(Boolean);
    if (list.indexOf(tag) === -1) list.push(tag);
    return list.join(',');
  }

  /**
   * Data til Shopify-hændelsen ved tilmelding, eller null hvis emailen ikke
   * ligner en email. Kilden er kun bogstaver, tal og bindestreg.
   */
  function signupEventData(email, source, fromMeta) {
    var mail = typeof email === 'string' ? email.trim() : '';
    if (!mail || mail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) return null;
    var src = typeof source === 'string' ? source.trim().toLowerCase() : '';
    if (!/^[a-z0-9-]{1,100}$/.test(src)) src = 'ukendt';
    return { email: mail, source: src, from_meta: fromMeta === true };
  }

  var api = {
    isMetaUrl: isMetaUrl,
    isRecent: isRecent,
    addTag: addTag,
    signupEventData: signupEventData,
    cleanValue: cleanValue,
    readUtm: readUtm,
    parseStoredUtm: parseStoredUtm,
    klaviyoProperties: klaviyoProperties,
    klaviyoProfileBody: klaviyoProfileBody,
    EVENT_NAME: EVENT_NAME,
    STORAGE_KEY: STORAGE_KEY,
    UTM_STORAGE_KEY: UTM_STORAGE_KEY,
    MAX_AGE_MS: MAX_AGE_MS,
    KLAVIYO_PROFILE_URL: KLAVIYO_PROFILE_URL,
    KLAVIYO_REVISION: KLAVIYO_REVISION,
    KLAVIYO_EMAIL_KEY: KLAVIYO_EMAIL_KEY,
    KLAVIYO_KX_KEY: KLAVIYO_KX_KEY,
  };

  // Node (tests): eksportér kun de rene funktioner, start ikke noget.
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
    return;
  }

  /* ---------------- I browseren ---------------- */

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

  function storageRemove(key) {
    try {
      window.localStorage.removeItem(key);
    } catch (e) {
      /* privat vindue o.l. */
    }
  }

  var metaNow = isMetaUrl(window.location.search);
  if (metaNow) storageSet(STORAGE_KEY, String(Date.now()));

  function fromMeta() {
    return metaNow || isRecent(storageGet(STORAGE_KEY), Date.now());
  }

  // Seneste annonce-link (med utm_source) gemmes; uden UTM beholdes det gamle.
  var utmNow = readUtm(window.location.search, window.location.pathname, Date.now());
  if (utmNow) storageSet(UTM_STORAGE_KEY, JSON.stringify(utmNow));

  function currentUtm() {
    return utmNow || parseStoredUtm(storageGet(UTM_STORAGE_KEY), Date.now());
  }

  /** Klaviyos offentlige nøgle fra jkl-klaviyo-cart-config, ellers null. */
  function klaviyoPublicKey() {
    try {
      var el = window.document && window.document.getElementById('jkl-klaviyo-cart-config');
      if (!el) return null;
      var key = JSON.parse(el.textContent || '{}').publicKey;
      return typeof key === 'string' && /^[A-Za-z0-9]{1,20}$/.test(key) ? key : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Sender tilmeldingens side, Meta-flag og annoncens UTM-felter til kundens
   * Klaviyo-profil. Fejler aldrig og venter ikke på svar.
   */
  function sendKlaviyoSignup(email, source) {
    try {
      var data = signupEventData(email, source, fromMeta());
      var key = klaviyoPublicKey();
      if (!data || !key || typeof window.fetch !== 'function') return false;
      var body = klaviyoProfileBody(data.email, klaviyoProperties(data.source, data.from_meta, currentUtm()));
      // Husk kunden til senere besøg (bruges af jkl-klaviyo-cart.js).
      storageSet(KLAVIYO_EMAIL_KEY, data.email);
      storageRemove(KLAVIYO_KX_KEY);
      window
        .fetch(KLAVIYO_PROFILE_URL + '?company_id=' + encodeURIComponent(key), {
          method: 'POST',
          headers: {
            accept: 'application/vnd.api+json',
            'content-type': 'application/vnd.api+json',
            revision: KLAVIYO_REVISION,
          },
          body: JSON.stringify(body),
          keepalive: true,
          credentials: 'omit',
        })
        .catch(function () {
          /* stille: må ikke forstyrre tilmeldingen */
        });
      return true;
    } catch (e) {
      return false;
    }
  }

  /** Sender jkl_newsletter_signup til Shopifys pixels. Fejler aldrig. */
  function publishSignup(email, source) {
    try {
      var analytics = window.Shopify && window.Shopify.analytics;
      if (!analytics || typeof analytics.publish !== 'function') return false;
      var data = signupEventData(email, source, fromMeta());
      if (!data) return false;
      analytics.publish(EVENT_NAME, data);
      return true;
    } catch (e) {
      return false;
    }
  }

  window.JKLSignupSource = {
    fromMeta: fromMeta,
    addTag: addTag,
    publishSignup: publishSignup,
    sendKlaviyoSignup: sendKlaviyoSignup,
  };
})();
