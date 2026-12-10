#!/usr/bin/env python3
"""Match a nonempty agy design response to its own completed planner steps."""
import argparse
import json
import sys
from pathlib import Path
from uuid import UUID


def verify(result_path, brain, expected):
    result = json.loads(result_path.read_text())
    if result.get("status") != "SUCCESS":
        raise ValueError("agy 本轮未成功")
    answer = result.get("response")
    if not isinstance(answer, str) or not answer.strip():
        raise ValueError("本轮没有返回设计内容")
    session = str(UUID(result["conversation_id"]))
    transcript = brain / session / ".system_generated/logs/transcript.jsonl"
    steps = []
    for line in transcript.read_text().splitlines():
        if not line.strip():
            continue
        step = json.loads(line)
        if step.get("type") == "PLANNER_RESPONSE" and step.get("status") == "DONE":
            if step.get("model") != expected:
                raise ValueError("本轮有设计响应来自其他或未知模型")
            steps.append(step["step_index"])
    if not steps:
        raise ValueError("本轮没有已完成的模型执行记录")
    receipt = {"conversation_id": session, "model": expected, "planner_steps": steps,
               "response_chars": len(answer), "status": "SUCCESS"}
    return answer, receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--result", required=True, type=Path)
    parser.add_argument("--expected-model", required=True)
    parser.add_argument("--brain-dir", type=Path, default=Path.home() / ".gemini/antigravity-cli/brain",
                        help="当前 agy 实例的会话根目录")
    parser.add_argument("--out-response", type=Path)
    parser.add_argument("--out-receipt", type=Path)
    args = parser.parse_args()
    try:
        response, receipt = verify(args.result, args.brain_dir, args.expected_model)
        record = json.dumps(receipt, ensure_ascii=False, indent=2)
        if args.out_response:
            args.out_response.write_text(response)
        if args.out_receipt:
            args.out_receipt.write_text(record + "\n")
        print(record)
    except (OSError, KeyError, TypeError, ValueError, AttributeError) as error:
        sys.exit(f"模型回执校验失败：{error}")


if __name__ == "__main__":
    main()
