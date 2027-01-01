#!/usr/bin/env python3
"""Prove that the two watch cores behave the same (docs/MOBILE.md §8).

Usage:
  watch-parity.py <scorecore A> <scorecore B> [--sequences N] [--seconds S] [--seed N]
  watch-parity.py <scorecore A> <scorecore B> --replay failure.json

Runs random sequences of commands against both, with the same clocks and ids, and after
every command compares the reply, what the watch would send (`publish`), every card,
and `state`. On a difference it looks for the shortest sequence that still shows one.

What may differ, and is therefore not compared:
  - the order of the keys in a JSON object, and how a number is spelt (1e20, 1.0E20);
    the values are compared, and a bool is never equal to a number;
  - the wording of "error" (that both refuse, and say why in a string, is compared);
  - stderr.
What is known to differ, and is therefore never tried:
  - a journal whose last line has lost only its final newline. Kotlin keeps that line,
    Swift drops it. It was never confirmed, so either is right;
  - half a surrogate pair in a string. Swift's strings can't hold one;
  - damage in the middle of a journal, where a lost newline costs Kotlin one line and
    Swift two.
The journals themselves are not meant to be shared: each core has its own format, and no
watch ever reads the other's. So neither opens a journal the other wrote.
"""
import argparse
import concurrent.futures
import copy
import json
import os
import pathlib
import random
import select
import subprocess
import sys
import tempfile
import threading
import time

MINUTE = 60_000
HOUR = 60 * MINUTE
DAY = 24 * HOUR
START = 1_798_777_480_000
MAX_T = 4_102_444_800_000
DEVICE = "w-00c0ffee"
REPLY_SECONDS = 30
# Most of the time goes on starting the Kotlin core. This halves it, and Swift ignores it.
os.environ.setdefault("JAVA_OPTS", "-XX:TieredStopAtLevel=1 -XX:+UseSerialGC -Xshare:auto")


# --- One core ---------------------------------------------------------------------------

class Core:
    def __init__(self, binary, store):
        self.binary, self.store = binary, store
        self.process = None
        self.start()

    def start(self):
        self.process = subprocess.Popen(
            [self.binary, "--dir", str(self.store), "--device", DEVICE],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.buffer = b""

    def send(self, line):
        try:
            self.process.stdin.write(line + b"\n")
            self.process.stdin.flush()
        except BrokenPipeError:
            pass  # the missing reply tells

    def reply(self):
        """The next line of output, or a tuple saying why there is none."""
        deadline = time.monotonic() + REPLY_SECONDS
        out = self.process.stdout.fileno()
        while b"\n" not in self.buffer:
            if not select.select([out], [], [], max(0, deadline - time.monotonic()))[0]:
                return ("no reply in time",)
            more = os.read(out, 1 << 16)
            if not more:
                return ("ended with", self.process.wait())
            self.buffer += more
        line, self.buffer = self.buffer.split(b"\n", 1)
        return line

    def stop(self, kill):
        """The exit code, and anything it printed unasked."""
        if kill:
            self.process.kill()
        else:
            self.process.stdin.close()
        rest = self.buffer + self.process.stdout.read()
        code = self.process.wait(timeout=REPLY_SECONDS)
        if kill:
            self.process.stdin.close()
        self.process.stdout.close()
        return code, rest

    @property
    def journal(self):
        files = [p for p in self.store.iterdir() if p.name in ("journal", "scores.journal")]
        assert len(files) == 1, f"which of {list(self.store.iterdir())} is the journal?"
        return files[0]

    def end(self):
        """(which file, length of its finished lines)"""
        with open(self.journal, "rb") as f:
            size = f.seek(0, 2)
            while size > 0:
                start = max(0, size - 4096)
                f.seek(start)
                newline = f.read(size - start).rfind(b"\n")
                if newline >= 0:
                    return os.fstat(f.fileno()).st_ino, start + newline + 1
                size = start
            return os.fstat(f.fileno()).st_ino, 0


# --- Comparing --------------------------------------------------------------------------

def difference(a, b, path=""):
    """Where two JSON values differ, or None. 5 equals 5.0; true does not equal 1."""
    def kind(v):
        return "number" if isinstance(v, (int, float)) and not isinstance(v, bool) else type(v).__name__
    if kind(a) != kind(b):
        return f"{path or 'the reply'}: {short(a)} / {short(b)}"
    if isinstance(a, dict):
        if a.keys() != b.keys():
            return f"{path or 'the reply'} has keys {sorted(a)} / {sorted(b)}"
        pairs = [(k, a[k], b[k]) for k in a]
    elif isinstance(a, list):
        if len(a) != len(b):
            return f"{path} has {len(a)} / {len(b)} items: {short(a)} / {short(b)}"
        pairs = [(i, x, y) for i, (x, y) in enumerate(zip(a, b))]
    else:
        return None if a == b else f"{path or 'the reply'}: {short(a)} / {short(b)}"
    for key, x, y in pairs:
        found = difference(x, y, f"{path}.{key}" if path else str(key))
        if found:
            return found
    return None


def short(value, limit=300):
    text = value.decode(errors="replace") if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False)
    return text if len(text) <= limit else f"{text[:limit]}… ({len(text)} characters)"


