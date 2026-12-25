// security-lab/origin/public/app.js
// Storefront interactions for the local FALVEX lab fixture. Everything is
// local, synthetic, and dependency-free: no real accounts, payments, or
// third-party requests.
(function () {
  "use strict";

  var CART_KEY = "falvex_lab_cart_v1";
  var memoryCart = [];

  function $(id) {
    return document.getElementById(id);
  }

  function setOutput(value) {
    var out = $("output");
    if (!out) return;
    out.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  }

  function fetchJson(url, options) {
    return fetch(url, options).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) {
          var err = new Error((data && data.error) || "Request failed with HTTP " + res.status);
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function readCart() {
    try {
      var raw = window.localStorage.getItem(CART_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(function (entry) {
          return entry && typeof entry.id === "string" && Number(entry.qty) > 0;
        })
        .map(function (entry) {
          return { id: entry.id, qty: Math.min(99, Math.floor(Number(entry.qty))) };
        });
    } catch (err) {
      return memoryCart.slice();
    }
  }

  function writeCart(cart) {
    memoryCart = cart.slice();
    try {
      window.localStorage.setItem(CART_KEY, JSON.stringify(cart));
    } catch (err) {
      // Storage can be unavailable in locked-down contexts; memory fallback stays.
    }
    updateCartCount(cart);
  }

  function cartCount(cart) {
    return cart.reduce(function (total, entry) {
      return total + Number(entry.qty || 0);
    }, 0);
  }

  function updateCartCount(cart) {
    var badge = $("cart-count");
    if (!badge) return;
    var items = cart || readCart();
    badge.textContent = String(cartCount(items));
  }

  function addToCart(id, qty) {
    if (!id) return;
    var amount = Math.max(1, Math.min(99, Math.floor(Number(qty) || 1)));
    var cart = readCart();
    var existing = cart.find(function (entry) {
      return entry.id === id;
    });
    if (existing) {
      existing.qty = Math.min(99, existing.qty + amount);
    } else {
      cart.push({ id: id, qty: amount });
    }
    writeCart(cart);
    return amount;
  }

  function clearCart() {
    writeCart([]);
  }

  function formatPrice(value) {
    var num = Number(value);
    if (!isFinite(num)) return "$0";
    return "$" + (Math.round(num * 100) / 100).toLocaleString("en-US");
  }

  function titleCase(value) {
    var text = String(value || "");
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
  }

  function makeThumb(product) {
    var thumb = document.createElement("div");
    thumb.className = "thumb";
    thumb.setAttribute("aria-hidden", "true");
    thumb.textContent = product.thumb || "FALVEX";
    if (product.accent) thumb.style.setProperty("--thumb-accent", product.accent);
    return thumb;
  }

  function makeProductCard(product, options) {
    var opts = options || {};
    var card = document.createElement("article");
    card.className = "card product-card";
    card.setAttribute("data-testid", "product-card");
    card.setAttribute("data-id", product.id);
    card.setAttribute("data-category", product.category);
    card.setAttribute("data-name", product.name);
    card.setAttribute("data-price", String(product.price));

    card.appendChild(makeThumb(product));

    var body = document.createElement("div");
    body.className = "product-body";

    var tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = titleCase(product.category);
    body.appendChild(tag);

    var heading = document.createElement("h3");
    heading.textContent = product.name;
    body.appendChild(heading);

    var summary = document.createElement("p");
    summary.className = "muted";
    summary.textContent = product.summary || "Synthetic lab product.";
    body.appendChild(summary);

    var price = document.createElement("p");
    price.className = "price";
    price.textContent = formatPrice(product.price);
    body.appendChild(price);

    var actions = document.createElement("div");
    actions.className = "card-actions";

    var details = document.createElement("a");
    details.className = "btn btn-secondary";
    details.href = "/product.html?id=" + encodeURIComponent(product.id);
    details.textContent = "Details";
    details.setAttribute("data-testid", "product-details");
    actions.appendChild(details);

    if (opts.showAddToCart !== false) {
      var add = document.createElement("button");
      add.type = "button";
      add.className = "btn";
      add.setAttribute("data-add-to-cart", product.id);
      add.setAttribute("data-testid", "add-to-cart");
      add.textContent = "Add to cart";
      actions.appendChild(add);
    }

    body.appendChild(actions);
    card.appendChild(body);
    return card;
  }

  // ------------------------------------------------------------------
  // Header cart badge
  // ------------------------------------------------------------------
  updateCartCount(readCart());

  // Delegated add-to-cart buttons (catalog, home, related products).
  document.addEventListener("click", function (event) {
    var target = event.target && event.target.closest ? event.target.closest("[data-add-to-cart]") : null;
    if (!target) return;
    var id = target.getAttribute("data-add-to-cart");
    var added = addToCart(id, 1);
    var label = target.textContent;
    target.textContent = "Added " + added;
    target.disabled = true;
    window.setTimeout(function () {
      target.textContent = label;
      target.disabled = false;
    }, 900);
  });

  // ------------------------------------------------------------------
  // Home page
  // ------------------------------------------------------------------
  var homeSearchForm = $("search-form");
  var featuredGrid = $("featured-grid");
  var searchResultsGrid = $("search-results-grid");
  var featuredHeading = $("featured-heading");
  var featuredSubtitle = $("featured-subtitle");
  var homeLoadBtn = $("load-products");

  function renderFeatured(products) {
    if (!featuredGrid) return;
    featuredGrid.textContent = "";
    if (!products.length) {
      var empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "No products available right now.";
      featuredGrid.appendChild(empty);
      return;
    }
    products.slice(0, 4).forEach(function (product) {
      featuredGrid.appendChild(makeProductCard(product));
    });
  }

  function renderHomeSearchResults(query, products) {
    if (!searchResultsGrid) return;
    searchResultsGrid.textContent = "";
    searchResultsGrid.hidden = false;
    if (featuredGrid) featuredGrid.hidden = true;
    if (featuredHeading) featuredHeading.textContent = 'Search results for "' + query + '"';
    if (featuredSubtitle) {
      featuredSubtitle.textContent = products.length
        ? products.length + " matching product" + (products.length === 1 ? "" : "s")
        : "No products matched your search.";
    }
    if (!products.length) {
      var empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "Try a broader term such as router, security, or laptop.";
      searchResultsGrid.appendChild(empty);
      return;
    }
    products.forEach(function (product) {
      searchResultsGrid.appendChild(makeProductCard(product));
    });
  }

  function resetHomeFeatured() {
    if (featuredGrid) featuredGrid.hidden = false;
    if (searchResultsGrid) {
      searchResultsGrid.hidden = true;
      searchResultsGrid.textContent = "";
    }
    if (featuredHeading) featuredHeading.textContent = "Featured products";
    if (featuredSubtitle) featuredSubtitle.textContent = "A quick look at what the lab store sells.";
  }

  if (homeLoadBtn && featuredGrid) {
    homeLoadBtn.addEventListener("click", function () {
      homeLoadBtn.disabled = true;
      fetchJson("/api/products")
        .then(function (data) {
          setOutput(data);
          resetHomeFeatured();
          renderFeatured(data.items || []);
        })
        .catch(function (err) {
          setOutput({ ok: false, error: String(err.message || err) });
        })
        .finally(function () {
          homeLoadBtn.disabled = false;
        });
    });
  }

  if (homeSearchForm && featuredGrid) {
    homeSearchForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var input = $("search-input");
      var query = input ? input.value.trim() : "";
      fetchJson("/api/search?q=" + encodeURIComponent(query))
        .then(function (data) {
          setOutput(data);
          renderHomeSearchResults(query || "all", data.results || []);
        })
        .catch(function (err) {
          setOutput({ ok: false, error: String(err.message || err) });
        });
    });
  }

  // Initial featured render on the home page.
  if (featuredGrid) {
    fetchJson("/api/products")
      .then(function (data) {
        renderFeatured(data.items || []);
      })
      .catch(function () {
        featuredGrid.textContent = "";
        var fallback = document.createElement("p");
        fallback.className = "muted";
        fallback.textContent = "Products are temporarily unavailable. Try refreshing.";
        featuredGrid.appendChild(fallback);
      });
  }

  // ------------------------------------------------------------------
  // Catalog page
  // ------------------------------------------------------------------
  var productGrid = $("product-grid");
  var categoryFilter = $("category-filter");
  var sortOrder = $("sort-order");
  var catalogSearchForm = $("catalog-search-form");
  var catalogSearchInput = $("catalog-search");
  var catalogEmpty = $("catalog-empty");
  var resultCount = $("result-count");
  var resetFiltersBtn = $("reset-filters");
  var catalogLoadBtn = $("load-products");

  var catalogState = {
    query: "",
    searchIds: null,
    category: "all",
  };

  function applyCatalogFilters() {
    if (!productGrid) return;
    var cards = Array.prototype.slice.call(productGrid.querySelectorAll(".card"));
    var visible = 0;
    cards.forEach(function (card) {
      var cardCategory = card.getAttribute("data-category") || "";
      var cardId = card.getAttribute("data-id") || "";
      var matchesCategory =
        catalogState.category === "all" || cardCategory === catalogState.category;
      var matchesSearch = catalogState.searchIds === null || catalogState.searchIds.indexOf(cardId) !== -1;
      var show = matchesCategory && matchesSearch;
      card.style.display = show ? "" : "none";
      if (show) visible += 1;
    });
    if (catalogEmpty) catalogEmpty.hidden = visible !== 0;
    if (resultCount) {
      resultCount.textContent = visible + " product" + (visible === 1 ? "" : "s");
    }
  }

  function sortCatalogCards() {
    if (!productGrid || !sortOrder) return;
    var mode = sortOrder.value;
    var cards = Array.prototype.slice.call(productGrid.querySelectorAll(".card"));
    cards.sort(function (a, b) {
      if (mode === "name") {
        return (a.getAttribute("data-name") || "").localeCompare(b.getAttribute("data-name") || "");
      }
      if (mode === "price-asc") {
        return Number(a.getAttribute("data-price")) - Number(b.getAttribute("data-price"));
      }
      if (mode === "price-desc") {
        return Number(b.getAttribute("data-price")) - Number(a.getAttribute("data-price"));
      }
      return (a.getAttribute("data-id") || "").localeCompare(b.getAttribute("data-id") || "");
    });
    cards.forEach(function (card) {
      productGrid.appendChild(card);
    });
  }

  function refreshCatalogGrid() {
    if (!productGrid) return Promise.resolve();
    return fetchJson("/api/products").then(function (data) {
      setOutput(data);
      productGrid.textContent = "";
      (data.items || []).forEach(function (product) {
        productGrid.appendChild(makeProductCard(product));
      });
      sortCatalogCards();
      applyCatalogFilters();
    });
  }

  if (productGrid) {
    var initialCategory = new URLSearchParams(window.location.search).get("category");
    if (initialCategory && categoryFilter) {
      var hasOption = Array.prototype.some.call(categoryFilter.options, function (option) {
        return option.value === initialCategory;
      });
      if (hasOption) {
        categoryFilter.value = initialCategory;
        catalogState.category = initialCategory;
      }
    }
    applyCatalogFilters();

    if (categoryFilter) {
      categoryFilter.addEventListener("change", function () {
        catalogState.category = categoryFilter.value || "all";
        applyCatalogFilters();
      });
    }

    if (sortOrder) {
      sortOrder.addEventListener("change", function () {
        sortCatalogCards();
        applyCatalogFilters();
      });
    }

    if (catalogSearchForm && catalogSearchInput) {
      catalogSearchForm.addEventListener("submit", function (event) {
        event.preventDefault();
        var query = catalogSearchInput.value.trim();
        if (!query) {
          catalogState.query = "";
          catalogState.searchIds = null;
          applyCatalogFilters();
          return;
        }
        fetchJson("/api/search?q=" + encodeURIComponent(query))
          .then(function (data) {
            setOutput(data);
            catalogState.query = query;
            catalogState.searchIds = (data.results || []).map(function (item) {
              return item.id;
            });
            applyCatalogFilters();
          })
          .catch(function (err) {
            setOutput({ ok: false, error: String(err.message || err) });
          });
      });
    }

    if (catalogLoadBtn) {
      catalogLoadBtn.addEventListener("click", function () {
        catalogLoadBtn.disabled = true;
        refreshCatalogGrid()
          .catch(function (err) {
            setOutput({ ok: false, error: String(err.message || err) });
          })
          .finally(function () {
            catalogLoadBtn.disabled = false;
          });
      });
    }

    if (resetFiltersBtn) {
      resetFiltersBtn.addEventListener("click", function () {
        catalogState.query = "";
        catalogState.searchIds = null;
        catalogState.category = "all";
        if (categoryFilter) categoryFilter.value = "all";
        if (catalogSearchInput) catalogSearchInput.value = "";
        if (sortOrder) {
          sortOrder.value = "featured";
          sortCatalogCards();
        }
        applyCatalogFilters();
      });
    }
  }

  // ------------------------------------------------------------------
  // Product detail page
  // ------------------------------------------------------------------
  var productDetail = $("product-detail");
  var addToCartBtn = $("add-to-cart");
  var productQty = $("product-qty");
  var cartFeedback = $("cart-feedback");
  var currentProduct = null;

  function renderRelatedProducts(products, currentId) {
    var relatedGrid = $("related-products");
    if (!relatedGrid) return;
    relatedGrid.textContent = "";
    products
      .filter(function (item) {
        return item.id !== currentId;
      })
      .slice(0, 3)
      .forEach(function (item) {
        relatedGrid.appendChild(makeProductCard(item, { showAddToCart: false }));
      });
  }

  if (productDetail) {
    var productId = new URLSearchParams(window.location.search).get("id") || "p-1";
    fetchJson("/api/products")
      .then(function (data) {
        var items = data.items || [];
        var item =
          items.find(function (p) {
            return p.id === productId;
          }) || items[0];
        if (!item) {
          var meta = $("product-meta");
          if (meta) meta.textContent = "Product not found.";
          return;
        }
        currentProduct = item;
        var name = $("product-name");
        var meta = $("product-meta");
        var description = $("product-description");
        var category = $("product-category");
        var thumb = $("product-thumb");
        var features = $("product-features");
        if (name) name.textContent = item.name;
        if (meta) meta.textContent = "Category: " + item.category + " — Price: $" + item.price;
        if (description) description.textContent = item.description || item.summary || "";
        if (category) category.textContent = titleCase(item.category);
        if (thumb) {
          thumb.textContent = item.thumb || "FALVEX";
          if (item.accent) thumb.style.setProperty("--thumb-accent", item.accent);
        }
        if (features) {
          features.textContent = "";
          (item.features || []).forEach(function (feature) {
            var li = document.createElement("li");
            li.textContent = feature;
            features.appendChild(li);
          });
        }
        document.title = item.name + " — FALVEX Lab Store";
        setOutput({ ok: true, product: item });
        renderRelatedProducts(items, item.id);
      })
      .catch(function (err) {
        var meta = $("product-meta");
        if (meta) meta.textContent = "Unable to load product information.";
        setOutput({ ok: false, error: String(err.message || err) });
      });
  }

  if (addToCartBtn) {
    addToCartBtn.addEventListener("click", function () {
      if (!currentProduct) {
        if (cartFeedback) cartFeedback.textContent = "Product is still loading. Please try again.";
        return;
      }
      var qty = productQty ? Number(productQty.value) : 1;
      var added = addToCart(currentProduct.id, qty);
      if (cartFeedback) {
        cartFeedback.textContent = "Added " + added + " × " + currentProduct.name + " to your cart.";
      }
    });
  }

  // ------------------------------------------------------------------
  // Login page (simulation only)
  // ------------------------------------------------------------------
  var loginForm = $("login-form");
  if (loginForm) {
    loginForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var userInput = $("login-user");
      var passInput = $("login-pass");
      var status = $("login-status");
      var submit = loginForm.querySelector('button[type="submit"]');
      var user = userInput ? userInput.value.trim() : "";
      var pass = passInput ? passInput.value : "";
      if (submit) submit.disabled = true;
      if (status) {
        status.setAttribute("data-state", "loading");
        status.textContent = "Sending demo sign-in request…";
      }
      fetchJson("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user: user || "demo-user", pass: pass || "demo-not-real" }),
      })
        .then(function (data) {
          setOutput(data);
          if (status) {
            status.setAttribute("data-state", "success");
            status.textContent = data.message || "Demo sign-in simulated.";
          }
        })
        .catch(function (err) {
          setOutput({ ok: false, error: String(err.message || err) });
          if (status) {
            status.setAttribute("data-state", "error");
            status.textContent = "Demo sign-in request failed: " + String(err.message || err);
          }
        })
        .finally(function () {
          if (submit) submit.disabled = false;
        });
    });
  }

  // ------------------------------------------------------------------
  // Checkout page (simulation only)
  // ------------------------------------------------------------------
  var checkoutBtn = $("checkout-btn");
  var checkoutStatus = $("checkout-status");
  var cartSummary = $("cart-summary");
  var cartTotal = $("cart-total");

  function renderCartSummary(catalog) {
    if (!cartSummary) return;
    var cart = readCart();
    cartSummary.textContent = "";
    var byId = {};
    (catalog || []).forEach(function (item) {
      byId[item.id] = item;
    });
    if (!cart.length) {
      var empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent =
        "Your cart is empty. Add a product from the catalog, or place the demo order below.";
      cartSummary.appendChild(empty);
      if (cartTotal) cartTotal.textContent = "$0";
      return;
    }
    var total = 0;
    cart.forEach(function (entry) {
      var product = byId[entry.id];
      var unit = product ? Number(product.price) : 0;
      total += unit * entry.qty;
      var row = document.createElement("div");
      row.className = "cart-row";
      var label = document.createElement("span");
      label.textContent = (product ? product.name : entry.id) + " × " + entry.qty;
      var amount = document.createElement("strong");
      amount.textContent = formatPrice(unit * entry.qty);
      row.appendChild(label);
      row.appendChild(amount);
      cartSummary.appendChild(row);
    });
    if (cartTotal) cartTotal.textContent = formatPrice(total);
  }

  if (checkoutBtn) {
    fetchJson("/api/products")
      .then(function (data) {
        renderCartSummary(data.items || []);
      })
      .catch(function () {
        renderCartSummary([]);
      });

    checkoutBtn.addEventListener("click", function () {
      var cart = readCart();
      var items = cart.length ? cart : [{ id: "p-1", qty: 1 }];
      var totalQty = items.reduce(function (sum, entry) {
        return sum + Number(entry.qty || 0);
      }, 0);
      checkoutBtn.disabled = true;
      if (checkoutStatus) {
        checkoutStatus.setAttribute("data-state", "loading");
        checkoutStatus.textContent = "Placing simulated order…";
      }
      fetchJson("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          item: items[0].id,
          qty: totalQty,
          items: items,
        }),
      })
        .then(function (data) {
          setOutput(data);
          if (checkoutStatus) {
            checkoutStatus.setAttribute("data-state", "success");
            checkoutStatus.textContent =
              "Simulated order " + (data.orderId || "") + " completed. No payment was processed.";
          }
          clearCart();
          renderCartSummary([]);
        })
        .catch(function (err) {
          setOutput({ ok: false, error: String(err.message || err) });
          if (checkoutStatus) {
            checkoutStatus.setAttribute("data-state", "error");
            checkoutStatus.textContent = "Checkout simulation failed: " + String(err.message || err);
          }
        })
        .finally(function () {
          checkoutBtn.disabled = false;
        });
    });
  }
  // ------------------------------------------------------------------
  // Support page (simulation only)
  // ------------------------------------------------------------------
  var supportForm = $("support-form");
  if (supportForm) {
    var supportStatus = $("support-status");
    var setSupportState = function (state, text) {
      if (!supportStatus) return;
      supportStatus.setAttribute("data-state", state);
      supportStatus.textContent = text;
    };
    supportForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var nameInput = $("support-name");
      var emailInput = $("support-email");
      var topicInput = $("support-topic");
      var messageInput = $("support-message");
      var submit = supportForm.querySelector('button[type="submit"]');
      var name = nameInput ? nameInput.value.trim() : "";
      var email = emailInput ? emailInput.value.trim() : "";
      var topic = topicInput ? topicInput.value : "general";
      var message = messageInput ? messageInput.value.trim() : "";
      if (!name) {
        setSupportState("error", "Please enter your name.");
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        setSupportState("error", "Please enter a valid email address.");
        return;
      }
      if (!message) {
        setSupportState("error", "Please enter a message before sending.");
        return;
      }
      if (submit) submit.disabled = true;
      setSupportState("loading", "Sending your support request…");
      fetchJson("/api/support", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name, email: email, topic: topic, message: message }),
      })
        .then(function (data) {
          setOutput(data);
          setSupportState(
            "success",
            "Support request " + (data.ticketId || "") + " received. " + (data.message || "")
          );
        })
        .catch(function (err) {
          setOutput({ ok: false, error: String(err.message || err) });
          setSupportState("error", "Support request failed: " + String(err.message || err));
        })
        .finally(function () {
          if (submit) submit.disabled = false;
        });
    });
  }
})();
