"""PARDIG rainfall for Greece, as an app on your own computer.

Windows: double-click "Start PARDIG.cmd" in the folder above. It brings its own Python.
Elsewhere, with Python 3.9 or later and numpy:  python3 app/app.py

It serves the page to this computer only (127.0.0.1), and works without the internet.
"""
import argparse
import contextlib
import errno
import http.client
import json
import os
import shutil
import socketserver
import subprocess
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
try:
    import pardig
except ImportError as e:
    print(f"This Python ({sys.version.split()[0]}) cannot load numpy: {e}", file=sys.stderr)
    sys.exit(3)  # Start PARDIG.cmd then tries another Python

APP, PORT = "pardig-greece", 8619
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".woff2": "font/woff2"}
FILES = {"/": "web/index.html", "/page.js": "web/page.js", "/engine.js": "web/engine.js", "/font.css": "web/font.css", "/cells.json": "data/cells.json", "/outline.json": "data/outline.json"}
FILES.update({f"/{n}": f"web/{n}" for n in os.listdir(os.path.join(HERE, "web")) if n.endswith(".woff2")})
SETTINGS = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), ".config"), "PARDIG_GR", "settings.json")
SAVED = os.path.join(os.path.dirname(HERE), "saved")  # the folder for new files, until the user types another one
building = threading.Lock()
saved = set()  # folders made since the start; only these can be opened from the page


def output_folder():
    try:
        with open(SETTINGS, encoding="utf-8") as f:
            return json.load(f)["folder"] or SAVED
    except (OSError, ValueError, KeyError, TypeError):
        return SAVED


def remember(folder):
    """Keep the user's folder for the next start. SAVED is kept as "", because the app itself can be moved."""
    if folder == output_folder():
        return
    try:
        os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
        with open(SETTINGS, "w", encoding="utf-8") as f:
            json.dump({"folder": "" if folder == SAVED else folder}, f)
    except OSError:
        pass  # the user then has to type it again


def tidy(folder):
    """Remove the unfinished folders of saves that were cut off because the window was closed."""
    with contextlib.suppress(OSError):
        for d in list(os.scandir(folder)):
            if d.is_dir():
                names = os.listdir(d.path)
                if len(names) == 1 and names[0].startswith("~pardig_") and names[0].endswith(".tmp"):
                    shutil.rmtree(d.path, ignore_errors=True)


def open_folder(path):
    if os.name == "nt":
        os.startfile(path)
    else:
        subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def explain(e):
    if isinstance(e, PermissionError):
        return f"Windows does not allow writing here: {e.filename}" if os.name == "nt" else f"Not allowed to write here: {e.filename}"
    if isinstance(e, OSError):
        return f"{e.strerror or e}" + (f": {e.filename}" if e.filename else "")
    return str(e) or type(e).__name__


