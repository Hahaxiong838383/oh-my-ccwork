const paths = {
  terminal: "M4 5l6 6-6 6m8 1h7",
  threads: "M3 4h15v11H8l-4 4v-4H3z M21 8v11h-8",
  search: "M15 15l5 5 M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0",
  tasks: "M3 6l2 2 3-4m3 3h10M3 15l2 2 3-4m3 3h10",
  books: "M3 4h4v16H3z M10 4h4v16h-4z M16 6l3-1 4 14-3 1z",
  side: "M3 4h18v16H3z M9 4v16",
  diff: "M3 4h18v16H3z M12 4v16 M5 10h5m4 0h5m-2.5-2.5v5",
  controls: "M3 7h5m4 0h9M3 17h10m4 0h4 M8 4h4v6H8z M13 14h4v6h-4z",
  folder: "M3 7V5h6l2 2h10v12H3z",
  new: "M14 5H5v15h15v-9 M10 14l1-4 8-8 3 3-8 8z",
  history: "M3 9a9 9 0 1 1 1 9M3 4v5h5m4-2v5l3 2",
  network:
    "M8 6h8M6 9v6m12-6v6M3 3h6v6H3zM15 3h6v6h-6zM3 15h6v6H3zM15 15h6v6h-6z",
  file: "M5 3h9l5 5v13H5z M14 3v6h5",
  x: "M6 6l12 12M18 6L6 18",
};
for (const el of document.querySelectorAll("[data-i]"))
  el.innerHTML =
    '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' +
    paths[el.dataset.i] +
    '"/></svg>';
const $ = (s) => document.querySelector(s),
  app = $("#app"),
  dlg = $("#dialog"),
  body = $("#body");
let state = { live: [], projects: [] },
  past = [],
  historyError = "",
  selected = "",
  ws,
  term,
  fit,
  owner = false,
  timer,
  reviewSerial = 0;
const enc = new TextEncoder(),
  light = matchMedia("(prefers-color-scheme:dark)");
