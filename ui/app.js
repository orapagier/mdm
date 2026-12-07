"use strict";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

/* `$`, `bytes`, `rate`, `duration` and `eta` come from format.js. */

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */

let snapshot = { downloads: [], globalSpeed: 0, active: 0, queued: 0 };
let filter = { kind: "all", value: null };
let settings = null;
let search = "";

/* Set by wireBatchDialog. The window is torn down when closed, so a capture
   can arrive with nothing listening; init() collects the parked one and hands
   it to the same code the live events reach. */
let showBatch = () => {};
let showMedia = () => {};
let showFiles = () => {};

function visible(d) {
  if (search && ![d.filename, d.url, d.category].some((v) =>
    String(v || "").toLowerCase().includes(search))) return false;
  if (filter.kind === "all") return true;
  if (filter.kind === "category") return d.category === filter.value;
  return d.status === filter.kind;
}

/* ------------------------------------------------------------------ *
 * Rendering
 *
 * Rows are reconciled by id rather than rebuilt: a full innerHTML swap every
 * 700 ms would drop text selection and make the scroll position jump.
 * ------------------------------------------------------------------ */

const rowCache = new Map(); // id -> {tr, refs}

function render() {
  const tbody = $("rows");
  const items = snapshot.downloads.filter(visible);

  $("empty").hidden = items.length > 0;
  $("download-table").hidden = items.length === 0;
  if (!items.length) {
    $("empty-title").textContent = search ? "No matches" :
      filter.kind === "all" ? "No downloads yet" : "No downloads in this view";
    $("empty-help").textContent = search ? "Try a different name, URL or category." :
      filter.kind === "all" ? "Add a URL or capture a download from your browser." :
      "Choose All downloads to see the rest of your library.";
  }
  const total = snapshot.downloads.length;
  const count = (items.length === total ? total : `${items.length} of ${total}`) +
    (total === 1 ? " download" : " downloads");
  if ($("list-count").textContent !== count) $("list-count").textContent = count;
  $("stat-speed").textContent = rate(snapshot.globalSpeed);
  const cap = snapshot.httpLimit || 0;
  const selectedLimit = $("http-limit");
  selectedLimit.options[0].textContent = settings?.maxSpeed ? `Configured · ${rate(settings.maxSpeed)}` : "Configured · unlimited";
  if (Number(selectedLimit.value) !== cap || (selectedLimit.value === "" && cap !== (settings?.maxSpeed || 0))) {
    selectedLimit.value = cap === (settings?.maxSpeed || 0) ? "" : String(cap);
  }
  $("c-active").textContent = snapshot.active || "";
  $("c-queued").textContent = snapshot.queued || "";

  const seen = new Set();
  let previous = null;

  for (const d of items) {
    seen.add(d.id);
    let entry = rowCache.get(d.id);
    if (!entry) {
      entry = buildRow(d);
      rowCache.set(d.id, entry);
    }
    updateRow(entry, d);

    // Keep DOM order matching the sorted data without reinserting every row.
    const expected = previous ? previous.nextSibling : tbody.firstChild;
    if (entry.tr !== expected) {
      tbody.insertBefore(entry.tr, expected);
    }
    previous = entry.tr;
  }

  for (const [id, entry] of rowCache) {
    if (!seen.has(id)) {
      entry.tr.remove();
      rowCache.delete(id);
    }
  }

  renderCategories();
  document.querySelectorAll(".nav[data-filter]").forEach((btn) => {
    const selected = btn.dataset.filter === filter.kind &&
      (filter.kind !== "category" || btn.dataset.value === filter.value);
    btn.classList.toggle("active", selected);
    if (selected) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
}

function buildRow(d) {
  const tr = document.createElement("tr");
  tr.innerHTML = `
    <td><div class="name"><span class="file"></span><span class="sub"></span></div></td>
    <td class="num size"></td>
    <td><div class="bar"><i></i></div><div class="pct"></div></td>
    <td class="num speed"></td>
    <td class="num eta"></td>
    <td><div class="actions"></div></td>`;

  const refs = {
    file: tr.querySelector(".file"),
    sub: tr.querySelector(".sub"),
    size: tr.querySelector(".size"),
    bar: tr.querySelector(".bar"),
    fill: tr.querySelector(".bar > i"),
    pct: tr.querySelector(".pct"),
    speed: tr.querySelector(".speed"),
    eta: tr.querySelector(".eta"),
    actions: tr.querySelector(".actions"),
    lastSignature: "",
  };
  return { tr, refs };
}

function updateRow(entry, d) {
  const { refs } = entry;
  entry.download = d;
  refs.file.textContent = d.filename;
  refs.file.title = `${d.filename}\n${d.url}`;

  const parts = [d.category];
  if (d.queue && d.queue !== "main") parts.push(d.queue);
  if (d.status === "failed" && d.error) parts.push(d.error);
  // A queued row only carries a reason when an attempt failed and another is
  // pending. Showing "queued" instead would make a download that is actively
  // recovering look like one nobody has started.
  else if (d.status === "queued" && d.error) parts.push(d.error);
  else if (d.status === "complete") parts.push(d.directory);
  else if (d.connections > 0) parts.push(`${d.connections} connections`);
  else parts.push(d.status);
  const sub = parts.join(" · ");
  refs.sub.textContent = sub;
  // The digest is too long for the row, but belongs somewhere it can be read
  // and compared against a project's published checksum.
  refs.sub.title = d.sha256 ? sub + "\n\nSHA-256: " + d.sha256 : sub;
  refs.sub.className = "sub " + (d.status === "failed" ? "status-failed" : "");

  refs.size.textContent = bytes(d.totalBytes);

  const pct = d.status === "complete" ? 1
    : d.totalBytes > 0 ? Math.max(0, Math.min(1, d.completedBytes / d.totalBytes)) : 0;
  refs.fill.style.width = `${Math.min(100, pct * 100).toFixed(1)}%`;
  refs.bar.className =
    "bar" +
    (d.status === "complete" ? " done" : d.status === "failed" ? " err" :
     d.status === "active" ? "" : " idle");
  refs.pct.textContent =
    d.status === "complete" ? (d.expectedSha256 ? "Verified SHA-256" : "Completed")
    : d.totalBytes > 0 ? `${(pct * 100).toFixed(1)}%`
    : bytes(d.completedBytes);

  refs.speed.textContent = d.status === "active" ? rate(d.downloadSpeed) : "—";
  refs.eta.textContent = eta(d);

  // Buttons only change when the status does, so skip the churn otherwise.
  // The digest lands after completion, so it has to take part in the key or
  // the copy button would never appear.
  const signature = d.status + (d.transferLimits ? ":limits" : "") + (d.sha256 ? ":hashed" : "");
  if (refs.lastSignature !== signature) {
    refs.lastSignature = signature;
    refs.actions.replaceChildren(...actionsFor(() => entry.download));
  }
}

function actionsFor(current) {
  const d = current();
  const make = (label, title, fn) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.addEventListener("click", async () => {
      if (b.disabled) return;
      b.disabled = true;
      try { await fn(current()); }
      catch { /* call() already reported the error. */ }
      finally { b.disabled = false; }
    });
    return b;
  };
  const out = [];

  if (d.status === "active" || d.status === "queued") {
    out.push(make("Pause", "Pause", (d) => call("pause", { id: d.id })));
  } else if (d.status === "paused") {
    out.push(make("Resume", "Resume", (d) => call("resume", { id: d.id })));
  } else if (d.status === "failed") {
    out.push(make("Retry", "Retry", (d) => call("retry", { id: d.id })));
  } else if (d.status === "complete") {
    out.push(make("Open", "Open file", (d) =>
      call("open_path", { path: `${d.directory}/${d.filename}`, reveal: false })));
    out.push(make("Folder", "Open folder", (d) =>
      call("open_path", { path: `${d.directory}/${d.filename}`, reveal: true })));
    if (d.sha256) {
      out.push(make("#", "Copy SHA-256", async (d) => {
        try {
          await navigator.clipboard.writeText(d.sha256);
          toast("SHA-256 copied");
        } catch {
          // Clipboard access can be refused; showing it still lets the user
          // read the digest off the screen.
          toast(d.sha256);
        }
      }));
    }
  }

  if (d.transferLimits || ["paused", "failed"].includes(d.status)) {
    out.push(make("Details", "Transfer details", (d) => openTransfer(d)));
  }
  out.push(make("✕", "Remove", async (d) => {
    const deleteFile = d.status !== "complete" && d.completedBytes > 0;
    const message = deleteFile
      ? `Remove "${d.filename}" and delete the partial file?`
      : `Remove "${d.filename}" from the list?`;
    if (!confirm(message)) return;
    await call("remove", { id: d.id, deleteFile });
  }));

  return out;
}

function renderCategories() {
  const counts = new Map();
  for (const d of snapshot.downloads) {
    counts.set(d.category, (counts.get(d.category) || 0) + 1);
  }
  const host = $("nav-categories");
  const wanted = [...counts.keys()].sort();
  $("categories-label").hidden = !wanted.length;
  if (host.dataset.keys === JSON.stringify(wanted)) {
    for (const btn of host.children) {
      btn.querySelector(".count").textContent = counts.get(btn.dataset.value) || "";
    }
    return;
  }
  host.dataset.keys = JSON.stringify(wanted);
  host.replaceChildren(
    ...wanted.map((name) => {
      const b = document.createElement("button");
      b.className = "nav";
      b.dataset.filter = "category";
      b.dataset.value = name;
      b.innerHTML = `<span></span><span class="count"></span>`;
      b.firstChild.textContent = name;
      b.lastChild.textContent = counts.get(name) || "";
      b.addEventListener("click", () => selectFilter(b, "category", name));
      return b;
    })
  );
}

function selectFilter(button, kind, value) {
  document.querySelectorAll(".nav.active").forEach((n) => n.classList.remove("active"));
  button.classList.add("active");
  filter = { kind, value };
  $("view-title").textContent = value || button.firstChild.textContent.trim();
  render();
}

/* ------------------------------------------------------------------ *
 * Backend calls
 * ------------------------------------------------------------------ */

async function call(cmd, args) {
  try {
    return await invoke(cmd, args);
  } catch (e) {
    toast(String(e));
    throw e;
  }
}

let toastTimer = null;
function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 4200);
}

