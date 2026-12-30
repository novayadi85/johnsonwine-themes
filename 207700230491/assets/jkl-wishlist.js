(function () {
  var STORAGE_KEY = 'jklWishlistVariantIds';
  var VISIBLE_KEY = 'jklWishlistVisibleVariantIds';
  var config = window.JKLWishlist || {};
  var remoteSaveTimer = null;
  var toastTimer = null;
  var wishlistScanKey = null;
  var wishlistScanInProgress = false;
  var wishlistScanError = false;

  function normalizeIds(ids) {
    if (typeof ids === 'string') {
      try {
        ids = JSON.parse(ids);
      } catch (error) {
        ids = ids.split(',');
      }
    }

    if (!Array.isArray(ids)) return [];

    return ids.map(function (id) {
      if (id && typeof id === 'object') {
        return id.id || id.admin_graphql_api_id || id.variant_id || '';
      }

      return id;
    }).map(String).filter(Boolean);
  }

  function arraysMatch(first, second) {
    first = normalizeIds(first);
    second = normalizeIds(second);

    if (first.length !== second.length) return false;

    return first.every(function (id) {
      return second.indexOf(id) !== -1;
    });
  }

  function readWishlist() {
    try {
      var value = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '[]');
      return normalizeIds(value);
    } catch (error) {
      return [];
    }
  }

  function writeWishlist(ids) {
    var uniqueIds = ids.filter(function (id, index) {
      return ids.indexOf(id) === index;
    });

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(uniqueIds));
    document.dispatchEvent(new CustomEvent('jkl:wishlist:changed', {
      detail: { variantIds: uniqueIds }
    }));

    return uniqueIds;
  }

  function readRemoteWishlist() {
    return normalizeIds(config.remoteVariantIds);
  }

  function hasCustomer() {
    return !!config.customerId;
  }

  function saveRemoteWishlist(ids, onDone) {
    if (!hasCustomer() || !config.endpoint) {
      if (onDone) onDone();
      return;
    }

    window.clearTimeout(remoteSaveTimer);
    remoteSaveTimer = window.setTimeout(function () {
      fetch(config.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'update_customer_wishlist',
          customer_id: config.customerId,
          variant_ids: ids,
          metafield: config.metafield || {
            namespace: 'custom',
            key: 'wishlist_variant_ids'
          }
        })
      })
        .then(function (response) {
          return response.json()
            .catch(function () { return {}; })
            .then(function (data) {
              if (!response.ok || data.success === false || data.error) {
                throw new Error(data.error || data.message || 'Wishlist save failed: ' + response.status);
              }
            });
        })
        .catch(function (error) {
          console.error('Wishlist save failed:', error);
        })
        .then(function () {
          if (onDone) onDone();
        });
    }, 300);
  }

  function hydrateWishlist() {
    var localIds = readWishlist();
    var remoteIds = readRemoteWishlist();
    var mergedIds = writeWishlist(localIds.concat(remoteIds));

    if (hasCustomer() && !arraysMatch(remoteIds, mergedIds)) {
      saveRemoteWishlist(mergedIds);
    }

    return mergedIds;
  }

  function isSaved(ids, variantId) {
    return ids.indexOf(String(variantId)) !== -1;
  }

  function getHeaderCount(ids) {
    var list = document.querySelector('[data-wishlist-list]');
    if (list) {
      var visible = new Set();
      list.querySelectorAll('[data-wishlist-card][data-variant-id]').forEach(function (card) {
        if (isSaved(ids, card.dataset.variantId)) visible.add(card.dataset.variantId);
      });
      return visible.size;
    }

    try {
      var cache = JSON.parse(window.localStorage.getItem(VISIBLE_KEY) || 'null');
      if (cache && Array.isArray(cache.checked) && Array.isArray(cache.visible)) {
        return ids.filter(function (id) {
          return cache.checked.indexOf(id) === -1 || cache.visible.indexOf(id) !== -1;
        }).length;
      }
    } catch (error) {
      // Fall back to the saved IDs when no usable result is available.
    }
    return ids.length;
  }

  function setButtonState(button, active) {
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    button.setAttribute('aria-label', active ? 'Fjern fra wishlist' : 'Wishlist');
    if (button.classList.contains('pdp-wishlist')) {
      var heart = button.querySelector('svg path');
      if (heart) heart.style.fill = active ? 'currentColor' : 'none';
    }
  }

  function syncButtons() {
    var ids = readWishlist();
    var headerCount = getHeaderCount(ids);
    document.querySelectorAll('[data-wishlist-toggle][data-variant-id]').forEach(function (button) {
      setButtonState(button, isSaved(ids, button.dataset.variantId));
    });

    document.querySelectorAll('[data-wishlist-header-link]').forEach(function (link) {
      var active = headerCount > 0;
      link.classList.toggle('is-active', active);
      link.setAttribute('aria-pressed', active ? 'true' : 'false');
      var count = link.querySelector('[data-wishlist-count]');
      if (count) {
        count.textContent = headerCount > 99 ? '99+' : String(headerCount);
        count.hidden = !active;
      }
      if (link.dataset.wishlistCountLabel) {
        link.setAttribute('aria-label', link.dataset.wishlistCountLabel.replace('__COUNT__', String(headerCount)));
      }
    });
  }

  function showToast(added) {
    var toast = document.querySelector('[data-wishlist-toast]');
    if (!toast) return;
    window.clearTimeout(toastTimer);
    toast.textContent = added ? toast.dataset.added : toast.dataset.removed;
    toast.classList.add('is-visible');
    toastTimer = window.setTimeout(function () {
      toast.classList.remove('is-visible');
      toast.textContent = '';
    }, 3000);
  }

  async function loadWishlistPages(list, ids) {
    var nextUrl = list.dataset.wishlistNextUrl;
    var visited = new Set();

    try {
      while (nextUrl) {
        var url = new URL(nextUrl, window.location.href);
        url.searchParams.set('section_id', list.dataset.sectionId);
        if (visited.has(url.href)) throw new Error('Wishlist pagination loop');
        visited.add(url.href);

        var response = await fetch(url.href);
        if (!response.ok) throw new Error('Wishlist page failed: ' + response.status);
        var html = await response.text();
        var page = new DOMParser().parseFromString(html, 'text/html');
        var pageList = page.querySelector('[data-wishlist-list]');
        if (!pageList) throw new Error('Wishlist page is missing its product list');

        var present = new Set(Array.from(list.querySelectorAll('[data-wishlist-card][data-variant-id]'), function (card) {
          return card.dataset.variantId;
        }));
        pageList.querySelectorAll('[data-wishlist-card][data-variant-id]').forEach(function (card) {
          var id = card.dataset.variantId;
          if (ids.indexOf(id) !== -1 && !present.has(id)) {
            card.hidden = readWishlist().indexOf(id) === -1;
            list.appendChild(card);
            present.add(id);
          }
        });

        if (ids.every(function (id) { return present.has(id); })) break;
        nextUrl = pageList.dataset.wishlistNextUrl;
      }
    } catch (error) {
      wishlistScanError = true;
      console.error('Wishlist products could not be loaded:', error);
    }

    wishlistScanInProgress = false;
    syncButtons();
    updateWishlistPage();
  }

  function updateWishlistPage() {
    var list = document.querySelector('[data-wishlist-list]');
    if (!list) return;

    var ids = readWishlist();
    var visibleCount = 0;

    list.querySelectorAll('[data-wishlist-card][data-variant-id]').forEach(function (card) {
      var active = isSaved(ids, card.dataset.variantId);
      card.hidden = !active;
      if (active) visibleCount += 1;
    });

    var scanKey = ids.slice().sort().join(',');
    var missingCount = ids.length - visibleCount;
    if (missingCount > 0 && list.dataset.wishlistNextUrl && !wishlistScanInProgress && wishlistScanKey !== scanKey) {
      wishlistScanKey = scanKey;
      wishlistScanError = false;
      wishlistScanInProgress = true;
      loadWishlistPages(list, ids.slice());
    }

    var emptyState = document.querySelector('[data-wishlist-empty]');
    if (emptyState) emptyState.hidden = ids.length > 0;

    var status = document.querySelector('[data-wishlist-status]');
    if (status) {
      var message = '';
      if (missingCount > 0) {
        message = wishlistScanInProgress ? status.dataset.loading : (wishlistScanError ? status.dataset.error : status.dataset.unavailable);
      }
      status.textContent = message;
      status.hidden = !message;
    }

    list.dataset.wishlistCount = String(ids.length);
    list.dataset.wishlistVisibleCount = String(visibleCount);
    list.classList.remove('wishlist-loading');
    if (!wishlistScanInProgress && !wishlistScanError) {
      var visibleIds = [];
      list.querySelectorAll('[data-wishlist-card][data-variant-id]').forEach(function (card) {
        if (!card.hidden && visibleIds.indexOf(card.dataset.variantId) === -1) visibleIds.push(card.dataset.variantId);
      });
      try {
        window.localStorage.setItem(VISIBLE_KEY, JSON.stringify({ checked: ids, visible: visibleIds }));
      } catch (error) {
        // The visible count still works on this page without localStorage.
      }
    }
    syncButtons();
  }

  function toggleWishlist(button) {
    var variantId = String(button.dataset.variantId || '');
    if (!variantId) return;

    var ids = readWishlist();
    var existingIndex = ids.indexOf(variantId);

    if (existingIndex === -1) {
      ids.push(variantId);
    } else {
      ids.splice(existingIndex, 1);
    }

    ids = writeWishlist(ids);
    saveRemoteWishlist(ids);
    syncButtons();
    updateWishlistPage();
    showToast(existingIndex === -1);
  }

  document.addEventListener('click', function (event) {
    var button = event.target.closest('[data-wishlist-toggle]');
    if (!button) return;

    event.preventDefault();
    toggleWishlist(button);
  });

  document.addEventListener('jkl:wishlist:changed', function () {
    syncButtons();
    updateWishlistPage();
  });

  window.addEventListener('storage', function (event) {
    if (event.key !== STORAGE_KEY && event.key !== VISIBLE_KEY && event.key !== null) return;

    syncButtons();
    updateWishlistPage();
  });

  document.addEventListener('DOMContentLoaded', function () {
    hydrateWishlist();
    syncButtons();
    updateWishlistPage();
  });
})();
