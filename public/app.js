let currentRange = "24h";
let currentRank = "domains";
let cachedStats = null;
let cachedAudit = null;
let cachedConfig = null;
let lastStatus = null;
let lastDetectorReport = null;
let maskIps = localStorage.getItem("cg_mask_ip") === "1";
let systemOverview = null;
let systemCaches = null;
let systemSortBy = "rss";
let selectedAppKeys = new Set();
let systemRefreshTimer = null;
let nativeAxTrusted = null;

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("cg_theme", theme);
  document.getElementById("btn-theme-toggle").checked = theme === "dark";
}
applyTheme(localStorage.getItem("cg_theme") || "light");
document.getElementById("btn-mask-ip").checked = maskIps;

function maskIp(ip) {
  if (!ip) return "—";
  if (!maskIps) return ip;
  if (ip.includes(":")) {
    const parts = ip.split(":");
    return `${parts.slice(0, 2).join(":")}:****:${parts[parts.length - 1] || ""}`;
  }
  const parts = ip.split(".");
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
  return ip;
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtBytes(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(2)} MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(iso) {
  if (!iso) return "-";
  return new Date(iso).toLocaleString("zh-CN", { hour12: false });
}

async function copyText(text) {
  if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.copyText) {
    window.webkit.messageHandlers.copyText.postMessage(text);
    return;
  }
  await navigator.clipboard.writeText(text);
}

async function api(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const nativeTab = window.webkit?.messageHandlers?.nativeTab;
if (nativeTab) {
  const library = document.createElement("button");
  library.className = "nav-pill";
  library.dataset.tab = "library";
  library.textContent = "资源库";
  library.title = "管理 Skills 与 AGENTS.md";
  document.querySelector('[data-tab="settings"]').before(library);
}

const settingsNav = document.getElementById("settings-nav");
const accountPreferences = settingsNav.querySelector('[data-section="codex"]');
let activeSection = "general";

function syncNativeTab() {
  if (!nativeTab) return;
  const settings = !settingsNav.hidden && activeSection === "codex";
  nativeTab.postMessage({
    settings,
    tab: settings ? "codex" : document.querySelector(".nav-pill.active")?.dataset.tab,
    top: Math.ceil(document.querySelector(".topbar-sticky").getBoundingClientRect().bottom),
    dark: document.documentElement.dataset.theme === "dark"
  });
}
if (nativeTab && window.hasCodexPanel) {
  const tab = document.createElement("button");
  tab.className = "nav-pill";
  accountPreferences.hidden = false;
  tab.dataset.tab = "codex";
  tab.textContent = "Codex 账号";
  document.querySelector('[data-tab="settings"]').before(tab);
}
if (nativeTab) new ResizeObserver(syncNativeTab).observe(document.querySelector(".topbar-sticky"));
const networkTabs = [...document.querySelectorAll("#network-nav [role=tab]")];
function selectNetwork(name) {
  for (const button of networkTabs) {
    const active = button.dataset.network === name;
    button.tabIndex = active ? 0 : -1;
    button.setAttribute("aria-selected", String(active));
    document.getElementById(button.getAttribute("aria-controls")).hidden = !active;
  }
}
networkTabs.forEach((button, i) => {
  button.addEventListener("click", () => selectNetwork(button.dataset.network));
  button.addEventListener("keydown", event => {
    const n = networkTabs.length;
    const next = {ArrowRight:(i+1)%n, ArrowLeft:(i+n-1)%n, Home:0, End:n-1}[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    networkTabs[next].focus();
    networkTabs[next].click();
  });
});
function switchTab(tabName, section = "general") {
  const detail = networkTabs.find(button => button.dataset.network === tabName);
  if (detail) tabName = "overview";
  if (tabName === "overview") selectNetwork(detail?.dataset.network ?? "summary");
  settingsNav.hidden = tabName !== "settings";
  activeSection = section === "codex" && accountPreferences.hidden ? "general" : section;
  for (const button of settingsNav.children) {
    button.setAttribute("aria-pressed", String(button.dataset.section === activeSection));
  }
  document.querySelectorAll("[data-preferences]").forEach(panel => {
    panel.hidden = panel.dataset.preferences !== activeSection;
  });
  window.scrollTo(0, 0);
  document.querySelectorAll(".nav-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tabName);
    if (b.dataset.tab === tabName) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `tab-${tabName}`);
  });
  document.querySelector(".nav-pill.active")?.scrollIntoView({block: "nearest", inline: "nearest"});
  syncNativeTab();
  detail?.focus({preventScroll:true});
  if (tabName === "settings" && activeSection === "general") {
    renderAutoQuitState();
    requestNativeAxCheck();
  }
  if (tabName === "cleaner") {
    if (typeof loadCleanerOverview === "function") loadCleanerOverview();
  }
  if (tabName === "system") {
    loadSystemOverview();
    requestNativeAxCheck();
    if (typeof refreshActiveSystemTab === "function") refreshActiveSystemTab();
    if (!systemRefreshTimer) {
      systemRefreshTimer = setInterval(() => {
        if (!document.hidden && document.querySelector("#tab-system.active")) {
          loadSystemOverview();
          requestNativeAxCheck();
        }
      }, 5000);
    }
  } else if (systemRefreshTimer) {
    clearInterval(systemRefreshTimer);
    systemRefreshTimer = null;
  }
}

document.querySelectorAll(".nav-pill[data-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});
document.querySelectorAll("[data-section], [data-settings]").forEach(button => {
  button.addEventListener("click", () => switchTab("settings", button.dataset.section || button.dataset.settings));
});
document.getElementById("btn-goto-detector").addEventListener("click", () => {
  switchTab("detector");
  runFullNetworkDetector();
});

const overviewRegion = document.getElementById("overview-region");
const settingsRegion = document.getElementById("cfg-region");
const countryNames = new Intl.DisplayNames(["zh-CN"], { type: "region" });
const countryName = code => /^[A-Z]{2}$/.test(code) ? countryNames.of(code) : "探测中";
function syncRegion(expected) {
  if (![...settingsRegion.options].some(o => o.value === expected)) {
    settingsRegion.add(new Option(countryName(expected), expected));
  }
  if (settingsRegion.value === (cachedConfig?.preferredRegion || "")) settingsRegion.value = expected;
  if (cachedConfig) cachedConfig.preferredRegion = expected;
  overviewRegion.textContent = (expected ? countryName(expected) : "不限") + " ›";
}

function renderStatus(data) {
  lastStatus = data;
  if (!settingsNav.hidden && activeSection === "general") renderAutoQuitState();
  const region = data.regionPolicy;
  if (region) {
    syncRegion(region.expected);
    const summary = document.getElementById("region-summary");
    const state = data.coverage?.locked ? "danger" : !region.actual ? "pending" : region.blocked ? "danger" : "safe";
    summary.dataset.state = state;
    document.getElementById("region-country").textContent = countryName(region.actual);
    document.getElementById("region-mark").setAttribute("d", {
      danger: "M9 9l6 6m0-6-6 6", safe: "M7 12l3 3 7-7", pending: "M9 12h6"
    }[state]);
    const checked = data.exitIp?.lastCheckedAt;
    document.getElementById("region-time").textContent = data.exitIp?.lastError ? "等待重试" :
      checked && region.actual ? new Date(checked).toLocaleTimeString("zh-CN", {hour12:false}) + " 更新" : "";
    const status = document.getElementById("region-status");
    status.textContent = (data.coverage?.locked ? "受管访问已锁定 · " : "") + "默认 " + (region.expected ? countryName(region.expected) : "不限") + " · 出口 " + countryName(region.actual);
    status.style.color = region.blocked ? "var(--red)" : "var(--muted)";
  }
  const c = data.clash;
  const ip = data.exitIp?.current;
  const det = data.detectorSummary;

  document.getElementById("chip-clash-mode").textContent = c.connected
    ? `Clash: ${String(c.mode).toUpperCase()} · ${c.version}`
    : "Clash: 未连接";
  document.getElementById("chip-tun-status").textContent = c.connected
    ? `TUN: ${c.tunEnabled ? "开启" : "关闭"}`
    : "TUN: -";
  document.getElementById("chip-sys-proxy").textContent = (data.coverage?.systemRouted ?? data.systemProxy?.pointingToGate)
    ? `系统代理: 已接管 (${data.gate.proxyAddress.split(":").pop()})`
    : "系统代理: 未接管";

  // Sync system proxy checkbox in Settings
  const sysProxyToggle = document.getElementById("cfg-sys-proxy");
  if (sysProxyToggle && !sysProxyToggle.disabled) {
    sysProxyToggle.checked = Boolean(data.systemProxy?.pointingToGate);
  }

  const verified = ip && (!region || region.actual);
  const exitIp = document.getElementById("kpi-exit-ip");
  const address = verified ? maskIp(ip.ip) : "—";
  // Allow IPv6 to wrap between groups without adding characters to copied addresses.
  if (exitIp.textContent !== address) {
    exitIp.replaceChildren(...address.split(":").flatMap((group, index) =>
      index ? [":", document.createElement("wbr"), group] : [group]));
  }
  document.getElementById("kpi-exit-sub").textContent = `主节点: ${c.primaryLeafNode || "-"}`;
  document.getElementById("kpi-exit-isp").textContent = verified && ip.isp || "—";

  const purityBadge = document.getElementById("kpi-purity-badge");
  if (det && verified) {
    if (det.proxy) {
      purityBadge.className = "status-pill danger";
      purityBadge.textContent = "代理标记";
    } else if (det.hosting) {
      purityBadge.className = "status-pill warn";
      purityBadge.textContent = "机房 IP";
    } else {
      purityBadge.className = "status-pill safe";
      purityBadge.textContent = "住宅/原生";
    }
  } else {
    purityBadge.className = "status-pill neutral";
    purityBadge.textContent = "待体检";
  }

  // KPI 3: Endpoints
  document.getElementById("endpoint-time").textContent = det?.checkedAt
    ? "上次体检 " + new Date(det.checkedAt).toLocaleString("zh-CN", {month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit"})
    : "尚未体检";
  const epBadge = document.getElementById("kpi-ep-badge");
  const epList = document.getElementById("ov-endpoints-list");
  if (det && det.endpoints) {
    const allOk = det.endpoints.every((e) => e.reachable);
    epBadge.className = `status-pill ${allOk ? "safe" : "danger"}`;
    epBadge.textContent = allOk ? "全部可达" : det.endpoints.some(e => e.reachable) ? "部分异常" : "均不可达";
    epList.innerHTML = det.endpoints
      .map(
        (e) => `<div class="ep-mini-row">
        <span class="mono">${esc(e.host)}</span>
        <span class="status-pill ${e.reachable ? "safe" : "danger"}">${
          e.reachable ? `${e.statusCode} · ${e.latencyMs}ms` : esc(e.error || "不可达")
        }</span>
      </div>`
      )
      .join("");
  }

  // KPI 4: Gate requests & blocked count
  const gs = data.gate.stats;
  document.getElementById("kpi-gate-reqs").textContent = `本轮受管请求 ${gs.protectedRequests ?? 0} 次 · 累计拦截 ${data.gate.dbBlockedTotal} 次`;

  // Bottom Left Card
  document.getElementById("ov-gate-addr").textContent = data.gate.proxyAddress;
  document.getElementById("ov-upstream-addr").textContent = data.gate.upstreamAddress;
  document.getElementById("ov-primary-chain").textContent = (c.primaryChain || []).join(" → ") || "-";
  document.getElementById("ov-proxy-dot").className = `dot-status ${data.systemProxy?.pointingToGate ? "" : "warn"}`;

  document.getElementById("cli-snippet").textContent =
    `export HTTP_PROXY=http://${data.gate.proxyAddress} HTTPS_PROXY=http://${data.gate.proxyAddress} ALL_PROXY=socks5://${data.gate.proxyAddress} NO_PROXY=localhost,127.0.0.1,::1`;

  // Bottom Right Card
  const fixPill = document.getElementById("ov-fix-status-pill");
  const alertsEl = document.getElementById("ov-alerts-list");
  const alerts = data.activeAlerts || [];
  const regionOnly = alerts.length === 1 && alerts[0].code.startsWith("REGION_");
  const hideFix = regionOnly || data.hasFixableIssues === false;
  document.getElementById("btn-auto-fix").hidden = hideFix;
  document.getElementById("chk-fix-include-proxy").closest("label").hidden = hideFix;
  if (regionOnly) {
    fixPill.className = "status-pill danger";
    fixPill.textContent = "访问暂停";
    alertsEl.innerHTML = '<div class="ov-alert-item danger"><strong>' +
      (region.actual ? "出口与默认地区不符" : "正在核验出口") +
      '</strong><div>核验通过后自动恢复 Claude 访问。</div></div>';
  } else if (!alerts.length && data.health !== "safe") {
    fixPill.className = "status-pill " + (data.health === "danger" ? "danger" : "warn");
    fixPill.textContent = "需检查";
    alertsEl.textContent = "请查看规则审计";
  } else if (alerts.length === 0) {
    fixPill.className = "status-pill safe";
    fixPill.textContent = "受管路径正常";
    alertsEl.innerHTML = `<div class="ov-alert-ok">仅核验经过门禁的受保护域名请求</div>`;
  } else {
    fixPill.className = `status-pill ${data.health === "danger" ? "danger" : "warn"}`;
    fixPill.textContent = `${alerts.length} 项待处理`;
    alertsEl.innerHTML = alerts
      .map(
        (a) => `<div class="ov-alert-item ${esc(a.level)}">
          <strong>${esc(a.title)}</strong>
          <div class="muted-sm" style="color:inherit;opacity:0.9">${esc(a.detail)}</div>
        </div>`
      )
      .join("");
  }
}

async function runWebRtcProbe() {
  const pill = document.getElementById("det-webrtc-pill");
  const kv = document.getElementById("det-webrtc-kv");
  if (typeof RTCPeerConnection === "undefined") {
    pill.className = "status-pill neutral";
    pill.textContent = "环境不支持";
    kv.innerHTML = `<div class="kv-item"><span class="kv-k">WebRTC 状态</span><span class="kv-v">当前 WebView 禁用了 RTCPeerConnection</span></div>`;
    return null;
  }

  pill.className = "status-pill neutral";
  pill.textContent = "探测中...";

  return new Promise((resolve) => {
    const publicIps = new Set();
    const localIps = new Set();
    let finished = false;
    let pc;

    const finish = () => {
      if (finished) return;
      finished = true;
      try { pc?.close(); } catch {}
      const pubs = Array.from(publicIps);
      const locs = Array.from(localIps);
      const directIp = lastDetectorReport?.directDomestic?.ip;
      const proxyIp = lastDetectorReport?.proxyPurity?.ip;
      const leakedReal = pubs.some((ip) => (directIp && ip === directIp) || (proxyIp && ip !== proxyIp));

      if (pubs.length === 0) {
        pill.className = "status-pill safe";
        pill.textContent = "无公网 UDP 泄露";
      } else if (leakedReal) {
        pill.className = "status-pill danger";
        pill.textContent = "存在 UDP IP 泄露";
      } else {
        pill.className = "status-pill safe";
        pill.textContent = "与代理出口一致";
      }

      kv.innerHTML = `
        <div class="kv-item"><span class="kv-k">UDP 探测结果</span><span class="kv-v">${
          pubs.length === 0 ? "未捕获到公网 UDP 候选地址（安全）" : leakedReal ? "捕获到真实公网 IP" : "与当前代理一致"
        }</span></div>
        <div class="kv-item"><span class="kv-k">公网候选 IP</span><span class="kv-v mono">${pubs.length ? esc(pubs.map(maskIp).join(", ")) : "无"}</span></div>
        <div class="kv-item"><span class="kv-k">本地 / mDNS 候选</span><span class="kv-v mono">${locs.length ? esc(locs.join(", ")) : "无"}</span></div>
      `;
      resolve({ publicIps: pubs, localIps: locs, leakedReal });
    };

    try {
      pc = new RTCPeerConnection({
        iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }, { urls: "stun:stun.l.google.com:19302" }],
      });
      pc.createDataChannel("cg");
      pc.onicecandidate = (ev) => {
        if (!ev.candidate) {
          finish();
          return;
        }
        const cand = ev.candidate.candidate || "";
        const fields = cand.trim().split(/\s+/);
        const addr = fields.length >= 6 ? fields[4] : "";
        if (!addr) return;
        if (
          addr.endsWith(".local") ||
          addr.startsWith("10.") ||
          addr.startsWith("192.168.") ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(addr) ||
          addr.startsWith("127.") ||
          addr.startsWith("fe80:")
        ) {
          localIps.add(addr);
        } else {
          publicIps.add(addr);
        }
      };
      pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => finish());
      setTimeout(finish, 3000);
    } catch {
      finish();
    }
  });
}

