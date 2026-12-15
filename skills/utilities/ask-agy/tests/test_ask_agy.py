import io
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import ask_agy


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        self.cid = str(uuid4())
        self.result = {
            "status": "SUCCESS",
            "conversation_id": self.cid,
            "response": "PRIVATE progress",
            "structured_output": {"answer": "First\nSecond", "coverage": "complete"},
        }
        self.events = [
            {"event": "step_update", "step_update": {"step_type": "agent_response", "text_delta": "PRIVATE plan"}},
            {"event": "result", "result": self.result},
        ]

    def invoke(self, *args, code=0, stderr=b"PRIVATE log", error=None, extra=b""):
        stream = b"\n".join(json.dumps(e).encode() for e in self.events) + extra
        run = subprocess.CompletedProcess([], code, stream, stderr)
        stdout = io.TextIOWrapper(io.BytesIO())
        stderr = io.StringIO()
        with patch.object(subprocess, "run", return_value=run, side_effect=error), \
             patch.object(sys, "argv", ["ask_agy", *args, "question"]), \
             patch.object(sys, "stdout", stdout), patch.object(sys, "stderr", stderr):
            status = ask_agy.main()
        output = stdout.buffer.getvalue().decode() + stderr.getvalue()
        self.assertNotIn("PRIVATE", output)
        if status:
            self.assertNotIn("First", output)
        return status, output

    def test_only_structured_answer(self):
        self.assertEqual(self.invoke("-r", self.cid), (0, f"Conversation: {self.cid}\nCoverage: complete\n\nFirst\nSecond\n"))

    def test_tool_issue_overrides_complete(self):
        step = {"step_type": "tool", "step_index": 2, "tool_name": "run_command"}
        self.events.insert(0, {"event": "step_update", "step_update": step})
        for state in ["ERROR", "ACTIVE", "DONE"]:
            step.update(state=state, tool_info={"output": "PRIVATE" if state != "DONE" else "Command exited with code 1. PRIVATE"})
            self.assertIn("Coverage: partial", self.invoke()[1])

    def test_permission_warning_and_blocked(self):
        self.assertIn("Coverage: partial", self.invoke(stderr=b"PRIVATE permission denied")[1])
        self.result["structured_output"]["coverage"] = "blocked"
        self.assertIn("Coverage: blocked", self.invoke()[1])

    def test_incomplete_or_ambiguous_delivery(self):
        self.assertEqual(self.invoke("-r", str(uuid4()))[0], 1)
        self.assertEqual(self.invoke(extra=b"\nPRIVATE")[0], 1)
        self.assertEqual(self.invoke(extra=b"\n{}")[0], 1)
        for answer in ["", "PRIVATE" * 10000, "PRIVATE\n" * 2100]:
            self.result["structured_output"]["answer"] = answer
            self.assertEqual(self.invoke()[0], 1)
        del self.result["structured_output"]
        self.assertEqual(self.invoke()[0], 1)
        self.events.pop()
        self.assertEqual(self.invoke()[0], 1)

    def test_process_failure(self):
        self.assertEqual(self.invoke(code=1)[0], 1)
        for error in [KeyboardInterrupt(), subprocess.TimeoutExpired("PRIVATE", 1), OSError("PRIVATE")]:
            self.assertEqual(self.invoke(error=error)[0], 1)


if __name__ == "__main__":
    unittest.main()
