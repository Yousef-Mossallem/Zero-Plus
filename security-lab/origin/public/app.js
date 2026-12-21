(function () {
  async function fetchJson(url, opts) {
    const res = await fetch(url, opts);
    return res.json();
  }

  const loadBtn = document.getElementById("load-products");
  if (loadBtn) {
    loadBtn.addEventListener("click", async () => {
      const data = await fetchJson("/api/products");
      const out = document.getElementById("output");
      if (out) out.textContent = JSON.stringify(data, null, 2);
    });
  }

  const searchForm = document.getElementById("search-form");
  if (searchForm) {
    searchForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const q = document.getElementById("search-input").value;
      const data = await fetchJson("/api/search?q=" + encodeURIComponent(q));
      const out = document.getElementById("output");
      if (out) out.textContent = JSON.stringify(data, null, 2);
    });
  }

  const loginForm = document.getElementById("login-form");
  if (loginForm) {
    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const user = document.getElementById("login-user").value;
      const data = await fetchJson("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user, pass: "demo-not-real" }),
      });
      const out = document.getElementById("output");
      if (out) out.textContent = JSON.stringify(data, null, 2);
    });
  }

  const checkoutBtn = document.getElementById("checkout-btn");
  if (checkoutBtn) {
    checkoutBtn.addEventListener("click", async () => {
      const data = await fetchJson("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ item: "p-1", qty: 1 }),
      });
      const out = document.getElementById("output");
      if (out) out.textContent = JSON.stringify(data, null, 2);
    });
  }
})();