def read(reply):
    """A reply as a value, with the message inside it read too. Bad JSON is a failure."""
    value = json.loads(reply.decode())
    if isinstance(value, dict):
        if value.get("ok") is False and isinstance(value.get("error"), str) and value["error"]:
            value["error"] = "(wording not compared)"
        if isinstance(value.get("message"), str):
            value["message"] = json.loads(value["message"])
    return value


class Difference(Exception):
    pass


# --- Running ----------------------------------------------------------------------------

class Pair:
    """Both cores, kept in step. `do` takes one step and returns A's parsed reply."""

    def __init__(self, binaries, root):
        self.cores = [Core(b, pathlib.Path(root, name, "store")) for b, name in zip(binaries, "ab")]
        self.published = None
        self.ends = []
        self.look({"now": START, "cards": []}, "at the start")
        self.note_ends()

    def close(self):
        for core in self.cores:
            if core.process.poll() is None:
                core.process.kill()
            core.process.wait()
            core.process.stdin.close()
            core.process.stdout.close()

    def note_ends(self):
        """Remember how long each journal was after this step, for cutting it later."""
        now = [core.end() for core in self.cores]
        if self.ends and any(was[0] != is_[0] for was, is_ in zip(self.ends[-1], now)):
            self.ends = []  # rewritten, so the earlier lengths mean nothing
        self.ends.append(now)

    def ask(self, line, what):
        for core in self.cores:
            core.send(line)
        return self.compare(what)

    def compare(self, what):
        raw = [core.reply() for core in self.cores]
        if all(isinstance(r, tuple) for r in raw):
            raise Difference(f"{what}: neither answered: {raw[0]} / {raw[1]}")
        if any(isinstance(r, tuple) for r in raw):
            raise Difference(f"{what}: {short_raw(raw[0])} / {short_raw(raw[1])}")
        try:
            a, b = map(read, raw)
        except ValueError as error:
            raise Difference(f"{what}: not JSON ({error}): {short(raw[0])} / {short(raw[1])}")
        found = difference(a, b)
        if found:
            raise Difference(f"{what}: {found}")
        return a

    def look(self, step, what):
        """Everything that can be seen from outside without changing anything."""
        questions = [({"cmd": "state"}, "state"), ({"cmd": "publish", "now": step["now"]}, "publish")]
        questions += [({"cmd": "card", "round": r}, f"card {r!r}") for r in step["cards"]]
        for command, _ in questions:
            for core in self.cores:
                core.send(json.dumps(command).encode())
        for _, name in questions:
            answer = self.compare(f"{name} {what}")
            if name == "publish":
                self.published = answer["message"]

    def do(self, step):
        kind, what, reply = step["do"], f"after {step['do']}", None
        if kind == "command":
            line = step["line"].encode()
            what = f"after {short(line, 120)}"
            if line.strip():
                reply = self.ask(line, f"reply to {short(line, 120)}")
            else:
                for core in self.cores:
                    core.send(line)  # no reply; an unexpected one upsets the next question
        elif kind == "second":
            codes = []
            for core in self.cores:
                done = subprocess.run([core.binary, "--dir", str(core.store)], stdin=subprocess.DEVNULL,
                                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=REPLY_SECONDS)
                codes.append((done.returncode, done.stdout))
            if codes[0] != codes[1]:
                raise Difference(f"a second process: {codes[0]} / {codes[1]}")
        else:
            ended = [core.stop(step["kill"]) for core in self.cores]
            if ended[0] != ended[1]:
                raise Difference(f"{kind}: exit code and output {ended[0]} / {ended[1]}")
            if kind == "cut":
                self.cut(step)
            elif kind == "garbage":
                for core in self.cores:
                    with open(core.journal, "ab") as f:
                        f.write(bytes.fromhex(step["bytes"]))
            for core in self.cores:
                core.start()
        self.look(step, what)
        self.note_ends()
        return reply

    def cut(self, step):
        """Lose the end of each journal from part-way through the same step's line: both
        must come back as they were before that step."""
        last = len(self.ends) - 1
        at = max(1, last - step["back"])
        if at > last:
            return  # nothing written since the journal was started or rewritten
        for i, core in enumerate(self.cores):
            before, after = self.ends[at - 1][i][1], self.ends[at][i][1]
            # Never just the final newline: see the top of this file.
            length = before + int(step["part"] * (after - 1 - before)) if after > before else before
            os.truncate(core.journal, length)
        del self.ends[at:]


