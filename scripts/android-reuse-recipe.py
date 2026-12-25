#!/usr/bin/env python3
"""Fail-closed comparison of the Android producer recipe in two Git trees.

Only five packaging-only files and non-Android workflow files may differ.
The ABI job must remove the five packaging files immediately after checkout,
before any producer command. Both Git trees must contain that exact boundary.
All remaining repository inputs, including documentation, are frozen. Local
workflow/action references are compared transitively without scanning shell text.

Requires PyYAML 6.0.5. The workflow installs it in a private virtual environment;
local tests can select that Python with REUSE_RECIPE_PYTHON.
"""
import json
import re
import subprocess
import sys

import yaml
from yaml.nodes import MappingNode, ScalarNode, SequenceNode
from yaml.tokens import AliasToken, AnchorToken

WORKFLOW = ".github/workflows/android-apk.yml"
PACKAGING_JOBS = {"build-android-apk", "publish-android-apk"}
PACKAGING_ONLY_FILES = {
    "scripts/merge-android-apks.py",
    "scripts/android-reuse-run.cjs",
    "scripts/android-reuse-recipe.py",
    "scripts/test/android-reuse-run.test.cjs",
    "scripts/test/merge-android-apks.test.cjs",
}


ISOLATION_NAME = "Remove packaging-only files from ABI workspace"
ISOLATION_RUN = ("set -euo pipefail\nrm -f -- "
                 + " ".join(sorted(PACKAGING_ONLY_FILES)) + "\n")
CHECKOUT_STEP = {
    "name": "Checkout",
    "uses": "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
    "with": {"persist-credentials": False},
}
ISOLATION_STEP = {
    "name": ISOLATION_NAME,
    "shell": "bash",
    "working-directory": "${{ github.workspace }}",
    "run": ISOLATION_RUN,
}


class RecipeLoader(yaml.SafeLoader):
    pass


# GitHub's on is a string key, not YAML 1.1's legacy boolean.
RecipeLoader.yaml_implicit_resolvers = {
    char: [(tag, pattern) for tag, pattern in resolvers
           if tag != "tag:yaml.org,2002:bool"]
    for char, resolvers in yaml.SafeLoader.yaml_implicit_resolvers.items()
}
RecipeLoader.add_implicit_resolver(
    "tag:yaml.org,2002:bool", re.compile(r"^(?:true|false|True|False|TRUE|FALSE)$"),
    list("tTfF"),
)


def normalized_yaml(text, name):
    if len(text) > 1024 * 1024:
        raise ValueError("Recipe YAML is too large: " + name)
    # Ambiguous/recursive aliases and merge expansion are deliberately unsupported.
    if any(isinstance(token, (AliasToken, AnchorToken))
           for token in yaml.scan(text, Loader=RecipeLoader)):
        raise ValueError("Recipe YAML aliases are unsupported: " + name)
    node = yaml.compose(text, Loader=RecipeLoader)
    budget = [100000]

    def convert(value, depth=0):
        budget[0] -= 1
        if budget[0] < 0 or depth > 100:
            raise ValueError("Recipe YAML exceeds normalization limits: " + name)
        if isinstance(value, MappingNode):
            result = {}
            for key, item in value.value:
                if not isinstance(key, ScalarNode) or key.tag != "tag:yaml.org,2002:str":
                    raise ValueError("Recipe YAML requires string keys: " + name)
                if key.value in result:
                    raise ValueError("Duplicate recipe YAML key: " + key.value)
                result[key.value] = convert(item, depth + 1)
            return result
        if isinstance(value, SequenceNode):
            return [convert(item, depth + 1) for item in value.value]
        if isinstance(value, ScalarNode) and value.tag in {
            "tag:yaml.org,2002:str", "tag:yaml.org,2002:null",
            "tag:yaml.org,2002:bool", "tag:yaml.org,2002:int",
            "tag:yaml.org,2002:float",
        }:
            # Preserve scalar types and literal values, without invoking constructors.
            return {"$scalar": [value.tag, value.value]}
        raise ValueError("Unsupported recipe YAML value: " + name)

    if not isinstance(node, MappingNode):
        raise ValueError("Recipe YAML must contain one mapping: " + name)
    return convert(node)


def scalar(value):
    if not isinstance(value, dict) or set(value) != {"$scalar"}:
        raise ValueError("Recipe reference must be a literal string")
    tag, text = value["$scalar"]
    if tag != "tag:yaml.org,2002:str":
        raise ValueError("Recipe reference must be a literal string")
    return text


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(",", ":"))


