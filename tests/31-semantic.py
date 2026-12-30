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
def server(name, active="", size=384):
    with (root / (name + ".log")).open("wb") as log:
        proc = subprocess.Popen(["java", "-jar", str(jar)], stdout=log, stderr=log, creationflags=flags,
            env={**os.environ, "SERVER_PORT": "28932", "SERVER_ADDRESS": "127.0.0.1",
                 "DELIVERY_JDBC_URL": f"jdbc:postgresql://127.0.0.1:{port}/postgres", "DELIVERY_DB_USER": user,
                 "DELIVERY_DB_PASSWORD": password, "DELIVERY_TOKEN_KEY": key, "BRIEF_NAMESRV": "",
                 "DELIVERY_REDIS_URL": "redis://127.0.0.1:28933", "DELIVERY_SEARCH_CACHE": "false",
                 "DELIVERY_LEGACY_URL": "jdbc:h2:mem:empty", "DELIVERY_LEGACY_REQUIRED": "false",
                 "KEYWORD_URL": "", "MANUAL_MODEL_GRANTS": "", "MANUAL_MODEL_URL": "",
                 "DELIVERY_GITLAB_URL": "http://127.0.0.1:28934",
                 "SEMANTIC_MODEL_FILE": str(vectors) if name != "off" else "", "SEMANTIC_ACTIVE_SPACE": active, "SEMANTIC_CHUNK_SIZE": str(size)})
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

def search(question):
    return api(project + "/search?" + parse.urlencode({"q": question}))["hits"]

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

pw = root / "init.pw"
pw.write_text(password + "\n")
try: run("initdb", "-U", user, "--pwfile=" + str(pw), "-A", "scram-sha-256", "-D", data, "--locale=C", "--encoding=UTF8")
finally: pw.unlink()
run("pg_ctl", "start", "-w", "-D", data, "-l", root / "postgres.log", "-o", "-p " + port + " -h 127.0.0.1")
try:
    sql("create extension vector")
    print(root.name, sql("select extversion from pg_extension where extname='vector'"))
    with server("build"):
        api("/api/accounts", account)
        project = "/api/projects/" + api("/api/projects", {"name": "语义定位"})["id"]
        body = "# 售后\n退款在七日内办理。\n\n# 物流\n物流在下午发出。"
        doc = api(project + "/documents", {"filename": "流程.md", "text": body})
        print("hash baseline", len(search("如何原路退回？")), len(search("reimburse")))
        for _ in range(60):
            space = sql("select space_id from semantic_chunk limit 1")
            if space: break
            time.sleep(.2)
        assert space
    with server("active", space):
        for phrase in ("如何原路退回？", "reimburse"):
            hits = search(phrase)
            assert hits and hits[0]["passage"] == "退款在七日内办理。", hits
            href = hits[0]["href"]
            assert "退款在七日内办理" in str(api(href))
        print("synthetic Chinese and English 2/2")
        pin = {"mode":"strict", "references":[{"document":doc["id"],"version":1}]}
        reply = api(project + "/questions/selected", {"question":"如何原路退回？", "scope":pin})
        conversation = project + "/conversations/" + reply["id"]
        citation = reply["citations"][0]
        assert "七日" in citation["quote"]
    with server("off"):
        reopened = api(conversation)
        assert reopened["citations"] == [citation] and "七日" in reopened["answer"], reopened
        assert "七日" in str(api(citation["href"]))
        print("disabled semantic search preserves authorized history")
    with server("active-again", space):
        other = "/api/projects/" + api("/api/projects", {"name": "其他项目"})["id"]
        api(other + "/documents", {"filename": "外部.md", "text": "# 退款\n退款不得串入"})
        base = project + "/documents/" + doc["id"]
        api(base + "/versions", {"filename": "流程.md", "text": "# 规范\nGET /v1/pay\n参数：退款流程 PAY_404\nPOST /v1/other\n参数：物流"})
        current = eventually(lambda: search("reimburse"))
        assert len(current)==1 and current[0]["passage"] == "GET /v1/pay\n参数：退款流程 PAY_404", current
        assert "七日" in str(api(href))
        otherdoc = api(project + "/documents", {"filename": "选材.md", "text": "# 物流\n物流在下午发出。"})
        scope = {"mode":"strict", "references":[{"document":otherdoc["id"],"version":1}]}
        chat = api(project + "/questions/selected", {"question":"如何原路退回？", "scope":scope})
        assert "退款" not in str(chat) and "PAY_404" not in str(chat)
        saved = client
        client = request.build_opener(request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        api("/api/accounts", {**account, "account":"viewer-" + uuid.uuid4().hex})
        hidden(project+"/search?q=reimburse")
        hidden(href)
        client = saved
        print("parent API boundary, old href, strict scope, cross-project and non-member passed")
    # The new weights intentionally send the same question to a different passage of v1.
    vectors.write_text("4 2\n退款 1 0\nreimburse 1 0\n物流 0 1\n原路退回 0 1\n", encoding="utf8")
    with server("changed", space, 96):
        newspace = eventually(lambda: sql("select space_id from semantic_chunk where space_id like '%-2-line-v1-96' limit 1"))
        assert not search("reimburse") and search("PAY_404")
    with server("switched", newspace, 96):
        assert eventually(lambda: search("reimburse"))
        assert "七日" in str(api(href))
        fresh = api(project + "/questions/selected", {"question":"如何原路退回？", "scope":pin})
        assert "物流在下午发出" in fresh["answer"] and "物流在下午发出" in fresh["citations"][0]["quote"], fresh
        reopened = api(conversation)
        assert reopened["citations"] == [citation] and reopened["answer"] == reply["answer"], reopened
        assert citation["quote"] == api(citation["href"])["document"]["text"]
        print("replacement model changed the top passage, historical answer and evidence stayed aligned")
        assert sql("select count(distinct vector_dims(embedding)) from semantic_chunk")==2
        print("staged and switched 3D->2D, 384->96; original href survived")
        api(base, method="DELETE", headers={"X-Confirm-Version":"2"})
        assert not search("reimburse")
        hidden(href)
        hidden(conversation)
        hidden(citation["href"])
        eventually(lambda: sql("select count(*)=0 from semantic_chunk join keyword_outbox using(event_id) where obsolete"))
        api(project + "/documents", {"filename":"需求.md", "text":"# 验收\n需求 1 申请退款\n验收条件：凭证有效\n需求 2 物流\n测试用例 1 物流"})
        parent = eventually(lambda: search("reimburse"))[0]["passage"]
        assert parent=="需求 1 申请退款\n验收条件：凭证有效", parent
        api(project + "/documents", {"filename":"样例.md", "text":"# 验证\n测试用例 1 退款\n" + "可" * 1050 + "\n测试用例 2 物流"})
        parents = eventually(lambda: [hit["passage"] for hit in search("reimburse") if hit["path"]=="样例.md"])
        assert parents[0].startswith("测试用例 1") and len(parents[0]) <= 960
        api(project + "/documents", {"filename":"代码.md", "text":"# 错误\nPAY_404 缺少订单号。"})
    with server("off"):
        assert not search("reimburse") and search("PAY_404")
        print("withdraw, requirement boundary and disabled exact search passed")
finally:
    run("pg_ctl", "stop", "-D", data, "-w", "-m", "fast")
