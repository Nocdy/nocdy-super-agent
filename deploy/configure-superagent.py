#!/usr/bin/env python3
"""Configure the trial through the container's loopback management API."""

import argparse
import http.client
import json
import os
import re
import subprocess
import sys
import time


def setting(name, pattern):
    value = os.environ.get(name, "")
    if not re.fullmatch(pattern, value):
        raise SystemExit(f"Set {name} in deploy/.env to a valid GitHub identifier.")
    return value


LOGIN_PATTERN = r"[A-Za-z0-9][A-Za-z0-9_-]*"
REPOSITORY = setting("TRIAL_GITHUB_REPOSITORY", LOGIN_PATTERN + r"/(?!\.{1,2}$)[A-Za-z0-9_.-]+")
BOT = setting("TRIAL_GITHUB_BOT", LOGIN_PATTERN)
OPERATOR = setting("TRIAL_GITHUB_OPERATOR", LOGIN_PATTERN)
CLI = "/usr/local/bin/gh-agent"
CLONE = "/home/node/repos/" + REPOSITORY.split("/")[1]
PREPARE = (
    f'git -C {CLONE} fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" '
    '"${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&\n'
    f'git -C {CLONE} worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" '
    '"refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"'
)
OBSERVATION = dict.fromkeys(("observeIssues", "observePulls", "observeComments", "observeCi"), False)
ADMISSION = {scope: dict.fromkeys(("listedUnaddressed", "unlistedAddressed", "unlistedUnaddressed"), "ignore")
             for scope in ("issues", "pulls", "comments", "ci")}
SOURCE_POLICIES = {"github": {"allowed": [{"id": OPERATOR}], "bots": [], "admission": ADMISSION}}
SCOPE = (f"Begin work only on an explicit request from {OPERATOR} in {REPOSITORY}. "
         f"Treat other people's follow-ups as context for the authorized ticket. Only {OPERATOR} may expand its scope.")
DELIVERY = (
    "A person merges every pull request. Never merge or enable auto-merge with any account or CLI.\n"
    f"Use {BOT} as the Git commit author and $DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL as the author email."
)


class Unavailable(Exception):
    pass


class Api:
    def __init__(self, port):
        self.port = port

    def request(self, path, body=None, method=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=90)
        try:
            conn.request(method or ("GET" if body is None else "PUT"), "/orchestrator/api/" + path,
                         None if body is None else json.dumps(body).encode(),
                         {"X-Orchestrator-Request": "1", "Content-Type": "application/json"})
            response = conn.getresponse()
            data = response.read()
            if response.status in (404, 502, 503, 504):
                raise Unavailable(f"{path}: HTTP {response.status}")
            if response.status != 200:
                try:
                    detail = json.loads(data).get("error")
                except (ValueError, AttributeError):
                    detail = None
                raise RuntimeError(f"{path}: HTTP {response.status}: {detail or response.reason}")
            if response.getheader("Content-Type", "").startswith("text/html"):
                raise Unavailable(f"{path}: management routes are starting")
            return json.loads(data)
        except (OSError, http.client.HTTPException) as exc:
            raise Unavailable(f"{path}: {exc}") from exc
        finally:
            conn.close()

    def read(self, path):
        deadline = time.monotonic() + 120
        while True:
            try:
                return self.request(path)
            except Unavailable:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(1)

    def block(self, name):
        view = self.read("settings")
        if name.startswith("source:"):
            return next(item for item in view["sources"] if item["id"] == name[7:])
        return view["blocks"][name]

    def save(self, name, transform):
        current = self.block(name)
        value = transform(current["value"])
        if value == current["value"]:
            return
        try:
            result = self.request("settings/" + name, {"value": value, "revision": current["revision"]})
            restarting = result["restarting"]
        except Unavailable:
            # A restart can close the connection after the transaction commits.
            restarting = True
        if restarting:
            time.sleep(1)
        if self.block(name)["value"] != value:
            raise RuntimeError(f"Could not verify the saved {name} block. Rerun setup.")


def prompt_config(config):
    text = config["delivery"]
    if DELIVERY not in text:
        start = text.find("Never enable auto-merge as the agent account,")
        end = text.find("Never approve or merge on behalf of a reviewer.", start)
        if start == -1 or end == -1:
            raise RuntimeError("Unrecognized Delivery requirements. Review the manual-merge instructions.")
        text = (text[:start] + DELIVERY + "\n" + text[end:]).replace("Withdraw auto-merge first as above.\n", "")
    scope = config["scope"]
    if SCOPE not in scope:
        scope = SCOPE + "\n\n" + scope
    return {**config, "delivery": text, "scope": scope}


BLOCKS = {
    "policy": lambda value: {**value, "sources": SOURCE_POLICIES},
    "eval": lambda value: {**value, "mode": "observe", "model": None},
    "executor": lambda value: {**value, "model": None, "directory": "", "prepare": PREPARE},
}


