"""Read a feature tracker and report available work without mutating it."""

import argparse
import json
import re
import subprocess
from graphlib import TopologicalSorter
from pathlib import Path, PurePosixPath


def require(condition, message):
    if not condition:
        raise ValueError(message)


def text(value):
    return isinstance(value, str) and bool(value.strip())


def strings(items):
    return isinstance(items, list) and all(map(text, items))


def paths_for(task):
    paths = task.get("paths")
    require(paths and strings(paths), "Ожидаются пути задачи")
    result = set()
    for name in paths:
        path = PurePosixPath(name)
        require(not path.is_absolute() and ".." not in path.parts, f"Неверный путь {name}")
        result.add(path)
    return result


def overlaps(paths, occupied):
    return any(a == b or a in b.parents or b in a.parents for a in paths for b in occupied)


def delegation(data):
    entries = data.get("delegation", [])
    require(isinstance(entries, list), "Неверный список delegation")
    for entry in entries:
        require(isinstance(entry, dict), "Неверная запись delegation")
        require(text(entry.get("agent")), "Нет агента в delegation")
        require(entry.get("role") in ("author", "reviewer"), "Неверная роль в delegation")
        require(text(entry.get("task")), "Нет задачи в delegation")
    error = data.get("delegation_error")
    require(error is None or text(error), "Неверный delegation_error")
    return entries, error


def status(data, head, integrated, *, clean=True):
    require(isinstance(data, dict) and text(data.get("goal")), "Отсутствует цель")
    checks, tasks = data.get("checks"), data.get("tasks")
    require(checks and strings(checks), "Нет критериев приёмки")
    require(tasks and isinstance(tasks, list), "Нет задач")
    graph, paths, states = {}, {}, {}
    for task in tasks:
        require(isinstance(task, dict) and text(task.get("task")), "Нет описания задачи")
        key, deps = task.get("id"), task.get("after", [])
        require(text(key) and key not in graph, f"Неверный или повторный ID {key}")
        require(strings(deps), f"{key}: неверные зависимости")
        graph[key], paths[key] = deps, paths_for(task)
        states[key] = task.get("status", "pending")
    unknown = {dep for deps in graph.values() for dep in deps} - graph.keys()
    require(not unknown, f"Нет таких зависимостей: {sorted(unknown)}")
    TopologicalSorter(graph).prepare()
    team, delegation_error = delegation(data)
    reviewers = {}
    for entry in team:
        require(entry["task"] in graph, f"delegation: нет задачи {entry['task']}")
        if entry["role"] == "reviewer":
            reviewers.setdefault(entry["task"], set()).add(entry["agent"])
    team_required = any(state in ("running", "review", "accepted") for state in states.values()) or "verification" in data
    require(not team_required or team or delegation_error,
            "Делегирование обязательно: добавьте delegation или delegation_error")

    assigned = {field: set() for field in ("owner", "worktree", "branch")}
    accepted, occupied = set(), set()
    running, review, ready, blocked, waiting = [], [], [], {}, {}
    for task in tasks:
        key = task["id"]
        state = states[key]
        if state in ("running", "review"):
            for field, values in assigned.items():
                value = task.get(field)
                require(text(value) and value not in values, f"{key}: проверьте {field}")
                values.add(value)
            require(text(task.get("base")), f"{key}: нет базы")
            require(not overlaps(paths[key], occupied), f"{key}: пути уже заняты")
            occupied.update(paths[key])
            if state == "review":
                reviewer = task.get("reviewer")
                require(text(reviewer), f"{key}: нет рецензента")
                require(reviewer != task.get("owner"), f"{key}: автор не может проверять себя")
                require(reviewer in reviewers.get(key, set()) or delegation_error,
                        f"{key}: рецензент не создан")
            (review if state == "review" else running).append(key)
        elif state == "blocked":
            require(text(task.get("reason")), f"{key}: нет причины блокировки")
            blocked[key] = task["reason"]
        elif state == "accepted":
            require(text(task.get("evidence")), f"{key}: нет результата проверки")
            commits = task.get("commits")
            require(strings(commits), f"{key}: нет списка коммитов")
            if commits:
                reviewer = task.get("reviewer")
                require(text(reviewer), f"{key}: нет рецензента")
                require(reviewer != task.get("owner"), f"{key}: автор не может проверять себя")
                require(text(task.get("review_evidence")), f"{key}: нет доказательства ревью")
                if reviewer not in reviewers.get(key, set()):
                    require(delegation_error, f"{key}: рецензент не создан")
                    require(text(task.get("self_review")), f"{key}: нет self_review")
            for sha in commits:
                require(re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", sha) and integrated(sha),
                        f"{key}: проверьте интеграцию {sha}")
            accepted.add(key)
        else:
            require(state == "pending", f"{key}: неизвестный статус")

    for key, deps in graph.items():
        missing = sorted(set(deps) - accepted)
        if states[key] in ("running", "review", "accepted"):
            require(not missing, f"{key}: не приняты {missing}")
        elif states[key] == "pending":
            if missing or overlaps(paths[key], occupied):
                waiting[key] = missing or "заняты пути"
            else:
                ready.append(key)
                occupied.update(paths[key])

    action = "dispatch" if ready else "wait" if running else "unblock"
    if review:
        action = "review"
    if len(accepted) == len(tasks):
        verification = data.get("verification", {})
        require(isinstance(verification, dict), "Неверная запись проверки")
        results = verification.get("results", {})
        verified = (clean and head and head == verification.get("head") and isinstance(results, dict)
                    and all(text(results.get(check)) for check in checks))
        action = "complete" if verified else "verify"
    return dict(action=action, ready=ready, review=review, running=running,
                waiting=waiting, blocked=blocked, accepted=sorted(accepted))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tracker", type=Path)
    args = parser.parse_args()
    try:
        data = json.loads(args.tracker.read_text(encoding="utf-8"))
        head = subprocess.run(["git", "rev-parse", "--verify", "HEAD"], capture_output=True,
                              text=True, check=True).stdout.strip()

        def integrated(sha):
            return subprocess.run(["git", "merge-base", "--is-ancestor", sha, head]).returncode == 0

        dirty = subprocess.run(["git", "status", "--porcelain", "--untracked-files=all"],
                               capture_output=True, check=True).stdout
        result = status(data, head, integrated, clean=not dirty)
        if dirty:
            result["dirty"] = True
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
