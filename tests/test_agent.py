import unittest
from agent import Agent

class AgentTests(unittest.TestCase):
    def event(self, **kwargs):
        return dict(id="event-1", actor="learner", case_id="DEMO-001", **kwargs)

    def test_summarizes_synthetic_case_with_evidence(self):
        result = Agent().handle(self.event())
        self.assertEqual(result["status"], "completed")
        self.assertEqual([x["tool"] for x in result["trace"]], ["read_case", "read_rules"])
        self.assertIn("人工复核", result["summary"])
        self.assertEqual(result["steps"], 3)

    def test_unapproved_actor_rejected_before_execution(self):
        event = self.event(); event["actor"] = "stranger"
        self.assertEqual(Agent().handle(event)["status"], "rejected")

    def test_duplicate_event_returns_same_ticket(self):
        agent = Agent(); first = agent.handle(self.event())
        second = agent.handle(self.event())
        self.assertEqual(second["ticket_id"], first["ticket_id"])
        self.assertEqual(second["status"], "duplicate")

    def test_step_budget_stops_execution(self):
        self.assertEqual(Agent(max_steps=1).handle(self.event())["status"], "limit_reached")

    def test_unknown_tool_is_blocked(self):
        result = Agent(planner=lambda observation: {"tool": "shell", "args": {}}).handle(self.event())
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(result["trace"], [])

    def test_unknown_case_returns_error_not_hallucination(self):
        event = self.event(); event["case_id"] = "REAL-123"
        self.assertEqual(Agent().handle(event)["status"], "blocked")

    def test_invalid_event_rejected(self):
        self.assertEqual(Agent().handle({})["status"], "rejected")

    def test_invalid_budget_rejected(self):
        with self.assertRaises(ValueError): Agent(max_steps=0)

if __name__ == "__main__": unittest.main()