async function refresh() {
  snapshot = await invoke("get_snapshot");
  render();
}

/* ------------------------------------------------------------------ *
 * Dialogs
 * ------------------------------------------------------------------ */

// Save on submit, never on close: Escape retains a dialog's old returnValue.
// Keep entered values and a readable error in place when the backend fails.
function wireDialogSubmit(dlg, save) {
  const form = dlg.querySelector("form");
  const error = document.createElement("p");
  error.className = "hint bad";
  error.setAttribute("role", "alert");
  error.hidden = true;
  form.querySelector("menu").before(error);
  let busy = false;
  for (const button of form.querySelectorAll('button[value="cancel"]')) {
    button.addEventListener("click", () => {
      if (!busy) dlg.close("cancel");
    });
  }
  dlg.addEventListener("cancel", (event) => {
    if (busy) event.preventDefault();
  });
  dlg.addEventListener("close", () => { error.hidden = true; });
  form.addEventListener("submit", async (event) => {
    if (busy) { event.preventDefault(); return; }
    if (event.submitter?.value === "cancel") return;
    event.preventDefault();
    busy = true;
    error.hidden = true;
    form.setAttribute("aria-busy", "true");
    const buttons = [...form.querySelectorAll("button")];
    const disabled = buttons.map((button) => button.disabled);
    buttons.forEach((button) => { button.disabled = true; });
    try {
      await save();
      dlg.close("ok");
    } catch (e) {
      error.textContent = String(e);
      error.hidden = false;
    } finally {
      busy = false;
      form.removeAttribute("aria-busy");
      buttons.forEach((button, i) => { button.disabled = disabled[i]; });
    }
  });
}

