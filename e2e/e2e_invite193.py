# New-user invitation test (1.9.3): the one-time password box in dark mode, "Email them an invitation", the link that lets the person choose
# a password and signs them in, "Email it" / "Email again", the expired one-time password, and the missing public address warning.
# Starts its own tiny SMTP server on 127.0.0.1:2525 to catch the mail. Needs the app on 127.0.0.1:3992 with a FRESH data dir:
#   DATA_DIR=/tmp/data-3992 WEB_DIR=web/dist PORT=3992 node server/src/index.js &      then   python e2e/e2e_invite193.py
import asyncio, email, glob, re, sqlite3, sys, threading, time
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:3992"
H = {"X-SL-Client": "web", "Content-Type": "application/json"}
errors, mails = [], []


def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name + (f"  [{extra}]" if extra and not cond else ""), flush=True)
    if not cond:
        errors.append(name)


async def handle(r, w):
    w.write(b"220 sink\r\n"); await w.drain()
    data, indata = [], False
    while True:
        line = await r.readline()
        if not line:
            break
        if indata:
            if line == b".\r\n":
                indata = False
                msg = email.message_from_bytes(b"".join(data))
                part = msg if not msg.is_multipart() else msg.get_payload()[0]
                mails.append({"to": msg["To"], "text": part.get_payload(decode=True).decode("utf8", "replace")})
                data = []; w.write(b"250 ok\r\n")
            else:
                data.append(line[1:] if line.startswith(b"..") else line)
        else:
            c = line[:4].upper()
            if c == b"EHLO": w.write(b"250-sink\r\n250 8BITMIME\r\n")
            elif c == b"DATA": w.write(b"354 go\r\n"); indata = True
            elif c == b"QUIT": w.write(b"221 bye\r\n"); await w.drain(); break
            else: w.write(b"250 ok\r\n")
        await w.drain()


def sink():
    async def main():
        srv = await asyncio.start_server(handle, "127.0.0.1", 2525)
        async with srv:
            await srv.serve_forever()
    asyncio.run(main())


threading.Thread(target=sink, daemon=True).start(); time.sleep(0.5)
link_of = lambda m: re.search(r"(http://\S+/reset\?token=[\w-]+&invite=1)", m["text"]).group(1)
otp_of = lambda m: re.search(r"one-time password: (\S+)", m["text"]).group(1)

