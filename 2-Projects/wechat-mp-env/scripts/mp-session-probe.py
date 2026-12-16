"""Read the official account's version page in a disposable background tab and strictly clean up leaked tabs."""
import json
import os
import sys
import time
import urllib.request

sys.path.insert(0, "/config/tools/py-site")
import websocket


PORTAL = "https://mp.weixin.qq.com/"
PROTECTED = PORTAL + "wxamp/home/guide"
PAGE_STATE = r"""(() => {
  if (location.origin !== 'https://mp.weixin.qq.com') return 'WAIT';
  const visible = e => e && e.getClientRects().length > 0 &&
    getComputedStyle(e).visibility !== 'hidden';
  const loginMessage = /login timed out|session (?:has )?expired|please log in again|登录超时|登录已过期|请重新登录/i;
  const expired = [...document.querySelectorAll('h2, [role="alert"], [role="dialog"]')]
    .some(e => visible(e) && loginMessage.test(e.innerText));
  if (expired) return 'LOGIN_REQUIRED';
  if (visible(document.querySelector('.login__type__container__scan__qrcode')))
    return 'LOGIN_REQUIRED';
  if (![...document.querySelectorAll('.menu_box_other_item_info .text_overflow')]
    .some(e => visible(e) && e.innerText.trim() === '哈哈熊成长学伴小助手')) return 'WAIT';
  if (location.pathname === '/wxamp/wacodepage/getcodepage') {
    for (const row of document.querySelectorAll('.online_version .code_version_log')) {
      if (!visible(row)) continue;
      const values = [...row.querySelectorAll('.simple_preview_value')]
        .filter(visible).map(e => e.innerText.trim());
      if (values.some(v => /^\d+(?:\.\d+){1,3}$/.test(v)) &&
          values.some(v => /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(v))) return 'LOGGED_IN';
    }
    return 'WAIT';
  }
  const menu = [...document.querySelectorAll('a')].find(e => visible(e) &&
    e.origin === location.origin && e.pathname === '/wxamp/wacodepage/getcodepage');
  if (menu) { location.assign(menu.href); return 'OPENING'; }
  return 'WAIT';
})()"""


def http_close_target(endpoint, target_id):
    if not target_id:
        return
    try:
        urllib.request.urlopen(f"{endpoint.rstrip('/')}/json/close/{target_id}", timeout=4).read()
    except Exception:
        pass


def prune_excess_tabs(endpoint, keep_max=2):
    try:
        with urllib.request.urlopen(f"{endpoint.rstrip('/')}/json/list", timeout=4) as res:
            pages = [t for t in json.load(res) if t.get("type") == "page"]
        for t in pages[keep_max:]:
            http_close_target(endpoint, t.get("id"))
    except Exception:
        pass


class Browser:
    def __init__(self, endpoint):
        with urllib.request.urlopen(endpoint.rstrip("/") + "/json/version", timeout=5) as res:
            url = json.load(res)["webSocketDebuggerUrl"]
        self.ws = websocket.create_connection(url, timeout=6, suppress_origin=True)
        self.seq = 0

    def call(self, method, params=None, session=None):
        self.seq += 1
        message = {"id": self.seq, "method": method, "params": params or {}}
        if session:
            message["sessionId"] = session
        self.ws.send(json.dumps(message))
        while True:
            reply = json.loads(self.ws.recv())
            if reply.get("id") == self.seq:
                if "error" in reply:
                    raise RuntimeError(method)
                return reply["result"]


def check_tab(browser, session):
    def navigate(url):
        result = browser.call("Page.navigate", {"url": url}, session)
        if result.get("errorText"):
            raise RuntimeError("navigation failed")

    browser.call("Network.enable", session=session)
    browser.call("Network.setCacheDisabled", {"cacheDisabled": True}, session)
    navigate(PORTAL)
    previous_login_document = None
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        reply = browser.call("Runtime.evaluate", {
            "expression": "[performance.timeOrigin, " + PAGE_STATE + "]", "returnByValue": True,
        }, session)
        sample = reply.get("result", {}).get("value")
        if not sample:
            time.sleep(0.4)
            continue
        document_id, state = sample
        if state == "LOGGED_IN":
            return state
        if state == "LOGIN_REQUIRED":
            if previous_login_document is not None:
                if previous_login_document != document_id:
                    return "EXPIRED"
                time.sleep(0.4)
                continue
            navigate(PROTECTED)
            previous_login_document = document_id
        time.sleep(0.4)
    return "UNKNOWN"


def probe():
    endpoint = os.environ.get("WXDT_CDP", "http://127.0.0.1:9333")
    browser = Browser(endpoint)
    target = None
    try:
        target = browser.call("Target.createTarget", {"url": "about:blank", "background": True})["targetId"]
        session = browser.call("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
        return check_tab(browser, session)
    finally:
        try:
            browser.ws.close()
        except Exception:
            pass
        # Always close via independent HTTP connection so timed-out WebSocket never leaks tabs
        http_close_target(endpoint, target)
        prune_excess_tabs(endpoint, keep_max=2)


if __name__ == "__main__":
    try:
        status = probe()
    except Exception:
        status = "UNKNOWN"
    print(status)
    sys.exit({"LOGGED_IN": 0, "EXPIRED": 3, "UNKNOWN": 2}[status])