let editingTransfer = null;
async function openTransfer(d) {
  const queues = await call("get_queues");
  editingTransfer = d;
  $("transfer-name").textContent = d.filename;
  $("transfer-status").textContent = d.error || d.status;
  $("transfer-queue-label").hidden = !!d.transferLimits;
  fillQueues($("transfer-queue"), queues, d.queue);
  $("transfer-limits").hidden = !d.transferLimits;
  $("transfer-speed").disabled = $("transfer-connections").disabled = !d.transferLimits;
  if (d.transferLimits) {
    $("transfer-speed").value = Math.round(d.transferLimits[0] / 1024);
    $("transfer-connections").value = d.transferLimits[1];
  }
  $("transfer-refresh").hidden = !canRefresh(d);
  $("dlg-transfer").showModal();
}

function canRefresh(d) {
  return ["paused", "failed"].includes(d.status) && !d.useYtdlp && /^https?:/i.test(d.url);
}

function openRefresh(id, address = "") {
  const targets = snapshot.downloads.filter(canRefresh);
  if (!targets.length) return toast("No paused or failed HTTP download to refresh.");
  const dlg = $("dlg-refresh");
  const selected = id || (dlg.open && Number($("refresh-target").value));
  $("refresh-target").replaceChildren(...targets.map(d => new Option(d.filename, String(d.id))));
  if (targets.some(d => d.id === selected)) $("refresh-target").value = String(selected);
  $("refresh-url").value = address;
  updateOriginalPage();
  if (!dlg.open) dlg.showModal();
}

function updateOriginalPage() {
  const d = snapshot.downloads.find(d => d.id === Number($("refresh-target").value));
  $("refresh-page").hidden = !/^https?:\/\//i.test(d?.referrer || "");
}

function wireAddDialog() {
  const dlg = $("dlg-add");
  $("btn-add").addEventListener("click", async () => {
    // Pre-fill from the clipboard, the way IDM offers a caught URL.
    const clip = await invoke("read_clipboard_url").catch(() => null);
    $("add-url").value = clip || "";
    $("add-dir").value = "";
    $("add-hash").value = "";
    $("add-metalink").value = "";
    $("import-error").textContent = "";
    $("add-ytdlp").checked = false;
    const queues = await call("get_queues");
    fillQueues($("add-queue"), queues);
    $("add-queue-label").hidden = queues.length < 2;
    dlg.showModal();
  });

  $("add-browse").addEventListener("click", async () => {
    const dir = await call("pick_directory", { start: settings?.downloadDir });
    if (dir) $("add-dir").value = dir;
  });

  $("add-metalink").addEventListener("change", async () => {
    try {
      const file = $("add-metalink").files[0];
      if (!file) return;
      if (file.size > 5 * 1024 * 1024) throw new Error("Choose a Metalink smaller than 5 MB.");
      const files = metalinkFiles(await file.text());
      dlg.close();
      showFiles(file.name, files, $("add-dir").value.trim());
    } catch (e) { $("import-error").textContent = e.message; }
    $("add-metalink").value = "";
  });

  wireDialogSubmit(dlg, async () => {
    const url = $("add-url").value.trim();
    if (!url) return;
    if (isReleasePage(url) && !$("add-ytdlp").checked) {
      if ($("add-hash").value) throw new Error("For a release page, choose the asset first. To enter a hash, paste its direct file URL.");
      const assets = await call("release_assets", { url });
      if (!assets.length) throw new Error("This release has no uploaded assets.");
      showFiles("Release assets", assets.map(releaseFile), $("add-dir").value.trim());
      return;
    }
    await call("add_download", {
      url,
      directory: $("add-dir").value.trim() || null,
      // Only ever a yes. Leaving the box alone is not a refusal — a pasted
      // YouTube link should still be extracted without anyone having to ask —
      // so an unticked box says nothing and the engine decides.
      useYtdlp: $("add-ytdlp").checked || null,
      formatId: null,
      expectedSha256: $("add-hash").value.trim() || null,
      queue: $("add-queue").value || "main",
      filename: null,
    });
    toast("Queued");
  });
}