function renderDetectorReport(report) {
  if (!report) return;
  lastDetectorReport = report;

  document.getElementById("det-hero-title").textContent = `综合评级 ${report.grade} 级 · ${report.totalScore} / 100 分`;
  document.getElementById("det-hero-sub").textContent =
    `检测完成于 ${fmtTime(report.checkedAt)}（耗时 ${(report.durationMs / 1000).toFixed(2)}s）· 共 ${report.findings.length} 条风控审计发现`;
  document.getElementById("det-score-text").textContent = `${report.totalScore} / 100`;

  document.querySelectorAll(".grade-scale .g-pill").forEach((el) => {
    el.className = "g-pill";
    if (el.dataset.g === report.grade) el.classList.add(`active-${report.grade}`);
  });

  document.getElementById("det-dim-pills").innerHTML = report.dimensions
    .map(
      (d) => `<div class="dim-pill">
        <span>${esc(d.label)} (${d.score}/${d.maxScore})</span>
        <strong style="color:var(--${d.status === "safe" ? "green" : d.status === "warn" ? "yellow" : "red"})">${esc(d.summary)}</strong>
      </div>`
    )
    .join("");

  document.getElementById("btn-det-autofix").classList.toggle("hidden", !report.hasFixableIssues);

  const dd = report.directDomestic;
  document.getElementById("det-direct-ip").textContent = dd.ok ? maskIp(dd.ip) : "不可达";
  document.getElementById("det-direct-loc").textContent = dd.ok ? dd.location || "国内直连" : dd.error || "探测失败";

  const pp = report.proxyPurity;
  document.getElementById("det-proxy-ip").textContent = pp.ok ? maskIp(pp.ip) : "失败";
  document.getElementById("det-proxy-loc").textContent = pp.ok ? `${pp.countryCode} · ${pp.country} ${pp.city || ""}` : pp.error || "探测失败";

  const st = report.stability;
  document.getElementById("det-stability-val").textContent = st.ok
    ? st.stable ? "出口稳定一致" : `⚠存在漂移 (${st.uniqueIps.length} 个 IP)`
    : "探测失败";
  document.getElementById("det-stability-sub").textContent = st.ok
    ? `${st.samples} 次采样: ${st.uniqueIps.map(maskIp).join(", ")}`
    : st.error || "-";

  const pPill = document.getElementById("det-purity-pill");
  pPill.className = `status-pill ${pp.proxy ? "danger" : pp.hosting ? "warn" : pp.ok ? "safe" : "neutral"}`;
  pPill.textContent = pp.networkType === "residential" ? "住宅/原生" : pp.networkType === "datacenter" ? "机房 IP" : pp.networkType === "proxy" ? "代理标记" : pp.networkType === "mobile" ? "移动网络" : "未知";
  document.getElementById("det-purity-kv").innerHTML = `
    <div class="kv-item"><span class="kv-k">网络性质</span><span class="kv-v">${esc(pPill.textContent)}</span></div>
    <div class="kv-item"><span class="kv-k">ISP / 机构</span><span class="kv-v">${esc(pp.isp || pp.org || "-")}</span></div>
    <div class="kv-item"><span class="kv-k">ASN</span><span class="kv-v mono">${esc(pp.asn || "-")}</span></div>
    <div class="kv-item"><span class="kv-k">IPv6 泄露检查</span><span class="kv-v">${esc(report.ipv6Leak.detail)}</span></div>
    <div class="kv-item"><span class="kv-k">风险标签</span><span class="kv-v mono">机房:${pp.hosting} · Proxy:${pp.proxy} · Mobile:${pp.mobile}</span></div>
  `;

  const dns = report.dnsLeak;
  const dnsPill = document.getElementById("det-dns-pill");
  dnsPill.className = `status-pill ${dns.leakedToBanned ? "danger" : dns.ok ? "safe" : "warn"}`;
  dnsPill.textContent = dns.leakedToBanned ? "存在泄露" : dns.ok ? "无泄露" : "探测受限";
  document.getElementById("det-dns-kv").innerHTML = `
    <div class="kv-item"><span class="kv-k">DNS 解析出口 IP</span><span class="kv-v mono">${esc(dns.ok ? maskIp(dns.dnsIp) : dns.error || "-")}</span></div>
    <div class="kv-item"><span class="kv-k">DNS 归属地</span><span class="kv-v">${esc(dns.dnsGeo || "-")}</span></div>
    <div class="kv-item"><span class="kv-k">EDNS 网段</span><span class="kv-v mono">${dns.ednsIp ? `${esc(maskIp(dns.ednsIp))} (${esc(dns.ednsGeo || "")})` : "无 EDNS 泄露"}</span></div>
    <div class="kv-item"><span class="kv-k">Clash TUN DNS 劫持</span><span class="kv-v">${dns.tunDnsHijack ? "已开启 (any:53)" : "未开启"}</span></div>
  `;

  const env = report.envInfo;
  const envPill = document.getElementById("det-env-pill");
  envPill.className = `status-pill ${env.timezoneMatched === false ? "warn" : "safe"}`;
  envPill.textContent = env.timezoneMatched === false ? "时区存在差异" : "环境一致";
  document.getElementById("det-env-kv").innerHTML = `
    <div class="kv-item"><span class="kv-k">系统时区 vs 出口时区</span><span class="kv-v">${esc(env.systemTimezone)} vs ${esc(env.proxyTimezone || "未知")}</span></div>
    <div class="kv-item"><span class="kv-k">浏览器首选语言</span><span class="kv-v">${esc((navigator.languages || [navigator.language]).join(", "))}</span></div>
    <div class="kv-item"><span class="kv-k">Cloudflare Edge / TLS</span><span class="kv-v mono">${esc(pp.cfColo || "-")} · ${esc(pp.cfTls || "-")}</span></div>
    <div class="kv-item"><span class="kv-k">门禁系统代理接管</span><span class="kv-v">${env.systemProxyToGate ? "已接管" : "⚠未接管"}</span></div>
  `;

  document.getElementById("det-endpoints-grid").innerHTML = report.endpoints
    .map(
      (ep) => `<div class="ep-card">
        <div class="panel-head-row" style="margin-bottom:6px">
          <span class="ep-host">${esc(ep.host)}</span>
          <span class="status-pill ${ep.reachable ? "safe" : "danger"}">${
            ep.reachable ? `HTTP ${ep.statusCode} · ${ep.latencyMs}ms` : esc(ep.error || "不可达")
          }</span>
        </div>
        <div class="ep-role">${esc(ep.role)} · 节点: ${esc(ep.leafNode)}</div>
        <div class="muted-sm mono" style="margin-top:4px">${esc(ep.matchedRule)}</div>
      </div>`
    )
    .join("");

  const fBox = document.getElementById("det-findings-list");
  if (report.findings.length === 0) {
    fBox.innerHTML = `<div class="finding-item safe"><div><strong>全部检查通过</strong><div class="muted-sm">当前出口地区、DNS、IPv6 与分流规则均符合 Claude 防封要求。</div></div></div>`;
  } else {
    fBox.innerHTML = report.findings
      .map(
        (f) => `<div class="finding-item ${esc(f.severity)}">
          <div>
            <strong>${esc(f.title)}</strong>
            <div class="muted-sm" style="color:var(--text);opacity:0.85">${esc(f.detail)}</div>
            <div class="muted-sm">建议: ${esc(f.fixHint)}</div>
          </div>
          ${f.fixable ? '<span class="status-pill safe">支持一键修复</span>' : '<span class="status-pill neutral">需手动调整</span>'}
        </div>`
      )
      .join("");
  }
}

async function runFullNetworkDetector() {
  const btn = document.getElementById("btn-run-detector");
  btn.disabled = true;
  btn.textContent = "正在执行 7 项深度探针...";
  try {
    const [res] = await Promise.all([
      api("/api/detector/run", { method: "POST" }),
      runWebRtcProbe(),
    ]);
    renderDetectorReport(res.report);
    await refreshAll();
  } catch (err) {
    alert(`网络体检失败: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "开始检测";
  }
}

function renderChart(series) {
  const box = document.getElementById("chart-container");
  if (!series || series.length === 0) {
    box.innerHTML = `<div class="muted" style="text-align:center;padding:42px 0;">暂无历史流量数据（连接活动后每 10 秒自动聚合入库）</div>`;
    return;
  }
  const maxVal = Math.max(1, ...series.map((s) => Number(s.upBytes || 0) + Number(s.downBytes || 0)));
  const w = 960;
  const h = 135;
  const padL = 10;
  const padR = 10;
  const padB = 22;
  const barAreaH = h - padB - 10;
  const step = (w - padL - padR) / series.length;
  const barW = Math.max(4, Math.min(28, step * 0.65));

  const bars = series
    .map((s, idx) => {
      const total = Number(s.upBytes || 0) + Number(s.downBytes || 0);
      const claude = Number(s.claudeBytes || 0);
      const totalH = Math.max(2, (total / maxVal) * barAreaH);
      const claudeH = Math.max(0, (claude / maxVal) * barAreaH);
      const x = padL + idx * step + (step - barW) / 2;
      const y = h - padB - totalH;
      const cy = h - padB - claudeH;
      const label = s.hourBucket.slice(11, 16);
      const showLbl = series.length <= 16 || idx % Math.ceil(series.length / 12) === 0;
      return `
        <g>
          <title>${esc(s.hourBucket)} | 总流量 ${fmtBytes(total)} | Claude ${fmtBytes(claude)}</title>
          <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${totalH.toFixed(1)}" rx="2" fill="#94a3b8" />
          ${claudeH > 0 ? `<rect x="${x.toFixed(1)}" y="${cy.toFixed(1)}" width="${barW.toFixed(1)}" height="${claudeH.toFixed(1)}" rx="2" fill="var(--primary)" />` : ""}
          ${showLbl ? `<text x="${(x + barW / 2).toFixed(1)}" y="${h - 5}" text-anchor="middle" fill="#64748b" font-size="10">${esc(label)}</text>` : ""}
        </g>`;
    })
    .join("");

  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--muted);margin-bottom:6px;">
      <span>每小时流量分布（蓝色：Claude 生态 · 灰色：其他全网）</span>
      <span>峰值: ${fmtBytes(maxVal)}/h</span>
    </div>
    <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:135px;display:block;">${bars}</svg>`;
}

function renderRanking() {
  if (!cachedStats) return;
  const thead = document.querySelector("#ranking-table thead");
  const tbody = document.querySelector("#ranking-table tbody");

  if (currentRank === "domains") {
    thead.innerHTML = `<tr><th>域名</th><th>上行</th><th>下行</th><th>总流量</th><th>连接数</th></tr>`;
    const rows = cachedStats.topDomains || [];
    tbody.innerHTML = rows.length
      ? rows
          .map(
            (r) => `<tr>
          <td class="mono">${esc(r.domain)}${r.isClaude ? ' <span class="status-pill safe">Claude</span>' : ""}</td>
          <td>${fmtBytes(r.upBytes)}</td>
          <td>${fmtBytes(r.downBytes)}</td>
          <td><strong>${fmtBytes(r.totalBytes)}</strong></td>
          <td>${r.connCount}</td>
        </tr>`
          )
          .join("")
      : `<tr><td colspan="5" class="muted">暂无数据</td></tr>`;
  } else if (currentRank === "nodes") {
    thead.innerHTML = `<tr><th>代理节点 / 出站</th><th>上行</th><th>下行</th><th>总流量</th><th>连接数</th></tr>`;
    const rows = cachedStats.topNodes || [];
    tbody.innerHTML = rows.length
      ? rows
          .map(
            (r) => `<tr>
          <td>${esc(r.node)}</td>
          <td>${fmtBytes(r.upBytes)}</td>
          <td>${fmtBytes(r.downBytes)}</td>
          <td><strong>${fmtBytes(r.totalBytes)}</strong></td>
          <td>${r.connCount}</td>
        </tr>`
          )
          .join("")
      : `<tr><td colspan="5" class="muted">暂无数据</td></tr>`;
  } else {
    thead.innerHTML = `<tr><th>本地进程</th><th>上行</th><th>下行</th><th>总流量</th><th>连接数</th></tr>`;
    const rows = cachedStats.topProcesses || [];
    tbody.innerHTML = rows.length
      ? rows
          .map(
            (r) => `<tr>
          <td class="mono">${esc(r.process)}</td>
          <td>${fmtBytes(r.upBytes)}</td>
          <td>${fmtBytes(r.downBytes)}</td>
          <td><strong>${fmtBytes(r.totalBytes)}</strong></td>
          <td>${r.connCount}</td>
        </tr>`
          )
          .join("")
      : `<tr><td colspan="5" class="muted">暂无数据</td></tr>`;
  }
}

function renderStats(data) {
  cachedStats = data;
  document.getElementById("lbl-range").textContent = currentRange;
  const claudeTotal = Number(data.claudeUpBytes || 0) + Number(data.claudeDownBytes || 0);
  const allTotal = Number(data.totalUpBytes || 0) + Number(data.totalDownBytes || 0);
  document.getElementById("kpi-claude-traffic").textContent = fmtBytes(claudeTotal);
  document.getElementById("kpi-total-traffic").textContent = `全网总流量: ${fmtBytes(allTotal)}`;
  document.getElementById("val-claude-traffic").textContent = fmtBytes(claudeTotal);
  document.getElementById("sub-total-traffic").textContent = `${fmtBytes(allTotal)} (↑${fmtBytes(data.totalUpBytes)} ↓${fmtBytes(data.totalDownBytes)})`;
  renderChart(data.hourlySeries);
  renderRanking();
}

function renderAudit(data) {
  cachedAudit = data;
  const missingCount = (data.missingExplicitRuleDomains || []).length;
  document.getElementById("btn-rules-autofix").classList.toggle("hidden", missingCount === 0);
  document.getElementById("rules-summary-badge").textContent =
    `共 ${data.totalProtected} 项 · 安全 ${data.safeCount} · 预警 ${data.warnCount} · 危险 ${data.dangerCount}`;

  const q = (document.getElementById("input-filter-rules").value || "").trim().toLowerCase();
  const tbody = document.getElementById("audit-tbody");
  tbody.innerHTML = (data.items || [])
    .filter((item) => !q || item.domain.toLowerCase().includes(q) || item.category.toLowerCase().includes(q))
    .map((item) => {
      const r = item.route;
      const d = item.decision;
      let pillClass = "safe";
      let pillText = "安全放行";
      if (d.action === "BLOCK") {
        pillClass = "danger";
        pillText = "拦截阻断";
      } else if (d.action === "WARN" || r.riskLevel === "warn") {
        pillClass = "warn";
        pillText = r.explicitDomainRule ? "⚠有预警" : "⚠靠兜底规则";
      }
      const ruleText = r.matchedRule
        ? `${r.matchedRule.type}${r.matchedRule.payload ? `,${r.matchedRule.payload}` : ""} → ${r.matchedRule.proxy}`
        : "无匹配规则";
      return `<tr>
        <td class="mono">${esc(item.domain)}</td>
        <td>${esc(item.category)}</td>
        <td class="mono">${esc(ruleText)}</td>
        <td>${esc(r.leafNode)}</td>
        <td><span class="status-pill ${pillClass}">${pillText}</span></td>
      </tr>`;
    })
    .join("");

}

function confirmAction(message) {
  const dialog = document.getElementById("confirm-action");
  document.getElementById("confirm-title").textContent = message;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "accept"), {once: true});
  });
}