def short_raw(reply):
    return " ".join(map(str, reply)) if isinstance(reply, tuple) else short(reply)


def replay(binaries, steps):
    """The index of the step that shows a difference, and the difference; or None."""
    with tempfile.TemporaryDirectory(prefix="parity-") as root:
        pair, at = None, -1
        try:
            pair = Pair(binaries, root)
            for at, step in enumerate(steps):
                pair.do(step)
            ended = [core.stop(False) for core in pair.cores]
            if ended[0] != ended[1] or ended[0][0] != 0:
                raise Difference(f"at the end: exit code and output {ended[0]} / {ended[1]}")
        except Difference as found:
            return at, str(found)
        finally:
            if pair:
                pair.close()
    return None


# --- A phone ----------------------------------------------------------------------------

def heads(ops, hole, field):
    mine = [o for o in ops if o["hole"] == hole and o["field"] == field]
    replaced = {i for o in mine for i in o["over"]}
    return [o for o in mine if o["id"] not in replaced]


class Phone:
    """Enough of the phone to have a real conversation. It is not under test, so it may be
    careless, and sometimes is."""

    def __init__(self, rng):
        self.rng = rng
        self.device = "p-00000001"
        self.rounds = {}
        self.gone = []
        self.active = None
        self.backup = None

    def id(self):
        return f"{self.rng.getrandbits(64):016x}"

    def start(self, name):
        rng = self.rng
        length = rng.choice(["18", "18", "18", "front9", "back9"])
        numbers = {"18": range(1, 19), "front9": range(1, 10), "back9": range(10, 19)}[length]
        self.rounds[name] = {
            "seed": {
                "id": name, "courseId": "c1", "courseName": rng.choice(["Pine Ridge", "Château “Ñ” ⛳️", "a\"b\\c\n\u0001"]),
                "clubName": "", "gender": rng.choice(["male", "female"]), "teeName": "White", "roundLength": length,
                "date": "2027-01-01T09:00:00.000Z",
                "holes": [{"holeNumber": n, "par": rng.choice([3, 4, 5, 4.5]), "handicap": n,
                           "yardage": rng.choice([0, 165, 402.25, 1e20, 1e-7])} for n in numbers]},
            "ops": [], "listed": True}
        self.active = name

    def write(self, name, hole, field, value, clock):
        ops = self.rounds[name]["ops"]
        t = min(MAX_T, max([max(0, clock)] + [o["t"] + 1 for o in ops]))
        ops.append({"id": self.id(), "round": name, "hole": hole, "field": field, "value": value, "t": t,
                    "device": self.device, "over": sorted(o["id"] for o in heads(ops, hole, field))})

    def hear(self, message):
        for theirs in message["rounds"]:
            name = theirs["seed"]["id"]
            if name in self.gone:
                continue
            mine = self.rounds.setdefault(name, {"seed": theirs["seed"], "ops": [], "listed": True})
            have = {o["id"] for o in mine["ops"]}
            mine["ops"] += [copy.deepcopy(o) for o in theirs["ops"] if o["id"] not in have]

    def message(self, sent_at):
        listed = [{"seed": r["seed"], "ops": r["ops"]} for r in self.rounds.values() if r["listed"]]
        return {"v": 1, "kind": "phone", "device": self.device, "sentAt": sent_at, "active": self.active,
                "rounds": listed, "gone": list(self.gone)}