const origin = location.origin;
function el(tag, txt, cls) {
  const n = document.createElement(tag);
  if (txt != null) n.textContent = txt;
  if (cls) n.className = cls;
  return n;
}
function button(txt, fn, cls = "option") {
  const n = el("button", txt, cls);
  n.onclick = fn;
  return n;
}
function theme() {
  const c = getComputedStyle(document.documentElement),
    v = (k) => c.getPropertyValue(k).trim();
  return {
    background: v("--canvas"),
    foreground: v("--ink"),
    cursor: v("--accent"),
    selectionBackground: light.matches ? "#49645e" : "#c3d9d2",
  };
}
async function api(url, data) {
  const r = await fetch(
    url,
    data === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        },
  );
  if (!r.ok) throw Error((await r.text()).slice(0, 150) || r.status);
  return r.json();
}
function say(msg) {
  $("#status").textContent = msg;
}
function dialog(title) {
  $("#heading").textContent = title;
  body.replaceChildren();
  if (!dlg.open) dlg.showModal();
}
function fail(e) {
  dialog("操作未完成");
  body.append(el("p", e.message));
}
function item(row, live) {
  const b = button(
    "",
    () => (live ? attach(row.key) : preview(row)),
    "item" + (live && row.key === selected ? " selected" : ""),
  );
  b.title = row.title;
  const icon = el("span", live ? "❯" : "◷", "mono");
  b.append(icon, el("span", row.title, "label"));
  if (!live && row.time)
    b.append(
      el(
        "time",
        new Date(row.time).toLocaleDateString("zh-CN", {
          month: "numeric",
          day: "numeric",
        }),
      ),
    );
  const wrap = el("div", null, "session-row");
  const menu = button("⋯", () => manage(row), "session-menu");
  menu.setAttribute("aria-label", "管理会话 " + row.title);
  menu.title = "管理会话";
  wrap.append(b, menu);
  return wrap;
}
function manage(row) {
  dialog("管理会话");
  body.append(el("h3", row.title),
    button("重命名", () => editSession(row, "rename")),
    button(row.loginToken ? "结束待授权终端" : "删除会话", () => editSession(row, row.loginToken ? "close-login" : "delete"), "option danger"));
}
function editSession(row, action) {
  const sid = row.key ? row.sid : row.id;
  const rename = action === "rename";
  const closingLogin = action === "close-login";
  dialog(rename ? "重命名会话" : closingLogin ? "结束待授权终端" : "删除会话");
  const input = el("input", null, "find");
  if (rename) {
    input.value = row.title;
    input.maxLength = 70;
    input.setAttribute("aria-label", "新会话名称");
    body.append(input);
    if (!sid) body.append(el("p", "此 SSH 终端未报告会话 ID。此处可改侧栏名称，官方会话名可在终端用 /rename 修改。", "note"));
  } else if (closingLogin) {
    body.append(el("h3", row.title), el("p", "关闭停在登录页的 CLI 后，此项会从「运行中」移除。已有历史和项目文件会保留。", "note"));
  } else {
    body.append(el("h3", row.title));
    if (row.key && (!row.managed || row.busy)) {
      body.append(el("p", "请先在此终端输入 /exit；结束后可从「最近」删除历史会话。", "note"));
      return;
    }
    body.append(el("p", (row.key ? "将结束这个终端，并" : "将") +
      "永久删除这条 Claude Code 对话和它的子代理记录。项目文件会保留。", "note"));
  }
  const actions = el("div", null, "session-actions");
  const cancel = button("取消", () => dlg.close(), "action");
  const submit = button(rename ? "保存名称" : closingLogin ? "确认结束终端" : row.key ? "结束并删除" : "确认删除", async () => {
    if (submit.disabled) return;
    if (rename && !input.value.trim()) { input.focus(); return; }
    submit.disabled = true;
    try {
      await api("/api/session/manage", { action, sid, key: row.key,
        title: rename ? input.value.trim() : undefined, confirm: rename ? undefined : closingLogin ? row.loginToken : sid });
      await Promise.all([getState(), getPast()]);
      if (!rename && row.key && selected === row.key) {
        finishView(closingLogin ? "终端已结束" : "会话已删除");
      }
      dlg.close();
    } catch (e) { fail(e); }
  }, rename ? "primary" : "action danger");
  actions.append(cancel, submit);
  body.append(actions);
  if (rename) {
    input.select();
    input.onkeydown = e => { if (e.key === "Enter" && !e.isComposing) submit.click(); };
  } else cancel.focus();
}
const drafts = new Map();
let draftMode = localStorage.getItem("hcw-local-draft") === "1";
let lastFolderRender = "";
let folderOpen = {};
try { folderOpen = JSON.parse(localStorage.getItem("hcw-folders")) || {}; } catch {}