with sync_playwright() as p:
    br = p.chromium.launch()
    ctx = br.new_context(viewport={"width": 390, "height": 844}, locale="en-US", color_scheme="dark")
    api = lambda m, path, body=None: getattr(ctx.request, m)(BASE + "/api" + path, headers=H, data=body)
    api("post", "/setup", {"name": "Admin", "username": "admin", "password": "correct-horse"})
    api("patch", "/me", {"theme": "dark"})
    page = ctx.new_page(); page.set_default_timeout(8000)
    errs = []
    page.on("pageerror", lambda e: errs.append(str(e)))
    field = lambda label: page.locator(f"label.field:has(> span:text-matches('^{label}')) input")
    no_overflow = lambda: page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth")

    def add_user(name, username, email_addr=""):
        page.goto(BASE + "/#/admin/people/users"); page.reload(); page.get_by_role("button", name="Add user").first.click()
        field("Your name").fill(name); field("Username").fill(username)
        if email_addr:
            field("Email").fill(email_addr)

    def contrast(sel):
        return page.evaluate("""(sel) => [...document.querySelectorAll(sel)].map(b => { const c = getComputedStyle(b); return [c.color, c.backgroundColor]; })""", sel)

    # ---- without a mail server there is no email option, and the box is readable in dark mode
    add_user("Noor", "noor", "noor@example.com")
    check("no mail server set up: no invitation checkbox", page.get_by_label("Email them an invitation").count() == 0)
    page.locator("form button[type=submit]").click(); page.wait_for_selector(".banner .code")
    check("dark mode: the page really is dark", page.evaluate("getComputedStyle(document.body).backgroundColor") != "rgb(255, 255, 255)")
    cs = contrast(".banner .btn")
    check("dark mode: the one-time password buttons are white text on black", len(cs) == 2 and all(c == ["rgb(255, 255, 255)", "rgb(0, 0, 0)"] for c in cs), str(cs))
    check("no email line when nothing was sent, and the end date is shown", page.locator(".banner-note").count() == 0 and "Works until" in page.locator(".banner").inner_text())
    page.screenshot(path="/tmp/shots/50-otp-dark.png")
    page.get_by_role("button", name="Close").click()

    # ---- set up mail and the public address (Server settings)
    r = api("put", "/admin/settings", {"smtp": {"host": "127.0.0.1", "port": 2525, "secure": False, "user": "", "pass": "", "from": "list@example.com"}, "app_url": BASE})
    check("mail server and public address saved", r.status == 200, str(r.status))
    page.reload()

    # ---- creating a user with an invitation
    add_user("Dana Cohen", "dana", "dana@example.com")
    box = page.get_by_label("Email them an invitation")
    check("with mail set up and an email typed: the invitation box is shown, ticked", box.count() == 1 and box.is_checked())
    page.locator("form button[type=submit]").click(); page.wait_for_selector(".banner .code")
    time.sleep(0.8)
    code = page.locator(".banner .code").inner_text()
    check("one email was sent, to Dana", len(mails) == 1 and "dana@example.com" in mails[0]["to"], str(mails))
    m = mails[0] if mails else {"text": ""}
    check("the email has the link, the username and the same one-time password", "/reset?token=" in m["text"] and "username dana" in m["text"] and otp_of(m) == code, m["text"][:200])
    check("...and a Hebrew half", "שלום Dana" in m["text"])
    check("the box says it was sent and until when", "Invitation emailed to dana@example.com" in page.locator(".banner").inner_text())
    labels = page.locator(".banner .btn").all_inner_texts()
    check("the box offers Copy, Email again and Close", labels == ["Copy", "Email again", "Close"], str(labels))
    cs = contrast(".banner .btn")
    check("dark mode: all three buttons are white on black", all(c == ["rgb(255, 255, 255)", "rgb(0, 0, 0)"] for c in cs), str(cs))
    check("no sideways scrolling on a phone", no_overflow())
    page.screenshot(path="/tmp/shots/51-otp-sent-dark.png")
    page.get_by_role("button", name="Email again").click(); page.wait_for_timeout(1200)
    check("Email again sends a second email with a NEW password and link", len(mails) == 2 and otp_of(mails[1]) != code and link_of(mails[1]) != link_of(mails[0]))
    check("the box shows the new password", page.locator(".banner .code").inner_text() == otp_of(mails[1]))
    page.get_by_role("button", name="Close").click()

    # ---- Dana opens the link: choose a password, signed in at once
    dctx = br.new_context(viewport={"width": 390, "height": 844}, locale="en-US")
    dp = dctx.new_page(); dp.set_default_timeout(8000)
    dp.goto(link_of(mails[1]))
    check("the link opens a Welcome page with one password field", dp.locator("h1, h2").first.inner_text() == "Welcome" and dp.locator("input[type=password]").count() == 1 and "Choose a password" in dp.inner_text("body"))
    dp.locator("input[type=password]").fill("my-own-password")
    dp.get_by_role("button", name="Create my password").click()
    dp.wait_for_selector("text=Hi, Dana")
    check("she is signed in straight away, and the address is clean", dp.evaluate("location.search") == "" and dp.evaluate("location.pathname") == "/")
    check("she was never asked to change a password", dp.get_by_role("heading", name="Change password").count() == 0)
    d2 = br.new_context(); d2p = d2.new_page(); d2p.goto(link_of(mails[1]))
    d2p.locator("input[type=password]").fill("another-password"); d2p.get_by_role("button", name="Create my password").click()
    d2p.wait_for_selector(".error")
    check("the same link a second time is refused", "invalid or has expired" in d2p.locator(".error").inner_text())
    d2p.goto(link_of(mails[0])); d2p.locator("input[type=password]").fill("x1x1x1x1x1"); d2p.get_by_role("button", name="Create my password").click(); d2p.wait_for_selector(".error")
    check("the older link (first email) is dead too", "invalid or has expired" in d2p.locator(".error").inner_text())
    d2.close()

    # ---- no invitation ticked, then "Email it"
    add_user("Eli", "eli", "eli@example.com")
    page.get_by_label("Email them an invitation").uncheck()
    page.locator("form button[type=submit]").click(); page.wait_for_selector(".banner .code")
    n = len(mails)
    check("unticked: nothing is sent", len(mails) == n and page.locator(".banner-note", has_text="Invitation emailed").count() == 0)
    check("the box offers Email it", "Email it" in page.locator(".banner .btn").all_inner_texts())
    page.get_by_role("button", name="Email it").click(); page.wait_for_timeout(900)
    check("Email it sends it", len(mails) == n + 1 and "eli@example.com" in mails[-1]["to"] and "Invitation emailed to eli@example.com" in page.locator(".banner").inner_text())
    page.get_by_role("button", name="Close").click()

    # ---- a user without an email address: no checkbox, no email buttons
    add_user("Gil", "gil")
    check("no email typed: no invitation box", page.get_by_label("Email them an invitation").count() == 0)
    page.locator("form button[type=submit]").click(); page.wait_for_selector(".banner .code")
    check("...and no Email it button", page.get_by_role("button", name="Email it").count() == 0)
    gil_code = page.locator(".banner .code").inner_text()
    page.get_by_role("button", name="Close").click()

    # ---- the public address warning
    api("put", "/admin/settings", {"app_url": ""}); page.reload()
    add_user("Hana", "hana", "hana@example.com")
    page.locator("form button[type=submit]").click(); page.wait_for_selector(".banner .code")
    check("without a public address the box warns which address the link uses", "public address is not set" in page.locator(".banner").inner_text())
    page.get_by_role("button", name="Close").click()

    # ---- an expired one-time password says so
    db = sqlite3.connect(glob.glob("/tmp/data-3992/*.db")[0]); db.execute("UPDATE users SET temp_password_expires_at = 1 WHERE username = 'gil'"); db.commit(); db.close()
    gctx = br.new_context(viewport={"width": 390, "height": 844}, locale="en-US"); gp = gctx.new_page(); gp.set_default_timeout(8000)
    gp.goto(BASE); gp.get_by_label("Username or email").fill("gil"); gp.get_by_label("Password").fill(gil_code); gp.get_by_role("button", name="Sign in", exact=True).click()
    gp.wait_for_selector(".error")
    check("an expired one-time password is refused with a clear message", "has expired" in gp.locator(".error").inner_text() and "Ask your admin" in gp.locator(".error").inner_text(), gp.locator(".error").inner_text())

    # ---- the setting is in Server settings
    page.goto(BASE + "/#/admin/server/settings"); page.reload(); page.wait_for_selector("text=Abuse protection")
    check("Server settings has the number of days", page.locator("text=One-time password and its invitation link last").count() + page.locator("text=A one-time password and its invitation link last").count() >= 1)

    # ---- light mode: same buttons
    api("patch", "/me", {"theme": "light"}); lctx = br.new_context(viewport={"width": 390, "height": 844}, locale="en-US", color_scheme="light")
    lctx.request.post(BASE + "/api/auth/login", headers=H, data={"login": "admin", "password": "correct-horse"})
    lp = lctx.new_page(); lp.set_default_timeout(8000); lp.goto(BASE + "/#/admin/people/users"); lp.reload(); lp.get_by_role("button", name="Add user").first.click()
    lp.locator("label.field:has(> span:text-matches('^Your name')) input").fill("Ivy"); lp.locator("label.field:has(> span:text-is('Username')) input").fill("ivy")
    lp.locator("form button[type=submit]").click(); lp.wait_for_selector(".banner .code")
    cs = lp.evaluate("[...document.querySelectorAll('.banner .btn')].map(b => [getComputedStyle(b).color, getComputedStyle(b).backgroundColor])")
    check("light mode: white on black as well", all(c == ["rgb(255, 255, 255)", "rgb(0, 0, 0)"] for c in cs), str(cs))
    br.close()

print("page errors:", errs[:3])
print("FAILED:", errors if errors else "none")
sys.exit(1 if errors else 0)
