#!/usr/bin/env python3
"""Fail-closed comparison of the Android producer recipe in two Git trees.

Only the two explicitly named packaging/publishing jobs may differ. Repository
scripts and local action trees are frozen except five explicit packaging-only
files. A conservative reference scan rejects those files anywhere in protected
jobs, reusable workflows/actions, or immutable repository script dependencies.

Requires PyYAML 6.0.5. The workflow installs it in a private virtual environment;
local tests can select that Python with REUSE_RECIPE_PYTHON.
"""
import fnmatch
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


def reject_packaging_references(text, origin, scan_selectors=True):
    # Basename/stem checks also catch ../ paths, joins, imports and interpreter
    # arguments. Over-approximate references, including non-executable mentions.
    folded = text.casefold().replace("\\\\", "/").replace("\\", "/")
    for file in PACKAGING_ONLY_FILES:
        name = file.rsplit("/", 1)[1].rsplit(".", 1)[0]
        if name.casefold() in folded:
            raise ValueError("Packaging-only file is referenced by producer dependency "
                             + origin + ": " + file)
    if not scan_selectors:
        return
    # A variable or glob selecting scripts cannot establish packaging isolation.
    # Match all five names against conservative expansions without running code.
    selector_text = folded.replace('"', "").replace("'", "")
    expanded = re.sub(
        r"\$env:[A-Za-z_][A-Za-z0-9_]*|%[^%\r\n]+%|"
        r"\$\{[^}\r\n]*\}|\$[A-Za-z_][A-Za-z0-9_]*", "*", selector_text,
    )
    for token in re.findall(r"[a-z0-9_./*?\[\]-]+", expanded):
        if not any(char in token for char in "*?["):
            continue
        while token.startswith("../") or token.startswith("./"):
            token = token.split("/", 1)[1]
        candidates = {file for file in PACKAGING_ONLY_FILES}
        # Bare globs like SDK platform "android-*" are not script paths.
        # Treat a basename as a script selector when it has a file suffix or
        # appears as an interpreter/source argument, including common flags.
        basename_call = re.search(
            r"(?<![\w./-])(?:python[0-9.]*|node|bash|sh|pwsh|source|(?<!\S)\.)"
            r"(?:[ \t]+-[^\s;]+)*[ \t]+[\"']?" + re.escape(token),
            expanded,
        )
        script_suffix = re.search(r"\.(?:py|cjs|mjs|js|sh|ps1)$", token)
        if not ("scripts/" in token or script_suffix or basename_call):
            continue
        if "/" not in token:
            candidates |= {file.rsplit("/", 1)[1] for file in PACKAGING_ONLY_FILES}
        if any(fnmatch.fnmatchcase(candidate, token) for candidate in candidates):
            raise ValueError("Ambiguous packaging-file selector in producer dependency "
                             + origin + ": " + token)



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

    # Freeze every other script/action, not merely statically discovered calls.
    all_dependencies = [tree(sha, "scripts", ".github/actions") for sha in (source, current)]
    dependencies = [{path: record for path, record in records.items()
                     if path not in PACKAGING_ONLY_FILES}
                    for records in all_dependencies]
    scanned = set()

    def scan_dependency(sha, text, origin, strict=True):
        key = (sha, origin, strict)
        if key in scanned:
            return
        scanned.add(key)
        reject_packaging_references(text, origin, scan_selectors=strict)
        if not strict:
            return
        # Follow literal script/action references transitively. For local sibling
        # imports also consider the basename, covering source/require/path joins.
        records = all_dependencies[0 if sha == source else 1]
        folded = text.casefold()
        for dependency in records:
            if dependency in PACKAGING_ONLY_FILES:
                continue
            if dependency.casefold() in folded or (
                dependency.rsplit("/", 1)[0] == origin.rsplit("/", 1)[0]
                and dependency.rsplit("/", 1)[1].casefold() in folded
            ):
                scan_dependency(sha, read(sha, dependency), dependency)

    for sha, records in zip((source, current), all_dependencies):
        for file in PACKAGING_ONLY_FILES:
            record = records.get(file)
            if record and (record[0] not in {"100644", "100755"} or record[1] != "blob"):
                raise ValueError("Packaging exception must be a regular file: " + file)
        # Fixed packaging references are rejected across the immutable superset.
        # Dynamic selectors are checked on the producer's reachable dependency
        # graph instead of unrelated setup scripts and documentation examples.
        for file in dependencies[0 if sha == source else 1]:
            if not file.lower().endswith((".md", ".rst", ".txt")):
                scan_dependency(sha, read(sha, file), file, strict=False)
        # Also cover literal references from immutable code outside scripts/,
        # including app/native build hooks. Workflow bodies are scanned below
        # after excluding ONLY the two packaging/publishing jobs.
        args = ["grep", "-I", "-n", "-F"]
        for file in sorted(PACKAGING_ONLY_FILES):
            args += ["-e", file.rsplit("/", 1)[1].rsplit(".", 1)[0]]
        args += [sha, "--", ".", ":(exclude).github/workflows/**",
                 ":(exclude)docs/**", ":(exclude)*.md"]
        args += [":(exclude)" + file for file in sorted(PACKAGING_ONLY_FILES)]
        try:
            hits = git(*args).decode("utf-8", errors="strict")
        except subprocess.CalledProcessError as error:
            if error.returncode != 1:
                raise
        else:
            raise ValueError("Packaging-only file referenced by immutable repository dependency: "
                             + hits[:4096])
    if dependencies[0] != dependencies[1]:
        changed = sorted(path for path in set(dependencies[0]) | set(dependencies[1])
                         if dependencies[0].get(path) != dependencies[1].get(path))
        raise ValueError("Android build recipe script/action dependencies changed: "
                         + ", ".join(changed))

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
                            for dependency in action_files:
                                scan_dependency(sha, read(sha, dependency), dependency)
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
                    document = {**document, "jobs": {
                        key: value for key, value in jobs.items() if key not in PACKAGING_JOBS
                    }}
            else:
                runs = document.get("runs")
                if not isinstance(runs, dict) or "$scalar" in runs:
                    raise ValueError("Local action must define runs: " + file)
            def scalar_texts(value):
                if isinstance(value, dict):
                    if "$scalar" in value:
                        yield value["$scalar"][1]
                    else:
                        for item in value.values():
                            yield from scalar_texts(item)
                elif isinstance(value, list):
                    for item in value:
                        yield from scalar_texts(item)

            scan_dependency(sha, "\n".join(scalar_texts(document)), file)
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