function draw() {
  const signature = JSON.stringify([state.live, state.projects, past, selected, historyError]);
  if (signature === lastFolderRender) return;
  lastFolderRender = signature;
  const groups = new Map();
  function group(dir) {
    const key = dir || "";
    if (!groups.has(key)) groups.set(key, { dir: key, live: [], recent: [] });
    return groups.get(key);
  }
  const saved = new Map(past.map(row => [row.id, row]));
  const running = new Set(state.live.map(row => row.sid));
  for (const row of state.live)
    group(row.projectDir || saved.get(row.sid)?.cwd || row.cwd).live.push(row);
  for (const row of past)
    if (!running.has(row.id)) group(row.cwd).recent.push(row);

  const byFolder = [...groups.values()].sort((a,b) =>
    Number(Boolean(b.live.length)) - Number(Boolean(a.live.length)) ||
    (b.recent[0]?.time || 0) - (a.recent[0]?.time || 0) || a.dir.localeCompare(b.dir));
  const tree = $("#folders");
  tree.replaceChildren();
  const leaves = byFolder.map(g => g.dir.split("/").filter(Boolean).pop() || g.dir);
  for (const [i, g] of byFolder.entries()) {
    const label = g.dir === state.projects[0] ? "主目录" : !g.dir ? "目录未知" :
      leaves.indexOf(leaves[i]) === leaves.lastIndexOf(leaves[i]) ? leaves[i] : g.dir;
    const box = el("div", null, "project-folder"), details = el("details");
    const summary = el("summary");
    summary.title = g.dir || label;
    summary.append(el("span", label, "folder-name"), el("span", String(g.live.length+g.recent.length), "folder-count"));
    details.open = folderOpen[g.dir] ?? (g.live.length > 0 || i === 0);
    summary.addEventListener("click", e => {
      e.preventDefault();
      details.open = !details.open;
      folderOpen[g.dir] = details.open;
      localStorage.setItem("hcw-folders", JSON.stringify(folderOpen));
    });
    details.append(summary);
    for (const [rows, live] of [[g.live, true], [g.recent, false]]) {
      if (!rows.length) continue;
      details.append(el("div", live ? "运行中" : "最近", "folder-section"),
        ...rows.map(row => item(row, live)));
    }
    box.append(details);
    if (state.projects.includes(g.dir)) {
      const add = button("+", () => newSession(g.dir), "folder-add");
      add.title = "在此目录新建会话";
      add.setAttribute("aria-label", "在此目录新建会话 " + g.dir);
      box.append(add);
    }
    tree.append(box);
  }
  if (!groups.size || historyError) tree.append(el("p",historyError || "暂无会话","note"));
}
async function getState() {
  const previous = state.historyVersion;
  state = await api("/api/state");
  const current = state.live.find(s => s.key === selected);
  if (current) $("#title").textContent = current.title;
  draw();
  if (previous !== undefined && state.historyVersion !== previous) await getPast();
}
async function getPast(refresh = false) {
  try {
    past = await api("/api/history" + (refresh ? "?refresh=1" : ""));
    historyError = "";
  } catch {
    historyError = "历史索引暂不可用";
  }
  draw();
}
async function preview(r) {
  dialog("历史会话");
  body.append(
    el("h3", r.title),
    el("p", r.cwd || "原项目路径未知", "note"),
    el("p", new Date(r.time).toLocaleString(), "note"),
    button("接回会话", () => launch({ resume: r.id }), "primary"),
  );
  const section = el("section", null, "history-preview");
  body.append(section);
  section.textContent = "正在读取开头的对话…";
  try {
    const messages = await api("/api/preview?id=" + encodeURIComponent(r.id));
    section.replaceChildren();
    if (!messages.length) section.append(el("p", "暂无可预览的文字", "note"));
    for (const m of messages) {
      section.append(
        el("b", m.role === "user" ? "你" : "Claude"),
        el("p", m.text),
      );
    }
  } catch (e) {
    section.textContent = e.message;
  }
}
async function launch(data) {
  try {
    const b = body.querySelector(".primary");
    if (b) b.disabled = true;
    const r = await api("/api/session", data);
    await getState();
    attach(r.key);
    dlg.close();
  } catch (e) {
    fail(e);
  }
}
function newSession(project) {
  dialog("新建会话");
  const title = el("input", null, "find"),
    dirs = el("select");
  title.id = "name";
  title.maxLength = 70;
  title.placeholder = "例如：检查部署脚本";
  dirs.id = "project";
  for (const path of state.projects) {
    const o = el("option", path);
    o.value = path;
    dirs.append(o);
  }
  if (state.projects.includes(project)) dirs.value = project;
  for (const [txt, id, input] of [
    ["会话名称", "name", title],
    ["项目目录", "project", dirs],
  ]) {
    const lab = el("label", txt);
    lab.htmlFor = id;
    body.append(lab, input);
  }
  body.append(
    button(
      "打开官方 CLI",
      () => launch({ title: title.value, cwd: dirs.value }),
      "primary",
    ),
  );
  title.focus();
}
function fitTerm() {
  if (!term || !$("#screen").clientWidth || !$("#screen").clientHeight) return;
  fit.fit();
  if (ws?.readyState === 1)
    ws.send(
      JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }),
    );
}
function updateDraft() {
  $("#draftBar").hidden = !draftMode || !selected;
  $("#localDraft").disabled = !owner;
  $("#draftBar button").disabled = !owner;
  $("#localDraft").value = drafts.get(selected) || "";
}
$("#localDraft").oninput = e => drafts.set(selected, e.target.value);
$("#draftBar").onsubmit = e => {
  e.preventDefault();
  const value = $("#localDraft").value;
  if (!value || /[\x00-\x1f\x7f-\x9f]/.test(value) || !owner || ws?.readyState !== WebSocket.OPEN) return;
  term.paste(value);
  drafts.delete(selected);
  updateDraft();
  term.focus();
};

