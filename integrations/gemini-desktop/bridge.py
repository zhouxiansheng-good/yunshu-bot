"""One UTF-8 JSON request on stdin, one JSON receipt on stdout. Windows only."""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit


class BridgeError(Exception):
    pass


def check(condition, message):
    if not condition:
        raise BridgeError(message)


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def flatten(text):
    return " ".join(text.split())


def read_json(path):
    return json.loads(path.read_text("utf-8"))


def write_json(path, data):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, encoding="utf-8", delete=False) as f:
        tmp = Path(f.name)
        try:
            json.dump(data, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        except BaseException:
            f.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def inside(root, name):
    check(isinstance(name, str) and 0 < len(name) <= 1000, "请提供工作区内的相对文件名。")
    p = Path(name)
    check(not p.anchor and not p.drive and ".." not in p.parts and
          not any(":" in s or s.rstrip(" .") != s or Path(s).is_reserved() for s in p.parts),
          "文件路径须位于当前工作区。")
    actual = (root / p).resolve()
    check(actual != root and actual.is_relative_to(root), "文件超出工作区。")
    return actual


@contextlib.contextmanager
def queue_lock(directory):
    import msvcrt
    path = directory / "desktop.lock"
    with path.open("a+b") as f:
        if f.tell() == 0:
            f.write(b"0")
            f.flush()
        f.seek(0)
        try:
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            raise BridgeError("Gemini 正在处理另一次调用。请稍后用相同请求编号接续。") from exc
        try:
            yield
        finally:
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)


def until(fn, seconds, message):
    deadline = time.monotonic() + seconds
    while True:
        result = fn()
        if result:
            return result
        if time.monotonic() >= deadline:
            raise BridgeError(message)
        time.sleep(.4)


def name(e):
    return e.element_info.name


def cls(e):
    return e.element_info.class_name or ""


def value(e):
    try:
        return str(e.iface_value.CurrentValue or "")
    except Exception:
        return ""


def named(container, kinds, names):
    return next((e for e in container.descendants() if e.element_info.control_type in kinds
                 and name(e).casefold() in names and e.is_visible() and e.is_enabled()), None)


