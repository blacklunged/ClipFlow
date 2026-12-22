"""Read the ClipFlow board and list one eligible card per available zone."""

import argparse
import json
import re
from graphlib import TopologicalSorter
from pathlib import Path

BUSY = {"назначена", "на проверке"}
DONE = "принята"
BLOCKED = "заблокирована"


def read_board(text):
    cards, progress = {}, {}
    section = None
    headers = set()
    for number, line in enumerate(text.splitlines(), 1):
        if line.startswith("## "):
            section = line.split()[1]
            continue
        if not section or (section != "Выполнение" and not re.fullmatch(r"A\d\d", section)):
            continue
        if not line.strip():
            continue
        fields = [cell.strip() for cell in line.strip("|").split("|")]
        tracking = section == "Выполнение"
        if tracking and section not in headers and not line.startswith("|"):
            continue
        if not line.startswith("|") or not line.endswith("|") or len(fields) != (3 if tracking else 5):
            raise ValueError(f"Строка {number}: нарушен формат таблицы {section}")
        if fields[0] == "ID":
            if section in headers:
                raise ValueError(f"Повтор таблицы {section}")
            headers.add(section)
            continue
        if all(re.fullmatch("-+", cell) for cell in fields):
            continue
        key, value, detail = fields[:3]
        if not re.fullmatch(r"\d\d\.\d\d", key) or not all(fields):
            raise ValueError(f"Строка {number}: неверная карточка")
        if tracking:
            if key in progress or value not in BUSY | {DONE, BLOCKED}:
                raise ValueError(f"{key}: повтор статуса или неизвестный статус")
            progress[key] = (value, detail)
            continue
        if key in cards or section != "A" + key[:2] or value not in set("KDSPMTCBVUQ"):
            raise ValueError(f"{key}: повтор ID, неверный раздел или зона")
        deps = [] if detail == "-" else [dep.strip() for dep in detail.split(",")]
        cards[key] = dict(id=key, stage=section, zone=value, after=deps,
                          task=fields[3], acceptance=fields[4])

    if "Выполнение" not in headers or any(c["stage"] not in headers for c in cards.values()):
        raise ValueError("Неполные таблицы плана или статусов")
    count = re.search(r"План содержит (\d+) задач", text)
    if not count or len(cards) != int(count[1]) or "14.08" not in cards:
        raise ValueError("Проверьте число карточек и наличие финальной приёмки 14.08")
    if progress.keys() - cards.keys():
        raise ValueError(f"Статус без карточки: {sorted(progress.keys() - cards.keys())}")
    # Final acceptance explicitly requires every other card, including field trials.
    final = cards["14.08"]["after"]
    final.extend(key for key in cards if key != "14.08" and key not in final)
    for key, card in cards.items():
        missing = set(card["after"]) - cards.keys()
        if missing:
            raise ValueError(f"{key}: отсутствуют зависимости {sorted(missing)}")
    TopologicalSorter({key: card["after"] for key, card in cards.items()}).prepare()
    return cards, progress


def plan(board, product, stage=None, only=None):
    cards, progress = read_board(board)
    if only:
        missing = set(only) - cards.keys()
        if missing:
            raise ValueError(f"Нет таких карточек: {sorted(missing)}")
        selected = {cards[key]["stage"] for key in only}
        if len(selected) != 1 or (stage and stage not in selected):
            raise ValueError("Для каждого раздела запросите выборку отдельно")
        stage = selected.pop()
    order = re.findall(r"^\| (A\d\d)\. ", product, re.MULTILINE)
    if not order or len(order) != len(set(order)) or set(order) != {c["stage"] for c in cards.values()}:
        raise ValueError("Разделы технического и продуктового планов расходятся")
    done = {key for key, (state, _) in progress.items() if state == DONE}
    active = {key: note for key, (state, note) in progress.items() if state in BUSY}
    occupied, workers, directories = set(), set(), set()
    for key in sorted(done | active.keys()):
        card = cards[key]
        if set(card["after"]) - done:
            raise ValueError(f"{key}: есть непринятые зависимости")
        if key in active:
            parts = [part.strip() for part in active[key].split(",", 2)]
            if len(parts) != 3 or not all(parts):
                raise ValueError(f"{key}: нужны исполнитель, каталог, база")
            worker, directory, _ = parts
            if worker in workers or (directory != "общая" and directory in directories):
                raise ValueError(f"{key}: исполнитель или рабочая копия заняты дважды")
            if card["zone"] in occupied:
                raise ValueError(f"{key}: зона {card['zone']} занята дважды")
            workers.add(worker)
            directories.add(directory)
            occupied.add(card["zone"])
    running = {cards[key]["stage"] for key in active}
    if len(running) > 1 or (running and stage and stage not in running):
        raise ValueError(f"Сначала сверить активные назначения {sorted(running)}")
    if stage is None:
        pending = {c["stage"] for key, c in cards.items() if key not in done}
        stage = next((s for s in order if s in (running or pending)), None)
    if stage is None:
        return {"complete": True, "stage": None, "total": len(cards)}
    if stage not in order:
        raise ValueError(f"Неизвестный этап {stage}")
    target = [key for key, card in cards.items()
              if card["stage"] == stage and (not only or key in only)]
    ready, waiting, blocked = [], {}, {}
    for key in target:
        card = cards[key]
        if key in done or key in active:
            continue
        if key in progress:
            blocked[key] = progress[key][1]
            continue
        missing = [dep for dep in card["after"] if dep not in done]
        if missing:
            waiting[key] = missing
        elif card["zone"] in occupied:
            waiting[key] = f"зона {card['zone']}"
        else:
            ready.append(card)
            occupied.add(card["zone"])
    return dict(stage=stage, total=len(target), accepted=sorted(done.intersection(target)),
                complete=all(key in done for key in target), active=active,
                ready=ready, waiting=waiting, blocked=blocked)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", nargs="?", help="A01 … A14")
    parser.add_argument("--only", nargs="+", help="ID карточек одного раздела")
    args = parser.parse_args()
    try:
        result = plan(Path("STAGE_A_TASKS.md").read_text(encoding="utf-8"),
                      Path("STAGE_A_PLAN.md").read_text(encoding="utf-8"), args.stage, args.only)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(result, indent=2, ensure_ascii=False))