# --- Making sequences -------------------------------------------------------------------

JUNK = [None, True, False, 0, 1, 2, -1, 31, 1.5, 7.0, 1e300, 2**53, -(2**53), "", "5", "x", [], {}, [None], "done",
        "base", "base-7-score", "0000000000000000", "p-00000001\n", MAX_T, MAX_T + 1, {"a": [1]}]


def spoil(rng, value):
    """Change, drop, add or repeat something anywhere inside a JSON value."""
    value = copy.deepcopy(value)
    places = []

    def walk(v):
        for key in (list(v) if isinstance(v, dict) else range(len(v))):
            places.append((v, key))
            if isinstance(v[key], (dict, list)):
                walk(v[key])
    walk(value)
    for _ in range(rng.choice([1, 1, 2, 4])):
        if not places:
            break
        inside, key = rng.choice(places)
        try:
            how = rng.random()
            if how < 0.65:
                inside[key] = copy.deepcopy(rng.choice(JUNK))
            elif how < 0.85:
                del inside[key]
            elif isinstance(inside, list):
                inside.insert(rng.randrange(len(inside) + 1), copy.deepcopy(inside[key]))
            else:
                inside[rng.choice(["extra", "é", ""])] = copy.deepcopy(inside[key])
        except (KeyError, IndexError):
            pass  # an earlier change removed it
    return value


def spoil_text(rng, text):
    how = rng.randrange(7)
    if how == 0:
        return text[:rng.randrange(len(text) + 1)]
    if how == 1:
        at = rng.randrange(len(text) + 1)
        return text[:at] + rng.choice(["}", ",", "\"", "é", "0", "-", "\\", "\\u12", "\t"]) + text[at:]
    if how == 2:
        return rng.choice(["", " ", "null", "[]", "{}", "3", "not a message", text + text])
    if how == 3:
        depth = rng.choice([90, 199, 200, 201])
        return text.replace("{", "{\"deep\":" + "[" * depth + "]" * depth + ",", 1)
    if how == 4:
        return text.replace("\"v\": 1", "\"v\": " + rng.choice(["2", "1.0", "1e0", "0", "\"1\"", "1e999", "01"]))
    if how == 5:
        return text.replace("\"kind\": \"phone\"", "\"kind\": " + rng.choice(["\"watch\"", "null", "\"Phone\""]))
    return text.replace("\"sentAt\": ", "\"sentAt\": " + rng.choice(["-", "1e999, \"x\": ", "1", "null, \"x\": "]))