class Handler(BaseHTTPRequestHandler):
    server_version, sys_version = "PARDIG", ""

    def log_message(self, *args):
        pass  # a click in a Windows console stops its output, and with it any request that writes to it

    def reply(self, body, kind="application/json", status=200):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def refuse(self, status, text):
        self.reply(text.encode(), "text/plain; charset=utf-8", status)

    def trusted(self):
        """Only pages that this app served may use it, not other web sites open in the same browser."""
        own = [f"{h}:{self.server.server_port}" for h in ("127.0.0.1", "localhost")]
        origin = self.headers.get("Origin")
        return self.headers.get("Host") in own and (origin is None or origin in ["http://" + h for h in own])

    def do_GET(self):
        path = urlsplit(self.path).path
        if not self.trusted():
            return self.refuse(403, "Not allowed")
        if path == "/api/info":
            return self.reply(json.dumps({"app": APP, "home": HERE}).encode())
        if path not in FILES:
            return self.refuse(404, "Not found")
        try:
            with open(os.path.join(HERE, FILES[path]), "rb") as f:
                body = f.read()
        except OSError:
            return self.refuse(500, f"{FILES[path]} is missing. If the folder is in Dropbox, wait until it has synced.")
        if path == "/engine.js":
            body = body.replace(b"/*CONFIG*/", json.dumps({
                "REC": {k: {"name": r["name"], "long": r["long"], "t0": int((pardig.START + r["day0"]).astype("M8[ms]").astype(int)), "nt": r["nt"]} for k, r in pardig.REC.items()},
                "JOIN": pardig.JOIN, "ZONES": pardig.ZONES, "DUR": pardig.DUR, "DUR_NAME": pardig.DUR_NAME, "FOLDER": output_folder()}).encode())
        self.reply(body, TYPES[os.path.splitext(FILES[path])[1]])

    do_HEAD = do_GET

    def do_POST(self):
        path = urlsplit(self.path).path
        if not self.trusted() or self.headers.get("X-PARDIG") != "1":
            return self.refuse(403, "Not allowed")
        try:
            size = int(self.headers.get("Content-Length") or 0)
            if size > 1_000_000:
                return self.refuse(413, "The request is too large")
            q = json.loads(self.rfile.read(size))
            action = {"/api/inspect": self.inspect, "/api/build": self.build, "/api/open": self.open}[path]
        except KeyError:
            return self.refuse(404, "Not found")
        except ValueError:
            return self.refuse(400, "The request cannot be read")
        try:
            action(q)
        except ConnectionError:
            pass  # the page was closed
        except (KeyError, TypeError, ValueError) as e:
            self.refuse(400, f"The request cannot be read: {explain(e)}")
        except Exception as e:
            self.refuse(500, explain(e))

    def inspect(self, q):
        """The whole series of one cell and its annual maxima: length of the JSON (uint32), JSON, int16 values."""
        rec, cell, zone = q["rec"], tuple(q["cell"]), q.get("zone", 0)
        if rec not in pardig.REC or cell not in pardig.cells() or zone not in pardig.ZONES:
            raise ValueError("unknown record, cell or time zone")
        v = pardig.values(rec, cell, 0, pardig.REC[rec]["nt"], 4 * zone)
        years = [{"year": y["year"], "total": y["total"] * 0.0025, "depth": [d * 0.0025 for d in y["depth"]], "end": y["end"]} for y in pardig.maxima(v, 0, rec)]
        head = json.dumps(years).encode()
        head += b" " * (-len(head) % 4)
        self.reply(len(head).to_bytes(4, "little") + head + v.astype("<i2").tobytes(), "application/octet-stream")

    def build(self, q):
        """Write the files, and send a line of JSON for the progress, the result or an error."""
        folder = os.path.expandvars(os.path.expanduser(str(q["folder"]).strip().strip('"')))
        job = (q["rec"], [tuple(c) for c in q["cells"]], int(q["a"]), int(q["b"]), int(q["step"]), q["format"], bool(q["maxima"]), str(q["name"]))
        if not os.path.isabs(folder):
            return self.refuse(400, "Give the full path of the folder, such as " + os.path.join(os.path.expanduser("~"), "Documents"))
        if not building.acquire(blocking=False):
            return self.refuse(409, "Another file is being made. Wait until it is done.")
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            told = 0.0

            def line(**x):
                self.wfile.write(json.dumps(x).encode() + b"\n")

            def progress(done, total):
                nonlocal told
                if done == total or time.monotonic() - told > 0.1:
                    told = time.monotonic()
                    line(progress=[done, total])  # fails, and so stops the work, when the page is closed

            try:
                made, size = pardig.build(folder, *job, progress, q.get("zone", 0))
            except ConnectionError:
                raise
            except Exception as e:
                return line(error=explain(e))
            saved.add(made)
            remember(folder)
            line(ok={"folder": made, "size": size})
        finally:
            building.release()

    def open(self, q):
        if q["folder"] not in saved or not os.path.isdir(q["folder"]):
            return self.refuse(404, "The folder is not there any more")
        open_folder(q["folder"])
        self.reply(b"{}")


class Server(socketserver.ThreadingMixIn, HTTPServer):
    daemon_threads = True
    allow_reuse_address = os.name != "nt"  # on Windows this would let two apps share one port

    def handle_error(self, request, address):
        pass  # a closed page


def running(port):
    """The folder of a PARDIG app that already answers on this port."""
    try:
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        c.request("GET", "/api/info")
        x = json.loads(c.getresponse().read())
        return x["home"] if x.get("app") == APP else None
    except (OSError, ValueError, KeyError, AttributeError, http.client.HTTPException):
        return None


def main():
    p = argparse.ArgumentParser(description="PARDIG rainfall for Greece")
    p.add_argument("--port", type=int, default=PORT)
    p.add_argument("--no-browser", action="store_true", help="do not open the page")
    o = p.parse_args()
    for stream in (sys.stdout, sys.stderr):
        if stream:
            stream.reconfigure(errors="replace")
    server = None
    for port in list(range(o.port, o.port + 10)) + [0]:
        try:
            server = Server(("127.0.0.1", port), Handler)
            break
        except OSError as e:
            if e.errno == errno.EADDRINUSE and running(port) == HERE:
                print("PARDIG is already running. Opening its page.")
                if not o.no_browser:
                    webbrowser.open(f"http://127.0.0.1:{port}/")
                return
    tidy(output_folder())
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"PARDIG rainfall for Greece is running at {url}\nKeep this window open while you use the page. Close it to stop.", flush=True)
    if not o.no_browser:
        threading.Timer(0.3, webbrowser.open, [url]).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
