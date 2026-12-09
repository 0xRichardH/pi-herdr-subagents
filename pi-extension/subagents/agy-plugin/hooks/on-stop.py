"""Publish a Pi-spawned agy turn result atomically.

agy's Stop payload carries no response text, only `transcriptPath`, a JSONL log
whose MODEL / PLANNER_RESPONSE steps hold the agent's replies. The final reply
is the last such step with text content.
"""

import json
import os
import sys
import tempfile

PUBLISH_REASONS = {"NO_TOOL_CALL", "TERMINAL_STEP_TYPE", "INJECTED_RESPONSE"}
FAILURE_REASONS = {"ERROR", "MAX_INVOCATIONS", "MAX_FORCED_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED"}


def atomic_write(path, content):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", errors="replace", dir=os.path.dirname(path) or ".",
            prefix=os.path.basename(path) + ".", suffix=".tmp", delete=False,
        ) as output:
            temporary = output.name
            output.write(content)
        os.replace(temporary, path)
    finally:
        if temporary and os.path.exists(temporary):
            os.unlink(temporary)


def transcript_summary(path):
    """Last MODEL PLANNER_RESPONSE text, read from a bounded tail of the transcript."""
    summary = ""
    try:
        with open(path, "rb") as transcript:
            size = transcript.seek(0, os.SEEK_END)
            offset = max(0, size - 4 * 1024 * 1024)
            transcript.seek(offset)
            if offset:
                transcript.readline()  # Discard the possibly partial first record.
            for line in transcript:
                try:
                    entry = json.loads(line)
                except (ValueError, TypeError, UnicodeError):
                    continue
                if not isinstance(entry, dict):
                    continue
                if entry.get("source") != "MODEL" or entry.get("type") != "PLANNER_RESPONSE":
                    continue
                content = entry.get("content")
                if isinstance(content, str) and content.strip():
                    summary = content
    except (OSError, UnicodeError):
        pass
    return summary


def main():
    sentinel = os.environ.get("PI_AGY_SENTINEL")
    if not sentinel:
        return
    try:
        payload = json.load(sys.stdin)
    except (ValueError, UnicodeError):
        return
    if not isinstance(payload, dict) or payload.get("continuationActive") is True:
        return

    reason = payload.get("terminationReason")
    # Escape/cancel leaves the TUI open for more input; that is not completion.
    if reason not in PUBLISH_REASONS and reason not in FAILURE_REASONS:
        return

    published = sentinel + ".published"
    if os.path.exists(published):
        return

    conversation = payload.get("conversationId")
    if isinstance(conversation, str) and conversation:
        try:
            atomic_write(sentinel + ".conversation", conversation + "\n")
        except (OSError, UnicodeError) as error:
            print(f"Could not save agy conversation id: {error}", file=sys.stderr)

    transcript = payload.get("transcriptPath")
    summary = transcript_summary(transcript) if isinstance(transcript, str) and transcript else ""
    if reason in FAILURE_REASONS:
        error = payload.get("error")
        detail = error if isinstance(error, str) and error.strip() else reason
        summary = f"agy stopped ({reason}): {detail}" + (f"\n\n{summary}" if summary else "")

    # The latest answer is kept for sessions the user closes by hand.
    try:
        atomic_write(sentinel + ".last", summary)
    except (OSError, UnicodeError) as error:
        print(f"Could not save agy result: {error}", file=sys.stderr)

    # A normal turn can stop while agy background tasks are still running. The
    # Stop payload's `fullyIdle` is authoritative for that state; publishing now
    # would complete the Pi subagent before its final reply. Leave the sentinel
    # unpublished so the Stop after the background work publishes the result.
    # Failures still publish immediately so the parent is not left waiting, and
    # non-auto-exit sessions never publish from this hook anyway.
    if reason in PUBLISH_REASONS and payload.get("fullyIdle") is False:
        return

    if os.environ.get("PI_AGY_AUTO_EXIT", "1") != "1":
        return
    atomic_write(sentinel, summary)
    # Record publication before notifying Pi. Kept-open panes don't publish
    # again when the user chats with them after the first result.
    atomic_write(published, "")

    # Publish the sidecar last, the same signal Pi writes via subagent_done.
    exit_file = os.environ.get("PI_AGY_EXIT_FILE")
    if exit_file:
        keep_open = os.environ.get("PI_AGY_KEEP_OPEN") == "1"
        if reason in FAILURE_REASONS:
            sidecar = {"type": "error", "errorMessage": summary.split("\n", 1)[0]}
        else:
            sidecar = {"type": "done"}
        if keep_open:
            sidecar["keepOpen"] = True
        atomic_write(exit_file, json.dumps(sidecar))


if __name__ == "__main__":
    try:
        main()
    finally:
        # agy parses hook stdout strictly; an empty object allows the stop.
        print("{}")
