const DEFAULT_ICON_SVG =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#06b6d4" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>`
  );

let state = {
  branding: { brand_mono: "<HomeLab/>", brand_sub: "Dashboard", terminal_user: "admin" },
  categories: [],
  services: [],
  servers: [],
  uptimeKuma: {},
  statuses: {},
  authEnabled: false,
  search: "",
};

let draggedId = null;

function applyBranding(branding) {
  if (!branding) return;
  state.branding = branding;
  document.title = `${branding.brand_mono || ""} ${branding.brand_sub || "Dashboard"}`.trim();
  document.querySelectorAll(".js-brand-mono").forEach((el) => (el.textContent = branding.brand_mono || "<HomeLab/>"));
  document.querySelectorAll(".js-brand-sub").forEach((el) => (el.textContent = branding.brand_sub || "Dashboard"));
  const lockPrompt = document.querySelector(".js-lock-prompt");
  if (lockPrompt) lockPrompt.textContent = `$ ssh ${branding.terminal_user || "admin"}@host --auth`;
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  if (res.status === 401) {
    showLockScreen();
    throw new Error("Unauthorized");
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || "Request failed");
  }
  return res.json();
}

function showLockScreen() {
  document.getElementById("lock-screen").classList.remove("hidden");
  document.getElementById("app-shell").classList.add("hidden");
}

function showAppShell() {
  document.getElementById("lock-screen").classList.add("hidden");
  document.getElementById("app-shell").classList.remove("hidden");
}

async function init() {
  const auth = await fetch("/api/auth/status").then((r) => r.json());
  state.authEnabled = auth.auth_enabled;
  applyBranding(auth.branding);
  if (!auth.authenticated) {
    showLockScreen();
    return;
  }
  showAppShell();
  await refreshAll();
  setInterval(loadHostsTelemetry, 20000);
  setInterval(loadStatuses, 45000);
}

async function refreshAll() {
  const dash = await api("/api/dashboard");
  applyBranding(dash.branding);
  state.categories = dash.categories;
  state.services = dash.services;
  state.servers = dash.servers;
  state.uptimeKuma = dash.uptime_kuma;
  state.authEnabled = dash.auth_enabled;
  renderCategories();
  renderServicesManager();
  loadHostsTelemetry();
  loadStatuses();
}

async function loadHostsTelemetry() {
  try {
    const res = await api("/api/telemetry/hosts");
    renderHosts(res.hosts || []);
  } catch {}
}

async function loadStatuses() {
  try {
    const res = await api("/api/status");
    state.statuses = res.statuses || {};
    document.querySelectorAll("[data-status-id]").forEach((el) => {
      const st = state.statuses[el.dataset.statusId] || "unknown";
      el.className = `status-dot ${st}`;
      el.title = `Status: ${st}`;
    });
  } catch {}
}

function renderHosts(hosts) {
  const strip = document.getElementById("hosts-strip");
  const user = state.branding.terminal_user || "admin";
  strip.innerHTML = hosts
    .map((h) => {
      const m = h.metrics || {};
      const d = h.docker;
      const bars = [];
      if (m.cpu_pct != null) bars.push(metricBar("CPU", `${m.cpu_pct}%`, m.cpu_pct));
      if (m.ram_pct != null) {
        const detail = m.ram_total_gb ? `${m.ram_pct}% (${m.ram_used_gb}/${m.ram_total_gb} GB)` : `${m.ram_pct}%`;
        bars.push(metricBar("RAM", detail, m.ram_pct));
      }
      if (m.disk_pct != null) bars.push(metricBar("Disk", `${m.disk_pct}%`, m.disk_pct));
      if (d && d.available) {
        const pct = d.total ? Math.round((d.running / d.total) * 100) : 0;
        bars.push(metricBar("Docker", `${d.running}/${d.total} running`, pct));
      }
      return `
      <div class="host-card">
        <div class="host-header">
          <div class="host-prompt">${escapeHtml(user)}@${escapeHtml(h.name)} <span class="host-ip">(${escapeHtml(h.ip)})</span></div>
          <span class="status-dot ${h.online ? "online" : "offline"}"></span>
        </div>
        <div class="host-sub">$ ${escapeHtml(h.os || h.mode)}${m.uptime ? ` • up ${escapeHtml(m.uptime)}` : ""}</div>
        <div class="metrics-grid">${bars.join("") || `<div class="muted">Host reachable (${h.online ? "online" : "offline"})</div>`}</div>
      </div>`;
    })
    .join("");
}