function renderDomains() {
  document.getElementById("protected-domains").innerHTML = cachedConfig.protectedDomains.map(({domain}) =>
    `<span class="wl-chip">${esc(domain)}<button data-domain="${esc(domain)}" aria-label="移除 ${esc(domain)}">×</button></span>`
  ).join("");
}

async function saveDomains(protectedDomains) {
  cachedConfig = await api("/api/config", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ protectedDomains }),
  });
  renderDomains();
  await refreshAll();
}

document.getElementById("protected-domains").addEventListener("click", async event => {
  const domain = event.target.closest("[data-domain]")?.dataset.domain;
  if (!domain || !await confirmAction(`移除对 ${domain} 的保护？`)) return;
  await saveDomains(cachedConfig.protectedDomains.filter(item => item.domain !== domain));
});

function renderEvents(data) {
  const tbody = document.getElementById("events-tbody");
  const rows = data.events || [];
  tbody.innerHTML = rows.length
    ? rows
        .map((ev) => {
          const pillCls = ev.action === "WARN" ? "warn" : "danger";
          return `<tr>
          <td class="mono">${esc(fmtTime(ev.ts))}</td>
          <td><span class="status-pill ${pillCls}">${esc(ev.action)}</span></td>
          <td class="mono">${esc(ev.domain)}</td>
          <td class="mono">${esc(ev.source)}</td>
          <td>
            <div>${esc(ev.message)}</div>
            ${ev.fixHint ? `<div style="color:var(--primary);font-size:12px;margin-top:3px;">建议: ${esc(ev.fixHint)}</div>` : ""}
          </td>
        </tr>`;
        })
        .join("")
    : `<tr><td colspan="5" class="muted">暂无拦截或告警记录（系统运行安全）</td></tr>`;
}

function renderConfig(cfg) {
  cachedConfig = cfg;
  renderDomains();
  document.getElementById("cfg-launch-at-login").checked = Boolean(cfg.launchAtLogin);
  document.getElementById("cfg-strict-mode").checked = Boolean(cfg.strictMode);
  document.getElementById("cfg-auto-kill").checked = Boolean(cfg.autoKillDirectLeaks);
  document.getElementById("cfg-notify").checked = Boolean(cfg.notificationsEnabled);
  const region = document.getElementById("cfg-region");
  if (cfg.preferredRegion && ![...region.options].some(o => o.value === cfg.preferredRegion))
    region.add(new Option(cfg.preferredRegion, cfg.preferredRegion));
  region.value = cfg.preferredRegion || "";
  document.getElementById("cfg-banned-countries").value = (cfg.bannedCountries || []).join(",");
  document.getElementById("cfg-probe-interval").value = String(cfg.exitIpProbeIntervalSec || 30);
  document.getElementById("cfg-proxy-port").value = String(cfg.proxyPort || 17890);
  document.getElementById("cfg-upstream-port").value = String(cfg.upstreamPort || 7897);
}

function renderAutoFixReport(report) {
  const box = document.getElementById("fix-report-box");
  if (!report) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  const rows = (report.steps || [])
    .map((s) => {
      const icon = s.status === "fixed" ? "✓" : s.status === "failed" ? "×" : "–";
      return `<div class="fix-step">
        <div>${icon}</div>
        <div>
          <div><strong>${esc(s.title)}</strong></div>
          <div class="fix-step-detail">${esc(s.detail)}</div>
        </div>
      </div>`;
    })
    .join("");
  box.innerHTML = `
    <div class="fix-report-head">
      <span>修复完成：修复 ${report.fixedCount} 项 · 跳过 ${report.skippedCount} 项 · 失败 ${report.failedCount} 项</span>
      <button id="btn-close-fix-report" class="btn btn-sm btn-outline">收起</button>
    </div>
    ${rows}
  `;
  document.getElementById("btn-close-fix-report").addEventListener("click", () => {
    box.classList.add("hidden");
  });
}

async function runOneClickAutoFix() {
  const btn = document.getElementById("btn-auto-fix");
  const detBtn = document.getElementById("btn-det-autofix");
  const rulesBtn = document.getElementById("btn-rules-autofix");
  const includeSysProxy = Boolean(document.getElementById("chk-fix-include-proxy")?.checked);

  const prev = btn.textContent;
  [btn, detBtn, rulesBtn].forEach((b) => {
    if (b) b.disabled = true;
  });
  btn.textContent = "正在自动修复...";

  try {
    const res = await api("/api/actions/auto-fix", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ includeSystemProxy: includeSysProxy }),
    });
    renderAutoFixReport(res.report);
    if (res.detectorReport) {
      renderDetectorReport(res.detectorReport);
    }
    await refreshAll();
  } catch (err) {
    alert(`一键修复失败: ${err.message}`);
  } finally {
    [btn, detBtn, rulesBtn].forEach((b) => {
      if (b) b.disabled = false;
    });
    btn.textContent = prev;
  }
}

async function runDomainCheck() {
  const input = document.getElementById("input-check-domain");
  const box = document.getElementById("check-result");
  const domain = input.value.trim();
  if (!domain) return;
  try {
    const { decision, route } = await api(`/api/check?domain=${encodeURIComponent(domain)}`);
    box.classList.remove("hidden");
    const color =
      decision.action === "BLOCK" ? "var(--red)" : decision.action === "WARN" ? "var(--yellow)" : "var(--green)";
    box.innerHTML = `
      <div style="font-weight:700;color:${color}">[${esc(decision.action)}] ${esc(decision.message)}</div>
      ${route ? `<div class="muted-sm">路由链: ${esc(route.chain.join(" → "))} | 命中规则: ${route.matchedRule ? esc(`${route.matchedRule.type},${route.matchedRule.payload} -> ${route.matchedRule.proxy}`) : "无"}</div>` : ""}
      ${decision.fixHint ? `<div class="muted-sm" style="margin-top:4px;color:var(--primary)">${esc(decision.fixHint)}</div>` : ""}
    `;
  } catch (err) {
    box.classList.remove("hidden");
    box.textContent = `检测失败: ${err.message}`;
  }
}

const eventLog = document.getElementById("event-log");
eventLog.addEventListener("toggle", () => {
  if (eventLog.open) refreshAll();
});

let refreshVersion = 0;
const renderedVersion = new Map();
async function refreshAll() {
  const version = ++refreshVersion;
  const range = currentRange;
  // Slow requests can span multiple timer ticks. Reject only replies older than
  // a result already displayed for that panel, not every in-flight request.
  async function update(panel, url, render) {
    try {
      const data = await api(url, { signal: AbortSignal.timeout(12000) });
      if (version <= (renderedVersion.get(panel) ?? 0)) return;
      if (panel === "stats" && range !== currentRange) return;
      render(data);
      renderedVersion.set(panel, version);
    } catch {
      console.warn("Refresh failed:", panel);
    }
  }
  await Promise.all([
    update("status", "/api/status", renderStatus),
    update("stats", `/api/stats?range=${range}`, renderStats),
    update("audit", "/api/audit", renderAudit),
    eventLog.open && !settingsNav.hidden && activeSection === "general"
      ? update("events", "/api/events?limit=50", renderEvents) : null,
  ]);
}

function showSaveToast(msg) {
  const el = document.getElementById("save-toast");
  el.textContent = msg;
  setTimeout(() => {
    if (el.textContent === msg) el.textContent = "";
  }, 2500);
}

// Event Listeners
document.getElementById("btn-theme-toggle").addEventListener("click", () => {
  const curr = document.documentElement.getAttribute("data-theme") || "light";
  applyTheme(curr === "light" ? "dark" : "light");
  syncNativeTab();
});

document.getElementById("btn-mask-ip").addEventListener("click", () => {
  maskIps = document.getElementById("btn-mask-ip").checked;
  localStorage.setItem("cg_mask_ip", maskIps ? "1" : "0");

  if (lastStatus) renderStatus(lastStatus);
  if (lastDetectorReport) renderDetectorReport(lastDetectorReport);
});

document.getElementById("btn-run-detector").addEventListener("click", runFullNetworkDetector);
document.getElementById("btn-auto-fix").addEventListener("click", runOneClickAutoFix);
document.getElementById("btn-det-autofix").addEventListener("click", runOneClickAutoFix);
document.getElementById("btn-rules-autofix").addEventListener("click", runOneClickAutoFix);

document.getElementById("btn-ov-probe-ip").addEventListener("click", async () => {
  await api("/api/actions/probe-ip", { method: "POST" });
  await refreshAll();
});

document.getElementById("cfg-sys-proxy").addEventListener("change", async (e) => {
  const enable = e.target.checked;
  e.target.disabled = true;
  try {
    await api("/api/actions/proxy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enable }),
    });
  } catch {
    e.target.checked = !enable;
    showSaveToast("代理切换失败");
  } finally {
    e.target.disabled = false;
    await refreshAll();
  }
});

for (const [id, field] of [["cfg-launch-at-login", "launchAtLogin"], ["cfg-notify", "notificationsEnabled"]]) {
  document.getElementById(id).addEventListener("change", async ({target}) => {
    target.disabled = true;
    try {
      cachedConfig = await api("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({[field]: target.checked}),
      });
      target.checked = Boolean(cachedConfig[field]);
    } catch {
      target.checked = !target.checked;
      showSaveToast("保存失败，请重试");
    } finally {
      target.disabled = false;
    }
  });
}

document.getElementById("btn-clear-events").addEventListener("click", async () => {
  if (!await confirmAction("清空全部审计日志？")) return;
  await api("/api/events", { method: "DELETE" });
  await refreshAll();
});

document.getElementById("btn-check-domain").addEventListener("click", runDomainCheck);
document.getElementById("input-check-domain").addEventListener("keydown", (e) => {
  if (e.key === "Enter") runDomainCheck();
});
document.getElementById("input-filter-rules").addEventListener("input", () => {
  if (cachedAudit) renderAudit(cachedAudit);
});

document.getElementById("btn-copy-cli").addEventListener("click", async () => {
  await copyText(document.getElementById("cli-snippet").textContent || "");
  const btn = document.getElementById("btn-copy-cli");
  btn.textContent = "已复制";
  setTimeout(() => (btn.textContent = "复制 CLI"), 2000);
});

document.querySelectorAll("#range-tabs .seg-tab").forEach((btn) => {
  btn.addEventListener("click", async () => {
    document.querySelectorAll("#range-tabs .seg-tab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentRange = btn.dataset.range;
    await refreshAll();
  });
});

document.querySelectorAll("#ranking-tabs .seg-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#ranking-tabs .seg-tab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentRank = btn.dataset.rank;
    renderRanking();
  });
});

document.getElementById("btn-add-domain").addEventListener("click", async () => {
  if (!cachedConfig) return;
  const input = document.getElementById("cfg-new-domain");
  const d = input.value.trim().toLowerCase();
  if (!d) return;
  if (cachedConfig.protectedDomains.some(x => x.domain === d)) return showSaveToast("域名已存在");
  await saveDomains([...cachedConfig.protectedDomains, {domain: d, category: "custom", note: "用户自定义"}]);
  input.value = "";
  showSaveToast(`已添加 ${d}`);
});

document.getElementById("btn-save-config").addEventListener("click", async () => {
  if (!cachedConfig) return;
  for (const port of document.querySelectorAll('#tab-settings input[type="number"]')) {
    if (!port.reportValidity()) return;
  }
  const updated = {
    strictMode: document.getElementById("cfg-strict-mode").checked,
    autoKillDirectLeaks: document.getElementById("cfg-auto-kill").checked,
    exitIpProbeIntervalSec: Number(document.getElementById("cfg-probe-interval").value || 30),
    proxyPort: Number(document.getElementById("cfg-proxy-port").value || 17890),
    upstreamPort: Number(document.getElementById("cfg-upstream-port").value || 7897),
    preferredRegion: document.getElementById("cfg-region").value,
    bannedCountries: document
      .getElementById("cfg-banned-countries")
      .value.split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
  };
  try {
    cachedConfig = await api("/api/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updated),
    });
    showSaveToast("设置已保存");
  } catch (err) {
    showSaveToast(err.message || "保存失败，请重试");
    return;
  }
  await refreshAll();
});