class Maker:
    """Chooses each step knowing what the watch has said so far."""

    def __init__(self, seed):
        self.rng = rng = random.Random(seed)
        self.phone = Phone(rng)
        self.clock = {"phone": START, "watch": START}
        self.sent = []          # every message, for late and duplicate ones
        self.times = [START]    # every sentAt, to land exactly on the limits around them
        self.names = []
        self.published = None
        self.scene = iter(())
        self.long = seed % 20 == 0
        self.length = rng.randrange(450, 700) if self.long else rng.choice([8, 20, 40, 80])
        # Some sequences are well behaved for long enough to get somewhere.
        self.trouble = rng.choice([0.0, 0.05, 0.2, 0.5])

    def steps(self):
        self.new_round()
        yield self.deliver(self.send())
        for _ in range(self.length):
            yield next(self.scene, None) or self.next()

    def step(self, do, **more):
        known = [r["seed"]["id"] for r in (self.published or {"rounds": []})["rounds"]]
        cards = list(dict.fromkeys(known[-3:] + self.names[-2:]))
        return {"do": do, **more, "now": self.clock["watch"], "cards": cards}

    def command(self, command):
        rng = self.rng
        good = command
        if rng.random() < self.trouble * 0.3:
            command = spoil(rng, command)
            command = {**{k: good[k] for k in ("now", "ids") if k in good}, **command}
        plain = line = json.dumps(command, ensure_ascii=rng.random() < 0.5)
        if rng.random() < self.trouble * 0.1:
            line = spoil_text(rng, line)
            try:
                read_back = json.loads(line)
            except ValueError:
                read_back = None
            # Without these a core uses the real clock and random ids: nothing to compare.
            if isinstance(read_back, dict) and any(k in good and k not in read_back for k in ("now", "ids")):
                line = plain
        return self.step("command", line=line.replace("\n", " "))

    def new_round(self):
        # Two of these look the same but are different text.
        names = ["caf\u00e9", "cafe\u0301"] if self.rng.random() < 0.2 else []
        name = next((n for n in names if n not in self.names), f"r{len(self.names) + 1}")
        self.names.append(name)
        self.phone.start(name)

    def tick(self):
        rng = self.rng
        for who in self.clock:
            self.clock[who] += rng.choice([0, 1, 700, 20_000, 4 * MINUTE])
            if rng.random() < self.trouble * 0.2 + 0.01:
                self.clock[who] += rng.choice([-1, 1]) * rng.choice([1, MINUTE, 59 * MINUTE, HOUR, HOUR + 1, 5 * HOUR, 8 * DAY])
            if rng.random() < 0.002:
                self.clock[who] = rng.choice([-5, 0, MAX_T - 1, MAX_T + DAY])

    def send(self):
        """What the phone publishes now, as text."""
        rng, at = self.rng, self.clock["phone"]
        if rng.random() < 0.1:
            finished = [o["t"] for r in self.phone.rounds.values() for o in r["ops"] if o["field"] == "done"]
            if finished and rng.random() < 0.5:
                at = rng.choice(finished) + 7 * DAY + rng.choice([-1, 0, 1])
            else:
                at = rng.choice(self.times[-4:]) + rng.choice([0, -HOUR]) + rng.choice([-1, 0, 1])
        self.times.append(at)
        message = self.phone.message(at)
        if message["rounds"] and rng.random() < 0.08:
            self.odd_list(message["rounds"])
        if rng.random() < self.trouble * 0.3:
            message = spoil(rng, message)
        text = json.dumps(message, ensure_ascii=rng.random() < 0.5)
        if rng.random() < self.trouble * 0.2:
            text = spoil_text(rng, text)
        self.sent.append(text)
        return text

    def odd_list(self, rounds):
        """One round listed twice, each with some of its ops, or with other holes."""
        rng = self.rng
        at = rng.randrange(len(rounds))
        one = {"seed": copy.deepcopy(rounds[at]["seed"]), "ops": list(rounds[at]["ops"])}
        if rng.random() < 0.6:
            holes = one["seed"]["holes"]
            if rng.random() < 0.5 and len(holes) > 1:
                del holes[rng.randrange(len(holes))]
            else:
                holes[0]["holeNumber"] = rng.randrange(1, 19)
        if rng.random() < 0.4:
            rounds[at] = one
        else:
            part = rng.randrange(len(one["ops"]) + 1)
            one["ops"], rest = one["ops"][:part], one["ops"][part:]
            rounds[at] = {"seed": rounds[at]["seed"], "ops": rest}
            rounds.insert(rng.randrange(len(rounds) + 1), one)

    def told(self, at, **changes):
        """The phone says exactly this at exactly that time."""
        text = json.dumps({**self.phone.message(at), **changes})
        self.times.append(at)
        self.sent.append(text)
        return self.deliver(text)

    def held(self):
        return [r["seed"]["id"] for r in (self.published or {"rounds": []})["rounds"]]

    def clock_scene(self):
        """A change of round, then an earlier message about another, near the one-hour limit."""
        rng, names = self.rng, self.held()
        if len(names) < 2:
            return
        one, other = rng.sample(names, 2)
        at = self.clock["phone"]
        yield self.told(at - 2 * HOUR, active=other)
        yield self.told(at, active=one)
        yield self.told(at + rng.choice([0, -HOUR]) + rng.choice([-1, 0, 1]), active=other)

    def week_scene(self):
        """A finished round the phone has in full, or not, and stops listing near the
        seven-day limit; perhaps after being replaced by another phone."""
        rng, phone = self.rng, self.phone
        names = self.held()
        if not names:
            return
        name = rng.choice(names)
        yield self.command({"cmd": "finish", "round": name, "now": self.clock["watch"], "ids": [phone.id()]})
        mine = next((r for r in self.published["rounds"] if r["seed"]["id"] == name), None)
        done = [o["t"] for o in mine["ops"] if o["field"] == "done"] if mine else []
        if not done:
            return
        if rng.random() < 0.7:
            phone.hear(self.published)
        yield self.told(max(done), active=rng.choice([None, name]))
        if rng.random() < 0.3:
            phone.device = f"p-{rng.getrandbits(32):08x}"
        if name in phone.rounds:
            phone.rounds[name]["listed"] = False
        for _ in range(rng.choice([1, 2])):
            yield self.told(max(done) + 7 * DAY + rng.choice([-1, 0, 1, DAY]), active=rng.choice([None, name] + names))

    def deliver(self, text):
        return self.command({"cmd": "receive", "message": text})

    def entry(self):
        rng = self.rng
        entry = {"score": rng.choice([1, 3, 4, 4, 5, 5, 6, 30, None]), "putts": rng.choice([0, 1, 2, 2, 3, 20, None]),
                 "fairway": rng.choice([0, 1, 1, None])}
        for field in list(entry):
            if rng.random() < 0.2:
                del entry[field]
        return entry

    def next(self):
        rng, phone = self.rng, self.phone
        self.tick()
        choices = {"tap": 40, "phone": 30, "late": 4, "finish": 3, "restart": 3, "cut": 2, "garbage": 1, "blank": 0.5,
                   "second": 0.3, "bad": 20 * self.trouble, "clock": 2, "week": 2}
        if self.long:
            choices.update(tap=90, finish=0.3, week=0.3, restart=0.6, cut=0.4, garbage=0.3, second=0)
        what = rng.choices(list(choices), list(choices.values()))[0]

        if what == "tap":
            held = (self.published or {"rounds": []})["rounds"]
            if held and rng.random() < 0.95:
                seed = rng.choice(held[-2:])["seed"]
                name, hole = seed["id"], rng.choice(seed["holes"])["holeNumber"]
            else:
                name, hole = rng.choice(self.names + ["nowhere"]), rng.randrange(0, 20)
            return self.command({"cmd": "enter", "round": name, "hole": hole, **self.entry(),
                                 "now": self.clock["watch"], "ids": [phone.id() for _ in range(3)]})
        if what == "finish":
            return self.command({"cmd": "finish", "round": rng.choice(self.names[-2:]), "now": self.clock["watch"],
                                 "ids": [phone.id()]})
        if what in ("clock", "week"):
            self.scene = self.clock_scene() if what == "clock" else self.week_scene()
            first = next(self.scene, None)
            return first or self.step("command", line=json.dumps({"cmd": "state"}))
        if what == "late":
            return self.deliver(rng.choice(self.sent[-6:]))
        if what == "restart":
            return self.step("restart", kill=rng.random() < 0.7)
        if what == "cut":
            return self.step("cut", kill=True, back=rng.choice([0, 0, 1, 2, 5]), part=rng.random())
        if what == "garbage":
            noise = rng.choice([b"\0" * rng.randrange(1, 600), rng.randbytes(rng.randrange(1, 80)), b"{\"ops\":[", b"\n\n", b"x\n"])
            return self.step("garbage", kill=True, bytes=noise.hex())
        if what == "second":
            return self.step("second")
        if what == "blank":
            return self.step("command", line=rng.choice(["", " ", "\t  "]))
        if what == "bad":
            return self.command(rng.choice([
                {"cmd": "dance"}, {}, {"cmd": "card"}, {"cmd": "enter", "round": self.names[-1]},
                {"cmd": "publish", "now": rng.choice(JUNK)}, {"cmd": "card", "round": rng.choice(JUNK)},
                {"cmd": "finish", "round": "nowhere", "now": 1, "ids": []}, {"cmd": "receive", "message": rng.choice(JUNK)}]))

        # The phone hears the watch, mostly; does something, mostly; and publishes.
        if self.published and rng.random() < 0.7:
            phone.hear(self.published)
        self.phone_acts()
        text = self.send()
        if rng.random() < 0.15:  # lost: the watch may get it later, or never
            return self.step("command", line=json.dumps({"cmd": "state"}))
        return self.deliver(text)

    def phone_acts(self):
        rng, phone = self.rng, self.phone
        names = list(phone.rounds)
        what = rng.choices(["tap", "nothing", "start", "finish", "delete", "unlist", "relist", "active", "backup", "restore", "swap"],
                           [40, 20, 2 if self.long else 6, 1 if self.long else 6, 2, 4, 3, 6, 3, 2, 1])[0]
        if what == "start" or not names:
            self.new_round()
            return
        name = phone.active if phone.active in phone.rounds and rng.random() < 0.8 else rng.choice(names)
        held = phone.rounds[name]
        if what == "tap":
            hole = rng.choice(held["seed"]["holes"])["holeNumber"]
            for field, value in self.entry().items():
                phone.write(name, hole, field, value, self.clock["phone"])
        elif what == "finish":
            phone.write(name, 0, "done", 1, self.clock["phone"])
            phone.active = rng.choice([None, name] + names)
        elif what == "delete":
            del phone.rounds[name]
            phone.gone.append(name)
            phone.active = None
        elif what in ("unlist", "relist"):
            held["listed"] = what == "relist"
        elif what == "active":
            phone.active = rng.choice([None, "nowhere"] + names)
        elif what == "backup":
            phone.backup = copy.deepcopy((phone.rounds, phone.gone, phone.active))
        elif what == "restore" and phone.backup:
            phone.rounds, phone.gone, phone.active = copy.deepcopy(phone.backup)
        elif what == "swap":
            phone.device = f"p-{rng.getrandbits(32):08x}"


