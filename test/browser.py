"""Run with Python Playwright against a disposable local stack."""
import os
from uuid import uuid4
from playwright.sync_api import sync_playwright


def smoke(browser):
    suffix = uuid4().hex[:8]

    def signup(name):
        page = browser.new_page()
        page.goto("http://localhost:5000")
        page.click("#toggle")
        page.fill("[name=email]", name + "@example.org")
        page.fill("[name=username]", name)
        page.fill("[name=password]", "browser-pass")
        page.click("#enter")
        page.wait_for_selector("#me")
        return page

    first = signup("author" + suffix)
    second = signup("guest" + suffix)
    first.fill("#create input", "team" + suffix)
    first.click("#create button")
    second.locator("#channels button", has_text="team" + suffix).click()
    first.get_by_label("Message", exact=True).fill("Testing chat")
    first.click("#compose button")
    second.get_by_text("Testing chat").wait_for()
    second.locator("#people button", has_text="author" + suffix).click()
    second.get_by_label("Message", exact=True).fill("Private reply")
    second.click("#compose button")
    for reload_page in (False, True):
        if reload_page:
            first.reload()
        first.locator("#people button", has_text="guest" + suffix).click()
        first.get_by_text("Private reply").wait_for()
    first.click("#logout")
    first.wait_for_selector("#enter")
    print("Browser chat passed")


if __name__ == "__main__":
    with sync_playwright() as runner:
        smoke(runner.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH")))
