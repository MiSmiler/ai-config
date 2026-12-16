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


def read_result(lines):
    result = None
    tool_issue = False
    pending = set()
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            raise DeliveryError(f"Invalid agy JSON on line {number}.") from None
        if result is not None or not isinstance(event, dict):
            raise DeliveryError("Unexpected agy event stream.")
        if event.get("event") == "error":
            raise DeliveryError("agy reported an error event.")
        if event.get("event") == "result":
            result = event.get("result")
            if not isinstance(result, dict):
                raise DeliveryError("Invalid agy result event.")
        elif event.get("event") == "step_update":
            step = event.get("step_update")
            if not isinstance(step, dict) or not step.get("step_type"):
                raise DeliveryError(f"Invalid agy step on line {number}.")
            if step["step_type"] != "tool":
                if step.get("state") == "ERROR":
                    raise DeliveryError(f"agy reported a failed step on line {number}.")
                continue
            index = step.get("step_index")
            state = step.get("state")
            info = step.get("tool_info") or {}
            if type(index) is not int or not isinstance(state, str) or not isinstance(info, dict):
                raise DeliveryError(f"Invalid agy tool update on line {number}.")
            if state == "ACTIVE":
                pending.add(index)
            else:
                pending.discard(index)
                if state != "DONE":
                    tool_issue = True
            # A completed shell tool can still report a nonzero command exit.
            output = info.get("output") or ""
            if not isinstance(output, str):
                raise DeliveryError(f"Invalid agy tool output on line {number}.")
            command_failed = step.get("tool_name") == "run_command" and re.search(
                r"^Command exited with code -?[1-9]\d*\.", output, re.MULTILINE
            )
            if info.get("error") or command_failed:
                tool_issue = True

    return result, tool_issue or bool(pending)


def delivery(lines, conversation=None, denied=False):
    result, tool_issue = read_result(lines)
    # agy can exit successfully after a permission denial without producing an answer.
    if denied and (not result or result.get("status") != "SUCCESS" or not result.get("structured_output")):
        raise DeliveryError("agy reported a permission denial and returned no usable answer.")
    if result is None:
        raise DeliveryError("Missing agy result.")
    data = result.get("structured_output")
    if result.get("status") != "SUCCESS":
        raise DeliveryError("agy did not finish successfully.")
    if data is None:
        if tool_issue:
            raise DeliveryError("Missing structured answer after failed or unfinished tools.")
        raise DeliveryError("Missing agy structured_output. No answer delivered.")
    try:
        cid = UUID(result.get("conversation_id"))
    except (ValueError, TypeError, AttributeError):
        raise DeliveryError("Missing or invalid agy conversation ID.") from None
    if conversation and cid != conversation:
        raise DeliveryError("agy did not resume the requested conversation.")
    if not isinstance(data, dict) or set(data) != {"answer", "coverage"}:
        raise DeliveryError("Invalid structured answer.")
    answer, coverage = data["answer"], data["coverage"]
    if not isinstance(answer, str) or not answer.strip() or coverage not in COVERAGE:
        raise DeliveryError("Missing answer or invalid coverage.")
    warning = ""
    if denied or tool_issue:
        if coverage == "complete":
            coverage = "partial"
        reason = "Permission denial reported" if denied else "Tool errors or unfinished checks detected"
        warning = f"\nWarning: {reason}. Verify coverage."
    text = f"Conversation: {cid}\nCoverage: {coverage}{warning}\n\n{answer.strip()}"
    if len(text.encode("utf-8")) > 48 * 1024 or len(text.splitlines()) > 1900:
        raise DeliveryError(f"Answer too large to deliver intact. Conversation: {cid}")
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
    denied = re.search(rb"denied|not approved|requires approval|permission required", run.stderr, re.I)
    if run.returncode:
        if denied:
            raise DeliveryError("agy exited after a permission denial.")
        raise DeliveryError("agy exited unsuccessfully. Check login and permissions.")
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