def explore(binaries, seed):
    """Run one new sequence. (steps taken, the difference or None)"""
    maker, steps = Maker(seed), []
    with tempfile.TemporaryDirectory(prefix="parity-") as root:
        pair = None
        try:
            pair = Pair(binaries, root)
            maker.published = pair.published
            for step in maker.steps():
                steps.append(step)
                pair.do(step)
                maker.published = pair.published
            ended = [core.stop(False) for core in pair.cores]
            if ended[0] != ended[1] or ended[0][0] != 0:
                raise Difference(f"at the end: exit code and output {ended[0]} / {ended[1]}")
        except Difference as found:
            return steps, str(found)
        finally:
            if pair:
                pair.close()
    return steps, None


def shrink(binaries, steps, reason, seconds):
    """Leave out steps, then rounds and ops within messages, while there is still a
    difference."""
    deadline = time.monotonic() + seconds

    def fails(candidate):
        nonlocal steps, reason
        if time.monotonic() > deadline:
            return False
        found = replay(binaries, candidate)
        if found is None:
            return False
        steps, reason = candidate[:found[0] + 1], found[1]
        return True

    size = max(1, len(steps) // 2)
    while True:
        at, removed = 0, False
        while at < len(steps):
            if fails(steps[:at] + steps[at + size:]):
                removed = True
            else:
                at += size
        if size == 1 and not removed or time.monotonic() > deadline:
            break
        size = max(1, size // 2)

    at = 0
    while at < len(steps):
        for smaller in simpler(steps[at]):
            if at < len(steps) and fails(steps[:at] + [smaller] + steps[at + 1:]):
                break
        else:
            at += 1
        if time.monotonic() > deadline:
            break
    return steps, reason


def simpler(step):
    """Versions of a `receive` with one round, op or deletion less."""
    try:
        command = json.loads(step.get("line", ""))
        message = json.loads(command["message"])
        lists = [message["rounds"], message["gone"]] + [r["ops"] for r in message["rounds"]]
    except (ValueError, KeyError, TypeError):
        return
    for which in lists:
        if not isinstance(which, list):
            continue
        for part in ([slice(0, len(which) // 2), slice(len(which) // 2, None)] if len(which) > 3 else []) + list(range(len(which))):
            saved = list(which)
            del which[part]
            yield {**step, "line": json.dumps({**command, "message": json.dumps(message)})}
            which[:] = saved


# --- Main -------------------------------------------------------------------------------

def describe(steps, limit):
    return "\n".join(f"{i + 1}. " + (short(s["line"].encode(), limit) if s["do"] == "command" else
                                     " ".join(f"{k}={v}" for k, v in s.items() if k not in ("now", "cards")))
                     for i, s in enumerate(steps))


def annotate(level, title, text):
    if os.environ.get("GITHUB_ACTIONS"):
        for raw, escaped in (("%", "%25"), ("\r", "%0D"), ("\n", "%0A")):
            text = text.replace(raw, escaped)
        print(f"::{level} title={title}::{text}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("binaries", nargs=2, metavar="scorecore")
    parser.add_argument("--sequences", type=int, default=400)
    parser.add_argument("--at-least", type=int, default=0, help="fail if time runs out before this many")
    parser.add_argument("--seconds", type=float, default=180, help="start no new sequence after this long")
    parser.add_argument("--shrink-seconds", type=float, default=60)
    parser.add_argument("--seed", type=int, default=None)
    parser.add_argument("--jobs", type=int, default=os.cpu_count())
    parser.add_argument("--replay", help="a file written by --out")
    parser.add_argument("--out", help="write a failing sequence here")
    options = parser.parse_args()
    binaries = [str(pathlib.Path(b).resolve()) for b in options.binaries]

    usage = []
    for binary in binaries:
        codes = [subprocess.run([binary, *a], stdin=subprocess.DEVNULL, capture_output=True).returncode
                 for a in ([], ["--store", "x"], ["--dir"], ["--dir", "x", "--device", "p-00000001"], ["--dir", "x", "--device"])]
        usage.append(codes)
    if usage[0] != usage[1]:
        annotate("error", "Watch cores differ", f"exit codes for bad arguments: {usage[0]} / {usage[1]}")
        sys.exit(f"exit codes for bad arguments: {usage[0]} / {usage[1]}")

    if options.replay:
        found = replay(binaries, json.loads(pathlib.Path(options.replay).read_text()))
        print("the same" if found is None else f"step {found[0] + 1}: {found[1]}")
        sys.exit(0 if found is None else 1)

    first = options.seed if options.seed is not None else random.randrange(10**9)
    print(f"seeds from {first}", flush=True)
    began, stop, lock = time.monotonic(), threading.Event(), threading.Lock()
    tally = {"sequences": 0, "steps": 0}
    kinds, failures = {}, []

    def one(seed):
        if stop.is_set() or time.monotonic() - began > options.seconds:
            return
        steps, reason = explore(binaries, seed)
        with lock:
            tally["sequences"] += 1
            tally["steps"] += len(steps)
            for s in steps:
                kinds[s["do"]] = kinds.get(s["do"], 0) + 1
            if reason:
                failures.append((len(steps), seed, steps, reason))
                stop.set()

    with concurrent.futures.ThreadPoolExecutor(options.jobs) as pool:
        for done in [pool.submit(one, first + i) for i in range(options.sequences)]:
            done.result()

    summary = (f"{tally['sequences']} sequences, {tally['steps']} steps "
               f"({', '.join(f'{n} {k}' for k, n in sorted(kinds.items()))}), seeds from {first}, "
               f"{time.monotonic() - began:.0f} s")
    print(summary)
    if failures:
        _, seed, steps, reason = min(failures, key=lambda f: f[0])
        print(f"seed {seed} differs at step {len(steps)}: {reason}\nlooking for a shorter sequence…", flush=True)
        again = replay(binaries, steps)
        if again is None:
            reason += "\n(NOT seen again when the same steps were repeated)"
        else:
            steps, reason = shrink(binaries, steps, reason, options.shrink_seconds)
        if options.out:
            pathlib.Path(options.out).write_text(json.dumps(steps, indent=1, ensure_ascii=False))
        print(f"{reason}\n\n{describe(steps, 20_000)}")
        annotate("error", "Watch cores differ", f"seed {seed}, {len(steps)} steps: {reason}\n{describe(steps, 700)}"[:20_000])
        sys.exit(1)
    if tally["sequences"] < options.at_least:
        annotate("error", "Watch parity", f"only {summary}; wanted {options.at_least}")
        sys.exit(f"wanted at least {options.at_least} sequences")
    annotate("notice", "Watch cores agree", summary)


if __name__ == "__main__":
    main()