function metricBar(label, valueText, pct) {
  const clamped = Math.max(0, Math.min(100, pct || 0));
  return `
    <div>
      <div class="metric-label"><span>${label}</span><strong>${valueText}</strong></div>
      <div class="bar-track"><div class="bar-fill" style="width:${clamped}%"></div></div>
    </div>`;
}

function matchesServiceSearch(s, q) {
  if (!q) return true;
  return (
    (s.name || "").toLowerCase().includes(q) ||
    (s.role || "").toLowerCase().includes(q) ||
    (s.public_url || "").toLowerCase().includes(q) ||
    (s.local_url || "").toLowerCase().includes(q)
  );
}

function renderCategories() {
  const container = document.getElementById("categories-container");
  const q = state.search.trim().toLowerCase();
  const knownCatIds = new Set(state.categories.map((c) => c.id));

  const blocks = state.categories.map((cat) => {
    const catServices = state.services.filter(
      (s) => s.category_id === cat.id && matchesServiceSearch(s, q)
    );

    const isCollapsed = cat.collapsed && !q;
    const cardsHtml = catServices.map((s) => renderServiceCard(s)).join("");

    return `
      <div class="category-block" data-cat-id="${escapeHtml(cat.id)}">
        <div class="category-header" onclick="toggleCategory('${escapeHtml(cat.id)}')">
          <div class="category-title-wrap">
            <span>${isCollapsed ? "▸" : "▾"}</span>
            <span>${escapeHtml(cat.name)}</span>
            <span class="cat-count">${catServices.length}</span>
          </div>
        </div>
        <div class="services-grid ${isCollapsed ? "collapsed" : ""}">
          ${cardsHtml}
        </div>
      </div>`;
  });

  const orphanServices = state.services.filter(
    (s) => !knownCatIds.has(s.category_id) && matchesServiceSearch(s, q)
  );
  if (orphanServices.length > 0) {
    blocks.push(`
      <div class="category-block" data-cat-id="__uncategorized__">
        <div class="category-header">
          <div class="category-title-wrap">
            <span>▾</span>
            <span>Uncategorized</span>
            <span class="cat-count">${orphanServices.length}</span>
          </div>
        </div>
        <div class="services-grid">
          ${orphanServices.map((s) => renderServiceCard(s)).join("")}
        </div>
      </div>`);
  }

  container.innerHTML = blocks.join("");

  updateToggleAllButton();
}

function updateToggleAllButton() {
  const btn = document.getElementById("btn-toggle-all");
  if (!btn) return;
  if (state.categories.length === 0) {
    btn.classList.add("hidden");
    return;
  }
  btn.classList.remove("hidden");
  const allCollapsed = state.categories.every((c) => Boolean(c.collapsed));
  btn.textContent = allCollapsed ? "Expand All" : "Collapse All";
}

async function toggleAllCategories() {
  if (state.categories.length === 0) return;
  const allCollapsed = state.categories.every((c) => Boolean(c.collapsed));
  const nextCollapsed = !allCollapsed;
  state.categories.forEach((c) => {
    c.collapsed = nextCollapsed;
  });
  renderCategories();
  try {
    await api("/api/categories/collapse-all", {
      method: "POST",
      body: JSON.stringify({ collapsed: nextCollapsed }),
    });
  } catch (err) {
    alert(err.message);
    await refreshAll();
  }
}