// ===== System Optimizer (Swift Quit + Memory + Cache Cleaner) =====
const restartInterface = document.getElementById("restart-interface");
if (window.webkit?.messageHandlers?.systemAction) {
  restartInterface.hidden = false;
  restartInterface.addEventListener("click", event => {
    if (event.isTrusted) window.webkit.messageHandlers.systemAction.postMessage("restartInterface");
  });
}

function requestNativeAxCheck() {
  try {
    window.webkit?.messageHandlers?.systemAction?.postMessage("checkAccessibility");
  } catch {}
}

window.addEventListener("focus", requestNativeAxCheck);
document.getElementById("btn-sys-check-ax")?.addEventListener("click", requestNativeAxCheck);
window.onNativeAccessibilityState = function (trusted, appPath) {
  document.getElementById("sys-ax-path").textContent = appPath || "";
  nativeAxTrusted = Boolean(trusted);
  renderAutoQuitState();
};

function renderAutoQuitState() {
  const aq = lastStatus?.autoQuit || systemOverview?.autoQuit || cachedConfig?.autoQuit;
  if (!aq) return;
  const chk = document.getElementById("sys-autoquit-enabled");
  if (chk) chk.checked = Boolean(aq.enabled);

  const chip = document.getElementById("sys-chip-autoquit");
  const badge = document.getElementById("sys-aq-badge");
  const pill = document.getElementById("sys-aq-card-pill");
  const val = document.getElementById("sys-aq-val");
  const sub = document.getElementById("sys-aq-sub");
  const axFoot = document.getElementById("sys-ax-foot");
  const axBanner = document.getElementById("sys-ax-banner");

  const excludes = aq.excludeApps || [];
  const state = !aq.enabled ? "已关闭" : nativeAxTrusted === true ? "运行中"
    : nativeAxTrusted === false ? "等待授权" : "已开启，待检测";
  if (chip) chip.textContent = `关窗自动退出: ${state}`;
  for (const el of [badge, pill]) {
    if (!el) continue;
    el.className = `status-pill ${!aq.enabled ? "neutral" : nativeAxTrusted ? "safe" : "warn"}`;
    el.textContent = state;
  }
  if (val) val.textContent = state;
  if (sub) sub.textContent = `白名单保护 ${excludes.length} 个应用`;

  if (nativeAxTrusted === true) {
    if (axFoot) axFoot.textContent = "辅助功能权限: 已授权";
    if (axBanner) axBanner.classList.add("hidden");
  } else if (nativeAxTrusted === false) {
    if (axFoot) axFoot.textContent = aq.enabled ? "辅助功能权限: 未授权" : "开启后需授权辅助功能";
    if (axBanner) axBanner.classList.toggle("hidden", !aq.enabled);
  } else {
    if (axFoot) axFoot.textContent = "在 DevDock 菜单栏应用中生效";
    if (axBanner) axBanner.classList.add("hidden");
  }

  const tagsEl = document.getElementById("sys-whitelist-tags");
  if (tagsEl) {
    tagsEl.innerHTML = excludes
      .map(
        (name) =>
          `<span class="wl-chip">${esc(name)}<button type="button" data-remove-wl="${esc(name)}" title="移出白名单">×</button></span>`
      )
      .join("");
  }
}

function renderSystemOverview(data) {
  systemOverview = data;
  if (lastStatus) lastStatus.autoQuit = data.autoQuit;
  const m = data.memory;
  const pct = Number(m.usedPercent || 0);
  const pClass = m.pressureLevel === "critical" ? "danger" : m.pressureLevel === "warn" ? "warn" : "safe";
  const pText = m.pressureLevel === "critical" ? "内存紧张" : m.pressureLevel === "warn" ? "偏高" : "正常";

  document.getElementById("sys-chip-pressure").textContent = `内存压力: ${pText} (${pct}%)`;
  document.getElementById("sys-chip-uptime").textContent = `已连续开机: ${data.uptimeDays} 天`;

  const memBadge = document.getElementById("sys-mem-badge");
  memBadge.className = `status-pill ${pClass}`;
  memBadge.textContent = pText;
  document.getElementById("sys-mem-val").textContent = `${fmtBytes(m.usedBytes)} / ${fmtBytes(m.totalBytes)}`;
  document.getElementById("sys-mem-sub").textContent = `压缩 ${fmtBytes(m.compressedBytes)} · Swap ${fmtBytes(m.swapUsedBytes)}`;
  document.getElementById("sys-mem-foot").textContent = `剩余可用 ${fmtBytes(m.freeBytes)} (${(100 - pct).toFixed(1)}%)`;
  const memBar = document.getElementById("sys-mem-bar");
  memBar.style.width = `${Math.min(100, Math.max(2, pct))}%`;
  memBar.className = `progress-fill ${pClass === "safe" ? "green" : pClass}`;

  const loads = (data.cpu?.loadAvg || []).map((v) => Number(v).toFixed(2));
  const cores = Number(data.cpu?.cores || 8);
  const load1 = Number(data.cpu?.loadAvg?.[0] || 0);
  const loadRatio = Math.min(100, Math.round((load1 / Math.max(1, cores)) * 100));
  const loadClass = load1 > cores * 1.2 ? "danger" : load1 > cores * 0.7 ? "warn" : "safe";
  const loadBadge = document.getElementById("sys-load-badge");
  loadBadge.className = `status-pill ${loadClass}`;
  loadBadge.textContent = `${cores} 核`;
  document.getElementById("sys-load-val").textContent = loads.join(" / ") || "-";
  document.getElementById("sys-load-bar").style.width = `${Math.max(8, loadRatio)}%`;
  const upDays = Number(data.uptimeDays || 0);
  document.getElementById("sys-uptime-foot").textContent =
    upDays >= 14 ? `连续运行 ${upDays} 天（建议择机重启）` : `连续运行 ${upDays} 天`;

  renderAutoQuitState();
  renderSystemProcessTable();
}