def compare(source, current):
    def git(*args):
        return subprocess.check_output(
            ["git", *args], stderr=subprocess.PIPE, timeout=30,
        )

    def tree(sha, *paths):
        records = git("ls-tree", "-r", "-z", sha, "--", *paths).split(b"\0")
        result = {}
        for record in filter(None, records):
            metadata, path = record.split(b"\t", 1)
            mode, kind, oid = metadata.decode("ascii").split()
            result[path.decode("utf-8", errors="strict")] = (mode, kind, oid)
        return result

    def read(sha, file):
        record = tree(sha, file).get(file)
        if not record or record[0] not in {"100644", "100755"} or record[1] != "blob":
            raise ValueError("Recipe dependency is missing or not a regular file: " + file)
        return git("show", sha + ":" + file).decode("utf-8", errors="strict")

    # A complete Git diff freezes docs and every other possible local input.
    # Do not try to infer dependencies from executable text or filename suffixes.
    changed = git("diff", "--no-ext-diff", "--no-textconv", "--no-renames",
                  "--name-only", "-z", source, current, "--").split(b"\0")
    blocked = []
    for encoded in filter(None, changed):
        file = encoded.decode("utf-8", errors="strict")
        if file in PACKAGING_ONLY_FILES:
            continue
        if file != WORKFLOW and re.fullmatch(r"\.github/workflows/[^/]+\.ya?ml", file):
            continue
        blocked.append(file)
    if blocked:
        raise ValueError("Source diff touches APK inputs or unapproved paths: "
                         + ", ".join(blocked))

    # Packaging exceptions must remain regular files, not links or submodules.
    dependencies = []
    for sha in (source, current):
        records = tree(sha, "scripts", ".github/actions")
        for file in PACKAGING_ONLY_FILES:
            record = records.get(file)
            if record and (record[0] not in {"100644", "100755"} or record[1] != "blob"):
                raise ValueError("Packaging exception must be a regular file: " + file)
        dependencies.append({file: record for file, record in records.items()
                             if file not in PACKAGING_ONLY_FILES})

    def snapshot(sha):
        documents = {}
        visiting = set()

        def references(value):
            if isinstance(value, dict):
                if "uses" in value:
                    reference = scalar(value["uses"])
                    if reference.startswith("./"):
                        file = reference[2:]
                        if not file or "\\" in file or any(
                            part in {"", ".", ".."} for part in file.split("/")
                        ):
                            raise ValueError("Invalid local recipe reference: " + reference)
                        if file.startswith(".github/workflows/"):
                            visit(file, "workflow")
                        else:
                            candidates = [file + "/action.yml", file + "/action.yaml"]
                            existing = [name for name in candidates if tree(sha, name).get(name)]
                            if len(existing) != 1:
                                raise ValueError("Local action manifest missing or ambiguous: " + reference)
                            visit(existing[0], "action")
                            # Local actions may live outside .github/actions.
                            action_files = tree(sha, file)
                            documents["action-files:" + file] = action_files
                    elif not re.fullmatch(r"[^@\s]+@[0-9a-fA-F]{40}", reference):
                        raise ValueError("Recipe action/workflow must be pinned to a full SHA: " + reference)
                for item in value.values():
                    references(item)
            elif isinstance(value, list):
                for item in value:
                    references(item)

        def visit(file, kind):
            if file in visiting:
                raise ValueError("Cyclic local recipe reference: " + file)
            if file in documents:
                return
            visiting.add(file)
            document = normalized_yaml(read(sha, file), file)
            if kind == "workflow":
                jobs = document.get("jobs")
                if not isinstance(jobs, dict) or "$scalar" in jobs or not jobs:
                    raise ValueError("Recipe workflow must define jobs: " + file)
                if file == WORKFLOW:
                    if "build-android-abi" not in jobs:
                        raise ValueError("Android per-ABI producer job is missing")
                    producer = jobs["build-android-abi"]
                    steps = producer.get("steps") if isinstance(producer, dict) else None
                    expected = [normalized_yaml(json.dumps(step), "isolation boundary")
                                for step in (CHECKOUT_STEP, ISOLATION_STEP)]
                    if not isinstance(steps, list) or steps[:2] != expected:
                        raise ValueError("Android ABI producer must delete packaging-only files "
                                         "immediately after checkout: " + sha)
                    document = {**document, "jobs": {
                        key: value for key, value in jobs.items() if key not in PACKAGING_JOBS
                    }}
            else:
                runs = document.get("runs")
                if not isinstance(runs, dict) or "$scalar" in runs:
                    raise ValueError("Local action must define runs: " + file)
            references(document)
            documents[file] = document
            visiting.remove(file)

        visit(WORKFLOW, "workflow")
        return documents

    before, after = snapshot(source), snapshot(current)
    if canonical(before) != canonical(after):
        changed = sorted(name for name in set(before) | set(after)
                         if canonical(before.get(name)) != canonical(after.get(name)))
        raise ValueError("Android build recipe changed after YAML normalization: "
                         + ", ".join(changed))
    return {"recipe": "identical", "workflows_and_actions": sorted(before),
            "script_action_files": len(dependencies[0])}


def main():
    if len(sys.argv) != 3 or any(
        not re.fullmatch(r"[0-9a-f]{40}", sha) for sha in sys.argv[1:]
    ):
        raise ValueError("Recipe comparison requires two full commit SHAs")
    print(json.dumps(compare(*sys.argv[1:]), sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("Android build recipe comparison rejected: " + str(error), file=sys.stderr)
        sys.exit(1)