function wireBatchDialog() {
  const dlg = $("dlg-batch");
  let links = [];
  let importDir = "";
  let importQueue = "main";

  function selectionCount() {
    const selected = links.filter((l) => l.selected !== false).length;
    $("batch-count").textContent = `${selected} of ${links.length} selected (including hidden links)`;
    $("batch-ok").disabled = selected === 0;
  }

  function draw() {
    selectionCount();
    const needle = $("batch-filter").value.trim().toLowerCase();
    const shown = needle
      ? links.filter((l) => (l.url + " " + (l.name || "")).toLowerCase().includes(needle))
      : links;
    $("batch-list").replaceChildren(
      ...shown.map((l) => {
        const row = document.createElement("label");
        row.className = "batch-item";
        row.innerHTML = `<input type="checkbox"><span class="url"></span>`;
        row.querySelector(".url").textContent = l.asset ?
          [l.name || l.url, bytes(l.size), l.digest ? "Publisher SHA-256" : "No publisher hash"].join(" · ") : l.url;
        row.querySelector(".url").title = l.text || l.url;
        row.querySelector("input").checked = l.selected !== false;
        row.querySelector("input").addEventListener("change", (e) => {
          l.selected = e.target.checked;
          selectionCount();
        });
        return row;
      })
    );
  }

  showFiles = (title, files, dir) => {
    links = files.map(file => ({ ...file, selected: files.length === 1, asset: true }));
    importDir = dir;
    importQueue = $("add-queue").value || "main";
    $("batch-title").textContent = title;
    $("batch-filter").value = "";
    draw();
    if (!dlg.open) dlg.showModal();
  };

  showBatch = (payload) => {
    links = (payload.links || []).map((l) => ({ ...l, selected: true }));
    $("batch-title").textContent =
      `${links.length} links on ${payload.title || payload.pageUrl}`;
    $("batch-filter").value = "";
    draw();
    if (!dlg.open) dlg.showModal();
  };

  showMedia = (payload) => {
    links = (payload.items || []).map((m) => ({
      url: m.url,
      // The note is what tells two hundred JPEGs apart; the MIME only says
      // they are all JPEGs.
      text: [m.kind, m.note || m.mime].filter(Boolean).join(" · "),
      selected: true,
    }));
    const kinds = new Set((payload.items || []).map((m) => m.kind));
    const what = kinds.size === 1 && kinds.has("image") ? "images" : "media";
    $("batch-title").textContent =
      `${links.length} ${what} on ${payload.title || "page"}`;
    $("batch-filter").value = "";
    draw();
    if (!dlg.open) dlg.showModal();
  };

  listen("mdm://batch", (event) => showBatch(event.payload));
  listen("mdm://media", (event) => showMedia(event.payload));

  $("batch-filter").addEventListener("input", draw);
  $("batch-all").addEventListener("click", () => {
    links.forEach((l) => (l.selected = true));
    draw();
  });
  $("batch-none").addEventListener("click", () => {
    links.forEach((l) => (l.selected = false));
    draw();
  });

  wireDialogSubmit(dlg, async () => {
    if (links.some(l => l.asset)) {
      const selection = links.filter(l => l.selected);
      const errors = [];
      for (const file of selection) {
        try {
          await invoke("add_download", { url: file.url, filename: file.name || null, directory: importDir || null,
            expectedSha256: file.digest || null, queue: importQueue, size: file.size, mirrors: file.mirrors || [], useYtdlp: false });
          links = links.filter(l => l !== file);
        } catch (error) { errors.push(String(error)); }
      }
      draw();
      if (errors.length) throw new Error(errors.join("\n"));
      toast(`Queued ${selection.length} files`);
      return;
    }
    const urls = links.filter((l) => l.selected !== false).map((l) => l.url);
    if (!urls.length) return;
    const failures = await call("add_many", { urls, directory: null });
    toast(
      failures.length
        ? `Queued ${urls.length - failures.length}, ${failures.length} failed`
        : `Queued ${urls.length}`
    );
  });
}

/* Monday-first, matching Queue::days where 0 = Monday. */
const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function minutesToTime(m) {
  if (m === null || m === undefined) return "";
  return String(Math.floor(m / 60)).padStart(2, "0") + ":" +
         String(m % 60).padStart(2, "0");
}

