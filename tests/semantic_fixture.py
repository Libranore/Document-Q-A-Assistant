"""Run against a disposable loopback PostgreSQL with pgvector, never a configured database."""
import psycopg
import base64, contextlib, http.cookiejar, json, os, secrets, subprocess, sys, tempfile, time, uuid
from pathlib import Path
from urllib import request, parse, error

pg = Path(os.environ["PG_BIN"])
jar = Path(sys.argv[1]).resolve()
port = "28931"
url = "http://127.0.0.1:28932"
user = "semantic31"
password = secrets.token_hex(20)
key = base64.b64encode(os.urandom(32)).decode()
account = {"account": "semantic-" + uuid.uuid4().hex, "password": "synthetic-only"}
client = request.build_opener(request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
Path("target").mkdir(exist_ok=True)
root = Path(tempfile.mkdtemp(prefix="semantic-", dir="target")).resolve()
data = root / "data"
vectors = root / "sample.vec"
vectors.write_text("4 3\n退款 1 0 0\n原路退回 1 0 0\nreimburse 1 0 0\n物流 0 1 0\n", encoding="utf8")

def run(name, *args):
    return subprocess.run([str(pg / name), *map(str, args)], check=True, creationflags=flags,
        env={**os.environ, "PGPASSWORD": password}, stdout=subprocess.DEVNULL, timeout=45)

def sql(statement):
    with psycopg.connect(host="127.0.0.1", dbname="postgres", user=user, password=password, port=port, autocommit=True) as conn:
        result = conn.execute(statement)
        row = result.fetchone() if result.description else None
        return row[0] if row else None

def api(path, body=None, method=None, headers=None):
    req = request.Request(url + path, json.dumps(body).encode() if body is not None else None,
        {"Content-Type": "application/json", **(headers or {})}, method=method)
    with client.open(req, timeout=15) as r:
        raw = r.read()
        return json.loads(raw) if raw else None

@contextlib.contextmanager
def server(name, active="", size=384, **options):
    with (root / (name + ".log")).open("wb") as log:
        proc = subprocess.Popen(["java", "-jar", str(jar)], stdout=log, stderr=log, creationflags=flags,
            env={**os.environ, "SERVER_PORT": "28932", "SERVER_ADDRESS": "127.0.0.1",
                 "DELIVERY_JDBC_URL": f"jdbc:postgresql://127.0.0.1:{port}/postgres", "DELIVERY_DB_USER": user,
                 "DELIVERY_DB_PASSWORD": password, "DELIVERY_TOKEN_KEY": key, "BRIEF_NAMESRV": "",
                 "DELIVERY_REDIS_URL": "redis://127.0.0.1:28933", "DELIVERY_SEARCH_CACHE": "false",
                 "DELIVERY_LEGACY_URL": "jdbc:h2:mem:empty", "DELIVERY_LEGACY_REQUIRED": "false",
                 "KEYWORD_URL": "", "MANUAL_MODEL_GRANTS": "", "MANUAL_MODEL_URL": "",
                 "DELIVERY_GITLAB_URL": "http://127.0.0.1:28934",
                 "SEMANTIC_MODEL_FILE": str(vectors) if name != "off" else "", "SEMANTIC_ACTIVE_SPACE": active, "SEMANTIC_CHUNK_SIZE": str(size), **options})
        try:
            for _ in range(150):
                assert proc.poll() is None, str(log.name)
                try:
                    with request.urlopen(url + "/projects.html", timeout=1): break
                except OSError: time.sleep(.25)
            else: raise TimeoutError(log.name)
            if name != "build": api("/api/account-session", account)
            yield
        finally:
            if proc.poll() is None: proc.terminate()
            proc.wait(20)

def eventually(check):
    for _ in range(60):
        result = check()
        if result: return result
        time.sleep(.2)
    raise AssertionError("not ready")

def hidden(path):
    try: api(path)
    except error.HTTPError as e:
        assert e.code == 404, e.code
        return
    raise AssertionError("unexpectedly visible")

@contextlib.contextmanager
def database():
    pw = root / "init.pw"
    pw.write_text(password + "\n")
    try: run("initdb", "-U", user, "--pwfile=" + str(pw), "-A", "scram-sha-256", "-D", data, "--locale=C", "--encoding=UTF8")
    finally: pw.unlink()
    run("pg_ctl", "start", "-w", "-D", data, "-l", root / "postgres.log", "-o", "-p " + port + " -h 127.0.0.1")
    try:
        sql("create extension vector")
        print(root.name, sql("select extversion from pg_extension where extname='vector'"))
        yield
    finally:
        run("pg_ctl", "stop", "-D", data, "-w", "-m", "fast")
