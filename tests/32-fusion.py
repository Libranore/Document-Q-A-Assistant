"""Compare retrieval modes with the same authorized source IDs and a synthetic word table."""
import hashlib, json, os, re, statistics, time
from pathlib import Path
from acceptance_metrics import aggregate, distribution, ranking, regressions
from semantic_fixture import jar, client, url
from urllib import parse, request
from semantic_fixture import account, api, database, eventually, server, sql, vectors

vectors.write_text("5 3\n退款 1 0 0\n原路退回 1 0 0\nreimburse 1 0 0\n物流 0 1 0\n售后 1 0 0\n", encoding="utf8")
es = "http://127.0.0.1:19331" if os.getenv("FUSION_FIXTURE_PID") else ""

def index(path, body=None):
    req = request.Request(es+path, json.dumps(body).encode() if body else None,
                          {"Content-Type":"application/json"}, method="PUT" if body else "GET")
    with request.urlopen(req, timeout=10) as result:
        return json.load(result)

def searches():
    if not es: return 0
    return index("/workbench-keyword-v1/_stats/search")["_all"]["total"]["search"]["query_total"]

def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()

corpus = {}

def upload(name, body):
    corpus[name] = body
    doc = api(project + "/documents", {"filename": name, "text": body})["id"]
    if es:
        identity = digest(project.split("/")[-1]+"|"+doc+"|1")
        tokens = re.findall(r"[a-zA-Z0-9_]+", body)
        for phrase in re.findall(r"[一-鿿]+", body):
            tokens.extend(phrase[i:i+2] for i in range(len(phrase)-1))
        index("/workbench-keyword-v1/_doc/"+identity+"?refresh=true", {
            "signature":digest(identity+body),"terms":sorted({digest(t) for t in tokens})})
    return doc

def lookup(q, path=None):
    return api((path or project) + "/search?" + parse.urlencode({"q":q}))

report_path = os.getenv("V11_REPORT")
runs = {}
facts = {"旧规.md":"七日", "新规.md":"三日", "物流.md":"物流凭单", "关联.md":"原始票据", "错误.md":"找不到交易"}


def evaluate(mode, elapsed, reranks, old_href):
    rows, answers, query_ms = {}, [], []
    for n, (q, gold) in enumerate(scenarios, 1):
        result = lookup(q)
        paths = [hit["path"] for hit in result["hits"]]
        assert set(paths) <= facts.keys()
        scores = ranking(paths, gold, 3)
        start = time.perf_counter()
        chat = api(project+"/questions", {"question":q, "scope":{"repositoryId":0}})
        query_ms.append((time.perf_counter()-start)*1000)
        citations = chat["citations"]
        correct = 0
        for item in citations:
            assert item["path"] in facts and item["sha"] == "v1"
            original = api(item["href"])
            assert item["quote"] and item["quote"] in str(original)
            correct += item["path"] in gold
        text = chat["answer"]
        mentioned = {path for path, token in facts.items() if token in text}
        supported = {item["path"] for item in citations if facts[item["path"]] in item["quote"]}
        scores.update(citationPrecision=correct/len(citations) if citations else None,
                      faithfulness=len(mentioned & supported)/len(mentioned) if mentioned else None,
                      completeness=len(mentioned & gold)/len(gold) if gold else None,
                      abstained=None if gold else not citations and not mentioned and bool(
                          re.search("无法核实这个标识", text)))
        if not gold:
            assert scores["abstained"], (mode, q, text)
        rows["Q"+str(n)] = scores
        answers.append({"paths":paths, "cited":[c["path"] for c in citations], "answer":text})
    assert "三日" in str(api(old_href))
    runs[mode] = dict(rows=rows, scores=aggregate(rows), searchMs=distribution(elapsed),
                      answerMs=distribution(query_ms), answers=answers, reranks=reranks, oldCitation=True)
    print("quality", mode, json.dumps(runs[mode]["scores"]))


cases = [
    ("PAY_404", {"错误.md"}),
    ("reimburse", {"旧规.md","新规.md"}),
    ("售后", {"旧规.md","新规.md","关联.md"}),
    ("售后如何原路退回？", {"旧规.md","新规.md","关联.md"}),
    ("物流", {"物流.md"}),
    ("PAY_4040", set())
]
scenarios = cases + [("售后凭原始票据如何办理？", {"关联.md"})]


def personal_keyword():
    # Personal passage search operates on one manual at a time. Do not invent
    # cross-manual relevance ranks from the order of HTTP requests.
    manuals, rows, elapsed = {}, {}, []
    for i, (name, content) in enumerate(corpus.items()):
        raw = (f'--v11fixture\r\nContent-Disposition: form-data; name="file"; filename="case{i}.md"\r\n'
               f'Content-Type: text/markdown\r\n\r\n{content}\r\n--v11fixture--\r\n')
        req = request.Request(url+"/api/manuals", raw.encode(), {
            "Content-Type":"multipart/form-data; boundary=v11fixture"})
        with client.open(req, timeout=15) as response:
            path = "/api/manuals/" + json.load(response)["id"]
        eventually(lambda: api(path).get("latestAvailableVersion"))
        manuals[name] = path
    for n, (q, gold) in enumerate(scenarios, 1):
        start = time.perf_counter()
        matches = {name for name, path in manuals.items()
                   if api(path+"/passages?"+parse.urlencode({"q":q,"version":1}))}
        elapsed.append((time.perf_counter()-start)*1000)
        rows["Q"+str(n)] = {"recall":len(matches & gold)/len(gold) if gold else None,
                            "unknown":None if gold else not matches}
    return dict(rows=rows, scores=aggregate(rows), searchMs=distribution(elapsed))


