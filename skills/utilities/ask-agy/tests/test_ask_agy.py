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
        with patch.object(subprocess, "run", return_value=run, side_effect=error) as launch, \
             patch.object(sys, "argv", ["ask_agy", *args, "question"]), \
             patch.object(sys, "stdout", stdout), patch.object(sys, "stderr", stderr):
            status = ask_agy.main()
            self.command = launch.call_args.args[0]
            self.options = launch.call_args.kwargs
        output = stdout.buffer.getvalue().decode() + stderr.getvalue()
        self.assertNotIn("PRIVATE", output)
        if status:
            self.assertNotIn("First", output)
        return status, output

    def test_only_structured_answer(self):
        self.assertEqual(self.invoke("-r", self.cid), (0, f"Conversation: {self.cid}\nCoverage: complete\n\nFirst\nSecond\n"))

    def test_only_python_limits_runtime(self):
        self.invoke()
        self.assertNotIn("--print-timeout", self.command)
        self.assertEqual(self.options["timeout"], 900)

    def test_explicit_resume_only(self):
        self.invoke()
        self.assertNotIn("--conversation", self.command)
        self.assertNotIn("--continue", self.command)
        self.assertEqual(self.command[-2:], ["-p", ask_agy.INSTRUCTIONS + "question"])
        self.assertEqual(self.command[self.command.index("--mode") + 1], "plan")
        self.assertEqual(self.options["stdin"], subprocess.DEVNULL)
        self.assertTrue(self.options["capture_output"])
        self.invoke("-r", self.cid)
        self.assertEqual(self.command[self.command.index("--conversation") + 1], self.cid)

    def test_denied_without_structured_answer(self):
        self.result["response"] = ""
        del self.result["structured_output"]
        self.events.insert(0, {"event": "step_update", "step_update": {
            "step_type": "tool", "step_index": 3, "state": "ERROR",
            "tool_info": {"error": "PRIVATE command"},
        }})
        for code in [0, 1]:
            status, output = self.invoke(code=code, stderr=b"PRIVATE permission auto-denied")
            self.assertEqual(status, 1)
            self.assertIn("permission denial", output)
        self.assertIn("failed or unfinished tools", self.invoke()[1])

    def test_specific_errors_never_echo_event_data(self):
        self.result["conversation_id"] = "PRIVATE"
        self.assertIn("conversation ID", self.invoke()[1])
        del self.result["structured_output"]
        self.assertIn("structured_output", self.invoke()[1])
        self.events.pop()
        self.assertIn("Missing agy result", self.invoke()[1])
        self.assertIn("Invalid agy JSON on line 2", self.invoke(extra=b"\nPRIVATE")[1])
        self.events.append({"event": "step_update", "step_update": {"step_type": "tool"}})
        self.assertIn("Invalid agy tool update", self.invoke()[1])

    def test_tool_lifecycle(self):
        tool = {"step_type": "tool", "step_index": 1, "tool_name": "run_command"}
        done = dict(tool, state="DONE")
        self.events[:0] = [{"event": "step_update", "step_update": step}
                           for step in [dict(tool, state="ACTIVE"), done]]
        self.assertIn("Coverage: complete", self.invoke()[1])
        done["tool_info"] = {"output": "PRIVATE\nCommand exited with code 1."}
        self.assertIn("Coverage: partial", self.invoke()[1])
        done["tool_info"] = {"error": "PRIVATE"}
        self.assertIn("Coverage: partial", self.invoke()[1])

    def test_tool_issue_overrides_complete(self):
        step = {"step_type": "tool", "step_index": 2, "tool_name": "run_command"}
        self.events.insert(0, {"event": "step_update", "step_update": step})
        for state in ["ERROR", "ACTIVE", "DONE"]:
            step.update(state=state, tool_info={"output": "PRIVATE" if state != "DONE" else "Command exited with code 1. PRIVATE"})
            self.assertIn("Coverage: partial", self.invoke()[1])

    def test_permission_warning_and_blocked(self):
        output = self.invoke(stderr=b"PRIVATE permission denied")[1]
        self.assertIn("Coverage: partial", output)
        self.assertIn("Permission denial", output)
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
