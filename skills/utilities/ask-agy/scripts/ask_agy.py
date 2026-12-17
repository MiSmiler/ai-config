"""Ask agy one read-only question and forward its final reply and activity."""

import argparse
import json
import re
import subprocess
import sys
from uuid import UUID

from activity import Activity, DeliveryError


INSTRUCTIONS = (
    "Work read-only. Do not modify files or delegate to other agents. Answer in the language of the question.\n\n"
)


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
            raise DeliveryError("agy reported an error event.")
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
    denied = denied or bool(result and result.get("denied_actions"))
    if denied and (not result or result.get("status") != "SUCCESS"):
        raise DeliveryError("agy reported a permission denial and returned no usable answer.")
    if result is None:
        raise DeliveryError("Missing agy result.")
    if result.get("status") != "SUCCESS":
        raise DeliveryError("agy did not finish successfully.")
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
    text = f"Conversation: {cid}\n{summary}\nAnswer:\n{answer}"
    if len(text.encode("utf-8")) > 48 * 1024 or len(text.splitlines()) > 1900:
        raise DeliveryError(f"Answer too large to deliver intact. Conversation: {cid}")
    return text


def ask(task, conversation=None):
    command = ["agy", "--model", "gemini-4-neon-medium", "--output-format", "stream-json"]
    if conversation:
        command.extend(["--conversation", str(conversation)])
    command.extend(["-p", INSTRUCTIONS + task])
    # Never inherit the caller's streams: even failures may contain private events.
    run = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=15 * 60)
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