function renderServiceCard(s) {
  const st = state.statuses[s.id] || "unknown";
  const primaryId = state.servers[0]?.id;
  const hostObj = state.servers.find((srv) => srv.id === s.host_id);
  const hostLabel = hostObj ? hostObj.name : s.host_id;
  const iconSrc = s.icon_url || DEFAULT_ICON_SVG;

  return `
  <div class="service-card" data-svc-id="${escapeHtml(s.id)}" data-cat-id="${escapeHtml(s.category_id)}">
    <div class="card-top">
      <div class="card-identity">
        <img class="svc-icon" src="${escapeHtml(iconSrc)}" alt="" onerror="this.onerror=null;this.src='${DEFAULT_ICON_SVG}';" />
        <div style="min-width:0">
          <div class="svc-name">${escapeHtml(s.name)}</div>
          <div class="svc-role">${escapeHtml(s.role || s.type)}</div>
        </div>
      </div>
      <div class="card-indicators">
        ${
          s.type === "container" && s.container_name
            ? `<button type="button" class="icon-btn" title="Docker Container Telemetry" data-action="telemetry" data-host-id="${escapeHtml(s.host_id)}" data-container-name="${escapeHtml(s.container_name)}" data-svc-name="${escapeHtml(s.name)}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>
               </button>`
            : ""
        }
        <div class="card-actions">
          <button type="button" class="icon-btn" title="Edit Service" data-action="edit" data-svc-id="${escapeHtml(s.id)}">✎</button>
          <button type="button" class="icon-btn danger" title="Remove Service" data-action="delete" data-svc-id="${escapeHtml(s.id)}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
          </button>
        </div>
        <span class="status-dot ${st}" data-status-id="${escapeHtml(s.id)}" title="Status: ${st}"></span>
      </div>
    </div>
    <div class="card-links">
      <div class="pill-group">
        ${s.public_url ? `<a class="link-pill public" href="${escapeHtml(s.public_url)}" target="_blank" rel="noopener">Public</a>` : ""}
        ${s.local_url ? `<a class="link-pill" href="${escapeHtml(s.local_url)}" target="_blank" rel="noopener">Local IP</a>` : ""}
      </div>
      ${primaryId && s.host_id !== primaryId ? `<span class="host-badge">${escapeHtml(hostLabel)}</span>` : ""}
    </div>
  </div>`;
}

function attachDragHandlers() {
  document.querySelectorAll(".manage-svc-row").forEach((row) => {
    row.addEventListener("dragstart", (e) => {
      draggedId = row.dataset.svcId;
      row.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
    });
    row.addEventListener("dragend", () => {
      row.classList.remove("dragging");
      document.querySelectorAll(".drag-over, .drag-over-list").forEach((el) => el.classList.remove("drag-over", "drag-over-list"));
    });
    row.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (row.dataset.svcId !== draggedId) row.classList.add("drag-over");
    });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      row.classList.remove("drag-over");
      const targetId = row.dataset.svcId;
      if (!draggedId || draggedId === targetId) return;
      await moveServiceOrder(draggedId, targetId, row.dataset.catId);
    });
  });

  document.querySelectorAll("[data-drop-cat]").forEach((list) => {
    list.addEventListener("dragover", (e) => {
      e.preventDefault();
      list.classList.add("drag-over-list");
    });
    list.addEventListener("dragleave", (e) => {
      if (e.target === list) list.classList.remove("drag-over-list");
    });
    list.addEventListener("drop", async (e) => {
      if (!draggedId) return;
      e.preventDefault();
      list.classList.remove("drag-over-list");
      await moveServiceOrder(draggedId, null, list.dataset.dropCat);
    });
  });
}

async function moveServiceStep(serviceId, direction) {
  const idx = state.services.findIndex((s) => s.id === serviceId);
  if (idx === -1) return;
  const svc = state.services[idx];
  const siblings = state.services.filter((s) => s.category_id === svc.category_id);
  const pos = siblings.findIndex((s) => s.id === serviceId);
  const swapWith = siblings[pos + direction];
  if (!swapWith) return;
  const targetIdx = state.services.findIndex((s) => s.id === swapWith.id);
  [state.services[idx], state.services[targetIdx]] = [state.services[targetIdx], state.services[idx]];
  renderCategories();
  renderServicesManager();
  await api("/api/services/reorder", {
    method: "POST",
    body: JSON.stringify({
      services: state.services.map((s) => ({ id: s.id, category_id: s.category_id })),
    }),
  });
}

