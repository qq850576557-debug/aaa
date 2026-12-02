"""Check the synthetic founder and authorized route on the test HTTPS origin."""
from http.cookiejar import CookieJar
from getpass import GetPassWarning, getpass
import json
import os
from pathlib import Path
import re
import stat
import sys
from tempfile import NamedTemporaryFile
from urllib.request import Request, build_opener, HTTPCookieProcessor
from urllib.error import HTTPError
from urllib.parse import quote
import warnings

ORIGIN = "https://owner-test.chmsj.cn"
REMINDER_LOGIN = Path("/etc/chunmo-owner-test/reminder-login.json")
UUID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
opener = build_opener(HTTPCookieProcessor(CookieJar()))


def api(path, body=None):
    request = Request(ORIGIN + "/api" + path,
                      data=json.dumps(body).encode("ascii") if body is not None else None,
                      headers={"Origin": ORIGIN, "Content-Type": "application/json"})
    with opener.open(request, timeout=12) as result:
        return json.load(result)


def founder_login(password):
    try:
        assert api("/auth/login", {"login": "owner-test-admin", "password": password})["ok"] is True
        assert api("/auth/session")["user"]["owner"] is True
    except HTTPError as error:
        if error.code == 401:
            raise SystemExit("测试站账号密码未通过验证。若密码已修改，请重新运行 --remember-reminders。") from None
        raise


def test_password():
    with warnings.catch_warnings():
        warnings.simplefilter("error", GetPassWarning)
        try:
            password = getpass("请输入测试站 owner-test-admin 的当前密码（不回显）：")
        except (EOFError, GetPassWarning):
            raise SystemExit("请在 Workbench 交互终端输入测试站密码") from None
    if not password:
        raise SystemExit("请输入当前测试站密码")
    return password


def valid_members(members):
    return isinstance(members, str) and re.fullmatch(UUID + r"(?:," + UUID + r")*", members)


def saved_reminder_login():
    try:
        fd = os.open(REMINDER_LOGIN, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, encoding="utf-8") as saved:
            meta = os.fstat(saved.fileno())
            if not (stat.S_ISREG(meta.st_mode) and meta.st_uid == 0 and stat.S_IMODE(meta.st_mode) == 0o600):
                raise ValueError()
            config = json.load(saved)
        if not isinstance(config, dict) or not valid_members(config.get("members")):
            raise ValueError()
        password = config.get("password")
        if not isinstance(password, str) or not password:
            raise ValueError()
    except (OSError, ValueError):
        raise SystemExit("测试站自动配置缺失或无效。请以 root 运行 --remember-reminders。") from None
    return config


def remember_reminders(members):
    if not valid_members(members):
        raise SystemExit("请提供获准的测试业主 UUID，多个用英文逗号分隔")
    parent = REMINDER_LOGIN.parent.lstat()
    if not (os.geteuid() == parent.st_uid == 0 and stat.S_ISDIR(parent.st_mode) and not parent.st_mode & 0o022):
        raise SystemExit("请在已安装隔离站的 Workbench root 终端保存配置")
    password = test_password()
    founder_login(password)
    temporary = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=REMINDER_LOGIN.parent, delete=False) as saved:
            temporary = Path(saved.name)
            os.fchmod(saved.fileno(), 0o600)
            json.dump({"members": members, "password": password}, saved)
        os.replace(temporary, REMINDER_LOGIN)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()
    print("已保存隔离站测试业主和负责人登录配置")


def run(args):
    if args and args[0] == "--remember-reminders":
        if len(args) != 2:
            raise SystemExit("用法：smoke.py --remember-reminders UUID[,UUID]")
        remember_reminders(args[1])
        return
    if args == ["--reminder-members"]:
        config = saved_reminder_login()
        founder_login(config["password"])
        print(config["members"])
        return

    login_file, *flags = args
    if "--saved-reminder-login" in flags:
        password = saved_reminder_login()["password"]
    elif "--prompt-password" in flags:
        password = test_password()
    else:
        value = re.search(r"^测试密码 ([a-f0-9]{32})$", Path(login_file).read_text(), re.M)
        if not value:
            raise SystemExit("找不到本次生成的测试账号")
        password = value.group(1)
    founder_login(password)
    projects = api("/workspace")["data"]["projects"]
    if "--upgrade" in flags:
        result = api("/owner-purchases")
        assert {row["id"] for row in result["projects"]} == {p["id"] for p in projects}
        assert isinstance(result["items"], list)
        if "--design" in flags:
            assert projects
            design = api("/projects/" + quote(projects[0]["id"], safe="") + "/owner-design")
            assert all(isinstance(design[key], str) for key in ("rendering", "panorama"))
            assert isinstance(design["version"], int) and isinstance(design["origins"], list)
    else:
        assert len(projects) == 2 and all("（测试）" in item["name"] for item in projects)
        assert api("/projects/" + projects[0]["id"] + "/owner-access") == {"enabled": False, "members": []}
    if "--design" in flags:
        print("隔离负责人登录、采购及设计成果接口已核验")
    else:
        print("隔离负责人登录及测试采购接口已核验" if flags else "隔离负责人登录、两个测试住宅和默认授权关闭已核验")


if __name__ == "__main__":
    try:
        run(sys.argv[1:])
    except (OSError, ValueError, KeyError, TypeError, AssertionError):
        raise SystemExit("测试账号、配置文件或接口状态校验失败") from None