function renderSystemProcessTable() {
  const tbody = document.getElementById("sys-proc-tbody");
  if (!tbody || !systemOverview) return;
  const query = (document.getElementById("sys-proc-search")?.value || "").trim().toLowerCase();


  let rows = [...(systemOverview.apps || [])];
  if (query) {
    rows = rows.filter(
      (a) => a.name.toLowerCase().includes(query) || a.bundleName.toLowerCase().includes(query)
    );
  }
  rows.sort((a, b) => (systemSortBy === "cpu" ? b.cpuPercent - a.cpuPercent : b.rssBytes - a.rssBytes));

  tbody.innerHTML = rows
    .map((app) => {
      const key = `${app.isGuiApp ? "app" : "bin"}:${app.name.toLowerCase()}`;
      const checked = selectedAppKeys.has(key) ? "checked" : "";

      const badge = app.isProtected
        ? `<span class="status-pill neutral">系统保护</span>`
        : app.isGuiApp
        ? `<span class="status-pill safe">桌面应用</span>`
        : `<span class="status-pill warn">后台进程</span>`;
      const quitDisabled = app.isProtected ? "disabled" : "";
      return `<tr>
        <td><input type="checkbox" class="sys-proc-chk" data-key="${esc(key)}" data-name="${esc(app.name)}" data-pids="${app.pids.join(",")}" ${checked} ${quitDisabled} /></td>
        <td><strong>${esc(app.name)}</strong> ${badge}</td>
        <td>${app.processCount}</td>
        <td class="mono">${fmtBytes(app.rssBytes)}</td>
        <td class="mono">${Number(app.cpuPercent || 0).toFixed(1)}%</td>
        <td class="mono">${esc(app.uptime)}</td>
        <td>
          <div class="proc-actions">
            <button class="btn btn-sm btn-outline" data-quit-name="${esc(app.name)}" data-quit-pids="${app.pids.join(",")}" ${quitDisabled}>退出</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  const quitSelBtn = document.getElementById("btn-sys-quit-selected");
  if (quitSelBtn) quitSelBtn.disabled = selectedAppKeys.size === 0;
}

function renderCacheCategories(categories) {
  systemCaches = categories;
  const total = categories.reduce((acc, c) => acc + Number(c.sizeBytes || 0), 0);
  const badge = document.getElementById("sys-cache-badge");
  badge.className = `status-pill ${total > 500 * 1024 * 1024 ? "warn" : "safe"}`;
  badge.textContent = "已扫描";
  document.getElementById("sys-cache-val").textContent = fmtBytes(total);
  document.getElementById("sys-cache-sub").textContent = `共 ${categories.length} 类安全缓存`;

  const list = document.getElementById("sys-cache-list");
  list.innerHTML = categories
    .map(
      (cat) => `<label class="cache-row">
        <div class="cache-row-left">
          <input type="checkbox" class="sys-cache-chk" value="${esc(cat.id)}" ${cat.id !== "trash" && cat.sizeBytes > 0 ? "checked" : ""} />
          <div>
            <div class="cache-row-title">${esc(cat.label)} <span class="muted">(${cat.fileCount} 项)</span></div>
            <div class="cache-row-desc">${esc(cat.description)}</div>
          </div>
        </div>
        <span class="cache-row-size mono">${fmtBytes(cat.sizeBytes)}</span>
      </label>`
    )
    .join("");

  updateCacheControls();
}

let cacheBusy = false;
const cleanButton = document.getElementById("btn-sys-clean-cache");
const cleanDialog = document.getElementById("sys-clean-dialog");
const cacheToast = document.getElementById("sys-cache-toast");

function updateCacheControls() {
  document.getElementById("btn-sys-scan-cache").disabled = cacheBusy;
  for (const box of document.querySelectorAll(".sys-cache-chk")) box.disabled = cacheBusy;
  cleanButton.disabled = cacheBusy || !document.querySelector(".sys-cache-chk:checked");
}
document.getElementById("sys-cache-list").addEventListener("change", (event) => {
  const changed = event.target;
  if (changed.matches(".sys-cache-chk:checked")) {
    for (const box of document.querySelectorAll(".sys-cache-chk")) {
      if ((box.value === "trash") !== (changed.value === "trash")) box.checked = false;
    }
  }
  updateCacheControls();
});

async function loadSystemOverview() {
  try {
    const data = await api("/api/system/overview");
    renderSystemOverview(data);
  } catch {}
}

async function refreshCacheList() {
  const res = await api("/api/system/caches");
  renderCacheCategories(res.categories || []);
}

async function scanCaches() {
  if (cacheBusy) return;
  cacheBusy = true;
  document.getElementById("cache-results").hidden = false;
  updateCacheControls();
  const btn = document.getElementById("btn-sys-scan-cache");
  btn.textContent = "扫描中...";
  cacheToast.classList.remove("warn");
  cacheToast.textContent = "正在扫描…";
  try {
    await refreshCacheList();
    cacheToast.textContent = "";
  } catch (err) {
    cacheToast.classList.add("warn");
    cacheToast.textContent = `扫描失败: ${err.message}`;
  } finally {
    cacheBusy = false;
    updateCacheControls();
    btn.textContent = "扫描缓存";
  }
}

async function saveAutoQuitPatch(patch) {
  const saved = await api("/api/system/auto-quit", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (systemOverview) systemOverview.autoQuit = saved;
  if (lastStatus) lastStatus.autoQuit = saved;
  renderAutoQuitState();
  renderSystemProcessTable();
}

document.getElementById("btn-sys-refresh")?.addEventListener("click", loadSystemOverview);
document.getElementById("btn-sys-scan-cache")?.addEventListener("click", scanCaches);

cleanButton.addEventListener("click", () => {
  if (cacheBusy || cleanDialog.open) return;
  const ids = [...document.querySelectorAll(".sys-cache-chk:checked")].map(el => el.value);
  if (!ids.length) return;
  const selected = systemCaches.filter(cat => ids.includes(cat.id));
  const total = selected.reduce((sum, cat) => sum + cat.sizeBytes, 0);
  document.getElementById("sys-clean-summary").textContent =
    selected.map(cat => cat.label).join("、") + `（约 ${fmtBytes(total)}）`;
  cleanDialog.returnValue = "cancel";
  cleanDialog.addEventListener("close", () => {
    if (cleanDialog.returnValue === "clean") cleanSelectedCaches(ids, selected[0].scanId);
  }, { once: true });
  cleanDialog.showModal();
});

async function cleanSelectedCaches(ids, scanId) {
  if (cacheBusy) return;
  cacheBusy = true;
  updateCacheControls();
  cleanButton.textContent = "清理中...";
  cacheToast.classList.remove("warn");
  cacheToast.textContent = "正在清理，请稍候…";
  try {
    const res = await api("/api/system/clean-caches", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, scanId }),
    });
    const errors = res.results.reduce((sum, row) => sum + row.errors, 0);
    const result = `已清理约 ${fmtBytes(res.freedBytes)}` + (errors ? `，${errors} 项失败` : "");
    cacheToast.classList.toggle("warn", errors > 0);
    cacheToast.textContent = result + "，正在重新扫描…";
    try {
      await refreshCacheList();
      cacheToast.textContent = result;
    } catch (err) {
      cacheToast.classList.add("warn");
      cacheToast.textContent = result + `，重新扫描失败: ${err.message}`;
    }
  } catch (err) {
    cacheToast.classList.add("warn");
    cacheToast.textContent = `清理失败: ${err.message}`;
  } finally {
    cacheBusy = false;
    updateCacheControls();
    cleanButton.textContent = "🗑清理选中缓存";
  }
}

document.getElementById("sys-autoquit-enabled")?.addEventListener("change", async (e) => {
  const enabled = Boolean(e.target.checked);
  if (enabled && nativeAxTrusted === false) {
    try {
      window.webkit?.messageHandlers?.systemAction?.postMessage("requestAccessibility");
    } catch {}
  }
  await saveAutoQuitPatch({ enabled });
});

document.getElementById("btn-sys-grant-ax")?.addEventListener("click", () => {
  try {
    window.webkit?.messageHandlers?.systemAction?.postMessage("requestAccessibility");
  } catch {}
});

document.getElementById("btn-sys-wl-add")?.addEventListener("click", async () => {
  const input = document.getElementById("sys-wl-input");
  const name = (input?.value || "").trim();
  if (!name) return;
  const current = (lastStatus?.autoQuit || systemOverview?.autoQuit || cachedConfig?.autoQuit)?.excludeApps;
  if (!current) return showSaveToast("正在读取白名单，请稍后再试");
  if (!current.some((x) => x.toLowerCase() === name.toLowerCase())) {
    await saveAutoQuitPatch({ excludeApps: [...current, name] });
  }
  input.value = "";
});

document.getElementById("sys-whitelist-tags")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-remove-wl]");
  if (!btn) return;
  const target = btn.dataset.removeWl;
  const current = (lastStatus?.autoQuit || systemOverview?.autoQuit || cachedConfig?.autoQuit)?.excludeApps;
  if (!current) return showSaveToast("正在读取白名单，请稍后再试");
  await saveAutoQuitPatch({ excludeApps: current.filter((x) => x !== target) });
});

document.querySelectorAll("#sys-sort-tabs .seg-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#sys-sort-tabs .seg-tab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    systemSortBy = btn.dataset.sort || "rss";
    renderSystemProcessTable();
  });
});

document.getElementById("sys-proc-search")?.addEventListener("input", renderSystemProcessTable);

document.getElementById("sys-proc-check-all")?.addEventListener("change", (e) => {
  const checked = Boolean(e.target.checked);
  document.querySelectorAll(".sys-proc-chk:not(:disabled)").forEach((chk) => {
    chk.checked = checked;
    if (checked) selectedAppKeys.add(chk.dataset.key);
    else selectedAppKeys.delete(chk.dataset.key);
  });
  const quitSelBtn = document.getElementById("btn-sys-quit-selected");
  if (quitSelBtn) quitSelBtn.disabled = selectedAppKeys.size === 0;
});

document.getElementById("sys-proc-tbody")?.addEventListener("click", async (e) => {
  const chk = e.target.closest(".sys-proc-chk");
  if (chk) {
    if (chk.checked) selectedAppKeys.add(chk.dataset.key);
    else selectedAppKeys.delete(chk.dataset.key);
    const quitSelBtn = document.getElementById("btn-sys-quit-selected");
    if (quitSelBtn) quitSelBtn.disabled = selectedAppKeys.size === 0;
    return;
  }

  const quitBtn = e.target.closest("[data-quit-name]");
  if (quitBtn) {
    const name = quitBtn.dataset.quitName;
    const pids = (quitBtn.dataset.quitPids || "")
      .split(",")
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 1);
    if (!await confirmAction(`确定退出 ${name} 吗？`)) return;
    const toast = document.getElementById("sys-proc-toast");
    try {
      const res = await api("/api/system/quit-app", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, pids }),
      });
      if (toast) toast.textContent = `${res.message}`;
      setTimeout(loadSystemOverview, 800);
    } catch (err) {
      if (toast) toast.textContent = `${err.message}`;
    }
  }
});

document.getElementById("btn-sys-quit-selected")?.addEventListener("click", async () => {
  const checkedBoxes = [...document.querySelectorAll(".sys-proc-chk:checked")];
  if (checkedBoxes.length === 0) return;
  if (!await confirmAction(`确定优雅退出选中的 ${checkedBoxes.length} 个应用吗？`)) return;
  const toast = document.getElementById("sys-proc-toast");
  let okCount = 0;
  for (const box of checkedBoxes) {
    const name = box.dataset.name;
    const pids = (box.dataset.pids || "")
      .split(",")
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 1);
    try {
      await api("/api/system/quit-app", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, pids }),
      });
      okCount++;
    } catch {}
  }
  selectedAppKeys.clear();
  if (toast) toast.textContent = `已发送 ${okCount} 个退出请求，${checkedBoxes.length - okCount} 个失败`;
  setTimeout(loadSystemOverview, 900);
});

// === STARTUP ITEMS MANAGER ===
let activeSystemTab = "memory";
let startupOverview = null;
let startupGroupFilter = "all";
let startupStateFilter = "all";
let startupBusy = false;

const systemSubTabs = [...document.querySelectorAll("#system-nav [role=tab]")];

function selectSystemTab(name) {
  activeSystemTab = name === "startup" ? "startup" : "memory";
  for (const button of systemSubTabs) {
    const active = button.dataset.system === activeSystemTab;
    button.tabIndex = active ? 0 : -1;
    button.setAttribute("aria-selected", String(active));
    const panel = document.getElementById(button.getAttribute("aria-controls"));
    if (panel) panel.hidden = !active;
  }
  if (activeSystemTab === "startup") {
    loadStartupItems();
  }
}

function refreshActiveSystemTab() {
  if (activeSystemTab === "startup") {
    loadStartupItems();
  }
}

systemSubTabs.forEach((button, i) => {
  button.addEventListener("click", () => selectSystemTab(button.dataset.system));
  button.addEventListener("keydown", (event) => {
    const n = systemSubTabs.length;
    const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    systemSubTabs[next].focus();
    systemSubTabs[next].click();
  });
});

function setStartupToast(msg, isWarn = false) {
  const el = document.getElementById("startup-toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle("warn", isWarn);
}

async function loadStartupItems() {
  const refreshBtn = document.getElementById("btn-startup-refresh");
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const data = await api("/api/system/startup");
    renderStartupOverview(data);
  } catch (err) {
    setStartupToast(`读取失败: ${err.message}`, true);
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

function renderStartupOverview(data) {
  startupOverview = data;
  const s = data.summary || { total: 0, enabledCount: 0, runningCount: 0, errorCount: 0, totalRssBytes: 0 };

  document.getElementById("startup-chip-enabled").textContent = `已启用: ${s.enabledCount}/${s.total}`;
  document.getElementById("startup-chip-running").textContent = `运行中: ${s.runningCount}`;
  document.getElementById("startup-chip-rss").textContent = `总内存: ${fmtBytes(s.totalRssBytes)}`;

  document.getElementById("startup-kpi-total-badge").textContent = `共 ${s.total} 项`;
  document.getElementById("startup-kpi-enabled").textContent = String(s.enabledCount);
  document.getElementById("startup-kpi-running").textContent = String(s.runningCount);
  document.getElementById("startup-kpi-rss").textContent = fmtBytes(s.totalRssBytes);
  document.getElementById("startup-kpi-error").textContent = String(s.errorCount);

  const errBadge = document.getElementById("startup-kpi-error-badge");
  if (errBadge) {
    errBadge.className = `status-pill ${s.errorCount > 0 ? "danger" : "safe"}`;
    errBadge.textContent = s.errorCount > 0 ? "需关注" : "正常";
  }

  renderStartupGroups();
}

function renderStartupGroups() {
  const container = document.getElementById("startup-groups-container");
  if (!container || !startupOverview) return;

  const query = (document.getElementById("startup-search")?.value || "").trim().toLowerCase();
  const groups = startupOverview.groups || [];
  const items = startupOverview.items || [];

  const filteredGroups = groups.filter(
    (g) => startupGroupFilter === "all" || g.id === startupGroupFilter
  );

  const sectionsHtml = [];
  for (const g of filteredGroups) {
    let gItems = items.filter((it) => it.group === g.id);
    if (startupStateFilter === "enabled") gItems = gItems.filter((it) => it.enabled);
    else if (startupStateFilter === "disabled") gItems = gItems.filter((it) => !it.enabled);
    else if (startupStateFilter === "error") {
      gItems = gItems.filter((it) => it.enabled && !it.running && it.lastExitCode !== null && it.lastExitCode !== 0);
    }
    if (query) {
      gItems = gItems.filter((it) =>
        `${it.name} ${it.label} ${it.program} ${it.note} ${it.plistPath || ""}`
          .toLowerCase()
          .includes(query)
      );
    }
    if (gItems.length === 0) continue;

    const toggleable = gItems.filter((it) => it.canToggle && !it.isProtected);
    const hasDisabled = toggleable.some((it) => !it.enabled);
    const hasEnabled = toggleable.some((it) => it.enabled);
    const groupActions =
      toggleable.length > 1
        ? `<div class="startup-group-actions">
            ${
              hasDisabled
                ? `<button class="btn btn-sm btn-outline" data-startup-group-toggle="${esc(g.id)}" data-enable="true" ${startupBusy ? "disabled" : ""}>本组全开</button>`
                : ""
            }
            ${
              hasEnabled
                ? `<button class="btn btn-sm btn-outline" data-startup-group-toggle="${esc(g.id)}" data-enable="false" ${startupBusy ? "disabled" : ""}>本组全关</button>`
                : ""
            }
          </div>`
        : "";

    const rowsHtml = gItems
      .map((it) => {
        const isErr = it.enabled && !it.running && it.lastExitCode !== null && it.lastExitCode !== 0;
        const badges = [];
        if (it.isProtected) badges.push(`<span class="status-pill neutral">受保护</span>`);
        if (it.requiresAdmin) badges.push(`<span class="status-pill neutral">系统级</span>`);
        if (it.kind === "login-item") badges.push(`<span class="status-pill safe">登录项</span>`);
        if (it.kind === "app-helper") badges.push(`<span class="status-pill warn">内嵌助手</span>`);

        let statusHtml;
        if (!it.enabled) {
          statusHtml = `<span class="status-pill neutral">已停用</span>`;
        } else if (isErr) {
          statusHtml = `<span class="status-pill danger">异常 exit ${it.lastExitCode}</span>`;
        } else if (it.running) {
          statusHtml = `<span class="status-pill safe">运行中 · PID ${it.pid}</span>`;
        } else {
          statusHtml = `<span class="status-pill neutral">未运行</span>`;
        }

        const subParts = [it.label];
        if (it.note) subParts.push(it.note);
        const switchTitle = it.requiresAdmin
          ? "系统级服务需管理员权限，请点右上角「系统登录项设置」管理"
          : it.enabled
          ? "关闭自启并停止"
          : "启用自启并加载";

        return `<tr>
          <td>
            <div class="startup-name-cell">
              <div class="startup-name-row"><strong>${esc(it.name)}</strong> ${badges.join(" ")}</div>
              <div class="startup-sub mono">${esc(subParts.join(" · "))}</div>
            </div>
          </td>
          <td>${esc(it.scheduleText)}</td>
          <td>${statusHtml}</td>
          <td class="mono">${it.rssBytes > 0 ? fmtBytes(it.rssBytes) : "—"}</td>
          <td style="text-align:right;">
            <input
              type="checkbox"
              class="startup-switch"
              data-startup-id="${esc(it.id)}"
              aria-label="${esc(it.name)} 开机启动开关"
              title="${esc(switchTitle)}"
              ${it.enabled ? "checked" : ""}
              ${!it.canToggle || startupBusy ? "disabled" : ""}
            />
          </td>
        </tr>`;
      })
      .join("");

    sectionsHtml.push(`<section class="panel-card">
      <div class="startup-group-head">
        <div class="startup-group-meta">
          <h3>${esc(g.label)}</h3>
          <span class="status-pill neutral">${g.enabledCount}/${g.total} 启用</span>
          ${g.rssBytes > 0 ? `<span class="status-pill neutral mono">${fmtBytes(g.rssBytes)}</span>` : ""}
          ${g.errorCount > 0 ? `<span class="status-pill danger">${g.errorCount} 异常</span>` : ""}
        </div>
        ${groupActions}
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>名称与说明</th>
              <th>模式 / 周期</th>
              <th>实时状态</th>
              <th>内存占用</th>
              <th style="text-align:right; width:72px;">自启</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    </section>`);
  }

  container.className = "startup-groups-stack";
  container.innerHTML =
    sectionsHtml.length > 0
      ? sectionsHtml.join("")
      : `<section class="panel-card"><div class="muted-sm">没有匹配的启动项</div></section>`;
}

async function runStartupToggle(ids, enable, descLabel) {
  if (startupBusy || ids.length === 0) return;
  startupBusy = true;
  renderStartupGroups();
  setStartupToast(`正在${enable ? "启用" : "停用"} ${descLabel}…`);
  try {
    const res = await api("/api/system/startup/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, enable }),
    });
    if (res.overview) renderStartupOverview(res.overview);
    const okCount = (res.results || []).filter((r) => r.ok).length;
    const failList = (res.results || []).filter((r) => !r.ok);
    if (failList.length > 0) {
      setStartupToast(
        `成功 ${okCount} 项，失败 ${failList.length} 项：${failList[0].message}`,
        true
      );
    } else {
      setStartupToast(`已${enable ? "启用" : "停用"} ${okCount} 项`);
    }
  } catch (err) {
    setStartupToast(`操作失败: ${err.message}`, true);
  } finally {
    startupBusy = false;
    renderStartupGroups();
  }
}

document.getElementById("btn-startup-refresh")?.addEventListener("click", loadStartupItems);
document.getElementById("btn-startup-open-settings")?.addEventListener("click", async () => {
  try {
    await api("/api/system/startup/open-settings", { method: "POST" });
  } catch (err) {
    setStartupToast(`打开系统设置失败: ${err.message}`, true);
  }
});
document.getElementById("startup-search")?.addEventListener("input", renderStartupGroups);

document.querySelectorAll("#startup-group-tabs .seg-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#startup-group-tabs .seg-tab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    startupGroupFilter = btn.dataset.group || "all";
    renderStartupGroups();
  });
});

document.querySelectorAll("#startup-state-tabs .seg-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#startup-state-tabs .seg-tab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    startupStateFilter = btn.dataset.state || "all";
    renderStartupGroups();
  });
});

document.getElementById("startup-groups-container")?.addEventListener("change", async (e) => {
  const sw = e.target.closest(".startup-switch");
  if (!sw || !startupOverview) return;
  const id = sw.dataset.startupId;
  const enable = Boolean(sw.checked);
  const item = (startupOverview.items || []).find((it) => it.id === id);
  if (!item) return;

  if (!enable && item.isProtected) {
    const ok = await confirmAction(`确定停用受保护项「${item.name}」吗？停用后可能影响代理或控制台。`);
    if (!ok) {
      sw.checked = true;
      return;
    }
  }
  await runStartupToggle([id], enable, item.name);
});

document.getElementById("startup-groups-container")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-startup-group-toggle]");
  if (!btn || !startupOverview) return;
  const groupId = btn.dataset.startupGroupToggle;
  const enable = btn.dataset.enable === "true";
  const group = (startupOverview.groups || []).find((g) => g.id === groupId);
  if (!group) return;
  const targetIds = (startupOverview.items || [])
    .filter((it) => it.group === groupId && it.canToggle && !it.isProtected && it.enabled !== enable)
    .map((it) => it.id);
  if (targetIds.length === 0) return;

  const ok = await confirmAction(
    `确定${enable ? "开启" : "关闭"}「${group.label}」组的 ${targetIds.length} 个可管理启动项吗？（已跳过受保护项与系统级服务）`
  );
  if (!ok) return;
  await runStartupToggle(targetIds, enable, `${group.label}（${targetIds.length} 项）`);
});

// === SPACE CLEANER ===
const CLN_COLORS = {
  dependencies: "#2563eb",
  junk: "#d97706",
  projects: "#7c3aed",
  models: "#0d9488",
};
const CLN_SCOPE_LABELS = {
  dependencies: "项目依赖",
  junk: "缓存与垃圾",
  projects: "闲置项目",
  models: "本地模型",
};
const CLN_RISK_LABELS = {
  safe: "安全",
  low: "低风险",
  caution: "需确认",
  danger: "高风险",
  protected: "受保护",
};
const CLN_ACTION_LABELS = {
  purge: "直接清理",
  trash: "移入废纸篓",
  "ollama-rm": "ollama rm",
  unlink: "仅移除引用",
  "empty-trash": "永久清空废纸篓",
};

let cleanerOverview = null;
let cleanerScope = "all";
let cleanerChartMode = "treemap";
let cleanerShowAll = false;
let cleanerSelectedIds = new Set();
let cleanerActiveJobId = null;
let cleanerPollTimer = null;
let cleanerCurrentPlan = null;
let cleanerLastAnalysisItems = [];

function clnMaskHome(p) {
  if (!p) return "";
  return String(p).replace(/^\/Users\/[^/]+/, "~");
}

function clnRelativeTime(iso) {
  if (!iso) return "未扫描";
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function setClnToast(msg, isWarn = false) {
  const el = document.getElementById("cln-toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle("warn", isWarn);
}

function getAllCleanerItems() {
  const snap = cleanerOverview?.snapshot;
  if (!snap) return [];
  return [
    ...(snap.dependencies || []),
    ...(snap.junk || []),
    ...(snap.projects || []),
    ...(snap.models || []),
  ];
}

function getFilteredCleanerItems() {
  const all = getAllCleanerItems();
  const query = (document.getElementById("cln-search")?.value || "").trim().toLowerCase();
  const riskFilter = document.getElementById("cln-risk-filter")?.value || "all";
  const staleMin = Number(document.getElementById("cln-stale-filter")?.value || 0);
  const sortBy = document.getElementById("cln-sort")?.value || "size";
  const showIgnored = Boolean(document.getElementById("cln-show-ignored")?.checked);

  const filtered = all.filter((it) => {
    if (cleanerScope !== "all" && it.scope !== cleanerScope) return false;
    if (!showIgnored && it.isIgnored) return false;
    if (riskFilter !== "all" && it.risk !== riskFilter) return false;
    if (it.scope === "projects" && staleMin > 0 && (it.ageDays || 0) < staleMin) return false;
    if (query) {
      const hay = `${it.name} ${it.path} ${it.ecosystem || ""} ${it.provider || ""} ${it.categoryLabel || ""} ${it.riskReason || ""}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (sortBy === "age") return (b.ageDays || 0) - (a.ageDays || 0);
    if (sortBy === "name") return String(a.name).localeCompare(String(b.name));
    return (b.scannedBytes || 0) - (a.scannedBytes || 0);
  });
  return filtered;
}

