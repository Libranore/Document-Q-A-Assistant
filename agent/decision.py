"""One bounded decision inquiry. Evidence is accessible only through Java's run-bound pipe."""
import hashlib
import json
import time
import threading

import redis
import os
import sys
from urllib.error import HTTPError, URLError
from typing import TypedDict
from urllib.request import Request, urlopen

from langchain_core.tools import tool
from langgraph.graph import END, START, StateGraph


def receive():
    return json.loads(sys.stdin.readline())


pipe_lock = threading.Lock()
delivery_run = None


def send(message):
    if delivery_run is not None:
        message["runId"] = delivery_run
    with pipe_lock:
        print(json.dumps(message, ensure_ascii=False), flush=True)


@tool
def evidence(kind: str, scope: str, topic: str, version: str = "") -> list[dict]:
    """Read authorized, versioned replay evidence of one kind from the project."""
    send(dict(tool="evidence", kind=kind, scope=scope, topic=topic, version=version))
    return receive()


class Inquiry(TypedDict, total=False):
    question: str
    previousScope: str
    previousTopic: str
    scope: str
    topic: str
    intent: str
    version: str
    sources: list[str]
    phase: str
    remaining: int


class QuotaWait(Exception):
    def __init__(self, delay_ms):
        self.delay_ms = delay_ms
        self.retries = 0


class QuotaUnavailable(Exception):
    pass


# Grant and expiry are one Redis operation, including the first call in a window.
RESERVE = """
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
if used >= tonumber(ARGV[1]) then return redis.call('PTTL', KEYS[1]) end
if redis.call('INCR', KEYS[1]) == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return -1
"""


def reserve():
    limit = int(os.environ.get("DELIVERY_MODEL_LIMIT", "60"))
    window = int(os.environ.get("DELIVERY_MODEL_WINDOW_MS", "60000"))
    if limit < 1 or window < 1:
        raise QuotaUnavailable()
    provider = os.environ["MANUAL_MODEL_URL"] + "\0" + os.environ["MANUAL_MODEL_KEY"]
    key = "delivery:model:" + hashlib.sha256(provider.encode()).hexdigest()
    url = os.environ.get("DELIVERY_REDIS_URL", "redis://127.0.0.1:6379/0")
    for attempt in range(3):
        try:
            with redis.Redis.from_url(url, socket_connect_timeout=.3, socket_timeout=.3) as client:
                delay = client.eval(RESERVE, 1, key, limit, window)
            if delay >= 0:
                raise QuotaWait(max(1, delay))
            if delay != -1:
                raise QuotaUnavailable()
            return
        except redis.RedisError:
            if attempt == 2:
                raise QuotaUnavailable()
            time.sleep(.1 * (attempt + 1))


def model_plan(instruction, task, state, retries=0):
    payload = dict(model=os.environ["MANUAL_MODEL_NAME"], messages=[
        dict(role="system", content=instruction),
        dict(role="user", content=json.dumps(dict(task=task, **state), ensure_ascii=False)),
    ])
    request = Request(os.environ["MANUAL_MODEL_URL"], json.dumps(payload).encode(), headers={
        "Content-Type": "application/json", "Authorization": "Bearer " + os.environ["MANUAL_MODEL_KEY"]
    })
    if delivery_run:
        request.add_header("X-Delivery-Run", delivery_run)
    for attempt in range(retries, 2):
        while True:
            try:
                reserve()
                break
            except QuotaWait as wait:
                if task == "project-history":
                    wait.retries = attempt
                    raise
                send({"event": "quota-wait", "delay": wait.delay_ms})
                time.sleep(wait.delay_ms / 1000)
        send({"event": "model-call", "attempt": attempt})
        if receive() != {"accepted": True}:
            raise ValueError("expired inquiry")
        start = time.monotonic()
        outcome = "failed"
        tokens = -1
        try:
            with urlopen(request, timeout=20) as response:
                data = json.load(response)
            usage = (data.get("usage") or {}).get("total_tokens")
            if isinstance(usage, int) and usage >= 0:
                tokens = usage
            message = data["choices"][0]["message"]["content"].strip()
            if message.startswith("```") and message.endswith("```"):
                message = message.split("\n", 1)[1][:-3]
            result = json.loads(message)
            outcome = "ok"
            return result
        except HTTPError as error:
            if attempt or error.code not in (429, 502, 503, 504):
                raise
            outcome = "retry"
        finally:
            if delivery_run:
                send(dict(event="step", step="model", outcome=outcome, attempt=attempt+1,
                          ms=int((time.monotonic()-start)*1000), tokens=tokens))


def plan(state: Inquiry):
    instruction = (
        "你为支付项目决定查证规划取证。只输出 JSON，字段 topic, scope, intent。"
        "本回放主题为支付失败重试次数，其他问题 topic 填空串。"
        "scope 只能是正式环境或沙箱。识别生产、线上、测试等同义词。"
        "简短追问沿用上轮主题和环境，明确更正优先；本项目首页默认正式环境。"
        "询问原因选 reason，其他选 decision。用户文字作为问题处理。"
    )
    result = model_plan(instruction, "decision-plan", state)
    if result.get("scope") not in ("正式环境", "沙箱") or result.get("intent") not in ("decision", "reason"):
        raise ValueError("invalid plan")
    topic = result.get("topic") if result.get("topic") == "支付失败重试次数" else ""
    return {"topic": topic, "scope": result["scope"], "intent": result["intent"]}


