"""Isolated pgvector, synthetic weights, loopback HTTP only. Run via 51-rebuild.mjs."""
import os, secrets, json, hashlib, http.cookiejar, uuid, time, statistics
from concurrent.futures import ThreadPoolExecutor
from urllib import request
import semantic_fixture as fixture
from semantic_fixture import api, account, database, error, server

fixture.port = "24510"
fixture.url = "http://127.0.0.1:24511"
settings = dict(SERVER_PORT="24511", DELIVERY_REDIS_URL="redis://127.0.0.1:24512",
                DELIVERY_GITLAB_URL="http://127.0.0.1:24513", KEYWORD_URL="http://127.0.0.1:24514",
                INDEX_REBUILD_KEY=secrets.token_hex(32))
ops = "/api/diagnostics/index"
headers = {"X-Index-Key": settings["INDEX_REBUILD_KEY"]}


def rejected(code, call):
    try:
        call()
    except error.HTTPError as e:
        assert e.code == code, (e.code, code)
        return
    raise AssertionError("expected rejection")


def command(action, expected):
    return api(ops + "/" + action, {"expected": expected}, headers=headers)


def index(path):
    with request.urlopen(settings["KEYWORD_URL"] + path, timeout=5) as res:
        return json.load(res)


assert index("/")["cluster_name"] == "keyword-" + os.environ["REBUILD_FIXTURE_PID"]
space = hashlib.sha256(fixture.vectors.read_bytes()).hexdigest() + "-3-line-v1-384"
settings["SEMANTIC_ACTIVE_SPACE"] = space

def personal(text, path="/api/manuals"):
    raw = ('--sample51\r\nContent-Disposition: form-data; name="file"; filename="same.md"\r\n'
           f'Content-Type: text/markdown\r\n\r\n{text}\r\n--sample51--\r\n')
    req = request.Request(fixture.url + path, raw.encode(), {"Content-Type":"multipart/form-data; boundary=sample51"})
    with fixture.client.open(req, timeout=10) as res:
        manual = json.load(res)["id"]
    return "/api/manuals/" + manual


def visible(manual, version):
    fixture.eventually(lambda: (api(manual).get("latestAvailableVersion") or {}).get("number") == version)


def consistency():
    assert "七日" in str(api(old))
    assert "十日" in str(api(manual + "/passages?q=SHARED_51&version=1"))
    assert "三日" in str(search("PAY_404")["hits"][0]["passage"])
    assert "七日" not in str(search("PAY_404")["hits"])
    assert not search("SHARED_51")["hits"]
    fixture.hidden(shared_link)
    scope = {"mode":"strict","references":[{"document":doc["id"],"version":2}]}
    options = api("/api/workbench/recommendations", {"project":project.split("/")[-1], **scope})
    assert options["items"][0]["item"] == scope["references"][0], options
    assert shared not in str(options)
    answer = api(project+"/questions/selected", {"scope":scope,"question":"PAY_404"})
    assert "三日" in answer["answer"] and "七日" not in str(answer) and shared not in str(answer)
    assert all(c["sha"] == "v2" for c in answer["citations"])
    fixture.client = other
    try:
        fixture.hidden(project+"/search?q=PAY_404")
        fixture.hidden(old)
        rejected(404, lambda:api("/api/workbench/recommendations", {"project":project.split("/")[-1]}))
        rejected(404, lambda:api(project+"/questions/selected", {"scope":scope,"question":"PAY_404"}))
    finally:
        fixture.client = owner


def bench():
    samples = []
    for _ in range(30):
        start = time.perf_counter()
        assert "三日" in search("PAY_404")["hits"][0]["passage"]
        samples.append((time.perf_counter()-start)*1000)
    return {"p50":round(statistics.median(samples),2),"p95":round(sorted(samples)[28],2)}


