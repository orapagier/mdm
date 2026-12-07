"use strict";

function isReleasePage(value) {
  try {
    const url = new URL(value);
    return url.origin === "https://github.com" &&
      /^\/[^/]+\/[^/]+\/releases\/(latest\/?|tag\/.+)$/.test(url.pathname);
  } catch { return false; }
}

function releaseFile(asset) {
  let digest = "";
  if (/^sha256:/i.test(asset.digest || "")) {
    digest = asset.digest.slice("sha256:".length).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error(`Invalid SHA-256 for ${asset.name}.`);
  }
  return { name: asset.name, url: asset.browser_download_url, size: asset.size, digest };
}

function metalinkFiles(xml) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const ns = "urn:ietf:params:xml:ns:metalink";
  const root = doc.documentElement;
  if (doc.doctype || root.namespaceURI !== ns || root.localName !== "metalink") {
    throw new Error("Choose a Metalink 4 (.meta4) document.");
  }
  const children = (node, name) => [...node.children].filter(e => e.namespaceURI === ns && e.localName === name);
  const files = [];
  for (const file of children(root, "file")) {
    const name = file.getAttribute("name") || "";
    const urls = children(file, "url").sort((a, b) =>
      Number(a.getAttribute("priority") || 999999) - Number(b.getAttribute("priority") || 999999))
      .map(e => e.textContent.trim()).filter(value => {
        try { const u = new URL(value); return /^https?:$/.test(u.protocol) && !u.username && !u.password; }
        catch { return false; }
      });
    if (!urls.length) continue;
    const hash = children(file, "hash").find(e => e.getAttribute("type")?.toLowerCase() === "sha-256");
    const digest = hash?.textContent.trim().toLowerCase() || "";
    if (hash && !/^[a-f0-9]{64}$/.test(digest)) throw new Error(`Invalid SHA-256 for ${name || urls[0]}.`);
    const size = children(file, "size")[0]?.textContent.trim();
    files.push({ url: urls[0], name, size: size ? Number(size) : -1,
      mirrors: digest ? [...new Set(urls)].filter(u => u !== urls[0]) : [], digest });
  }
  if (!files.length) throw new Error("No HTTP files in this Metalink.");
  return files;
}