function isClnItemSelectable(it) {
  if (!it || it.isIgnored || it.isProtected || it.risk === "protected") return false;
  if (it.categoryId === "trash") return false;
  if (!Array.isArray(it.allowedActions) || it.allowedActions.length === 0) return false;
  if (it.scope === "models" && it.usageState !== "idle" && !(it.isSymlink && it.brokenLink)) return false;
  return true;
}

function bulkSelectableItems() {
  // A bulk click must never select hidden rows, whole projects, models or manual-only items.
  return getFilteredCleanerItems().slice(0, cleanerShowAll ? undefined : 100).filter(it =>
    isClnItemSelectable(it) && !it.isManualOnly && it.defaultAction &&
    it.scope !== "projects" && it.scope !== "models" && it.risk !== "danger");
}

function updateClnSelectionBar() {
  const bulk = bulkSelectableItems();
  const allBox = document.getElementById("cln-check-all");
  const count = bulk.filter(it => cleanerSelectedIds.has(it.id)).length;
  allBox.disabled = !bulk.length;
  allBox.checked = count > 0 && count === bulk.length;
  allBox.indeterminate = count > 0 && count < bulk.length;
  const bar = document.getElementById("cln-selection-bar");
  const all = getAllCleanerItems();
  const byId = new Map(all.map((x) => [x.id, x]));
  for (const id of Array.from(cleanerSelectedIds)) {
    if (!byId.has(id) || !isClnItemSelectable(byId.get(id))) cleanerSelectedIds.delete(id);
  }
  const selected = Array.from(cleanerSelectedIds).map((id) => byId.get(id)).filter(Boolean);
  const totalBytes = selected.reduce((sum, x) => sum + (x.scannedBytes || 0), 0);
  document.getElementById("cln-sel-count").textContent = `已选择 ${selected.length} 项`;
  document.getElementById("cln-sel-bytes").textContent = `预计处理 ${fmtBytes(totalBytes)} (估算)`;
  bar.classList.toggle("hidden", selected.length === 0);
}

function renderCleanerSummary() {
  const snap = cleanerOverview?.snapshot;
  const disk = cleanerOverview?.disk || snap?.disk;
  if (disk && disk.totalBytes > 0) {
    document.getElementById("cln-chip-disk").textContent =
      `磁盘: ${fmtBytes(disk.usedBytes)} / ${fmtBytes(disk.totalBytes)} (${disk.usedPercent}%)`;
    document.getElementById("cln-disk-label").textContent =
      `磁盘已用 ${fmtBytes(disk.usedBytes)} / ${fmtBytes(disk.totalBytes)}（可用 ${fmtBytes(disk.availableBytes)}）`;
    const bar = document.getElementById("cln-disk-bar");
    bar.style.width = `${Math.min(100, Math.max(0, disk.usedPercent))}%`;
    bar.className = `progress-fill ${disk.usedPercent >= 90 ? "red" : disk.usedPercent >= 75 ? "yellow" : "green"}`;
  }

  if (snap) {
    const m = snap.metrics;
    document.getElementById("cln-chip-est").textContent =
      `预计可回收(估算): ${fmtBytes(m.estimatedReclaimableBytes)}`;
    const times = Object.values(snap.meta?.scannedAtByScope || {}).sort();
    document.getElementById("cln-chip-time").textContent =
      `上次扫描: ${times.length ? clnRelativeTime(times[times.length - 1]) : "未扫描"}`;
    document.getElementById("cln-disk-sub").textContent =
      `扫描耗时 ${(snap.telemetry.durationMs / 1000).toFixed(1)}s · 预计可回收 ${fmtBytes(m.estimatedReclaimableBytes)}（排除保护项、共享重复与状态未知模型）`;
    document.getElementById("cln-sum-dep").textContent = fmtBytes(m.dependenciesScannedBytes);
    document.getElementById("cln-cnt-dep").textContent = `${m.counts.dependencies} 项`;
    document.getElementById("cln-sum-junk").textContent = fmtBytes(m.junkScannedBytes);
    document.getElementById("cln-cnt-junk").textContent = `${m.counts.junk} 项`;
    document.getElementById("cln-sum-proj").textContent = fmtBytes(m.projectsSourceScannedBytes);
    document.getElementById("cln-cnt-proj").textContent = `${m.counts.projects} 项`;
    document.getElementById("cln-sum-mod").textContent = fmtBytes(m.modelsDedupScannedBytes);
    document.getElementById("cln-cnt-mod").textContent = `${m.counts.models} 项`;

    const trashItem = (snap.junk || []).find((j) => j.categoryId === "trash");
    const emptyBtn = document.getElementById("btn-cln-empty-trash");
    emptyBtn.disabled = !trashItem || trashItem.isIgnored || !trashItem.allowedActions?.includes("empty-trash") ||
      trashItem.authorizedTargetCount === 0 || Boolean(cleanerOverview?.trashSnapshotInvalidated);
    emptyBtn.textContent = trashItem
      ? `清空废纸篓 (${fmtBytes(trashItem.scannedBytes)})…`
      : "清空废纸篓…";

    const warnBox = document.getElementById("cln-warnings");
    if (snap.warnings && snap.warnings.length > 0) {
      warnBox.classList.remove("hidden");
      warnBox.innerHTML = snap.warnings.slice(0, 4).map((w) => `<div>• ${esc(w)}</div>`).join("");
    } else {
      warnBox.classList.add("hidden");
      warnBox.innerHTML = "";
    }
  } else {
    document.getElementById("btn-cln-empty-trash").disabled = true;
    document.getElementById("cln-warnings").classList.add("hidden");
  }

  document.querySelectorAll(".cln-chip-card").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.clnChip === cleanerScope);
  });

  const hist = cleanerOverview?.historySummary;
  if (hist) {
    document.getElementById("cln-hist-summary").textContent =
      `${hist.totalRuns} 次 · 已清理 ${fmtBytes(hist.totalPurgedEstimatedBytes)} · 移入废纸篓 ${fmtBytes(hist.totalTrashedEstimatedBytes)}`;
  }

  const scanning = cleanerOverview?.activeJob?.kind === "scan" && cleanerOverview?.activeJob?.status === "running";
  document.getElementById("btn-cln-scan").disabled = scanning;
  document.getElementById("btn-cln-scan").textContent = scanning ? "扫描中…" : "重新扫描";
  document.getElementById("btn-cln-cancel-scan").classList.toggle("hidden", !scanning);
}

function clnTypeBadges(it) {
  const pills = [];
  if (it.scope === "dependencies") pills.push(`<span class="status-pill neutral">${esc(it.ecosystem)}</span>`);
  else if (it.scope === "junk") pills.push(`<span class="status-pill neutral">${esc(it.categoryLabel)}</span>`);
  else if (it.scope === "projects") pills.push(`<span class="status-pill neutral">Git ${esc(it.gitStatus?.gitAuditState || "")}</span>`);
  else if (it.scope === "models") {
    pills.push(`<span class="status-pill neutral">${esc(it.provider)}${it.isSymlink ? " · 软链" : ""}</span>`);
    if (it.referencedBy?.length) pills.push(`<span class="status-pill low">被 ${it.referencedBy.length} 处引用</span>`);
    if (it.usageState === "active") pills.push(`<span class="status-pill danger">运行中</span>`);
    else if (it.usageState === "unknown") pills.push(`<span class="status-pill warn">状态未知</span>`);
    else pills.push(`<span class="status-pill safe">空闲</span>`);
  }
  const rClass = it.risk === "safe" ? "safe" : it.risk === "low" ? "low" : it.risk === "caution" ? "warn" : it.risk === "danger" ? "danger" : "protected";
  pills.push(`<span class="status-pill ${rClass}">${esc(CLN_RISK_LABELS[it.risk] || it.risk)}</span>`);
  if (it.isIgnored) pills.push(`<span class="status-pill protected">已忽略</span>`);
  if (it.activityTruncated) pills.push(`<span class="status-pill warn">未完整扫描</span>`);
  return `<div class="cln-tags">${pills.join("")}</div>`;
}

