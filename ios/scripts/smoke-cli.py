#!/usr/bin/env python3
"""Check a command-line watch (docs/MOBILE.md §8) from the outside, in a few seconds.

Usage: smoke-cli.py <scorecore binary>

It knows nothing about Swift: the Kotlin one must pass it too.
"""
import json
import pathlib
import subprocess
import sys
import tempfile

BINARY = str(pathlib.Path(sys.argv[1]).resolve())
OK = {"ok": True}


class Watch:
    def __init__(self, store):
        self.process = subprocess.Popen(
            [BINARY, "--dir", str(store)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8")

    def ask(self, **command):
        self.process.stdin.write(json.dumps(command) + "\n")
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        assert line, f"no reply to {command}"
        return json.loads(line)

    def kill(self):
        self.process.kill()  # SIGKILL
        self.process.wait()


def expect(actual, wanted):
    assert actual == wanted, f"\n  got    {actual}\n  wanted {wanted}"


def seed(round_id):
    return {"id": round_id, "courseId": "c", "courseName": "Château ⛳", "clubName": "C", "gender": "male",
            "teeName": "White", "roundLength": "18", "date": "2027-01-01T09:00:00.000Z",
            "holes": [{"holeNumber": n, "par": 4, "handicap": n, "yardage": 400} for n in range(1, 19)]}


def message(rounds, active=None, sent_at=1, device="p-00000001", gone=()):
    return json.dumps({"v": 1, "kind": "phone", "device": device, "sentAt": sent_at, "active": active,
                       "rounds": [{"seed": seed(i), "ops": ops} for i, ops in rounds.items()], "gone": list(gone)})


def rounds_of(watch):
    published = json.loads(watch.ask(cmd="publish")["message"])
    expect((published["v"], published["kind"]), (1, "watch"))
    return {r["seed"]["id"]: r["ops"] for r in published["rounds"]}


with tempfile.TemporaryDirectory() as root:
    store = pathlib.Path(root, "new", "store")
    watch = Watch(store)
    expect(watch.ask(cmd="receive", message=message({"r1": []}, active="r1")), OK)
    expect(watch.ask(cmd="receive", message="not a message"), OK)
    for bad in ({"cmd": "enter", "round": "r1", "hole": 7, "score": 4.5}, {"cmd": "card", "round": "r2"}, {"cmd": "x"}):
        reply = watch.ask(**bad)
        assert reply["ok"] is False and isinstance(reply["error"], str), reply

    # Killed after every tap: whatever was answered must be there next time.
    for hole in range(1, 19):
        expect(watch.ask(cmd="enter", round="r1", hole=hole, score=5, putts=2, fairway=1, now=hole * 1000), OK)
        watch.kill()
        watch = Watch(store)
    expect(watch.ask(cmd="enter", round="r1", hole=7, fairway=None, now=19000), OK)
    phone_op = {"id": "00000000000000aa", "round": "r1", "hole": 7, "field": "score", "value": 4, "t": 1,
                "device": "p-00000001", "over": []}
    expect(watch.ask(cmd="receive", message=message({"r1": [phone_op]}, active="r1", sent_at=2)), OK)
    expect(watch.ask(cmd="finish", round="r1", now=20000), OK)
    card = {"holes": [{"holeNumber": n, "score": 5, "putts": 2, "fairway": None if n == 7 else 1} for n in range(1, 19)],
            "done": True, "conflicts": [{"hole": 7, "field": "score", "values": [5, 4]}]}
    expect(watch.ask(cmd="card", round="r1"), card)

    # Finished and safe on the phone: shown until another round is being played.
    ops = rounds_of(watch)["r1"]
    expect(len(ops), 18 * 3 + 3)
    expect(watch.ask(cmd="receive", message=message({"r1": ops}, sent_at=3)), OK)
    # A phone that leaves out a round finished this week has lost it: keep the only copy.
    expect(watch.ask(cmd="receive", message=message({}, sent_at=4)), OK)
    expect(watch.ask(cmd="receive", message=message({"r2": []}, active="r2", sent_at=5)), OK)
    expect(watch.ask(cmd="card", round="r1"), card)
    expect(watch.ask(cmd="receive", message=message({"r1": ops}, sent_at=6)), OK)
    # After a week it leaves out finished rounds it still has.
    later = 20000 + 8 * 86_400_000
    expect(watch.ask(cmd="receive", message=message({}, sent_at=later)), OK)
    watch.kill()
    watch = Watch(store)
    expect(watch.ask(cmd="card", round="r1"), card)
    expect(watch.ask(cmd="receive", message=message({"r2": []}, active="r2", sent_at=later + 1)), OK)
    expect(watch.ask(cmd="card", round="r1")["ok"], False)
    expect(rounds_of(watch), {"r2": []})
    expect(watch.ask(cmd="receive", message=message({}, sent_at=later + 2, gone=["r2"])), OK)
    expect(rounds_of(watch), {})

    # A late message has no say in which round is being played, so it can't drop a card.
    expect(watch.ask(cmd="receive", message=message({"r3": [], "r4": []}, active="r3", sent_at=later + 10)), OK)
    expect(watch.ask(cmd="finish", round="r3", now=later), OK)
    both = {"r3": rounds_of(watch)["r3"], "r4": []}
    expect(watch.ask(cmd="receive", message=message(both, active="r4", sent_at=later + 9)), OK)
    expect(watch.ask(cmd="card", round="r3")["done"], True)
    # "None" counts when it is in time, and sets the time to compare with.
    expect(watch.ask(cmd="receive", message=message(both, sent_at=later + 12)), OK)
    expect(watch.ask(cmd="receive", message=message(both, active="r4", sent_at=later + 11)), OK)
    expect(watch.ask(cmd="card", round="r3")["done"], True)
    expect(watch.ask(cmd="receive", message=message(both, active="r4", sent_at=later + 12)), OK)
    expect(watch.ask(cmd="card", round="r3")["ok"], False)
    expect(rounds_of(watch), {"r4": []})

    second = subprocess.run([BINARY, "--dir", str(store)], stdin=subprocess.DEVNULL, capture_output=True)
    expect(second.returncode, 1)
    watch.kill()
    expect(subprocess.run([BINARY], stdin=subprocess.DEVNULL, capture_output=True).returncode, 2)
print("command-line watch: all good")