async function moveServiceOrder(sourceId, targetId, targetCatId) {
  const idx = state.services.findIndex((s) => s.id === sourceId);
  if (idx === -1) return;
  const [moved] = state.services.splice(idx, 1);
  moved.category_id = targetCatId;
  if (targetId) {
    const tIdx = state.services.findIndex((s) => s.id === targetId);
    state.services.splice(tIdx >= 0 ? tIdx : state.services.length, 0, moved);
  } else {
    state.services.push(moved);
  }
  renderCategories();
  renderServicesManager();
  await api("/api/services/reorder", {
    method: "POST",
    body: JSON.stringify({
      services: state.services.map((s) => ({ id: s.id, category_id: s.category_id })),
    }),
  });
}

async function toggleCategory(catId) {
  const cat = state.categories.find((c) => c.id === catId);
  if (!cat) return;
  cat.collapsed = !cat.collapsed;
  renderCategories();
  await api(`/api/categories/${catId}/toggle`, { method: "POST" });
}

async function deleteCategory(catId) {
  await api(`/api/categories/${catId}`, { method: "DELETE" });
  await refreshAll();
}

function populateServiceSelects() {
  document.getElementById("svc-category").innerHTML = state.categories
    .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
    .join("");
  document.getElementById("svc-host").innerHTML = state.servers
    .map((s) => `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml(s.ip)})</option>`)
    .join("");
}

function setSelectValueOrDefault(selectEl, value) {
  const hasOption = Array.from(selectEl.options).some((opt) => opt.value === value);
  if (hasOption) {
    selectEl.value = value;
  } else if (selectEl.options.length > 0) {
    selectEl.selectedIndex = 0;
  }
}

function openAddService() {
  populateServiceSelects();
  document.getElementById("service-modal-title").textContent = "Add Service";
  document.getElementById("svc-id").value = "";
  document.getElementById("svc-name").value = "";
  document.getElementById("svc-role").value = "";
  document.getElementById("svc-type").value = "container";
  document.getElementById("svc-container").value = "";
  document.getElementById("svc-public-url").value = "";
  document.getElementById("svc-local-url").value = "";
  document.getElementById("svc-homepage-url").value = "";
  document.getElementById("svc-icon-url").value = "";
  document.getElementById("svc-icon-preview").src = DEFAULT_ICON_SVG;
  document.getElementById("btn-delete-service").classList.add("hidden");
  document.getElementById("service-modal").classList.remove("hidden");
}

function openEditService(id) {
  const s = state.services.find((x) => x.id === id);
  if (!s) return;
  populateServiceSelects();
  document.getElementById("service-modal-title").textContent = `Edit ${s.name}`;
  document.getElementById("svc-id").value = s.id;
  document.getElementById("svc-name").value = s.name || "";
  document.getElementById("svc-role").value = s.role || "";
  setSelectValueOrDefault(document.getElementById("svc-category"), s.category_id || "");
  setSelectValueOrDefault(document.getElementById("svc-type"), s.type || "container");
  setSelectValueOrDefault(document.getElementById("svc-host"), s.host_id || state.servers[0]?.id || "");
  document.getElementById("svc-container").value = s.container_name || "";
  document.getElementById("svc-public-url").value = s.public_url || "";
  document.getElementById("svc-local-url").value = s.local_url || "";
  document.getElementById("svc-homepage-url").value = s.homepage_url || "";
  document.getElementById("svc-icon-url").value = s.icon_url || "";
  document.getElementById("svc-icon-preview").src = s.icon_url || DEFAULT_ICON_SVG;
  document.getElementById("btn-delete-service").classList.remove("hidden");
  document.getElementById("service-modal").classList.remove("hidden");
}