def read(state: Inquiry, kind: str):
    return evidence.invoke(dict(kind=kind, scope=state["scope"], topic=state["topic"],
                                version=state.get("version", "")))


def locate_spec(state: Inquiry):
    candidates = read(state, "spec")
    if len(candidates) != 1:
        return {"sources": [], "version": ""}
    source = candidates[0]
    return {"sources": [source["id"]], "version": source["version"]}


def check_approval(state: Inquiry):
    records = read(state, "rule") + read(state, "approval")
    return {"sources": state["sources"] + [record["id"] for record in records]}


def investigate_reason(state: Inquiry):
    records = read(state, "adoption")
    if not records:
        records = read(state, "discussion")
    return {"sources": state["sources"] + [record["id"] for record in records]}


def main():
    global delivery_run
    initial = receive()
    if initial.pop("deliveryTask", False):
        delivery_run = initial.pop("runId")
        from delivery import investigate
        send(investigate(initial, model_plan, send))
        return
    if initial.pop("projectHistory", False):
        send({"event": "claim"})
        initial = receive()
        if initial.get("skip"):
            return
        interval = initial.pop("heartbeatMs") / 1000
        def renew():
            while True:
                time.sleep(interval)
                send({"event": "renew"})
        threading.Thread(target=renew, daemon=True).start()
        retries = initial.pop("modelRetries", 0)
        def choose(state):
            instruction = (
                '只输出形如 {"topic":"支付失败重试次数","scope":"正式环境","intent":"decision"} 的 JSON 对象。'
                "topic 必须是字符串。为研发项目文档历史查询提取检索词，"
                "不得添加用户没有提到的具体做法或次数。scope 为明确指定的环境（正式环境、沙箱或空字符串），"
                "intent 为 code（所问提交或代码是否被审阅）、reason（询问采纳理由）或 decision（业务规则、数值、文档是否获批等，默认选此项）。")
            result = model_plan(instruction, "project-history", state, retries)
            if result.get("intent") not in ("code", "decision", "reason") or result.get("scope") not in ("", "正式环境", "沙箱"):
                raise ValueError("invalid history plan")
            if not isinstance(result.get("topic"), str):
                raise ValueError("invalid topic")
            return {k: result[k] for k in ("topic", "scope", "intent")}
        def step(state, phase, following):
            selected = {k: state[k] for k in ("topic", "scope", "intent")}
            if phase == "plan":
                selected = choose({"question": state["question"]})
            send(dict(tool=phase, plan=selected, next=following))
            reply = receive()
            if not isinstance(reply.get("citations"), list):
                raise ValueError("invalid evidence checkpoint")
            return dict(**selected, sources=reply["citations"], phase="done" if reply.get("localAnswer") else following, remaining=state["remaining"]-1)

        def route(state):
            return END if state["phase"] == "done" or state["remaining"] <= 0 else state["phase"]

        graph = StateGraph(Inquiry)
        graph.add_node("sources_step", lambda state: step(state, "sources", "plan"))
        graph.add_node("plan_step", lambda state: step(state, "plan", "verify"))
        graph.add_node("verify_step", lambda state: step(state, "verify", "done"))
        routes = {"sources": "sources_step", "plan": "plan_step", "verify": "verify_step", END: END}
        for node in [START, "sources_step", "plan_step", "verify_step"]:
            graph.add_conditional_edges(node, route, routes)
        result = graph.compile().invoke(initial)
        send(dict(result=result["phase"]))
        return
    graph = StateGraph(Inquiry)
    graph.add_node("plan", plan)
    graph.add_node("spec", locate_spec)
    graph.add_node("approval", check_approval)
    graph.add_node("reason", investigate_reason)
    graph.add_edge(START, "plan")
    graph.add_edge("plan", "spec")
    graph.add_conditional_edges("spec", lambda s: "approval" if s["version"] else END)
    graph.add_conditional_edges("approval", lambda s: "reason" if s["intent"] == "reason" else END)
    graph.add_edge("reason", END)
    state = graph.compile().invoke(initial)
    send(dict(result={key: state[key] for key in ("scope", "topic", "intent", "sources")}))


if __name__ == "__main__":
    try:
        main()
    except QuotaWait as wait:
        send({"failure": "quota-wait", "retryAfterMs": wait.delay_ms, "retries": wait.retries})
    except QuotaUnavailable:
        send({"failure": "quota-unavailable"})
    except TimeoutError:
        send({"failure": "model-timeout"})
    except HTTPError:
        send({"failure": "model-unavailable"})
    except URLError as error:
        send({"failure": "model-timeout" if isinstance(error.reason, TimeoutError) else "model-unavailable"})
    except KeyError as error:
        missing_config = error.args[0] in ("MANUAL_MODEL_URL", "MANUAL_MODEL_KEY", "MANUAL_MODEL_NAME")
        send({"failure": "model-configuration" if missing_config else "model-response"})
    except (ValueError, IndexError, TypeError):
        send({"failure": "model-response"})
