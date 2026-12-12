from pathlib import Path
import hashlib
import json
import re
import sys
graph = Path(sys.argv[1]).resolve(strict=True)
task, variant, abi = sys.argv[2:]
root = graph.parent
seen = set()
rules, pools, edges = {}, {}, []
def fail(message):
    raise SystemExit(message)
def read(path):
    path = path.resolve(strict=True)
    if not path.is_relative_to(root) or path in seen:
        fail("Escaping, cyclic or duplicate Ninja include: " + str(path))
    seen.add(path)
    text = re.sub(r"\$\n[ \t]*", "", path.read_text())
    current = None
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if line[:1].isspace():
            if current is not None:
                match = re.fullmatch(r"[ \t]+([A-Za-z_][A-Za-z_0-9]*)[ \t]*=[ \t]*(.*)", line)
                if not match:
                    fail("Unsupported Ninja binding: " + line)
                key, value = match.groups()
                if key in current:
                    fail("Duplicate Ninja binding: " + key)
                current[key] = value
            continue
        current = None
        match = re.fullmatch(r"(include|subninja) (.+)", line)
        if match:
            name = match[2]
            if "$" in name or not name or Path(name).is_absolute():
                fail("Unsupported Ninja include: " + line)
            read(root / name)
        elif line.startswith("pool "):
            name = line[5:]
            if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", name) or name in pools:
                fail("Duplicate or unsupported Ninja pool: " + name)
            pools[name] = current = {}
        elif line.startswith("rule "):
            name = line[5:]
            if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", name) or name in rules:
                fail("Duplicate or unsupported Ninja rule: " + name)
            rules[name] = current = {}
        elif line.startswith("build "):
            match = re.search(r"(?<!\$): ([A-Za-z_][A-Za-z_0-9]*)(?: |$)", line)
            if not match:
                fail("Unsupported Ninja edge: " + line)
            current = {}
            edges.append((match[1], current, line))
        elif re.match(r"(?:pool|depth)\s*=", line):
            fail("Unsupported global scheduling assignment: " + line)
        elif not re.match(r"(?:[A-Za-z_][A-Za-z_0-9]*\s*=|default )", line):
            fail("Unsupported Ninja statement: " + line)
read(graph)
if pools.get("kinesync_native") != {"depth": "1"}:
    fail("Missing exact shared width-one pool")
counts = dict(compile=0, link=0)
unbounded = []
for rule, binding, line in edges:
    if rule != "phony" and rule not in rules:
        fail("Undefined Ninja rule: " + rule)
    kind = "compile" if "COMPILER" in rule else "link" if "LINKER" in rule else None
    if kind:
        if binding.get("pool") != "kinesync_native":
            fail("Unpooled compile/link edge: " + line)
        if "pool" in rules[rule] and rules[rule]["pool"] != "kinesync_native":
            fail("Conflicting rule pool: " + rule)
        counts[kind] += 1
    elif rule != "phony":
        unbounded.append(dict(rule=rule, edge=line))
if not counts["compile"] or not counts["link"]:
    fail("Require separate compile and link coverage")
print(json.dumps(dict(task=task, variant=variant, abi=abi, graph=str(graph),
    files={str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(seen)},
    pooled_compile_edges=counts["compile"], pooled_link_edges=counts["link"],
    custom_or_unrecognized_edges_not_bounded=unbounded,
    scope="shared pool in this Ninja graph only, not nested work or linker-internal threads"),
    sort_keys=True))