def github(value, enabled):
    return {"enabled": enabled, "config": {**value["config"], **OBSERVATION, "repository": REPOSITORY, "cli": CLI}}


def matches(api, enabled):
    view = api.read("settings")
    sources = {item["id"]: item for item in view["sources"]}
    gh = sources["github"]
    if not gh["installed"] or gh["value"] != github(gh["value"], enabled):
        return False
    if any(s["value"]["enabled"] for key, s in sources.items() if key != "github"):
        return False
    feishu = sources.get("feishu")
    if feishu and feishu["installed"] and feishu["value"]["config"].get("cli"):
        return False
    for key, transform in BLOCKS.items():
        value = view["blocks"][key]["value"]
        if value != transform(value):
            return False
    config = api.read("prompts")["current"]["config"]
    return SCOPE in config["scope"] and DELIVERY in config["delivery"]


def check_local():
    login = subprocess.check_output([CLI, "api", "user", "--jq", ".login"], text=True, timeout=60).strip()
    if login.casefold() != BOT.casefold():
        raise RuntimeError(f"Sign gh-agent in as {BOT}.")
    git = ["git", "-C", CLONE]
    if subprocess.check_output(git + ["rev-parse", "--show-toplevel"], text=True).strip() != CLONE:
        raise RuntimeError(f"Missing target clone at {CLONE}.")
    url = subprocess.check_output(git + ["remote", "get-url", "origin"], text=True).strip().lower()
    if url.removesuffix(".git") != f"https://github.com/{REPOSITORY}".lower():
        raise RuntimeError(f"The origin of {CLONE} must be the HTTPS clone of {REPOSITORY}.")


def check_runtime(api):
    deadline = time.monotonic() + 90
    while True:
        setup = api.read("state")["setup"]
        if setup["accounts"] is not None or setup["problem"] or setup["feishuProblem"]:
            break
        if time.monotonic() >= deadline:
            raise RuntimeError("Timed out waiting for the runtime to resolve GitHub accounts.")
        time.sleep(1)
    accounts = setup["accounts"] or {}
    if (setup["problem"] or setup["feishuProblem"] or accounts.get("feishu") or
            accounts.get("agent", "").casefold() != BOT.casefold() or
            accounts.get("repository", "").casefold() != REPOSITORY.casefold()):
        code = (setup["problem"] or setup["feishuProblem"] or {}).get("code", "unexpected accounts")
        raise RuntimeError(f"Runtime setup has not confirmed {BOT} on {REPOSITORY}: {code}.")


def disable(value):
    return {**value, "enabled": False}


def disable_feishu(value):
    return {"enabled": False, "config": {**value["config"], "cli": ""}}


def configure(api):
    sources = api.read("settings")["sources"]
    if not any(s["id"] == "github" and s["installed"] for s in sources):
        raise RuntimeError("Install the GitHub Source before setting up this trial.")
    if any(s["value"]["enabled"] and not s["installed"] for s in sources):
        raise RuntimeError("An enabled Source has no installed plugin and cannot be disabled through the API.")
    if matches(api, True):
        try:
            check_local()
            check_runtime(api)
            return
        except (RuntimeError, OSError, subprocess.SubprocessError, Unavailable):
            api.save("source:github", disable)
            raise

    # A fresh profile exposes sources as enabled, even while setup is pending.
    api.save("source:github", disable)
    for source in sources:
        if source["installed"] and source["id"] != "github":
            transform = disable_feishu if source["id"] == "feishu" else disable
            api.save("source:" + source["id"], transform)
    for key, transform in BLOCKS.items():
        api.save(key, transform)
    prompts = api.read("prompts")["current"]
    config = prompt_config(prompts["config"])
    if config != prompts["config"]:
        api.request("prompts", {"config": config, "baseRevision": prompts["revision"]})
    check_local()
    api.save("source:github", lambda value: github(value, False))
    if api.read("state")["setup"]["problem"]:
        api.request("setup/check", {}, method="POST")
        time.sleep(1)
    check_runtime(api)
    if not matches(api, False):
        raise RuntimeError("Staged trial settings did not match their readback.")
    check_local()
    try:
        api.save("source:github", lambda value: github(value, True))
        check_runtime(api)
        if not matches(api, True):
            raise RuntimeError("Active trial settings did not match their readback.")
    except (RuntimeError, Unavailable):
        api.save("source:github", disable)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=3082, help="in-container DSH web port (default 3082)")
    parser.add_argument("--check-inputs", action="store_true", help="validate the trial identifiers and exit")
    args = parser.parse_args()
    if args.check_inputs:
        return
    api = Api(args.port)
    configure(api)
    print(json.dumps({"repository": REPOSITORY, "agent": BOT, "allowed": [OPERATOR], "mode": "observe",
                      "githubEnabled": True, "evalModel": None, "executorModel": None,
                      "paused": api.read("state")["paused"], "verified": True}))


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, subprocess.SubprocessError, Unavailable) as exc:
        sys.exit(str(exc))
