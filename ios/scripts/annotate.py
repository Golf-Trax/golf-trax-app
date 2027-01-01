"""Post the lines of a log that matter as one annotation on the GitHub check.
Usage: annotate.py <title> <log>"""
import re
import sys

WANTED = re.compile(r"error:|CELL SIZE|Test Case .*(passed|failed)|Executed \d+ test|timed out|\*\* TEST|^shot ", re.I)
title, path = sys.argv[1:]
try:
    lines = open(path, errors="replace").read().splitlines()
except FileNotFoundError:
    lines = ["no log: the step did not start"]
picked = [line.strip()[:400] for line in lines if WANTED.search(line)][:120]
text = "\n".join(picked or lines[-40:])
for raw, escaped in (("%", "%25"), ("\r", ""), ("\n", "%0A")):
    text = text.replace(raw, escaped)
print(f"::notice title={title}::{text}")
