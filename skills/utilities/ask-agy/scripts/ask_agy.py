"""Ask agy one read-only question and expose only its structured delivery."""

import argparse
import json
import re
import subprocess
import sys
from uuid import UUID


COVERAGE = ["complete", "partial", "blocked"]
SCHEMA = {
    "type": "object",
    "properties": {
        "answer": {"type": "string", "description": "Final answer with evidence and limitations, without progress updates."},
        "coverage": {"type": "string", "enum": COVERAGE},
    },
    "required": ["answer", "coverage"],
    "additionalProperties": False,
}
INSTRUCTIONS = (
    "Work read-only. Do not edit files or delegate. Answer in the language of the question. "
    "Report any unchecked scope. Use partial for incomplete work and blocked if unable to proceed.\n\n"
)


class DeliveryError(Exception):
    pass


def delivery(lines, conversation=None, tool_issue=False):
    result = None
    pending = set()
    for line in lines:
        if not line.strip():
            continue
        event = json.loads(line)
        if result is not None or not isinstance(event, dict):
            raise DeliveryError("Unexpected agy event stream.")
        if event.get("event") == "result":
            result = event["result"]
            if not isinstance(result, dict) or result.get("status") != "SUCCESS":
                raise DeliveryError("agy did not finish successfully.")
        elif event.get("event") == "step_update":
            step = event["step_update"]
            if step["step_type"] != "tool":
                continue
            index = step["step_index"]
            state = step["state"]
            info = step.get("tool_info") or {}
            if state == "ACTIVE":
                pending.add(index)
            else:
                pending.discard(index)
                if state != "DONE":
                    tool_issue = True
            # A completed shell tool can still report a nonzero command exit.
            command_failed = step.get("tool_name") == "run_command" and re.match(
                r"Command exited with code -?[1-9]\d*\.", info.get("output") or ""
            )
            if info.get("error") or command_failed:
                tool_issue = True

    if not result:
        raise DeliveryError("Missing agy result.")
    cid = UUID(result["conversation_id"])
    if conversation and cid != conversation:
        raise DeliveryError("agy did not resume the requested conversation.")
    data = result["structured_output"]
    if not isinstance(data, dict) or set(data) != {"answer", "coverage"}:
        raise DeliveryError("Invalid structured answer.")
    answer, coverage = data["answer"], data["coverage"]
    if not isinstance(answer, str) or not answer.strip() or coverage not in COVERAGE:
        raise DeliveryError("Missing answer or invalid coverage.")
    warning = ""
    if tool_issue or pending:
        if coverage == "complete":
            coverage = "partial"
        warning = "\nWarning: Tool errors or unfinished checks detected. Verify coverage."
    text = f"Conversation: {cid}\nCoverage: {coverage}{warning}\n\n{answer.strip()}"
    if len(text.encode("utf-8")) > 48 * 1024 or len(text.splitlines()) > 1900:
        raise DeliveryError("Answer too large to deliver intact.")
    return text


def ask(task, conversation=None):
    command = ["agy", "--mode", "plan", "--print-timeout", "180s",
               "--output-format", "stream-json", "--json-schema", json.dumps(SCHEMA)]
    if conversation:
        command.extend(["--conversation", str(conversation)])
    command.extend(["-p", INSTRUCTIONS + task])
    # Never inherit the caller's streams: even failures may contain private events.
    run = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=195)
    if b"print timeout" in run.stderr.lower():
        raise DeliveryError("agy timed out.")
    if run.returncode:
        raise DeliveryError("agy exited unsuccessfully. Check login and permissions.")
    denied = re.search(rb"denied|not approved|requires approval|permission required", run.stderr, re.I)
    return delivery(run.stdout.splitlines(), conversation, bool(denied))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-r", "--conversation", type=UUID)
    parser.add_argument("task")
    args = parser.parse_args()
    if not args.task.strip():
        parser.error("A non-empty task is required.")
    try:
        text = ask(args.task, args.conversation)
        sys.stdout.buffer.write((text + "\n").encode("utf-8"))
        return 0
    except DeliveryError as error:
        message = str(error)
    except subprocess.TimeoutExpired:
        message = "agy timed out."
    except KeyboardInterrupt:
        message = "Cancelled."
    except OSError:
        message = "Cannot run agy or deliver its answer. Check PATH and the working directory."
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        message = "Invalid or incomplete agy output."
    print(f"Error: {message}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
