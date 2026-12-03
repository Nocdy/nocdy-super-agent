"""离线教学骨架：不调用 LLM、网络、Shell 或真实业务系统。"""
from copy import deepcopy
import json

CASES = {"DEMO-001": {"id": "DEMO-001", "synthetic": True, "evidence": "模拟还款记录待核对"}}
RULES = {"id": "DEMO-RULE-001", "synthetic": True, "rule": "证据不完整时提交人工复核，不执行催收或授信决定。"}


def simulated_planner(observation):
    """确定性教学替身，不是模型推理或自然语言规划。"""
    evidence = observation["evidence"]
    if "read_case" not in evidence:
        return {"tool": "read_case", "args": {"case_id": observation["case_id"]}}
    if "read_rules" not in evidence:
        return {"tool": "read_rules", "args": {}}
    return {"tool": "finish", "args": {}}


class Agent:
    def __init__(self, max_steps=5, planner=simulated_planner):
        if type(max_steps) is not int or not 1 <= max_steps <= 20:
            raise ValueError("max_steps must be an integer between 1 and 20")
        self.max_steps = max_steps
        self.planner = planner
        self.tickets = {}

    def handle(self, event):
        if not isinstance(event, dict) or any(not isinstance(event.get(k), str) or not event[k].strip() for k in ("id", "actor", "case_id")):
            return {"status": "rejected", "reason": "事件必须包含 id、actor、case_id"}
        # 这是内存中的演示身份白名单，不是真实身份认证。
        if event["actor"] != "learner":
            return {"status": "rejected", "reason": "发送者不在演示白名单"}
        if event["id"] in self.tickets:
            return {"status": "duplicate", "ticket_id": self.tickets[event["id"]]["ticket_id"]}
        ticket = {"ticket_id": f"ticket-{len(self.tickets)+1}", "status": "running", "steps": 0,
                  "plan": ["读取模拟案件", "读取模拟规则", "汇总证据，提交人工复核"],
                  "mandate": {"actor": event["actor"], "scope": "synthetic-read-only", "policy_version": 1},
                  "trace": [], "summary": ""}
        self.tickets[event["id"]] = ticket
        evidence = {}
        for step in range(1, self.max_steps + 1):
            ticket["steps"] = step
            try:
                action = self.planner(deepcopy({"case_id": event["case_id"], "evidence": evidence}))
                if not isinstance(action, dict) or not isinstance(action.get("args"), dict):
                    raise ValueError("动作必须包含 tool 和对象类型 args")
                name, args = action.get("tool"), action["args"]
                if name == "finish":
                    if args or not {"read_case", "read_rules"} <= evidence.keys():
                        raise ValueError("证据不完整，禁止汇总完成")
                    ticket["summary"] = (f"仅用于教学：{evidence['read_case']['id']} 的模拟资料待核对。"
                                         f"依据 {evidence['read_rules']['id']}，提交人工复核，不执行真实业务操作。")
                    ticket["status"] = "completed"
                    break
                if name == "read_case":
                    if args != {"case_id": event["case_id"]} or args["case_id"] not in CASES:
                        raise ValueError("只能读取当前授权的合成案件")
                    result = deepcopy(CASES[args["case_id"]])
                elif name == "read_rules":
                    if args:
                        raise ValueError("read_rules 不接受参数")
                    result = deepcopy(RULES)
                else:
                    raise ValueError("工具不在白名单；禁止 Shell、网络及写业务数据")
                evidence[name] = result
                ticket["trace"].append({"step": step, "tool": name, "args": deepcopy(args), "result": result})
            except Exception as exc:
                ticket["status"] = "blocked"
                ticket["reason"] = str(exc)
                break
        else:
            ticket["status"] = "limit_reached"
        return deepcopy(ticket)


if __name__ == "__main__":
    result = Agent().handle({"id": "demo-event-1", "actor": "learner", "case_id": "DEMO-001"})
    print(json.dumps(result, ensure_ascii=False, indent=2))