async function deleteServiceById(id) {
  if (!id) return;
  const s = state.services.find((x) => x.id === id);
  const label = s ? `"${s.name}"` : "this service";
  if (!confirm(`Remove ${label}?`)) return;
  try {
    await api(`/api/services/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (document.getElementById("svc-id").value === id) {
      document.getElementById("service-modal").classList.add("hidden");
    }
    await refreshAll();
  } catch (err) {
    alert(err.message);
  }
}

async function openTelemetry(hostId, containerName, displayName) {
  const modal = document.getElementById("telemetry-modal");
  const title = document.getElementById("telemetry-title");
  const body = document.getElementById("telemetry-body");
  title.textContent = `Container Telemetry: ${displayName}`;
  body.innerHTML = `<p class="muted">Querying Docker Engine on ${escapeHtml(hostId)}...</p>`;
  modal.classList.remove("hidden");
  try {
    const t = await api(`/api/telemetry/container/${encodeURIComponent(hostId)}/${encodeURIComponent(containerName)}`);
    body.innerHTML = `
      <div class="telemetry-kv">
        <div class="k">Container</div><div class="v">${escapeHtml(t.name)} (${escapeHtml(t.id)})</div>
        <div class="k">Host</div><div class="v">${escapeHtml(t.host)}</div>
        <div class="k">Image</div><div class="v">${escapeHtml(t.image)}</div>
        <div class="k">State</div><div class="v">${escapeHtml(t.state)}${t.health ? ` (${escapeHtml(t.health)})` : ""}</div>
        <div class="k">Status</div><div class="v">${escapeHtml(t.status_text)}</div>
        <div class="k">CPU</div><div class="v">${t.cpu_pct}%</div>
        <div class="k">Memory</div><div class="v">${t.mem_used_mb} MB / ${t.mem_limit_mb} MB (${t.mem_pct}%)</div>
        <div class="k">Network I/O</div><div class="v">RX ${t.net_rx_mb} MB | TX ${t.net_tx_mb} MB</div>
        <div class="k">Restarts</div><div class="v">${t.restart_count}</div>
      </div>`;
  } catch (err) {
    body.innerHTML = `<p class="error-text">${escapeHtml(err.message)}</p>`;
  }
}

function updateConfirmPasswordVisibility() {
  const enabled = document.getElementById("auth-enabled").checked;
  const wrap = document.getElementById("auth-password-confirm-wrap");
  if (wrap) wrap.classList.toggle("hidden", !enabled);
}

function openSettings() {
  document.getElementById("auth-enabled").checked = state.authEnabled;
  document.getElementById("auth-password").value = "";
  document.getElementById("auth-password-confirm").value = "";
  document.getElementById("security-error").classList.add("hidden");
  document.getElementById("security-error").textContent = "";
  updateConfirmPasswordVisibility();
  document.getElementById("kuma-enabled").checked = Boolean(state.uptimeKuma.enabled);
  document.getElementById("kuma-url").value = state.uptimeKuma.url || "";
  document.getElementById("kuma-slug").value = state.uptimeKuma.status_slug || "";
  renderServicesManager();
  renderServersList();
  document.getElementById("settings-modal").classList.remove("hidden");
}

function renderServicesManager() {
  const listEl = document.getElementById("services-manage-list");
  if (!listEl) return;
  const knownCatIds = new Set(state.categories.map((c) => c.id));

  const renderRow = (s, idx, total) => {
    const urlSummary = s.public_url || s.local_url || "No URL";
    return `
      <div class="manage-svc-row" draggable="true" data-svc-id="${escapeHtml(s.id)}" data-cat-id="${escapeHtml(s.category_id)}">
        <div class="manage-svc-left">
          <span class="drag-handle" title="Drag to reorder">⋮⋮</span>
          <div class="service-manage-meta">
            <div><strong>${escapeHtml(s.name)}</strong></div>
            <div class="service-manage-sub">${escapeHtml(urlSummary)}</div>
          </div>
        </div>
        <div class="service-manage-actions">
          <button type="button" class="icon-btn" title="Move up" data-action="move-up" data-svc-id="${escapeHtml(s.id)}" ${idx === 0 ? "disabled" : ""}>↑</button>
          <button type="button" class="icon-btn" title="Move down" data-action="move-down" data-svc-id="${escapeHtml(s.id)}" ${idx === total - 1 ? "disabled" : ""}>↓</button>
          <button type="button" class="btn btn-sm btn-ghost" data-action="edit" data-svc-id="${escapeHtml(s.id)}">Edit</button>
          <button type="button" class="btn btn-sm btn-danger" data-action="delete" data-svc-id="${escapeHtml(s.id)}">Remove</button>
        </div>
      </div>`;
  };

  const groups = state.categories.map((cat) => {
    const catServices = state.services.filter((s) => s.category_id === cat.id);
    const rowsHtml = catServices.map((s, i) => renderRow(s, i, catServices.length)).join("");
    return `
      <div class="manage-cat-group">
        <div class="manage-cat-header">
          <div class="manage-cat-title">
            <span>${escapeHtml(cat.name)}</span>
            <span class="cat-count">${catServices.length}</span>
          </div>
          ${
            catServices.length === 0
              ? `<button type="button" class="btn btn-sm btn-danger" onclick="deleteCategory('${escapeHtml(cat.id)}')">Remove Empty</button>`
              : ""
          }
        </div>
        <div class="manage-cat-list" data-drop-cat="${escapeHtml(cat.id)}">
          ${rowsHtml || `<div class="muted" style="padding:0.25rem 0.35rem">Drop services here</div>`}
        </div>
      </div>`;
  });

  const orphanServices = state.services.filter((s) => !knownCatIds.has(s.category_id));
  if (orphanServices.length > 0) {
    groups.push(`
      <div class="manage-cat-group">
        <div class="manage-cat-header">
          <div class="manage-cat-title">
            <span>Uncategorized</span>
            <span class="cat-count">${orphanServices.length}</span>
          </div>
        </div>
        <div class="manage-cat-list">
          ${orphanServices.map((s, i) => renderRow(s, i, orphanServices.length)).join("")}
        </div>
      </div>`);
  }

  listEl.innerHTML = groups.join("") || `<div class="muted">No categories or services added yet.</div>`;
  attachDragHandlers();
}

function renderServersList() {
  document.getElementById("servers-list").innerHTML = state.servers
    .map(
      (s, idx) => `
    <div class="server-row">
      <div class="service-manage-meta">
        <div><strong>${escapeHtml(s.name)}</strong> (${escapeHtml(s.ip)}) ${idx === 0 ? `<span class="host-badge">Primary</span>` : ""}</div>
        <div class="service-manage-sub">${escapeHtml(s.os || "")}${s.os ? " • " : ""}${escapeHtml(s.mode)}${s.docker_url || s.glances_url ? ` • ${escapeHtml(s.docker_url || s.glances_url)}` : ""}</div>
      </div>
      <div class="service-manage-actions">
        <button type="button" class="btn btn-sm btn-ghost" onclick="editServer('${escapeHtml(s.id)}')">Edit</button>
        ${
          idx > 0
            ? `<button type="button" class="btn btn-sm btn-danger" onclick="removeServer('${escapeHtml(s.id)}')">Remove</button>`
            : ""
        }
      </div>
    </div>`
    )
    .join("");
}

function editServer(id) {
  const srv = state.servers.find((s) => s.id === id);
  if (!srv) return;
  document.getElementById("srv-id").value = srv.id;
  document.getElementById("srv-name").value = srv.name || "";
  document.getElementById("srv-ip").value = srv.ip || "";
  document.getElementById("srv-os").value = srv.os || "";
  setSelectValueOrDefault(document.getElementById("srv-mode"), srv.mode || "remote_docker");
  document.getElementById("srv-url").value = srv.mode === "glances" ? srv.glances_url || "" : srv.docker_url || "";
  document.getElementById("server-form-title").textContent = `Edit Server: ${srv.name}`;
  document.getElementById("btn-save-server").textContent = "Save Server";
  document.getElementById("btn-cancel-server-edit").classList.remove("hidden");
  document.getElementById("server-form").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function resetServerForm() {
  document.getElementById("server-form").reset();
  document.getElementById("srv-id").value = "";
  document.getElementById("server-form-title").textContent = "Add Server / Docker Host";
  document.getElementById("btn-save-server").textContent = "Add Server";
  document.getElementById("btn-cancel-server-edit").classList.add("hidden");
}

async function removeServer(id) {
  await api(`/api/servers/${id}`, { method: "DELETE" });
  await refreshAll();
  renderServersList();
}

document.getElementById("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pw = document.getElementById("login-password").value;
  const errEl = document.getElementById("login-error");
  errEl.classList.add("hidden");
  try {
    await api("/api/auth/login", { method: "POST", body: JSON.stringify({ password: pw }) });
    showAppShell();
    await refreshAll();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  }
});

function updateSearchClearUI() {
  const input = document.getElementById("search-input");
  const clearBtn = document.getElementById("search-clear");
  const kbd = document.getElementById("search-kbd");
  const hasValue = Boolean(input && input.value.length > 0);
  if (clearBtn) clearBtn.classList.toggle("hidden", !hasValue);
  if (kbd) kbd.classList.toggle("hidden", hasValue);
}

document.getElementById("search-input").addEventListener("input", (e) => {
  state.search = e.target.value;
  updateSearchClearUI();
  renderCategories();
});

document.getElementById("search-clear").addEventListener("click", () => {
  const input = document.getElementById("search-input");
  input.value = "";
  state.search = "";
  updateSearchClearUI();
  renderCategories();
  input.focus();
});

document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    document.getElementById("search-input").focus();
  }
});

document.getElementById("btn-toggle-all").addEventListener("click", toggleAllCategories);
document.getElementById("btn-add-service").addEventListener("click", openAddService);
document.getElementById("btn-settings").addEventListener("click", openSettings);
document.getElementById("auth-enabled").addEventListener("change", () => {
  updateConfirmPasswordVisibility();
  const errEl = document.getElementById("security-error");
  errEl.classList.add("hidden");
  errEl.textContent = "";
});

document.getElementById("btn-settings-add-category").addEventListener("click", async () => {
  const name = prompt("New category name:");
  if (!name || !name.trim()) return;
  await api("/api/categories", { method: "POST", body: JSON.stringify({ name }) });
  await refreshAll();
});

document.getElementById("btn-pull-icon").addEventListener("click", async () => {
  const btn = document.getElementById("btn-pull-icon");
  const name = document.getElementById("svc-name").value.trim();
  const homepage_url = document.getElementById("svc-homepage-url").value.trim();
  if (!name && !homepage_url) return alert("Enter a service name or project URL first.");
  btn.textContent = "Pulling...";
  try {
    const res = await api("/api/icons/resolve", {
      method: "POST",
      body: JSON.stringify({ name: name || "service", homepage_url }),
    });
    if (res.icon_url) {
      document.getElementById("svc-icon-url").value = res.icon_url;
      document.getElementById("svc-icon-preview").src = res.icon_url;
    } else {
      alert("No official icon found; keeping default icon.");
    }
  } finally {
    btn.textContent = "Pull Icon";
  }
});

document.getElementById("svc-icon-url").addEventListener("input", (e) => {
  document.getElementById("svc-icon-preview").src = e.target.value || DEFAULT_ICON_SVG;
});

document.getElementById("service-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("svc-id").value;
  const payload = {
    name: document.getElementById("svc-name").value.trim(),
    role: document.getElementById("svc-role").value.trim(),
    category_id: document.getElementById("svc-category").value,
    type: document.getElementById("svc-type").value,
    host_id: document.getElementById("svc-host").value,
    container_name: document.getElementById("svc-container").value.trim(),
    public_url: document.getElementById("svc-public-url").value.trim(),
    local_url: document.getElementById("svc-local-url").value.trim(),
    homepage_url: document.getElementById("svc-homepage-url").value.trim(),
    icon_url: document.getElementById("svc-icon-url").value.trim(),
  };
  try {
    if (id) {
      await api(`/api/services/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(payload) });
    } else {
      await api("/api/services", { method: "POST", body: JSON.stringify(payload) });
    }
    document.getElementById("service-modal").classList.add("hidden");
    await refreshAll();
  } catch (err) {
    alert(err.message);
  }
});