with database():
    if es:
        assert index("/")["cluster_name"]=="keyword-"+os.environ["FUSION_FIXTURE_PID"]
        index("/workbench-keyword-v1", {"mappings":{"dynamic":"strict","properties":{
            "terms":{"type":"keyword"},"signature":{"type":"keyword"}}}})
    with server("build"):
        api("/api/accounts", account)
        project = "/api/projects/"+api("/api/projects", {"name":"融合"})["id"]
        first=upload("旧规.md", "# 业务：售后\n退款需要七日。")
        second=upload("新规.md", "# 业务：售后\n退款需要三日。")
        upload("关联.md", "# 业务：售后\n凭原始票据办理。")
        ship=upload("物流.md", "# 业务：运输\n物流凭单查询。")
        upload("错误.md", "# 错误码\nPAY_404 找不到交易。")
        other="/api/projects/"+api("/api/projects", {"name":"另一项目"})["id"]
        api(other+"/documents", {"filename":"不可见.md","text":"# 业务：售后\n退款机密"})
        eventually(lambda: sql("select count(*)=6 from semantic_build where complete"))
        space=sql("select space_id from semantic_chunk limit 1")
    for mode in ("adaptive","baseline","keyword","semantic","relation","union","rrf","no-keyword","no-semantic","no-relation","no-rerank"):
        settings={"KEYWORD_URL":es,"FUSION_MODE":mode}
        if mode.startswith("no-"):
            settings={"KEYWORD_URL":es,"FUSION_"+mode[3:].upper()+"_ENABLED":"false"}
        with server(mode,space,**settings):
            before=searches()
            elapsed,found,expected,returned,reranks = [],0,0,0,0
            for q, gold in cases:
                result=lookup(q)
                paths=[h["path"] for h in result["hits"]]
                assert "不可见.md" not in paths and len(paths)==len(set(paths)), (mode,q,paths)
                found+=len(set(paths)&gold)
                expected+=len(gold)
                returned+=len(paths)
                if mode=="adaptive":
                    assert set(paths)==gold, (q,paths,result)
                    if es: assert "keyword" not in result["coverage"],result
                    if q=="售后":
                        match=next(h for h in result["hits"] if h["path"]=="新规.md")
                        assert set(match["ranks"])=={"keyword","semantic","relation"}, match
                        assert "三日" in str(api(match["href"]))
                        old_href = match["href"]
                    if q=="售后如何原路退回？": assert result["reranked"]
                if mode.startswith("no-"):
                    missing=mode[3:]
                    assert all(missing not in h["ranks"] for h in result["hits"])
                    assert missing in result["coverage"], (mode,result)
                reranks+=int(result["reranked"])
                for _ in range(3):
                    started=time.perf_counter()
                    assert lookup(q)["hits"]==result["hits"]
                    elapsed.append((time.perf_counter()-started)*1000)
            focus=lookup("售后凭原始票据如何办理？")
            order=[h["path"] for h in focus["hits"]]
            focus_rank=order.index("关联.md")+1 if "关联.md" in order else None
            if mode=="adaptive":
                assert focus_rank==1, (mode,order)
            queries=searches()-before
            if es: assert queries==(0 if mode in ("baseline","semantic","relation","no-keyword") else 25), (mode,queries)
            print(mode,found,expected,returned,"medianMs",round(statistics.median(elapsed),2),
                  "reranked",reranks+int(focus["reranked"]),"rank",focus_rank,"ES",queries)
            if mode=="adaptive":
                scope={"mode":"strict","references":[{"document":ship,"version":1}]}
                chat=api(project+"/questions/selected",{"question":"如何原路退回？","scope":scope})
                assert "七日" not in str(chat) and "三日" not in str(chat)
                scope["references"]=[{"document":d,"version":1} for d in (first,second)]
                chat=api(project+"/questions/selected",{"question":"售后如何原路退回？","scope":scope,"depth":"deep","confirmed":True})
                assert "七日" in str(chat) and "三日" in str(chat) and "原始票据" not in str(chat),chat

            if report_path:
                evaluate(mode, elapsed, reranks+int(focus["reranked"]), old_href)

    if report_path:
        with server("personal", space):
            personal = personal_keyword()

if report_path:
    for result in runs.values():
        result["lossVsAdaptive"] = regressions(runs["adaptive"]["rows"], result["rows"])
    Path(report_path).write_text(json.dumps({
        "version":"v11-fixture-1", "jarSha256":hashlib.sha256(jar.read_bytes()).hexdigest(),
        "k":3, "concurrency":1, "documents":5, "excluded":1, "es":bool(es),
        "questions":[q for q,_ in scenarios], "personalLiteral":personal,
        "externalModel":False, "modelCost":None, "modes":runs
    }, ensure_ascii=False, indent=2), encoding="utf8")