function timeToMinutes(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec((value || "").trim());
  if (!m) return null;
  if (Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  const mins = Number(m[1]) * 60 + Number(m[2]);
  return mins >= 0 && mins < 1440 ? mins : null;
}

function wireSettingsDialog() {
  const dlg = $("dlg-settings");
  const KB = 1024;
  let drafts = [];
  let currentQueue = null;
  let savedQueues = new Map();

  function showQueue(queue) {
    currentQueue = queue;
    fillQueues($("q-select"), drafts, queue.name);
    const windowed = queue.startMinute != null && queue.stopMinute != null;
    $("q-enabled").checked = windowed;
    $("schedule-window").disabled = !windowed;
    $("q-start").value = windowed ? minutesToTime(queue.startMinute) : "23:00";
    $("q-stop").value = windowed ? minutesToTime(queue.stopMinute) : "06:00";
    $("q-cap-label").hidden = $("q-cap").disabled = queue.name === "main";
    $("q-cap").value = queue.maxConcurrent;
    for (const input of $("q-days").querySelectorAll("input")) {
      input.checked = queue.days.includes(Number(input.dataset.day));
    }
  }

  function captureQueue() {
    const on = $("q-enabled").checked;
    const start = timeToMinutes($("q-start").value);
    const stop = timeToMinutes($("q-stop").value);
    if (on && (start == null || stop == null)) throw new Error("Choose a start and stop time.");
    if (!$("q-cap").checkValidity()) throw new Error("Choose a queue limit between 1 and 20.");
    Object.assign(currentQueue, {
      startMinute: on ? start : null, stopMinute: on ? stop : null,
      maxConcurrent: currentQueue.name === "main" ? clamp(+$("s-concurrent").value, 1, 20) : clamp(+$("q-cap").value, 1, 20),
      days: [...$("q-days").querySelectorAll("input:checked")].map(i => Number(i.dataset.day))
    });
  }
  $("q-select").addEventListener("change", () => {
    try { captureQueue(); showQueue(drafts.find(q => q.name === $("q-select").value)); }
    catch (e) { $("q-select").value = currentQueue.name; toast(e.message); }
  });
  $("q-create").addEventListener("click", () => {
    const name = $("q-name").value.trim();
    if (!name || drafts.some(q => q.name.toLowerCase() === name.toLowerCase())) return toast("Choose a new queue name.");
    try { captureQueue(); } catch (e) { return toast(e.message); }
    const q = {name, enabled: true, days: [], startMinute: null, stopMinute: null, maxConcurrent: 1};
    drafts.push(q);
    showQueue(q);
    $("q-name").value = "";
    $("q-new").open = false;
  });
  const tabs = [...dlg.querySelectorAll('[role="tab"]')];
  const settingsBody = dlg.querySelector(".settings-body");
  function selectTab(selected) {
    for (const tab of tabs) {
      const active = tab === selected;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      $(tab.getAttribute("aria-controls")).hidden = !active;
    }
    settingsBody.scrollTop = 0;
  }
  for (const [i, tab] of tabs.entries()) {
    tab.addEventListener("click", () => selectTab(tab));
    tab.addEventListener("keydown", (event) => {
      const next = {
        ArrowLeft: (i + tabs.length - 1) % tabs.length,
        ArrowRight: (i + 1) % tabs.length,
        Home: 0, End: tabs.length - 1,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      selectTab(tabs[next]);
      tabs[next].focus();
    });
  }
  // Native form validation must be able to focus a field even after switching tabs.
  dlg.addEventListener("invalid", (event) => {
    if (event.target !== dlg.querySelector("input:invalid")) return;
    const panel = event.target.closest('[role="tabpanel"]');
    if (!panel) return;
    selectTab($(panel.getAttribute("aria-labelledby")));
    const details = event.target.closest("details");
    if (details) details.open = true;
  }, true);
  $("q-enabled").addEventListener("change", () => {
    $("schedule-window").disabled = !$("q-enabled").checked;
  });

  // Edited as a copy: a login removed and then Cancel pressed must come back.
  let credentials = [];

  function renderCredentials() {
    $("s-creds").replaceChildren(
      ...credentials.map((cred, i) => {
        const row = document.createElement("tr");
        const host = document.createElement("td");
        host.textContent = cred.host;
        const user = document.createElement("td");
        user.textContent = cred.username;
        // The password is never shown, here or anywhere else. Knowing one is
        // set is the whole of what this row has to say about it.
        const secret = document.createElement("td");
        secret.textContent = cred.password ? "••••••••" : "no password";
        secret.className = "muted";
        const remove = document.createElement("td");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "Remove";
        button.addEventListener("click", () => {
          credentials.splice(i, 1);
          renderCredentials();
        });
        remove.append(button);
        row.append(host, user, secret, remove);
        return row;
      })
    );
  }

  $("s-cred-add").addEventListener("click", () => {
    const host = $("s-cred-host").value.trim().toLowerCase();
    if (!host) return;
    // One login per host: a second for the same host would never be reached,
    // so adding it replaces the first rather than sitting under it unused.
    credentials = credentials.filter((c) => c.host.toLowerCase() !== host);
    credentials.push({
      host,
      username: $("s-cred-user").value,
      password: $("s-cred-pass").value,
    });
    $("s-cred-host").value = "";
    $("s-cred-user").value = "";
    $("s-cred-pass").value = "";
    renderCredentials();
  });

  // Day chips are static; build them once.
  $("q-days").replaceChildren(
    ...DAY_NAMES.map((name, i) => {
      const label = document.createElement("label");
      label.innerHTML = '<input type="checkbox">';
      label.append(name);
      label.querySelector("input").dataset.day = String(i);
      return label;
    })
  );

  $("btn-settings").addEventListener("click", async () => {
    let queues;
    try {
      [settings, queues] = await Promise.all([invoke("get_settings"), invoke("get_queues")]);
    } catch (e) {
      toast(`Could not load settings: ${e}`);
      return;
    }
    if (dlg.open) return;
    selectTab(tabs[0]);
    dlg.querySelector(".advanced-prefs").open = false;
    $("s-dir").value = settings.downloadDir;
    $("s-categorize").checked = settings.categorize;
    $("s-connections").value = settings.connections;
    $("s-minsplit").value = settings.minSplitSize;
    $("s-concurrent").value = settings.maxConcurrent;
    $("s-maxspeed").value = Math.round(settings.maxSpeed / KB);
    $("s-maxspeed-each").value = Math.round(settings.maxSpeedPerDownload / KB);
    $("s-retries").value = settings.retryLimit;
    $("s-proxy").value = settings.proxy || "";
    $("s-singleuse").value = (settings.singleUseHosts || []).join(", ");
    credentials = (settings.credentials || []).map((c) => ({ ...c }));
    $("s-cred-host").value = "";
    $("s-cred-user").value = "";
    $("s-cred-pass").value = "";
    renderCredentials();
    $("s-format").value = settings.ytdlpFormat;
    $("s-cookies").value = settings.ytdlpCookiesFrom || "";
    $("s-ytargs").value = (settings.ytdlpExtraArgs || []).join(" ");
    $("s-ytupdate").checked = settings.ytdlpAutoUpdate;
    $("s-checksum").checked = settings.checksum;
    $("s-notify").checked = settings.notify;
    $("s-clipboard").checked = settings.clipboardWatch;

    drafts = queues;
    savedQueues = new Map(queues.map(q => [q.name, JSON.stringify(q)]));
    const main = drafts.find(q => q.name === "main") || {name: "main", enabled: true, days: [],
      startMinute: null, stopMinute: null, maxConcurrent: settings.maxConcurrent};
    if (!drafts.includes(main)) drafts.push(main);
    $("q-new").open = false;
    $("q-name").value = "";
    showQueue(main);
    dlg.showModal();
  });

  $("s-browse").addEventListener("click", async () => {
    const dir = await call("pick_directory", { start: $("s-dir").value });
    if (dir) $("s-dir").value = dir;
  });

  /* ---------------------------------------------------------------- *
   * Browser extension
   *
   * The extension ships inside every package, and until this dialog existed
   * nothing said where. Somebody who installed a release build had the app,
   * the native host and no way to find the half that captures downloads short
   * of cloning the repository -- which is exactly what a release build is for
   * not having to do.
   *
   * In Settings, and reached from the installer rather than from the toolbar.
   * It was in the toolbar because it is the first thing a new install needs --
   * true, and the wrong conclusion. It is needed exactly once, and a permanent
   * button for a one-time job sat beside the four that are pressed daily. The
   * once is now covered where it belongs: install.sh offers it as the last
   * thing it does, the packaged install prints it, and the app opens this by
   * itself the first time it is run. Afterwards it is where a thing you might
   * want to check on is: in Settings.
   * ---------------------------------------------------------------- */

  const extDialog = $("dlg-extension");

  /** Filled when the dialog opens; the two buttons read it. */
  let extensionAssets = { firefox: null, chrome: null };

  function extSay(message, bad) {
    const el = $("ext-status");
    el.textContent = message || "";
    el.className = bad ? "hint bad" : "hint";
  }

  async function openExtensionDialog() {
    extSay("");
    // Folded again on every open. The steps are an answer to a question that
    // was asked, and a dialog that reopens already showing them looks like it
    // is telling somebody who came here for Firefox what to do in Chrome.
    $("ext-chrome-steps").hidden = true;
    extensionAssets = (await invoke("extension_assets").catch(() => null)) || {
      firefox: null,
      chrome: null,
    };
    // A missing copy is stated rather than hidden. An empty row reads as
    // something still loading; a row that says the package did not carry it is
    // something a person can act on.
    const missing = "not found in this install";
    $("ext-firefox-path").textContent = extensionAssets.firefox || missing;
    $("ext-chrome-path").textContent = extensionAssets.chrome || missing;
    $("ext-firefox").disabled = !extensionAssets.firefox;
    $("ext-chrome").disabled = !extensionAssets.chrome;
    extDialog.showModal();
  }

  $("btn-extension").addEventListener("click", openExtensionDialog);

  /* ---------------------------------------------------------------- *
   * The first run
   *
   * A packaged install cannot ask. The .rpm and .deb run their postinstall as
   * root and non-interactively, so all they can do is print where the
   * extension is — into a package manager's output, which scrolls past and is
   * not read. install.sh can ask and now does, but the packages are the way
   * most people will arrive.
   *
   * So the app asks, once, the first time it is opened. Once is the whole of
   * it: this is a prompt about setting the thing up, and a prompt that comes
   * back is a prompt that gets dismissed without being read. After this it
   * lives in Settings like anything else you might want to check on.
   * ---------------------------------------------------------------- */
  const SEEN_KEY = "mdm.extensionOffered";
  try {
    if (!localStorage.getItem(SEEN_KEY)) {
      localStorage.setItem(SEEN_KEY, "1");
      // After the first snapshot, so the window has drawn something behind the
      // dialog rather than opening onto an empty list.
      setTimeout(openExtensionDialog, 600);
    }
  } catch (e) {
    // Storage refused. Not being able to remember that the question was asked
    // is a reason not to ask it, rather than a reason to ask it every time.
  }

  $("ext-firefox").addEventListener("click", async () => {
    if (!extensionAssets.firefox) return;
    try {
      await invoke("install_firefox_extension", { path: extensionAssets.firefox });
      extSay("Firefox is opening the add-on \u2014 click \u201cAdd\u201d there to finish.");
    } catch (e) {
      // No Firefox, or it would not start. The file is still the answer, so
      // this puts it in front of the user rather than reporting a dead end:
      // any browser that installs an .xpi can be pointed at it by hand.
      await call("open_path", { path: extensionAssets.firefox, reveal: true });
      extSay(String(e) + " \u2014 the add-on is in the folder just opened.", true);
    }
  });

  /**
   * Chromium: show the steps rather than pretend to do them.
   *
   * This used to open the browser at chrome://extensions and the folder in a
   * file manager. Neither did what it looked like. Chromium refuses a
   * `chrome://` address given on the command line, so the browser opened an
   * empty new window and ignored the page it had been asked for; and the file
   * manager was a second window nobody had asked for, in front of a dialog
   * that then could not be read. What arrived was two windows and no
   * extension, which is how it was reported.
   *
   * There is no supported way to install an unpacked extension without a
   * person doing it, so the honest interface is the instructions. The names of
   * the browsers actually on this machine go in them, because "go to
   * chrome://extensions in Brave" is a different sentence from a list of four
   * browsers.
   */
  $("ext-chrome").addEventListener("click", async () => {
    if (!extensionAssets.chrome) return;
    $("ext-chrome-folder").textContent = extensionAssets.chrome;
    $("ext-chrome-steps").hidden = false;
    const browsers = (await invoke("chromium_browsers").catch(() => [])) || [];
    extSay(
      browsers.length
        ? "Do this in " + list(browsers) + " \u2014 it takes about twenty seconds."
        : "No Chromium browser was found on this machine, but the steps are " +
            "the same in any of them."
    );
  });

  /** "Brave", "Brave and Chrome", "Brave, Chrome and Edge". */
  function list(names) {
    if (names.length < 2) return names[0] || "";
    return names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
  }

  wireDialogSubmit(dlg, async () => {
    if (!settings) throw new Error("Settings have not loaded. Reopen Settings and try again.");
    captureQueue();
    const next = {
      ...settings,
      downloadDir: $("s-dir").value.trim() || settings.downloadDir,
      categorize: $("s-categorize").checked,
      connections: clamp(+$("s-connections").value, 1, 32),
      minSplitSize: $("s-minsplit").value.trim() || "1M",
      maxConcurrent: clamp(+$("s-concurrent").value, 1, 20),
      maxSpeed: Math.max(0, +$("s-maxspeed").value) * KB,
      maxSpeedPerDownload: Math.max(0, +$("s-maxspeed-each").value) * KB,
      retryLimit: clamp(+$("s-retries").value, 0, 20),
      proxy: $("s-proxy").value.trim(),
      // Written by the engine when a host is caught spending its own links,
      // and editable here because that is a judgement made from one failed
      // download: a host that landed on the list wrongly has to be removable
      // by the person it is costing, without going near a TOML file.
      singleUseHosts: $("s-singleuse")
        .value.split(/[\s,]+/)
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean),
      credentials,
      ytdlpFormat: $("s-format").value.trim() || settings.ytdlpFormat,
      ytdlpCookiesFrom: $("s-cookies").value.trim(),
      // Naive split: these are flags, never paths with spaces.
      ytdlpExtraArgs: $("s-ytargs").value.trim().split(/\s+/).filter(Boolean),
      ytdlpAutoUpdate: $("s-ytupdate").checked,
      checksum: $("s-checksum").checked,
      notify: $("s-notify").checked,
      clipboardWatch: $("s-clipboard").checked,
    };
    await call("set_settings", { settings: next });
    settings = next;

    drafts.find(q => q.name === "main").maxConcurrent = next.maxConcurrent;
    for (const queue of drafts) {
      const serialized = JSON.stringify(queue);
      if (savedQueues.get(queue.name) !== serialized) {
        await call("save_queue", {queue});
        savedQueues.set(queue.name, serialized);
      }
    }

    toast("Settings saved");
  });
}

function clamp(n, lo, hi) {
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

/* ------------------------------------------------------------------ *
 * Startup
 * ------------------------------------------------------------------ */

async function init() {
  document.querySelectorAll(".nav[data-filter]").forEach((btn) => {
    if (btn.dataset.filter === "category") return;
    btn.addEventListener("click", () => selectFilter(btn, btn.dataset.filter, null));
  });

  $("download-search").addEventListener("input", (event) => {
    search = event.target.value.trim().toLowerCase();
    render();
  });
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" &&
        !document.querySelector("dialog[open]")) {
      event.preventDefault();
      $("download-search").focus();
      $("download-search").select();
    }
  });

  // The picker lives in its own window, the way IDM keeps a download separate
  // from the library, so this only has to ask for that window.
  $("btn-video").addEventListener("click", () => call("open_video_window"));

  const actions = document.querySelector(".library-actions");
  const trigger = actions.querySelector("summary");
  document.addEventListener("click", (event) => {
    if (!actions.open) return;
    if (actions.contains(event.target)) {
      if (!event.target.closest("button")) return;
      trigger.focus();
    }
    actions.open = false;
  });
  actions.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && actions.open) {
      actions.open = false;
      trigger.focus();
    }
  });
  actions.addEventListener("focusout", (event) => {
    if (event.relatedTarget && !actions.contains(event.relatedTarget)) actions.open = false;
  });

  $("btn-pause-all").addEventListener("click", () => call("pause_all"));
  $("btn-resume-all").addEventListener("click", () => call("resume_all"));
  $("btn-clear").addEventListener("click", async () => {
    const n = await call("clear_finished");
    toast(n ? `Cleared ${n}` : "Nothing to clear");
    await refresh();
  });

  $("refresh-target").addEventListener("change", updateOriginalPage);
  $("refresh-page").addEventListener("click", () => call("open_source_page", { id: Number($("refresh-target").value) }));
  $("transfer-refresh").addEventListener("click", () => {
    $("dlg-transfer").close();
    openRefresh(editingTransfer.id);
  });
  $("transfer-defaults").addEventListener("click", async () => {
    const prefs = await call("get_settings");
    $("transfer-speed").value = Math.round(prefs.maxSpeedPerDownload / 1024);
    $("transfer-connections").value = prefs.connections;
  });
  $("http-limit").addEventListener("change", async e => {
    await call("set_http_limit", {rate: e.target.value === "" ? null : Number(e.target.value)});
    await refresh();
  });
  wireDialogSubmit($("dlg-transfer"), async () => {
    const d = editingTransfer;
    if (d.transferLimits) {
      await call("set_transfer_limits", {id: d.id, rate: Number($("transfer-speed").value) * 1024,
        connections: Number($("transfer-connections").value)});
    } else if ($("transfer-queue").value !== d.queue) {
      await call("assign_queue", {id: d.id, queue: $("transfer-queue").value});
    }
    await refresh();
  });
  wireDialogSubmit($("dlg-refresh"), async () => {
    await call("refresh_link", { id: Number($("refresh-target").value), url: $("refresh-url").value });
    toast("Replacement verified. Download queued.");
  });
  await listen("mdm://refresh-link", async event => { await refresh(); openRefresh(null, event.payload.url); });
  wireAddDialog();
  wireBatchDialog();
  wireSettingsDialog();

  await listen("mdm://snapshot", (event) => {
    snapshot = event.payload;
    render();
  });

  settings = await invoke("get_settings").catch(() => null);
  await refresh();

  // Whatever arrived while there was no window to emit into. The live event
  // above covers a window that was already up; this covers one built for the
  // message itself.
  const parked = await invoke("take_pending_main").catch(() => null);
  if (parked?.event === "mdm://refresh-link") openRefresh(null, parked.payload.url);
  else if (parked?.event === "mdm://batch") showBatch(parked.payload);
  else if (parked?.event === "mdm://media") showMedia(parked.payload);

  offerUpdate();
}

/**
 * Ask whether there is a newer version, and say so if there is.
 *
 * Deliberately last and deliberately unawaited: it talks to the network, and
 * nothing about the download list should wait on GitHub being reachable. A
 * failed check is silent by design — the backend logs the reason and answers
 * "nothing new", because a dialog about a failed update check is a nuisance
 * on every launch behind a firewall.
 */
async function offerUpdate() {
  const offer = await invoke("check_update").catch(() => null);
  if (!offer) return;

  $("update-text").textContent =
    `Version ${offer.version} is available — you have ${offer.currentVersion}.`;
  $("update-bar").hidden = false;

  $("update-dismiss").addEventListener("click", () => {
    // For this run only. There is no "skip this version" list to get stuck in.
    $("update-bar").hidden = true;
  });

  $("update-install").addEventListener("click", async () => {
    $("update-install").disabled = true;
    $("update-text").textContent = `Downloading ${offer.version}…`;
    try {
      // Returns when the installer takes over, which is also when this window
      // stops existing, so there is nothing to do afterwards.
      await invoke("install_update");
    } catch (e) {
      $("update-install").disabled = false;
      $("update-text").textContent = `Update failed: ${e}`;
    }
  });
}

init().catch((e) => toast(`Startup failed: ${e}`));