document.getElementById("btn-delete-service").addEventListener("click", async () => {
  const id = document.getElementById("svc-id").value;
  await deleteServiceById(id);
});

function handleServiceActionClick(e) {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  e.stopPropagation();
  const action = btn.dataset.action;
  if (action === "edit") {
    openEditService(btn.dataset.svcId);
  } else if (action === "delete") {
    deleteServiceById(btn.dataset.svcId);
  } else if (action === "move-up") {
    moveServiceStep(btn.dataset.svcId, -1);
  } else if (action === "move-down") {
    moveServiceStep(btn.dataset.svcId, 1);
  } else if (action === "telemetry") {
    openTelemetry(btn.dataset.hostId, btn.dataset.containerName, btn.dataset.svcName);
  }
}

document.getElementById("categories-container").addEventListener("click", handleServiceActionClick);
document.getElementById("services-manage-list").addEventListener("click", handleServiceActionClick);
document.getElementById("btn-settings-add-service").addEventListener("click", openAddService);

document.getElementById("security-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const enabled = document.getElementById("auth-enabled").checked;
  const newPassword = document.getElementById("auth-password").value;
  const confirmPassword = document.getElementById("auth-password-confirm").value;
  const errEl = document.getElementById("security-error");
  errEl.classList.add("hidden");
  errEl.textContent = "";

  if (enabled && (newPassword || confirmPassword) && newPassword !== confirmPassword) {
    errEl.textContent = "Passwords do not match.";
    errEl.classList.remove("hidden");
    return;
  }

  try {
    await api("/api/auth/password", {
      method: "POST",
      body: JSON.stringify({
        enabled,
        new_password: newPassword || null,
        confirm_password: enabled && (newPassword || confirmPassword) ? confirmPassword : null,
      }),
    });
    document.getElementById("settings-modal").classList.add("hidden");
    await refreshAll();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  }
});