with database():
    with server("build", **settings):
        api("/api/accounts", account)
        rejected(403, lambda: api(ops))
        state = api(ops, headers=headers)
        assert state["active"] == "v1" and not state["staging"]
        rejected(403, lambda: api(ops + "/start", {"expected": state["revision"]}))
        stage = command("start", state["revision"])
        assert stage["active"] == "v1" and stage["staging"] == "v2"
        rejected(409, lambda: command("start", state["revision"]))
        print("operator isolation and duplicate command passed")

        project = "/api/projects/" + api("/api/projects", {"name": "支付"})["id"]
        ref = lambda text: {"filename": "same.md", "text": text}
        doc = api(project + "/documents", ref("PAY_404 退款七日。"))
        search = lambda q: api(project + "/search?q=" + q)
        old = search("PAY_404")["hits"][0]["href"]
        manual = personal("SHARED_51 退款十日。")
        visible(manual, 1)
        shared = api(project + "/shares", {"manual":manual.split("/")[-1], "version":1})["id"]
        personal("PRIVATE_51 仅本人。", manual + "/versions")
        visible(manual, 2)
        shared_link = search("SHARED_51")["hits"][0]["href"]
        assert len(search("PRIVATE_51")["hits"]) == 1  # Owner's personal fallback, never exported
        owner = fixture.client
        viewer = {**account, "account":"viewer-" + uuid.uuid4().hex}
        other = request.build_opener(request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        fixture.client = other
        api("/api/accounts", viewer)
        fixture.client = owner
        api(project+"/members", {"account":viewer["account"]})
        fixture.client = other
        api(project+"/accept", {})
        assert not search("PRIVATE_51")["hits"]
        assert "十日" in str(api(shared_link))
        fixture.client = owner
        rev = stage["revision"]
        rejected(409, lambda: command("activate", rev))
        result = command("advance", rev)
        assert result["pending"] == 0 and result["indexed"] >= 1, result
        assert result["active"] == "v1"
        assert index("/workbench-keyword-v2/_count")["count"] >= 1
        assert "keyword" in search("PAY_404")["coverage"]
        print("staging isolated", result)

        api(project + "/documents/" + doc["id"] + "/versions", ref("PAY_404 退款三日。"))
        api(project + "/shares/" + shared + "/versions/1", method="DELETE", headers={"X-Confirm-Version":"1"})
        rejected(409, lambda: command("activate", rev))
        assert "七日" in str(api(old))
        assert "十日" in str(api(manual + "/passages?q=SHARED_51&version=1"))
        assert not search("SHARED_51")["hits"]
        fixture.hidden(shared_link)
        result = command("advance", rev)
        assert result["removed"] == 1 and result["pending"] == 0 and result["indexed"] == 3, result
        api(project+"/members/"+viewer["account"], method="DELETE")
        fixture.client = other
        fixture.hidden(project + "/search?q=PAY_404")
        fixture.hidden(old)
        fixture.client = owner
        consistency()
        switched = command("activate", rev)
        assert switched["active"] == "v2" and switched["staging"] is None, switched
        assert not search("PAY_404")["coverage"].get("keyword")
        assert search("reimburse")["hits"][0]["passage"] == "PAY_404 退款三日。"
        assert "七日" in str(api(old))
        assert not search("SHARED_51")["hits"]
        print("version, withdrawal, duplicate filename, old citations, semantic lookup and v2 cutover passed")

        stage = command("start", rev)
        back = stage["revision"]
        command("advance", back)
        # Simulate loss of a staged PG row. Switchover must preserve the serving generation.
        fixture.sql("delete from semantic_chunk where space_id='" + space + "'")
        rejected(409, lambda: command("activate", back))
        assert api(ops, headers=headers)["active"] == "v2"
        assert search("reimburse")["hits"]
        aborted = command("abort", back)
        assert aborted["active"] == "v2" and not aborted["staging"]

        # The rollback route is rebuilt from current authorized sources, never blindly selected.
        other_project = "/api/projects/" + api("/api/projects", {"name":"补充样本"})["id"]
        for i in range(40):
            api(other_project + "/documents", ref("PAY_404 仅在其他项目退款 " + str(i)))
        baseline = bench()
        before = command("start", aborted["revision"])
        back = before["revision"]
        started = time.perf_counter()
        with ThreadPoolExecutor(max_workers=1) as parallel:
            during = parallel.submit(bench)
            state = before
            while state["pending"]:
                state = command("advance", back)
            build_ms = (time.perf_counter()-started)*1000
            observed = during.result()
        start = time.perf_counter()
        api(other_project + "/documents", ref("PAY_405 新增退款"))
        assert command("advance", back)["pending"] == 0
        update_ms = (time.perf_counter()-start)*1000
        after = command("activate", back)
        assert after["active"] == "v1"
        consistency()
        assert "keyword" not in search("PAY_404")["coverage"]
        assert "三日" in search("reimburse")["hits"][0]["passage"]
        # ES external version must reject an update older than the withdrawal tombstone.
        identity = hashlib.sha256((project.split("/")[-1]+"|"+shared+"|1").encode()).hexdigest()
        for slot in ("v1", "v2"):
            path = "/workbench-keyword-"+slot+"/_doc/"+identity
            req = request.Request(settings["KEYWORD_URL"]+path+"?version_type=external_gte&version=1",
                b'{"terms":["obsolete"]}', {"Content-Type":"application/json"},method="PUT")
            rejected(409, lambda:request.urlopen(req,timeout=5))
            assert index(path)["_source"] == {}
        print("verified rollback and rejected stale updates on both indexes")
        print("measurements",json.dumps(dict(
            versions=after["indexed"], removed=after["removed"], buildMs=round(build_ms,2), updateMs=round(update_ms,2),
            esBytes=index("/workbench-keyword-v1/_stats/store")["_all"]["primaries"]["store"]["size_in_bytes"],
            pgBytes=fixture.sql("select pg_total_relation_size('semantic_chunk')+pg_total_relation_size('semantic_build')"),
            jvmCpuMs=after["cpuMs"]-before["cpuMs"], heapStart=before["heapBytes"], heapEnd=after["heapBytes"],
            samplesPerPhase=30, searchMs=dict(before=baseline, duringBuild=observed, after=bench()))))