function renderCleanerTable() {
  const tbody = document.getElementById("cln-tbody");
  if (!cleanerOverview?.snapshot) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">尚未扫描，请点击右上角「重新扫描」开始只读分析。</td></tr>`;
    document.getElementById("cln-more-row").classList.add("hidden");
    updateClnSelectionBar();
    return;
  }

  const list = getFilteredCleanerItems();
  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">没有符合筛选条件的条目。</td></tr>`;
    document.getElementById("cln-more-row").classList.add("hidden");
    updateClnSelectionBar();
    return;
  }

  const limit = cleanerShowAll ? list.length : 100;
  const shown = list.slice(0, limit);
  tbody.innerHTML = shown
    .map((it) => {
      const sel = isClnItemSelectable(it);
      const checked = sel && cleanerSelectedIds.has(it.id);
      const canReveal = !String(it.path || "").includes("ollama://");
      const canCleanDep = it.scope === "projects" && !it.isIgnored && (it.dependencyItemIds || []).length > 0;
      return `<tr>
        <td><input type="checkbox" class="cln-item-chk" data-cln-id="${esc(it.id)}" ${checked ? "checked" : ""} ${sel ? "" : "disabled"} /></td>
        <td>
          <div class="cln-name-cell">
            <span class="cln-name-title" title="${esc(it.riskReason || "")}">${esc(it.name)}</span>
            <span class="cln-name-path mono">${esc(clnMaskHome(it.path))}</span>
            ${it.riskReason ? `<span class="muted-sm">${esc(it.riskReason)}</span>` : ""}
          </div>
        </td>
        <td>${clnTypeBadges(it)}</td>
        <td>${it.ageDays != null ? `${it.ageDays} 天` : "-"}</td>
        <td style="text-align:right;" class="mono">${fmtBytes(it.scannedBytes)}${it.isSymlink ? " <span class=\"muted-sm\">(引用)</span>" : ""}</td>
        <td>
          <div class="cln-row-actions">
            ${canCleanDep ? `<button type="button" class="btn btn-sm btn-outline" data-cln-dep-only="${esc(it.id)}">仅清依赖</button>` : ""}
            ${canReveal ? `<button type="button" class="btn btn-sm btn-outline" data-cln-reveal="${esc(it.id)}">定位</button>` : ""}
            <button type="button" class="btn btn-sm btn-outline" data-cln-ignore="${esc(it.id)}" data-cln-ignored="${it.isIgnored ? "false" : "true"}">${it.isIgnored ? "取消忽略" : "忽略"}</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  const moreRow = document.getElementById("cln-more-row");
  if (list.length > limit) {
    moreRow.classList.remove("hidden");
    document.getElementById("btn-cln-show-more").textContent = `展开全部（共 ${list.length} 项）`;
  } else {
    moreRow.classList.add("hidden");
  }
  updateClnSelectionBar();
}

function squarifyTreemap(items, x, y, w, h) {
  if (!items.length || w <= 0 || h <= 0) return [];
  const total = items.reduce((s, d) => s + d.value, 0);
  if (total <= 0) return [];
  const scaled = items.map((d) => ({ ...d, area: (d.value / total) * w * h }));
  const rects = [];

  const layoutRow = (row, rx, ry, rw, rh) => {
    const rowSum = row.reduce((s, d) => s + d.area, 0);
    if (rw >= rh) {
      const colW = rowSum / rh;
      let cy = ry;
      for (const item of row) {
        const ch = item.area / colW;
        rects.push({ ...item, x: rx, y: cy, w: colW, h: ch });
        cy += ch;
      }
      return { x: rx + colW, y: ry, w: rw - colW, h: rh };
    }
    const rowH = rowSum / rw;
    let cx = rx;
    for (const item of row) {
      const cw = item.area / rowH;
      rects.push({ ...item, x: cx, y: ry, w: cw, h: rowH });
      cx += cw;
    }
    return { x: rx, y: ry + rowH, w: rw, h: rh - rowH };
  };

  const worst = (row, side) => {
    const s = row.reduce((sum, d) => sum + d.area, 0);
    const maxA = Math.max(...row.map((d) => d.area));
    const minA = Math.min(...row.map((d) => d.area));
    return Math.max((side * side * maxA) / (s * s), (s * s) / (side * side * minA));
  };

  let remaining = [...scaled];
  let row = [];
  let box = { x, y, w, h };

  while (remaining.length > 0) {
    const side = Math.min(box.w, box.h);
    const next = remaining[0];
    if (row.length === 0 || worst([...row, next], side) <= worst(row, side)) {
      row.push(remaining.shift());
    } else {
      box = layoutRow(row, box.x, box.y, box.w, box.h);
      row = [];
    }
  }
  if (row.length > 0) layoutRow(row, box.x, box.y, box.w, box.h);
  return rects;
}

function renderCleanerAnalysis() {
  const snap = cleanerOverview?.snapshot;
  const bar = document.getElementById("cln-stacked-bar");
  const legend = document.getElementById("cln-stacked-legend");
  const svg = document.getElementById("cln-treemap-svg");
  const barsWrap = document.getElementById("cln-bars-wrap");
  if (!snap) {
    bar.innerHTML = "";
    legend.innerHTML = "";
    svg.innerHTML = "";
    barsWrap.innerHTML = `<div class="muted-sm">请先扫描后再查看空间分析</div>`;
    return;
  }

  const m = snap.metrics;
  const parts = [
    { key: "dependencies", cls: "dep", label: "项目依赖", bytes: m.dependenciesScannedBytes },
    { key: "junk", cls: "junk", label: "缓存与垃圾", bytes: m.junkScannedBytes },
    { key: "projects", cls: "proj", label: "闲置项目源码", bytes: m.projectsSourceScannedBytes },
    { key: "models", cls: "mod", label: "本地模型(去重)", bytes: m.modelsDedupScannedBytes },
  ];
  const total = parts.reduce((s, p) => s + p.bytes, 0) || 1;
  bar.innerHTML = parts
    .filter((p) => p.bytes > 0)
    .map((p) => `<div class="cln-stacked-seg ${p.cls}" style="width:${((p.bytes / total) * 100).toFixed(2)}%" title="${esc(p.label)}: ${fmtBytes(p.bytes)}"></div>`)
    .join("");
  legend.innerHTML = parts
    .map((p) => `<span class="cln-legend-item"><span class="cln-chip-dot ${p.cls}"></span>${esc(p.label)} ${fmtBytes(p.bytes)} (${((p.bytes / total) * 100).toFixed(1)}%)</span>`)
    .join("");

  const candidates = getAllCleanerItems()
    .filter((it) => {
      if (it.scope === "models" && !it.dedupPrimary) return false;
      if (it.categoryId === "trash") return false;
      return (it.scannedBytes || 0) > 0;
    })
    .map((it) => ({
      id: it.id,
      name: it.name,
      scope: it.scope,
      path: clnMaskHome(it.path),
      value: it.scope === "projects" ? it.sourceScannedBytes || 0 : it.scannedBytes || 0,
      color: CLN_COLORS[it.scope] || "#64748b",
    }))
    .filter((d) => d.value > 0)
    .sort((a, b) => b.value - a.value);

  const top = candidates.slice(0, 20);
  const restBytes = candidates.slice(20).reduce((s, d) => s + d.value, 0);
  if (restBytes > 0) {
    top.push({ id: "", name: `其他 (${candidates.length - 20} 项)`, scope: "all", path: "", value: restBytes, color: "#64748b" });
  }
  cleanerLastAnalysisItems = top;

  const rects = squarifyTreemap(top, 2, 2, 956, 356);
  svg.innerHTML = rects
    .map((r, idx) => {
      const showTitle = r.w >= 72 && r.h >= 34;
      const showSub = r.w >= 72 && r.h >= 50;
      const shortName = r.name.length > 22 ? r.name.slice(0, 20) + "…" : r.name;
      return `<g>
        <rect class="cln-tm-rect" data-tm-idx="${idx}" x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${Math.max(0, r.w).toFixed(1)}" height="${Math.max(0, r.h).toFixed(1)}" rx="5" fill="${esc(r.color)}"></rect>
        ${showTitle ? `<text class="cln-tm-label" x="${(r.x + 8).toFixed(1)}" y="${(r.y + 20).toFixed(1)}">${esc(shortName)}</text>` : ""}
        ${showSub ? `<text class="cln-tm-sub" x="${(r.x + 8).toFixed(1)}" y="${(r.y + 36).toFixed(1)}">${fmtBytes(r.value)}</text>` : ""}
      </g>`;
    })
    .join("");

  const top10 = candidates.slice(0, 10);
  const maxVal = top10[0]?.value || 1;
  barsWrap.innerHTML = top10
    .map(
      (d) => `<div class="cln-bar-row" data-bar-scope="${esc(d.scope)}" data-bar-name="${esc(d.name)}">
        <span class="cln-bar-label" title="${esc(d.name)}">${esc(d.name)}</span>
        <div class="cln-bar-track"><div class="cln-bar-fill" style="width:${((d.value / maxVal) * 100).toFixed(1)}%;background:${esc(d.color)}"></div></div>
        <span class="cln-bar-size mono">${fmtBytes(d.value)}</span>
      </div>`
    )
    .join("");
}

function renderCleanerHistory(histData) {
  const container = document.getElementById("cln-history-list");
  if (!histData || !histData.runs?.length) {
    container.innerHTML = `<div class="muted-sm">暂无清理记录</div>`;
    return;
  }
  document.getElementById("cln-hist-summary").textContent =
    `${histData.totalRuns} 次 · 已清理 ${fmtBytes(histData.totalPurgedEstimatedBytes)} · 移入废纸篓 ${fmtBytes(histData.totalTrashedEstimatedBytes)}`;
  container.innerHTML = histData.runs
    .map((r) => {
      const itemsHtml = (r.items || [])
        .map((it) => `<div>• [${esc(CLN_ACTION_LABELS[it.action] || it.action)}] ${esc(it.itemName)} (${esc(clnMaskHome(it.targetPath))}) — ${esc(it.status)} ${fmtBytes(it.estimatedBytes)}${it.errorMessage ? ` · ${esc(it.errorMessage)}` : ""}</div>`)
        .join("");
      const deltaTxt = r.observedVolumeDelta != null ? ` · 卷观测变化 ${r.observedVolumeDelta >= 0 ? "+" : ""}${fmtBytes(Math.abs(r.observedVolumeDelta))}` : "";
      return `<details class="cln-hist-run">
        <summary>
          <span>${esc(new Date(r.startedAt).toLocaleString())} · ${esc(r.source)} · ${esc(r.status)}</span>
          <span class="mono">清理 ${fmtBytes(r.purgedEstimatedBytes)} / 废纸篓 ${fmtBytes(r.trashedEstimatedBytes)}${deltaTxt}</span>
        </summary>
        <div class="cln-hist-items">${itemsHtml || "无明细"}</div>
      </details>`;
    })
    .join("");
}

async function loadCleanerHistory() {
  try {
    const data = await api("/api/cleaner/history?limit=50");
    renderCleanerHistory(data);
  } catch {}
}

async function loadCleanerOverview() {
  try {
    const data = await api("/api/cleaner/overview");
    if (cleanerOverview?.snapshot?.meta.scanId !== data.snapshot?.meta.scanId) cleanerSelectedIds.clear();
    cleanerOverview = data;
    renderCleanerSummary();
    renderCleanerTable();
    renderCleanerAnalysis();
    if (data.activeJob && data.activeJob.status === "running") {
      pollCleanerJob(data.activeJob.jobId);
    }
    if (document.getElementById("cln-history-details").open) {
      loadCleanerHistory();
    }
  } catch (err) {
    setClnToast(`读取空间清理状态失败: ${err.message}`, true);
  }
}

function stopCleanerPoll() {
  if (cleanerPollTimer) {
    clearTimeout(cleanerPollTimer);
    cleanerPollTimer = null;
  }
}

async function pollCleanerJob(jobId) {
  stopCleanerPoll();
  cleanerActiveJobId = jobId;
  try {
    const job = await api(`/api/cleaner/jobs/${encodeURIComponent(jobId)}`);
    if (job.kind === "scan") {
      if (job.status === "running") {
        setClnToast("正在只读扫描本机项目、缓存与模型…");
        cleanerPollTimer = setTimeout(() => pollCleanerJob(jobId), 700);
        return;
      }
      cleanerActiveJobId = null;
      if (job.status === "completed") setClnToast("扫描完成");
      else if (job.status === "canceled") setClnToast("扫描已取消", true);
      else setClnToast(`扫描失败: ${job.error || "未知错误"}`, true);
      await loadCleanerOverview();
      return;
    }

    // clean or empty-trash job
    const pct = job.progress?.total ? Math.round((job.progress.done / job.progress.total) * 100) : 0;
    document.getElementById("cln-exec-progress").classList.remove("hidden");
    document.getElementById("cln-exec-bar").style.width = `${job.status === "running" ? pct : 100}%`;
    document.getElementById("cln-exec-label").textContent =
      job.status === "running"
        ? `正在处理 (${job.progress.done}/${job.progress.total}): ${job.progress.currentLabel || ""}`
        : `完成 (${job.status})`;

    if (job.status === "running") {
      document.getElementById("btn-cln-cancel-exec").classList.remove("hidden");
      cleanerPollTimer = setTimeout(() => pollCleanerJob(jobId), 500);
      return;
    }

    cleanerActiveJobId = null;
    document.getElementById("btn-cln-cancel-exec").classList.add("hidden");
    document.getElementById("btn-cln-close-preview").disabled = false;
    const okCnt = (job.results || []).filter((r) => r.status === "succeeded").length;
    const failCnt = (job.results || []).filter((r) => r.status === "failed").length;
    const skipCnt = (job.results || []).filter((r) => r.status === "skipped").length;
    const deltaStr = job.observedVolumeDeltaBytes != null
      ? ` · 卷可用空间观测变化: ${job.observedVolumeDeltaBytes >= 0 ? "+" : "-"}${fmtBytes(Math.abs(job.observedVolumeDeltaBytes))}`
      : "";
    document.getElementById("cln-preview-summary").textContent =
      `执行结束（${job.status}）：成功 ${okCnt}、跳过 ${skipCnt}、失败 ${failCnt}${deltaStr}` + (job.error ? " · " + job.error : "");
    document.getElementById("cln-preview-targets").innerHTML = (job.results || [])
      .map(
        (r) => `<div class="cln-preview-item">
          <div>
            <strong>${esc(r.name)}</strong>
            <div class="muted-sm mono">${esc(clnMaskHome(r.path))}</div>
            ${r.errorMessage ? `<div class="muted-sm">${esc(r.errorMessage)}</div>` : ""}
          </div>
          <span class="status-pill ${r.status === "succeeded" ? "safe" : r.status === "failed" ? "danger" : "warn"}">${esc(r.status)}</span>
        </div>`
      )
      .join("");
    cleanerSelectedIds.clear();
    await loadCleanerOverview();
    await loadCleanerHistory();
  } catch (err) {
    cleanerActiveJobId = null;
    document.getElementById("btn-cln-close-preview").disabled = false;
    document.getElementById("btn-cln-cancel-exec").classList.add("hidden");
    document.getElementById("btn-cln-scan").disabled = false;
    document.getElementById("btn-cln-scan").textContent = "重新扫描";
    document.getElementById("btn-cln-cancel-scan").classList.add("hidden");
    document.getElementById("cln-exec-label").textContent = "查询中断，请重新打开空间清理查看任务状态";
    setClnToast(`查询任务失败: ${err.message}`, true);
  }
}

async function startCleanerScan() {
  try {
    const res = await api("/api/cleaner/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    document.getElementById("btn-cln-scan").disabled = true;
    document.getElementById("btn-cln-scan").textContent = "扫描中…";
    document.getElementById("btn-cln-cancel-scan").classList.remove("hidden");
    pollCleanerJob(res.jobId);
  } catch (err) {
    setClnToast(`启动扫描失败: ${err.message}`, true);
  }
}

async function openCleanerPreview(requestItems) {
  const snap = cleanerOverview?.snapshot;
  if (!snap) return;
  const dialog = document.getElementById("cln-preview-dialog");
  try {
    const plan = await api("/api/cleaner/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scanId: snap.meta.scanId, items: requestItems }),
    });
    cleanerCurrentPlan = plan;
    document.getElementById("cln-preview-title").textContent = "清理计划预览";
    document.getElementById("cln-preview-summary").textContent =
      `共 ${plan.resolvedTargets.length} 项（展开目标 ${plan.totals.targetCount}）· 移入废纸篓约 ${fmtBytes(plan.totals.trashEstimatedBytes)} · 直接清理约 ${fmtBytes(plan.totals.purgeEstimatedBytes)}（计划有效期至 ${new Date(plan.expiresAt).toLocaleTimeString()}）`;
    const warnEl = document.getElementById("cln-preview-warnings");
    if (plan.warnings?.length) {
      warnEl.classList.remove("hidden");
      warnEl.innerHTML = plan.warnings.map((w) => `<div>• ${esc(w)}</div>`).join("");
    } else {
      warnEl.classList.add("hidden");
    }
    document.getElementById("cln-preview-targets").innerHTML = plan.resolvedTargets
      .map(
        (t) => `<div class="cln-preview-item">
          <div>
            <strong>${esc(t.name)}</strong>
            <div class="muted-sm mono">${esc(clnMaskHome(t.path))}</div>
            ${t.warnings?.length ? `<div class="muted-sm">${esc(t.warnings.join("；"))}</div>` : ""}
          </div>
          <div style="text-align:right; flex-shrink:0;">
            <span class="status-pill ${t.action === "purge" || t.action === "ollama-rm" ? "danger" : "warn"}">${esc(CLN_ACTION_LABELS[t.action] || t.action)}</span>
            <div class="mono muted-sm">${fmtBytes(t.estimatedBytes)}</div>
          </div>
        </div>`
      )
      .join("");
    const cBox = document.getElementById("cln-preview-conflicts");
    if (plan.skippedConflicts?.length) {
      cBox.classList.remove("hidden");
      cBox.innerHTML = `<strong>已自动跳过/冲突消解 ${plan.skippedConflicts.length} 项：</strong>` +
        plan.skippedConflicts.map((c) => `<div>• ${esc(c.name || c.itemId)}: ${esc(c.detail)}</div>`).join("");
    } else {
      cBox.classList.add("hidden");
    }
    document.getElementById("cln-exec-progress").classList.add("hidden");
    document.getElementById("btn-cln-cancel-exec").classList.add("hidden");
    document.getElementById("btn-cln-confirm-exec").classList.remove("hidden");
    document.getElementById("btn-cln-confirm-exec").disabled = false;
    document.getElementById("btn-cln-close-preview").disabled = false;
    dialog.showModal();
  } catch (err) {
    setClnToast(`生成清理计划失败: ${err.message}`, true);
  }
}

document.getElementById("btn-goto-cleaner")?.addEventListener("click", () => switchTab("cleaner"));
document.getElementById("btn-cln-scan")?.addEventListener("click", startCleanerScan);
document.getElementById("btn-cln-cancel-scan")?.addEventListener("click", async () => {
  if (!cleanerActiveJobId) return;
  try {
    await api(`/api/cleaner/jobs/${encodeURIComponent(cleanerActiveJobId)}/cancel`, { method: "POST" });
  } catch {}
});

document.querySelectorAll("#cln-scope-tabs .seg-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#cln-scope-tabs .seg-tab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    cleanerScope = btn.dataset.clnScope || "all";
    cleanerShowAll = false;
    renderCleanerSummary();
    renderCleanerTable();
  });
});

document.querySelectorAll(".cln-chip-card").forEach((btn) => {
  btn.addEventListener("click", () => {
    const scope = btn.dataset.clnChip;
    cleanerScope = cleanerScope === scope ? "all" : scope;
    document.querySelectorAll("#cln-scope-tabs .seg-tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.clnScope === cleanerScope);
    });
    renderCleanerSummary();
    renderCleanerTable();
  });
});

document.getElementById("btn-cln-toggle-analysis")?.addEventListener("click", (e) => {
  const listView = document.getElementById("cln-list-view");
  const analysisView = document.getElementById("cln-analysis-view");
  const showAnalysis = analysisView.hidden;
  analysisView.hidden = !showAnalysis;
  listView.hidden = showAnalysis;
  e.currentTarget.textContent = showAnalysis ? "← 返回列表" : "空间分析 ↗";
  if (showAnalysis) renderCleanerAnalysis();
});

document.querySelectorAll("#cln-chart-tabs .seg-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#cln-chart-tabs .seg-tab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    cleanerChartMode = btn.dataset.chart || "treemap";
    document.getElementById("cln-treemap-wrap").classList.toggle("hidden", cleanerChartMode !== "treemap");
    document.getElementById("cln-bars-wrap").classList.toggle("hidden", cleanerChartMode !== "bars");
  });
});

const tmSvg = document.getElementById("cln-treemap-svg");
const tmTooltip = document.getElementById("cln-treemap-tooltip");
tmSvg?.addEventListener("mousemove", (e) => {
  const rect = e.target.closest("[data-tm-idx]");
  if (!rect) {
    tmTooltip.classList.add("hidden");
    return;
  }
  const d = cleanerLastAnalysisItems[Number(rect.dataset.tmIdx)];
  if (!d) return;
  tmTooltip.classList.remove("hidden");
  tmTooltip.innerHTML = `<strong>${esc(d.name)}</strong><div>${esc(CLN_SCOPE_LABELS[d.scope] || "其他")} · ${fmtBytes(d.value)}</div>${d.path ? `<div class="mono muted-sm">${esc(d.path)}</div>` : ""}`;
  const bounds = tmSvg.parentElement.getBoundingClientRect();
  tmTooltip.style.left = `${Math.min(bounds.width - 220, Math.max(8, e.clientX - bounds.left + 12))}px`;
  tmTooltip.style.top = `${Math.max(8, e.clientY - bounds.top + 12)}px`;
});
tmSvg?.addEventListener("mouseleave", () => tmTooltip?.classList.add("hidden"));
tmSvg?.addEventListener("click", (e) => {
  const rect = e.target.closest("[data-tm-idx]");
  if (!rect) return;
  const d = cleanerLastAnalysisItems[Number(rect.dataset.tmIdx)];
  if (!d || d.scope === "all") return;
  cleanerScope = d.scope;
  document.getElementById("cln-search").value = d.name;
  document.getElementById("cln-analysis-view").hidden = true;
  document.getElementById("cln-list-view").hidden = false;
  document.getElementById("btn-cln-toggle-analysis").textContent = "空间分析 ↗";
  document.querySelectorAll("#cln-scope-tabs .seg-tab").forEach((b) => b.classList.toggle("active", b.dataset.clnScope === cleanerScope));
  renderCleanerSummary();
  renderCleanerTable();
});
document.getElementById("cln-bars-wrap")?.addEventListener("click", (e) => {
  const row = e.target.closest("[data-bar-scope]");
  if (!row) return;
  cleanerScope = row.dataset.barScope || "all";
  document.getElementById("cln-search").value = row.dataset.barName || "";
  document.getElementById("cln-analysis-view").hidden = true;
  document.getElementById("cln-list-view").hidden = false;
  document.getElementById("btn-cln-toggle-analysis").textContent = "空间分析 ↗";
  document.querySelectorAll("#cln-scope-tabs .seg-tab").forEach((b) => b.classList.toggle("active", b.dataset.clnScope === cleanerScope));
  renderCleanerSummary();
  renderCleanerTable();
});

["cln-search", "cln-risk-filter", "cln-stale-filter", "cln-sort", "cln-show-ignored"].forEach((id) => {
  document.getElementById(id)?.addEventListener(id === "cln-search" ? "input" : "change", renderCleanerTable);
});
document.getElementById("btn-cln-show-more")?.addEventListener("click", () => {
  cleanerShowAll = true;
  renderCleanerTable();
});

document.getElementById("cln-check-all")?.addEventListener("change", (e) => {
  const checked = Boolean(e.target.checked);
  for (const it of bulkSelectableItems()) {
    if (checked) cleanerSelectedIds.add(it.id);
    else cleanerSelectedIds.delete(it.id);
  }
  renderCleanerTable();
});

document.getElementById("cln-tbody")?.addEventListener("click", async (e) => {
  const chk = e.target.closest(".cln-item-chk");
  if (chk) {
    if (chk.checked) cleanerSelectedIds.add(chk.dataset.clnId);
    else cleanerSelectedIds.delete(chk.dataset.clnId);
    updateClnSelectionBar();
    return;
  }
  const revealBtn = e.target.closest("[data-cln-reveal]");
  if (revealBtn && cleanerOverview?.snapshot) {
    try {
      await api("/api/cleaner/reveal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scanId: cleanerOverview.snapshot.meta.scanId, id: revealBtn.dataset.clnReveal }),
      });
    } catch (err) {
      setClnToast(`定位失败: ${err.message}`, true);
    }
    return;
  }
  const ignoreBtn = e.target.closest("[data-cln-ignore]");
  if (ignoreBtn && cleanerOverview?.snapshot) {
    try {
      await api("/api/cleaner/ignore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scanId: cleanerOverview.snapshot.meta.scanId,
          id: ignoreBtn.dataset.clnIgnore,
          ignored: ignoreBtn.dataset.clnIgnored === "true",
        }),
      });
      setClnToast("已更新忽略列表（请重新扫描生效）");
      await loadCleanerOverview();
    } catch (err) {
      setClnToast(`更新忽略失败: ${err.message}`, true);
    }
    return;
  }
  const depOnlyBtn = e.target.closest("[data-cln-dep-only]");
  if (depOnlyBtn) {
    await openCleanerPreview([{ id: depOnlyBtn.dataset.clnDepOnly, onlyDependencies: true }]);
  }
});

document.getElementById("btn-cln-clear-sel")?.addEventListener("click", () => {
  cleanerSelectedIds.clear();
  const ca = document.getElementById("cln-check-all");
  if (ca) ca.checked = false;
  renderCleanerTable();
});
document.getElementById("btn-cln-preview")?.addEventListener("click", async () => {
  const items = Array.from(cleanerSelectedIds).map((id) => ({ id }));
  if (items.length === 0) return;
  await openCleanerPreview(items);
});

document.getElementById("btn-cln-close-preview")?.addEventListener("click", () => {
  document.getElementById("cln-preview-dialog")?.close();
});
document.getElementById("btn-cln-cancel-exec")?.addEventListener("click", async () => {
  if (!cleanerActiveJobId) return;
  try {
    await api(`/api/cleaner/jobs/${encodeURIComponent(cleanerActiveJobId)}/cancel`, { method: "POST" });
  } catch {}
});
document.getElementById("btn-cln-confirm-exec")?.addEventListener("click", async () => {
  if (!cleanerCurrentPlan) return;
  const btn = document.getElementById("btn-cln-confirm-exec");
  btn.disabled = true;
  btn.classList.add("hidden");
  document.getElementById("btn-cln-close-preview").disabled = true;
  try {
    const res = await api("/api/cleaner/clean", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: cleanerCurrentPlan.planId, confirm: true }),
    });
    cleanerCurrentPlan = null;
    pollCleanerJob(res.jobId);
  } catch (err) {
    document.getElementById("btn-cln-close-preview").disabled = false;
    document.getElementById("cln-preview-summary").textContent = `启动清理失败: ${err.message}`;
  }
});

// Standalone Empty Trash
document.getElementById("btn-cln-empty-trash")?.addEventListener("click", () => {
  const snap = cleanerOverview?.snapshot;
  const trashItem = (snap?.junk || []).find((j) => j.categoryId === "trash");
  if (!trashItem) return;
  document.getElementById("cln-trash-summary").textContent =
    `预计永久清除废纸篓内 ${trashItem.authorizedTargetCount} 个已扫描项目（估算 ${fmtBytes(trashItem.scannedBytes)}）。`;
  const dialog = document.getElementById("cln-trash-dialog");
  dialog.dataset.scanId = snap.meta.scanId;
  dialog.showModal();
});
document.getElementById("btn-cln-trash-cancel")?.addEventListener("click", () => {
  document.getElementById("cln-trash-dialog").close();
});
document.getElementById("btn-cln-trash-confirm")?.addEventListener("click", async () => {
  const dialog = document.getElementById("cln-trash-dialog");
  const scanId = dialog.dataset.scanId;
  dialog.close();
  if (!scanId || scanId !== cleanerOverview?.snapshot?.meta.scanId) {
    setClnToast("扫描结果已变化，请重新确认废纸篓内容", true);
    return;
  }
  try {
    const res = await api("/api/cleaner/empty-trash", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scanId, confirm: true }),
    });
    document.getElementById("cln-preview-title").textContent = "清空废纸篓进度";
    document.getElementById("cln-preview-summary").textContent = "正在永久清空废纸篓…";
    document.getElementById("cln-preview-warnings").classList.add("hidden");
    document.getElementById("cln-preview-conflicts").classList.add("hidden");
    document.getElementById("cln-preview-targets").innerHTML = "";
    document.getElementById("btn-cln-confirm-exec").classList.add("hidden");
    document.getElementById("cln-exec-progress").classList.remove("hidden");
    document.getElementById("cln-preview-dialog").showModal();
    pollCleanerJob(res.jobId);
  } catch (err) {
    setClnToast(`清空废纸篓失败: ${err.message}`, true);
  }
});

// Settings dialog
document.getElementById("btn-cln-settings")?.addEventListener("click", async () => {
  let cfg = cleanerOverview?.config;
  if (!cfg) {
    try { cfg = await api("/api/cleaner/config"); }
    catch (err) { setClnToast(`读取设置失败: ${err.message}`, true); return; }
  }
  document.getElementById("cln-cfg-projects").value = (cfg.projectRoots || []).join("\n");
  document.getElementById("cln-cfg-models").value = (cfg.modelRoots || []).join("\n");
  document.getElementById("cln-cfg-excludes").value = (cfg.excludePaths || []).join("\n");
  document.getElementById("cln-cfg-stale").value = String(cfg.staleThresholdDays || 90);
  const disc = document.getElementById("cln-discovered-roots");
  const extra = (cfg.discoveredProjectRoots || []).filter((r) => !(cfg.projectRoots || []).includes(r));
  disc.innerHTML = extra
    .map((r) => `<button type="button" class="btn btn-sm btn-outline" data-cln-add-root="${esc(r)}">+ 添加 ${esc(clnMaskHome(r))}</button>`)
    .join("");
  const igTags = document.getElementById("cln-ignored-tags");
  igTags.innerHTML = (cfg.ignoredItemPaths || []).length
    ? cfg.ignoredItemPaths.map((p) => `<span class="wl-chip mono">${esc(clnMaskHome(p))} <button type="button" class="link-btn" data-cln-unignore="${esc(p)}">×</button></span>`).join("")
    : `<span class="muted-sm">暂无忽略路径</span>`;
  document.getElementById("cln-settings-dialog").showModal();
});
document.getElementById("cln-discovered-roots")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-cln-add-root]");
  if (!btn) return;
  const ta = document.getElementById("cln-cfg-projects");
  const lines = ta.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.includes(btn.dataset.clnAddRoot)) lines.push(btn.dataset.clnAddRoot);
  ta.value = lines.join("\n");
});
document.getElementById("cln-ignored-tags")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-cln-unignore]");
  if (!btn) return;
  if (!cleanerOverview?.config) return;
  const cur = cleanerOverview.config.ignoredItemPaths || [];
  const next = cur.filter((p) => p !== btn.dataset.clnUnignore);
  try {
    await api("/api/cleaner/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ignoredItemPaths: next }),
    });
    btn.closest(".wl-chip")?.remove();
    await loadCleanerOverview();
  } catch (err) {
    setClnToast(`取消忽略失败: ${err.message}`, true);
  }
});
document.getElementById("btn-cln-cfg-cancel")?.addEventListener("click", () => {
  document.getElementById("cln-settings-dialog").close();
});
document.getElementById("btn-cln-cfg-save")?.addEventListener("click", async () => {
  const splitLines = (id) =>
    document.getElementById(id).value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  try {
    await api("/api/cleaner/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectRoots: splitLines("cln-cfg-projects"),
        modelRoots: splitLines("cln-cfg-models"),
        excludePaths: splitLines("cln-cfg-excludes"),
        staleThresholdDays: Number(document.getElementById("cln-cfg-stale").value || 90),
      }),
    });
    document.getElementById("cln-settings-dialog").close();
    setClnToast("设置已保存，旧快照已失效，请重新扫描");
    await loadCleanerOverview();
  } catch (err) {
    setClnToast(`保存设置失败: ${err.message}`, true);
  }
});

// History
document.getElementById("cln-history-details")?.addEventListener("toggle", (e) => {
  if (e.target.open) loadCleanerHistory();
});
document.getElementById("btn-cln-clear-history")?.addEventListener("click", async () => {
  if (!await confirmAction("确定清空全部清理历史记录吗？（不影响磁盘文件与配置）")) return;
  try {
    await api("/api/cleaner/history", { method: "DELETE" });
    await loadCleanerHistory();
    await loadCleanerOverview();
  } catch (err) {
    setClnToast(`清空历史失败: ${err.message}`, true);
  }
});

(async () => {
  if (location.hash === "#library" && nativeTab) switchTab("library");
  if (location.hash === "#codex" && !accountPreferences.hidden) switchTab("codex");
  if (location.hash === "#settings") switchTab("settings");
  if (/^#(detector|rules|traffic)$/.test(location.hash)) switchTab(location.hash.slice(1));
  if (location.hash === "#system") switchTab("system");
  if (location.hash === "#cleaner") switchTab("cleaner");
  if (location.hash === "#startup") { switchTab("system"); selectSystemTab("startup"); }
  try {
    const cfg = await api("/api/config");
    renderConfig(cfg);
    const det = await api("/api/detector");
    if (det.report) renderDetectorReport(det.report);
  } catch {}
  await refreshAll();
  setInterval(() => { if (!document.hidden) refreshAll(); }, 3000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshAll(); });
})();
