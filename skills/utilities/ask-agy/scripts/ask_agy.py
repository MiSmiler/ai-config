"""Ask agy one read-only question and forward its final reply and activity."""

import argparse
import json
import re
import subprocess
import sys
from uuid import UUID

from activity import Activity, DeliveryError, compact


INSTRUCTIONS = (
    "Work read-only. Do not modify files or delegate to other agents. Answer in the language of the question.\n\n"
)


def failure(reason, detail=None):
    if isinstance(detail, dict):
        detail = detail.get("message")
    if isinstance(detail, str) and detail.strip():
        reason += " " + compact(detail, 300)
    return DeliveryError(reason)


def format_reply(cid, summary, answer):
    header = f"Conversation: {cid}\n{summary}\nAnswer:\n"
    text = header + answer
    encoded = text.encode("utf-8")
    if len(encoded) <= 48 * 1024 and len(text.splitlines()) <= 1900:
        return text

    # Reserve space for the notice before clipping at a UTF-8 character boundary.
    notice = "\n[Answer truncated. Use the conversation ID to ask for the rest.]"
    budget = 48 * 1024 - len(notice.encode("utf-8"))
    prefix = encoded[:budget].decode("utf-8", errors="ignore")
    return "".join(prefix.splitlines(keepends=True)[:1899]).rstrip() + notice


def read_result(lines):
    result = None
    activity = Activity()
    response_index = -1
    chunks = []
    completed = False
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            raise DeliveryError(f"Invalid agy JSON on line {number}.") from None
        if result is not None or not isinstance(event, dict):
            raise DeliveryError("Unexpected agy event stream.")
        kind = event.get("event")
        if kind == "error":
            raise failure("agy reported an error.", event.get("error") or event.get("message"))
        if kind == "result":
            result = event.get("result")
            if not isinstance(result, dict):
                raise DeliveryError("Invalid agy result event.")
        if kind != "step_update":
            continue
        step = event.get("step_update")
        if not isinstance(step, dict) or not step.get("step_type"):
            raise DeliveryError(f"Invalid agy step on line {number}.")
        if step["step_type"] == "tool":
            activity.update(step)
        elif step.get("state") == "ERROR":
            raise DeliveryError(f"agy reported a failed step on line {number}.")
        elif step["step_type"] == "agent_response":
            index = step.get("step_index")
            delta = step.get("text_delta", "")
            if type(index) is not int or not isinstance(delta, str):
                raise DeliveryError(f"Invalid agy response on line {number}.")
            if index < response_index:
                continue
            if index > response_index:
                chunks.clear()
                response_index = index
            chunks.append(delta)
            completed = step.get("state") == "DONE"

    # A denied tool can leave a successful result containing only the preceding plan.
    after_tools = response_index > max(activity.steps, default=-1)
    answer = "".join(chunks) if completed and after_tools else ""
    return result, activity, answer


def delivery(lines, conversation=None, denied=False):
    result, activity, answer = read_result(lines)
    if result is None:
        raise DeliveryError("Missing agy result.")
    # A shell startup warning on stderr need not mean an agy tool was denied.
    denied = bool(result.get("denied_actions")) or (denied and not answer.strip())
    if result.get("status") != "SUCCESS":
        reason = "agy reported a permission denial." if denied else "agy did not finish successfully."
        raise failure(reason, result.get("error") or result.get("status"))
    try:
        cid = UUID(result.get("conversation_id"))
    except (ValueError, TypeError, AttributeError):
        raise DeliveryError("Missing or invalid agy conversation ID.") from None
    if conversation and cid != conversation:
        raise DeliveryError("agy did not resume the requested conversation.")
    summary = activity.render(denied)
    if not answer.strip():
        reason = "No final reply after a permission denial." if denied else "No completed final agy reply."
        raise DeliveryError(f"{reason} Conversation: {cid}\n{summary}".rstrip())
    return format_reply(cid, summary, answer)


def process_failure(run, denied):
    reason = f"agy exited with code {run.returncode}."
    # A failed CLI invocation may still provide a terminal JSON diagnostic.
    try:
        event = json.loads(run.stdout.rstrip().rsplit(b"\n", 1)[-1])
        if event.get("event") == "result":
            event = event["result"]
        if event.get("error"):
            return failure(reason, event["error"])
    except (AttributeError, KeyError, ValueError, RecursionError):
        pass
    # Only forward a labeled diagnostic, never the log or a partial response.
    for line in reversed(run.stderr.decode("utf-8", errors="replace").splitlines()):
        if re.match(r"^(?:error|fatal)\s*:", line, re.I):
            return failure(reason, line)
    if denied:
        reason += " Possible permission denial."
    return DeliveryError(reason)


def ask(task, conversation=None):
    command = ["agy", "--model", "gemini-4-neon-medium", "--output-format", "stream-json"]
    if conversation:
        command.extend(["--conversation", str(conversation)])
    command.extend(["-p", INSTRUCTIONS + task])
    # Never inherit the caller's streams: even failures may contain private events.
    run = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=15 * 60)
    if b"print timeout" in run.stderr.lower():
        raise DeliveryError("agy timed out.")
    denied = re.search(rb"permission (?:auto-)?denied|not approved|requires approval|permission required", run.stderr, re.I)
    if run.returncode:
        raise process_failure(run, denied)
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
    except OSError as error:
        message = f"Cannot run agy or deliver its answer: {error.strerror or type(error).__name__}."
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        message = "Invalid or incomplete agy output."
    print(f"Error: {message}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