function finishView(title) {
  clearTimeout(timer);
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  if (term) term.dispose();
  term = null;
  drafts.delete(selected);
  selected = "";
  owner = false;
  updateDraft();
  localStorage.removeItem("hcw-last");
  review(false);
  $("#take").hidden = true;
  $("#title").textContent = title;
  $("#cwd").textContent = "Hostinger";
  say("会话已结束");
  draw();
}
function attach(key) {
  clearTimeout(timer);
  if (dlg.open) dlg.close();
  if (selected === key && ws?.readyState === WebSocket.OPEN) {
    app.classList.remove("mobilelist");
    review(false);
    term.focus();
    return;
  }
  if (ws) {
    ws.onclose = null;
    ws.close();
  }
  if (term) {
    term.dispose();
    term = null;
  }
  selected = key;
  localStorage.setItem("hcw-last", key);
  const row = state.live.find((s) => s.key === key);
  $("#title").textContent = row?.title || key;
  $("#cwd").textContent = row?.cwd || "Hostinger";
  app.classList.remove("mobilelist");
  review(false);
  draw();
  term = new Terminal({
    theme: theme(),
    fontFamily: '"SFMono-Regular",Menlo,Consolas,"Liberation Mono",monospace',
    fontSize: 14,
    lineHeight: 1.16,
    cursorBlink: true,
    scrollback: 2500,
    screenReaderMode: true,
    allowProposedApi: false,
  });
  fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open($("#screen"));
  fitTerm();
  say("正在接回终端");
  owner = false;
  updateDraft();
  $("#take").hidden = true;
  const sock = new WebSocket(
    origin.replace(/^http/, "ws") + "/ws?key=" + encodeURIComponent(key),
  );
  ws = sock;
  sock.binaryType = "arraybuffer";
  sock.onopen = () => {
    if (ws === sock) fitTerm();
  };
  sock.onmessage = (e) => {
    if (ws !== sock) return;
    if (typeof e.data === "string") {
      const d = JSON.parse(e.data);
      if (d.type === "role") {
        owner = d.writer;
        updateDraft();
        term.options.disableStdin = !owner;
        $("#take").hidden = owner;
        say(owner ? "已连接 · 可以输入" : "已连接 · 只读");
        if (owner && !dlg.open && document.activeElement !== $("#localDraft")) term.focus();
        fitTerm();
      }
    } else term.write(new Uint8Array(e.data));
  };
  term.onData((s) => {
    if (owner && sock.readyState === 1) sock.send(enc.encode(s));
  });
  term.onBinary((s) => {
    if (owner && sock.readyState === 1)
      sock.send(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  });
  sock.onclose = () => {
    if (ws !== sock) return;
    owner = false;
    updateDraft();
    $("#take").hidden = true;
    say("连接断开 · 正在重试");
    timer = setTimeout(async () => {
      if (ws !== sock) return;
      try {
        await getState();
        if (ws !== sock) return;
        if (!state.live.some((s) => s.key === key)) {
          finishView("终端已结束");
          getPast(true);
          return;
        }
      } catch {}
      if (ws === sock) attach(key);
    }, 2000);
  };
}
$("#take").onclick = () => {
  if (ws?.readyState === 1) ws.send(JSON.stringify({ type: "take" }));
};
new ResizeObserver(() => requestAnimationFrame(fitTerm)).observe($("#screen"));
light.addEventListener("change", () => {
  if (term) term.options.theme = theme();
});
async function review(on) {
  const serial = ++reviewSerial;
  app.classList.toggle("review", on);
  app.classList.remove("mobilelist");
  $("#reviewToggle").setAttribute("aria-expanded", on);
  $("#reviewLabel").textContent = on ? "结束审阅" : "检查改动";
  if (!on) return;
  const box = $("#diff");
  box.replaceChildren(el("p", "读取工作树…", "reviewmeta"));
  try {
    const r = await api("/api/review?key=" + encodeURIComponent(selected));
    if (serial !== reviewSerial) return;
    box.replaceChildren(
      el(
        "p",
        !r.git
          ? "当前目录不在 Git 仓库内"
          : r.branch +
              " · " +
              (r.sections.length ? "工作区改动" : "工作区干净"),
        "reviewmeta",
      ),
    );
    for (const s of r.sections || []) {
      const sec = el("div", null, "snippet"),
        code = el("pre", null, "code");
      sec.append(
        el("div", s.label + (s.limited ? " · 已截断" : ""), "file"),
        code,
      );
      for (const line of s.text.split("\n"))
        code.append(
          el(
            "span",
            line,
            line.startsWith("+") ? "plus" : line.startsWith("-") ? "minus" : "",
          ),
        );
      box.append(sec);
    }
  } catch (e) {
    if (serial === reviewSerial) box.replaceChildren(el("p", e.message));
  }
}
function sidebar() {
  if (app.classList.contains("review")) review(false);
  app.classList.toggle(
    matchMedia("(max-width:760px)").matches ? "mobilelist" : "collapsed",
  );
}
$("#sideToggle").onclick = sidebar;
$("#sessions").onclick = sidebar;
$("#close").onclick = () => review(false);
$("#reviewToggle").onclick = () => review(!app.classList.contains("review"));
const commands = {
  模型与计划: ["/model", "/plan"],
  用量与上下文: ["/usage", "/context"],
  记忆与工具: ["/memory", "/mcp", "/plugin"],
  任务: ["/tasks"],
  检查点: ["/rewind"],
  分支与导出: ["/branch", "/export"],
  全部命令: ["/help"],
};
let probeSequence = 0;
function socketRoundTrip(sock) {
  return new Promise((resolve, reject) => {
    const seq = ++probeSequence;
    const start = performance.now();
    function finish(ms) {
      clearTimeout(timer);
      sock.removeEventListener("message", receive);
      sock.removeEventListener("close", closed);
      if (ms == null) reject(new Error("终端连接中断或探测超时"));
      else resolve(ms);
    }
    function receive(e) {
      if (typeof e.data !== "string") return;
      const data = JSON.parse(e.data);
      if (data.type === "latency" && data.seq === seq) finish(performance.now() - start);
    }
    function closed() { finish(null); }
    const timer = setTimeout(closed, 3500);
    sock.addEventListener("message", receive);
    sock.addEventListener("close", closed);
    try { sock.send(JSON.stringify({type:"latency",seq})); } catch { closed(); }
  });
}
function connectionPanel() {
  const route = el("p", "", "connection-reading");
  const latency = el("p", "", "connection-reading");
  const toggle = el("input"); toggle.type = "checkbox"; toggle.checked = draftMode;
  toggle.onchange = () => {
    draftMode = toggle.checked;
    localStorage.setItem("hcw-local-draft", draftMode ? "1" : "0");
    updateDraft();
  };
  const label = el("label", null, "draft-choice");
  label.append(toggle, document.createTextNode(" 在此浏览器启用本地输入"));
  const retest = button("重新检测", measure, "action");
  body.append(el("h3","浏览器 → Hostinger"), route, latency, retest,
    el("p","网页由 Tailscale 自动选路。DMIT 11449 用于 SSH 桌面入口。","note"), label,
    el("p","先在本机写好单行文字，再放入官方终端。方向键、快捷键和交互菜单仍在终端操作。","note"));
  async function measure() {
    retest.disabled = true;
    route.textContent = "正在检测 Tailscale 路径…";
    latency.textContent = "正在测量终端往返…";
    const sock = ws;
    await Promise.all([
      (async () => {
        try {
          const d = await api("/api/connection");
          const nameOf = hop => ({direct:"UDP 直连",derp:"DERP 中继 · "+hop.region,"peer-relay":"节点中继"}[hop.kind] || "暂未测得");
          const changed = d.first && d.first.kind !== d.kind;
          route.textContent = "Tailscale 路径 · " + (changed ? nameOf(d.first) + " → " : "") + nameOf(d);
        } catch {route.textContent = "暂时无法检测 Tailscale 路径";}
      })(),
      (async () => {
        if (sock?.readyState !== WebSocket.OPEN) { latency.textContent = "打开运行会话后可测终端往返"; return; }
        const samples = [];
        try {
          for(let i=0;i<5;i++) {
            if(!dlg.open || !latency.isConnected || ws !== sock) return;
            samples.push(await socketRoundTrip(sock));
          }
          samples.sort((a,b)=>a-b);
          latency.textContent = "终端通道往返 · "+Math.round(samples[2])+" ms（5 次中位数）";
        } catch (e) {latency.textContent = e.message;}
      })()
    ]);
    retest.disabled = false;
  }
  measure();
}

function panel(name) {
  dialog(name);
  if (name === "新建会话") return newSession();
  if (name === "连接信息") return connectionPanel();
  if (commands[name]) {
    body.append(el("p", "点选命令后，可在官方 CLI 提示符粘贴并回车。", "note"));
    for (const cmd of commands[name])
      body.append(
        button(cmd, async (e) => {
          try {
            if (!navigator.clipboard) throw Error();
            await navigator.clipboard.writeText(cmd);
            e.target.textContent = cmd + " · 已复制";
          } catch {
            const inp = el("input", null, "find mono command");
            inp.value = cmd;
            inp.readOnly = true;
            e.target.replaceWith(inp);
            inp.focus();
            inp.select();
            if (document.execCommand("copy")) inp.title = "已复制";
          }
        }),
      );
    return;
  }
  if (name === "搜索会话和操作") {
    const input = el("input", null, "find");
    input.placeholder = "搜索会话名、项目目录或操作";
    body.append(input);
    input.oninput = () => {
      for (const b of body.querySelectorAll("button"))
        b.hidden = !(b.textContent + " " + (b.dataset.folder || ""))
          .toLowerCase()
          .includes(input.value.toLowerCase());
    };
    input.focus();
    const running = new Set(state.live.map(r => r.sid));
    for (const r of [...state.live, ...past.filter(r => !running.has(r.id))]) {
      const choice = button(r.title, () => r.key ? attach(r.key) : preview(r));
      choice.dataset.folder = r.projectDir || r.cwd || "";
      choice.title = choice.dataset.folder;
      body.append(choice);
    }
  }
  for (const k of ["新建会话", "检查改动", ...Object.keys(commands)])
    body.append(
      button(k, () => {
        if (k === "检查改动") {
          dlg.close();
          review(true);
        } else panel(k);
      }),
    );
}
document
  .querySelectorAll("[data-page]")
  .forEach((b) => (b.onclick = () => panel(b.dataset.page)));
$("#dismiss").onclick = () => dlg.close();
dlg.addEventListener("close", () => {
  if (owner && term) term.focus();
});
$("#shortcut").textContent = /Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K";
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    panel("搜索会话和操作");
  } else if (
    e.key === "Escape" &&
    !dlg.open &&
    app.classList.contains("review")
  )
    review(false);
});
async function boot() {
  try {
    getPast();
    await getState();
    const last = localStorage.getItem("hcw-last");
    const key =
      state.live.find((s) => s.key === last)?.key ||
      state.live.find((s) => s.key === "hostinger-claude")?.key ||
      state.live[0]?.key;
    if (key) attach(key);
    else {
      say("请选择项目以启动会话");
      newSession();
    }
  } catch (e) {
    say("连接失败 · " + e.message);
    setTimeout(boot, 5000);
  }
}
boot();
setInterval(() => {
  if (!document.hidden) getState().catch(() => {});
}, 20000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    getState().catch(() => {});
    getPast();
  }
});