class Gemini:
    def __init__(self, launch):
        import psutil
        import win32gui
        import win32process
        from pywinauto import Desktop
        self.gui = win32gui
        self.winproc = win32process
        self.desktop = Desktop(backend="uia")
        base = Path(os.environ["LOCALAPPDATA"]) / "Google/Gemini"
        self.exe = base / "Gemini.exe"
        check(self.exe.is_file(), "未找到已安装的 Google Gemini Windows 客户端。")

        def find():
            matches = []
            for w in self.desktop.windows(class_name="Chrome_WidgetWin_1"):
                try:
                    executable = Path(psutil.Process(w.process_id()).exe()).resolve()
                    if executable.name.lower() == "gemini.exe" and executable.is_relative_to(base.resolve()) and w.is_visible():
                        matches.append(w)
                except (OSError, psutil.Error):
                    continue
            check(len(matches) < 2, "检测到多个 Gemini 窗口，请只保留要使用的窗口。")
            return next(iter(matches), None)

        self.window = find()
        if self.window is None and launch:
            subprocess.Popen([str(self.exe)], close_fds=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.window = until(find, 20, "Gemini 未显示主窗口，请打开客户端。")
        check(self.window is not None, "Gemini 客户端已安装，请先打开并登录。")
        self.pid = self.window.process_id()
        self.doc()

    def doc(self):
        for doc in self.window.descendants(control_type="Document"):
            if urlsplit(value(doc)).netloc == "gemini.google.com" and value(doc).startswith("https://gemini.google.com/"):
                return doc
        raise BridgeError("未找到 Gemini 会话页面，请确认客户端已完成登录并加载。")

    def active(self):
        fg = self.gui.GetForegroundWindow()
        check(fg and (self.winproc.GetWindowThreadProcessId(fg)[1] == self.pid or
                      self.gui.GetAncestor(fg, 3) == self.window.handle),
              "Gemini 已失去焦点，桌面操作已暂停。")

    def click(self, e):
        check(e is not None, "Gemini 未显示该操作。")
        self.active()
        # Invoke targets the selected control without sending global mouse coordinates.
        try:
            invoke = e.iface_invoke
        except Exception:
            invoke = None
        if invoke:
            invoke.Invoke()
        else:
            self.active()
            e.click_input()

    def button(self, *labels):
        return named(self.doc(), {"Button","MenuItem","ListItem"}, {s.casefold() for s in labels})

    def editor(self):
        return next((e for e in self.doc().descendants(control_type="Edit") if "ql-editor" in cls(e)), None)

    def blank(self):
        box = self.editor()
        check(box is not None and "ql-blank" in cls(box).split(), "当前 Gemini 有草稿或尚未准备好，已保留现场。")
        check(not self.button("Stop response", "Stop generating", "停止生成", "停止回答"), "Gemini 正在生成其他回复。")
        return box

    def navigate(self, kind):
        self.window.set_focus()
        self.blank()
        check(not self.button("close attachment","移除附件","删除附件"), "当前 Gemini 草稿有附件，已保留现场。")
        labels = {"text":{"new chat","新建对话","发起新对话","新对话"},
                  "image":{"images","图片","图像"}, "video":{"videos","视频"}}[kind]
        links = [e for e in self.doc().descendants(control_type="Hyperlink") if name(e).casefold() in labels]
        check(links, "Gemini 当前账号未展示所选能力。")
        self.click(links[-1])
        def arrived():
            editor = self.editor()
            if not editor:
                return False
            path = urlsplit(value(self.doc())).path.rstrip("/")
            if kind == "text":
                return path in {"","/app"} and not self.button("Deselect Videos","Deselect Images")
            mode = "Videos" if kind=="video" else "Images"
            # The previous video chat also has the mode chip. Wait for the fresh creator
            # before opening attachments, otherwise navigation dismisses the upload menu.
            return path == "/" + mode.lower() and self.button("Deselect "+mode, "取消选择"+("视频" if kind=="video" else "图片"))
        until(arrived, 12, "未进入所选 Gemini 创作页面。")
        self.blank()

    def file_dialog(self, saving=False):
        for e in self.window.descendants(control_type="Window"):
            if e.element_info.class_name == "#32770":
                labels = {"保存","另存为","save","save as"} if saving else {"打开","open","选择文件"}
                primary = next((b for b in e.descendants(control_type="Button")
                                if b.element_info.automation_id=="1"), None)
                if primary and any(s in name(primary).casefold() for s in labels):
                    return e
        return None

    def fill_file_dialog(self, dialog, filename, saving=False):
        edit = next((x for x in dialog.descendants(control_type="Edit")
                     if x.element_info.automation_id == "1148" or x.parent().element_info.automation_id == "1148"
                     or name(x).casefold().startswith(("文件名","file name","filename"))), None)
        check(edit is not None, "系统文件选择框未暴露文件名输入框。")
        self.active()
        edit.iface_value.SetValue(filename)
        button = next((x for x in dialog.descendants(control_type="Button") if x.element_info.automation_id == "1"), None)
        self.click(button)
        until(lambda: self.file_dialog(saving) is None, 10, "文件选择尚未确认，请检查客户端提示。")

    def attach(self, paths):
        if not paths:
            return
        def previews():
            return sum(1 for e in self.doc().descendants(control_type="Group")
                       if "file-preview-container" in cls(e).split())
        previous = previews()
        def upload_choice():
            return next((e for e in self.doc().descendants(control_type="MenuItem")
                         if name(e).casefold().startswith(("upload files","upload from computer","上传文件","从计算机上传","从电脑上传"))
                         and e.is_enabled() and e.is_visible()), None)
        upload = upload_choice()
        if not upload:
            self.click(self.button("Upload and tools","上传和工具","上传和使用工具","添加文件和工具"))
            upload = until(upload_choice, 5, "Gemini 上传菜单中未找到本地文件入口。")
        self.click(upload)
        dialog = until(self.file_dialog, 8, "未找到 Gemini 的打开文件对话框。")
        self.fill_file_dialog(dialog, " ".join('"' + str(p) + '"' for p in paths))
        def attached():
            names = [name(x).casefold() for x in self.doc().descendants()]
            return previews() >= previous + len(paths) or all(any(p.name.casefold() in n for n in names) for p in paths)
        until(attached, 25, "未确认所有参考图已附到本次请求，已暂停发送。")

    def compose(self, prompt):
        box = self.blank()
        self.active()
        box.iface_value.SetValue(prompt)
        until(lambda: flatten(value(self.editor())) == flatten(prompt), 5, "Gemini 输入框未确认提示词。")
        return until(lambda: self.button("Send message","Submit","发送消息","提交","发送"), 15,
                     "Gemini 未开放发送按钮，请检查附件或登录状态。")

    def reply(self, row):
        doc = self.doc()
        url = value(doc).split("?")[0]
        if row.get("url") and row["url"] != url:
            return None
        elems = doc.descendants()
        # Never associate a navbar chat title or an earlier response with this request.
        matched = None
        for i, e in enumerate(elems):
            if e.element_info.control_type not in {"Text","Group","Heading"}:
                continue
            n = flatten(name(e))
            for prefix in ("You said ", "你说 ", "你说：", "你说:"):
                n = n.removeprefix(prefix).lstrip()
            if n and digest(n) == row["promptHash"]:
                matched = i
            elif matched is not None and "screen-reader-user-query-label" in cls(e):
                return None
        if matched is None:
            return None
        if re.search(r"/app/[0-9a-zA-Z_-]+$", url):
            row["url"] = url
        after = elems[matched+1:]
        marker = next((i for i, e in enumerate(after) if name(e).strip() in
                       {"Gemini said","Gemini 说","Gemini 说：","Gemini 說","Gemini 的回答"}), None)
        if marker is None:
            return None
        scope = []
        for e in after[marker+1:]:
            if "ql-editor" in cls(e) or name(e).startswith(("You said ","你说：")):
                break
            scope.append(e)
        return scope


def validate_media(source, staged, target, kind):
    if kind == "image":
        from PIL import Image
        fmt = {".jpg":"JPEG",".jpeg":"JPEG",".png":"PNG",".webp":"WEBP"}[target.suffix.lower()]
        with Image.open(source) as im:
            im.load()
            check(im.width > 0 and im.height > 0, "图片尺寸无效。")
            if im.format == fmt:
                shutil.copyfile(source, staged)
            else:
                (im.convert("RGB") if fmt == "JPEG" else im).save(staged, fmt)
        return "image/" + ("jpeg" if fmt == "JPEG" else fmt.lower())
    import cv2
    cap = cv2.VideoCapture(str(source))
    try:
        good, frame = cap.read()
        check(good and frame is not None and cap.get(cv2.CAP_PROP_FPS)>0 and cap.get(cv2.CAP_PROP_FRAME_COUNT)>0,
              "视频还不能解码或读取时长。")
    finally:
        cap.release()
    with source.open("rb") as f:
        check(f.read(12)[4:8] == b"ftyp", "下载结果不是 MP4 容器。")
    shutil.copyfile(source, staged)
    return "video/mp4"


def save_media(root, row, source, journal):
    target = inside(root, row["output"])
    target.parent.mkdir(parents=True, exist_ok=True)
    check(not target.exists(), "约定的输出文件已存在，已保留原文件。")
    with tempfile.NamedTemporaryFile(dir=target.parent, suffix=target.suffix, delete=False) as f:
        staged = Path(f.name)
    try:
        mime = validate_media(source, staged, target, row["kind"])
        inside(root, row["output"])
        with staged.open("rb") as stream:
            row["verified"] = {"mime":mime,"sha256":hashlib.file_digest(stream,"sha256").hexdigest()}
        write_json(journal,row)
        os.link(staged, target)
    finally:
        staged.unlink(missing_ok=True)
    return [{"path":target.relative_to(root).as_posix(),"mime":mime}]


def outcome(row, state, summary, artifacts=None):
    return {"ok":state in {"completed","pending","ready"},"state":state,"requestId":row["id"],
            "summary":summary,"artifacts":artifacts or []}


def collect(app, row, path, root, timeout):
    deadline = time.monotonic() + timeout
    while True:
        previous_url = row.get("url")
        scope = app.reply(row)
        if previous_url != row.get("url"):
            write_json(path,row)
        if scope:
            buttons = [e for e in scope if e.element_info.control_type in {"Button","Hyperlink"}]
            finished = any(re.search(r"copy response|good response|bad response|复制回答|复制回复|回答得好|有帮助", name(e), re.I)
                           for e in buttons)
            if row["kind"] == "text" and finished:
                texts = []
                for e in scope:
                    if e in buttons and re.search(r"copy response|good response|bad response|复制回答|复制回复|有帮助",name(e),re.I):
                        break
                    if e.element_info.control_type == "Text" and name(e).strip():
                        texts.append(name(e).strip())
                if texts:
                    return outcome(row,"completed","\n".join(texts)[:12000])
            if row["kind"] != "text" and not row.get("download"):
                download = next((e for e in buttons if e.element_info.control_type=="Button" and
                                 re.fullmatch(r"download(?: video| (?:full[- ]size |original )?image)?|(?:下载|下載)(?:视频|影片|图片|圖片|原图|原圖)?",name(e).strip(),re.I)),None)
                if download:
                    row["download"] = {"requested":time.time()}
                    write_json(path,row)
                    app.click(download)
        if row.get("download"):
            info = row["download"]
            suffix = ".mp4" if row["kind"] == "video" else ".png"
            save_as = root / (".gemini-download-" + digest(row["id"]) + suffix)
            dialog = app.file_dialog(True) if scope else None
            if dialog and not info.get("saveAs"):
                check(not save_as.exists(),"本次下载暂存文件已存在。")
                info["saveAs"] = True
                write_json(path,row)
                app.fill_file_dialog(dialog,str(save_as),True)
            found = [save_as] if info.get("saveAs") and save_as.is_file() else []
            if found and found[0].stat().st_size > 0:
                before = found[0].stat()
                time.sleep(1)
                if before.st_size == found[0].stat().st_size and before.st_mtime_ns == found[0].stat().st_mtime_ns:
                    artifacts = save_media(root,row,found[0],path)
                    if info.get("saveAs"):
                        save_as.unlink()
                    return outcome(row,"completed","Gemini 已交付并核对文件。",artifacts)
        if time.monotonic() >= deadline:
            return outcome(row,"pending","已记录提交，仍待本轮 Gemini 回执。打开原会话，按同一请求编号查询。")
        time.sleep(1)


def process(req):
    action = req.get("action")
    check(action in {"probe","text","image","video","status"}, "未知 Gemini 操作。")
    if action == "probe":
        app = Gemini(False)
        doc = app.doc()
        labels = {name(e).casefold() for e in doc.descendants(control_type="Hyperlink")}
        check(app.editor() is not None, "Gemini 未出现输入框，请核对登录状态。")
        return {"ok":True,"state":"ready","summary":"已识别 Gemini Windows 客户端和提示词输入框。","artifacts":[],
                "capabilities":{"text":True,"image":bool(labels & {"images","图片","图像"}),"video":bool(labels & {"videos","视频"})}}
    ident = req.get("requestId")
    check(isinstance(ident,str) and re.fullmatch(r"[A-Za-z0-9_-]{1,96}", ident),"缺少稳定的请求编号。")
    wd = req.get("workspace") or req.get("cwd")
    check(isinstance(wd,str) and Path(wd).is_absolute() and Path(wd).is_dir(),"请选择已存在的工作区。")
    root = Path(wd).resolve()
    base = Path(os.environ["LOCALAPPDATA"]) / "Yunshu/GeminiDesktop"
    base.mkdir(parents=True,exist_ok=True)
    path = base / (digest(ident) + ".json")
    timeout = req.get("timeoutSeconds", 15 if action=="status" else 80)
    check(isinstance(timeout,(int,float)) and 0 <= timeout <= 900, "等待时长应为 0 至 900 秒。")
    with queue_lock(base):
        row = read_json(path) if path.exists() else None
        if row:
            check(Path(row["root"])==root, "请求编号属于另一个工作区。")
            if action=="status":
                check(not req.get("expectedKind") or req["expectedKind"]==row["kind"], "请求编号与渠道类型不匹配。")
                if req.get("outputPath") is not None:
                    check(row["kind"]!="text" and inside(root,req["outputPath"])==inside(root,row["output"]),
                          "请求编号的输出路径与约定位置不符。")
        if action != "status":
            prompt = req.get("prompt")
            check(isinstance(prompt,str) and 0<len(prompt.strip())<=24000,"请提供不超过 24000 字的提示词。")
            refs = req.get("referencePaths",[])
            check(isinstance(refs,list) and len(refs)<=5 and (action!="text" or not refs),"参考图数量无效。")
            paths = [inside(root,n) for n in refs]
            output = req.get("outputPath") or ("gemini-"+digest(ident)[:20]+(".mp4" if action=="video" else ".png"))
            target = inside(root,output) if action!="text" else None
            if target:
                allowed = {".mp4"} if action=="video" else {".png",".jpg",".jpeg",".webp"}
                check(target.suffix.lower() in allowed,"输出扩展名与 Gemini 能力不符。")
            sig = digest(json.dumps([action,prompt,refs,str(target)],ensure_ascii=False))
            if row:
                check(sig==row["signature"],"相同请求编号对应的参数不同。")
            else:
                for p in paths:
                    check(p.is_file() and p.suffix.lower() in {".png",".jpg",".jpeg",".webp"},"参考图不存在或格式不受支持。")
                    from PIL import Image
                    with Image.open(p) as im:
                        check(im.format in {"PNG","JPEG","WEBP"},"参考图不是可验证的图像。")
                        im.verify()
                check(target is None or not target.exists(),"输出文件已存在，请选择新文件名。")
                app = Gemini(True)
                app.navigate(action)
                app.attach(paths)
                send = app.compose(prompt)
                row = {"id":ident,"root":str(root),"kind":action,"promptHash":digest(flatten(prompt)),
                       "signature":sig,"output":output,"submittedAt":time.time()}
                write_json(path,row)  # Persist intent before the irreversible UI click.
                app.click(send)
        check(row is not None,"未找到该请求编号的 Gemini 记录。")
        if "receipt" in row:
            return row["receipt"]
        if "verified" in row:
            target = inside(root,row["output"])
            if target.is_file():
                with target.open("rb") as stream:
                    check(hashlib.file_digest(stream,"sha256").hexdigest()==row["verified"]["sha256"],
                          "已核对的 Gemini 产物后来发生了修改。")
                result = outcome(row,"completed","Gemini 文件已核对。",
                                 [{"path":target.relative_to(root).as_posix(),"mime":row["verified"]["mime"]}])
                row["receipt"] = result
                write_json(path,row)
                return result
        app = Gemini(False)
        result = collect(app,row,path,root,timeout)
        if result["state"]=="completed":
            row["receipt"] = result
            write_json(path,row)
        return result


if __name__=="__main__":
    req = {}
    try:
        req = json.loads(sys.stdin.buffer.read(150000).decode("utf-8-sig"))
        check(isinstance(req,dict),"请求应为 JSON 对象。")
        result = process(req)
    except BridgeError as exc:
        result = {"ok":False,"state":"blocked","summary":str(exc),"artifacts":[]}
    except Exception as exc:
        result = {"ok":False,"state":"failed","summary":"桌面调用未完成（"+type(exc).__name__+"）。请核对原窗口和请求编号。","artifacts":[]}
    if isinstance(req,dict) and isinstance(req.get("requestId"),str):
        result.setdefault("requestId",req["requestId"])
    sys.stdout.buffer.write((json.dumps(result,ensure_ascii=False)+"\n").encode("utf-8"))
    sys.exit(0 if result["ok"] else 1)