document.getElementById("btn-cancel-server-edit").addEventListener("click", resetServerForm);

document.getElementById("server-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("srv-id").value || undefined;
  const existing = id ? state.servers.find((s) => s.id === id) : null;
  const mode = document.getElementById("srv-mode").value;
  const url = document.getElementById("srv-url").value.trim();
  await api("/api/servers", {
    method: "POST",
    body: JSON.stringify({
      id,
      name: document.getElementById("srv-name").value.trim(),
      ip: document.getElementById("srv-ip").value.trim(),
      os: document.getElementById("srv-os").value.trim() || "Linux / Docker",
      mode,
      docker_url: mode === "remote_docker" || mode === "local_docker" ? url : "",
      glances_url: mode === "glances" ? url : "",
      ping_port: existing?.ping_port || 80,
    }),
  });
  resetServerForm();
  await refreshAll();
  renderServersList();
});

document.getElementById("kuma-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  await api("/api/settings/uptime-kuma", {
    method: "POST",
    body: JSON.stringify({
      enabled: document.getElementById("kuma-enabled").checked,
      url: document.getElementById("kuma-url").value.trim(),
      status_slug: document.getElementById("kuma-slug").value.trim(),
    }),
  });
  document.getElementById("settings-modal").classList.add("hidden");
  await loadStatuses();
});

document.querySelectorAll("[data-close]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById(btn.dataset.close).classList.add("hidden");
  });
});

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById(tab.dataset.tab).classList.add("active");
  });
});

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

init();
