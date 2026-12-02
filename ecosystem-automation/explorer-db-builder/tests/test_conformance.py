# Copyright The OpenTelemetry Authors
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
#
# SPDX-License-Identifier: Apache-2.0
"""Release resolution and content-addressed publication of conformance evidence."""

import hashlib
import json
from pathlib import Path

import pytest
import yaml
from explorer_db_builder.conformance import load_conformance
from explorer_db_builder.javascript_builder import run_javascript_builder
from explorer_db_builder.javascript_database_writer import JavascriptDatabaseWriter
from js_instrumentation_watcher.inventory_manager import InventoryManager

BROWSER = "@opentelemetry/browser-instrumentation"
GENAI = "opentelemetry-instrumentation-genai-openai"
REVISION = "0123456789abcdef0123456789abcdef01234567"
REGISTRY = Path(__file__).resolve().parents[3] / "ecosystem-registry" / "javascript"
DOMAINS = {
    "http-conformance": {"registry_repo": "open-telemetry/semantic-conventions", "registry_ref": "v1.45.0"},
    "browser-preview": {"registry_repo": "open-telemetry/semantic-conventions", "registry_ref": "v1.46.0"},
    "genai-conformance": {"registry_repo": "open-telemetry/semantic-conventions-genai", "registry_ref": "a" * 40},
}


def artifact(role="instrumentation_library", ecosystem="npm", coordinate=BROWSER, version="0.9.0"):
    return {"role": role, "ecosystem": ecosystem, "coordinate": coordinate, "version": version}


def target(target_id="chrome", **fields):
    return {
        "id": target_id,
        "domain": "browser",
        "language": "js",
        "runner": "http-conformance",
        "side": None,
        "backend": None,
        "instrumentation_library": BROWSER,
        "scenario_classes": ["web_vitals", "console", "errors", "fetch"],
        "signals": [{"type": "metric", "name": "browser.web_vital"}],
        "findings": [{"id": "entity_attr_not_on_resource", "context": {"attribute": "service.name"}}],
        "entities": {"service": {"identity": ["service.name"]}},
        "summary": {"findings": 1},
        **fields,
    }


def write_pair(directory, targets, *, schema_version=1, source_fields=None):
    directory.mkdir(parents=True, exist_ok=True)
    report_path = directory / "report.json"
    source_path = directory / "source.yaml"
    report = {
        "schema_version": schema_version,
        "domains": DOMAINS,
        "registry": dict.fromkeys(DOMAINS, {}),
        "targets": targets,
    }
    report_path.write_text(json.dumps(report) + "\n", encoding="utf-8")
    source = {
        "schema_version": 1,
        "repository": "open-telemetry/semantic-conventions-conformance",
        "report_path": "docs/data/conformance.json",
        "digest": "sha256:" + hashlib.sha256(report_path.read_bytes()).hexdigest(),
        "revision": REVISION,
        **(source_fields or {}),
    }
    source_path.write_text(yaml.safe_dump(source), encoding="utf-8")
    return report_path, source_path


def release_modules(version):
    return InventoryManager(str(REGISTRY)).load("browser-instrumentation", version)["modules"]


@pytest.mark.parametrize(("version", "inventory_version", "count"), [("0.9.0", "0.9.0", 9), ("0.13.0", "0.12.1", 12)])
def test_browser_module_coverage_uses_the_selected_release(tmp_path, version, inventory_version, count):
    # The published 0.13.0 npm exports have the same twelve module names as the 0.12.1 snapshot.
    modules = release_modules(inventory_version)
    index = load_conformance(*write_pair(tmp_path, [target(artifacts=[artifact(version=version)])]))
    result = index.resolve_release("npm", BROWSER, version, modules)
    assert result["status"] == "measured"
    assert len(result["modules"]) == count
    assert result["modules"] == {
        m["name"]: {"status": "measured" if m["name"] in {"web-vitals", "console", "errors"} else "not_measured"}
        for m in modules
    }
    # A recognized scenario for a module absent in this release adds no module.
    assert index.resolve_release("npm", BROWSER, version, [{"name": "xhr"}])["modules"] == {
        "xhr": {"status": "not_measured"}
    }


@pytest.mark.parametrize("reverse", [False, True])
def test_all_exact_targets_preserve_their_own_evidence(tmp_path, reverse):
    rows = [
        artifact("runtime_dependency", coordinate="@opentelemetry/sdk-logs", version="0.222.0"),
        artifact("instrumented_library", coordinate="chrome", version="0.9.0"),
        artifact(),
    ]
    chrome = target(artifacts=rows, scenario_classes=["console"])
    other = target(
        "other",
        runner="browser-preview",
        side="client",
        backend="second",
        artifacts=list(reversed(rows)),
        scenario_classes=["errors"],
        scenarios=[{"name": "errors", "runs": 2}],
        signals=[],
        findings=[],
        entities={},
        summary={"findings": 0},
    )
    targets = [other, target("older", artifacts=[artifact(version="0.8.0")]), chrome, target("unversioned")]
    paths = write_pair(tmp_path, list(reversed(targets)) if reverse else targets)
    index = load_conformance(*paths)
    result = index.resolve_release("npm", BROWSER, "0.9.0", release_modules("0.9.0"))
    assert result["status"] == "measured"
    assert [t["target_id"] for t in result["targets"]] == ["chrome", "other"]
    for evidence, original in zip(result["targets"], [chrome, other], strict=True):
        for field in (
            "domain",
            "language",
            "runner",
            "side",
            "backend",
            "artifacts",
            "signals",
            "findings",
            "entities",
            "summary",
        ):
            assert evidence[field] == original[field]
        assert evidence["scenarios"] == original.get("scenarios", original["scenario_classes"])
        assert evidence["registry"] == DOMAINS[original["runner"]]
        assert evidence["source_revision"] == REVISION
        assert evidence["source_digest"] == "sha256:" + hashlib.sha256(paths[0].read_bytes()).hexdigest()
    assert {n for n, m in result["modules"].items() if m["status"] == "measured"} == {"console", "errors"}
    for coordinate, version in [("@opentelemetry/sdk-logs", "0.222.0"), ("chrome", "0.9.0")]:
        assert index.resolve_release("npm", coordinate, version) is None
    assert index.resolve_release("pypi", BROWSER, "0.9.0") is None


def test_other_pins_never_attach_target_evidence(tmp_path):
    targets = [
        target("z", artifacts=[artifact(), artifact()]),
        target("unversioned"),
        target("older", artifacts=[artifact(version="0.8.0")]),
        target("a", artifacts=[artifact(), artifact("runtime_dependency", version="0.13.0")]),
    ]
    index = load_conformance(*write_pair(tmp_path, targets))
    modules = release_modules("0.12.1")
    assert index.resolve_release("npm", BROWSER, "0.13.0", modules) == {
        "status": "not_measured",
        "other_measured_releases": [
            {"version": "0.8.0", "target_ids": ["older"], "source_revision": REVISION},
            {"version": "0.9.0", "target_ids": ["a", "z"], "source_revision": REVISION},
        ],
        "modules": {m["name"]: {"status": "not_measured"} for m in modules},
    }


def test_only_absent_artifacts_use_legacy_instrumentation_identity(tmp_path):
    index = load_conformance(*write_pair(tmp_path, [target(instrumentation_version="0.9.0")]))
    result = index.resolve_release("npm", BROWSER, "0.9.0")
    assert result["status"] == "version_unavailable"
    assert "targets" not in result and "measured_version" not in result
    assert index.resolve_release("pypi", BROWSER, "0.9.0") is None
    for rows in ([], [artifact("instrumented_library"), artifact("runtime_dependency")]):
        index = load_conformance(*write_pair(tmp_path, [target(artifacts=rows)]))
        assert index.resolve_release("npm", BROWSER, "0.9.0") is None


def test_pypi_artifact_identity_and_version_are_ecosystem_independent(tmp_path):
    genai = target(
        "gen-ai/python/openai/opentelemetry-openai",
        domain="gen-ai",
        language="python",
        runner="genai-conformance",
        instrumentation_library="openai-display-name",
        artifacts=[artifact("instrumentation_library", "pypi", GENAI, "1.3b0")],
        scenario_classes=["inference", "streaming"],
        signals=[{"type": "span", "name": "gen_ai.client.inference"}],
    )
    index = load_conformance(*write_pair(tmp_path, [genai]))
    result = index.resolve_release("pypi", GENAI, "1.3b0")
    assert result["status"] == "measured"
    assert result["targets"][0]["registry"] == DOMAINS["genai-conformance"]
    assert result["targets"][0]["signals"] == genai["signals"]
    assert "modules" not in result
    assert index.resolve_release("pypi", GENAI, "1.3b1")["status"] == "not_measured"
    assert index.resolve_release("npm", GENAI, "1.3b0") is None


def test_browser_mapping_is_scoped_to_browser_instrumentation(tmp_path):
    package = "@opentelemetry/instrumentation-fetch"
    index = load_conformance(*write_pair(tmp_path, [target(artifacts=[artifact(coordinate=package)])]))
    result = index.resolve_release("npm", package, "0.9.0", [{"name": "console"}])
    assert result["status"] == "measured"
    assert "modules" not in result


@pytest.mark.parametrize(
    ("field", "content"),
    [
        ("report.json", None),
        ("source.yaml", None),
        ("report.json", "{]"),
        ("report.json", '{"schema_version": NaN}'),
        ("source.yaml", "["),
        ("source.yaml", "[]"),
    ],
)
def test_unreadable_conformance_names_the_offending_file(tmp_path, field, content):
    paths = write_pair(tmp_path, [])
    if content is None:
        (tmp_path / field).unlink()
    else:
        (tmp_path / field).write_text(content, encoding="utf-8")
    with pytest.raises(ValueError, match=field):
        load_conformance(*paths)


@pytest.mark.parametrize(
    ("schema", "source"), [(2, {}), (True, {}), (1, {"schema_version": 2}), (1, {"schema_version": True})]
)
def test_unsupported_schema_is_an_error(tmp_path, schema, source):
    with pytest.raises(ValueError, match="schema"):
        load_conformance(*write_pair(tmp_path, [], schema_version=schema, source_fields=source))


def test_digest_verifies_exact_report_bytes(tmp_path):
    report, source = write_pair(tmp_path, [])
    report.write_bytes(report.read_bytes() + b"\n")
    with pytest.raises(ValueError, match="[Dd]igest"):
        load_conformance(report, source)


@pytest.mark.parametrize(
    ("fields", "error"),
    [
        ({"revision": "main"}, "revision"),
        ({"repository": ["invalid"]}, "repository"),
        ({"report_path": "../x"}, "path"),
    ],
)
def test_invalid_source_metadata_is_an_error(tmp_path, fields, error):
    with pytest.raises(ValueError, match=error):
        load_conformance(*write_pair(tmp_path, [], source_fields=fields))


@pytest.mark.parametrize(
    ("fields", "error"),
    [
        ({"scenario_classes": "console"}, "scenario_classes"),
        ({"scenario_classes": [{}]}, "scenario_classes"),
        ({"language": []}, "language"),
        ({"instrumentation_library": {}}, "instrumentation_library"),
    ],
)
def test_invalid_target_fields_are_rejected_during_load(tmp_path, fields, error):
    with pytest.raises(ValueError, match=error):
        load_conformance(*write_pair(tmp_path, [target(**fields)]))


@pytest.mark.parametrize("rows", [{BROWSER: {"version": "0.9.0"}}, None, [artifact(version=None)]])
def test_malformed_artifacts_cannot_become_negative_or_legacy_evidence(tmp_path, rows):
    with pytest.raises(ValueError, match="artifact"):
        load_conformance(*write_pair(tmp_path, [target(artifacts=rows)]))


def test_conformance_splits_only_the_measured_release_before_hashing(tmp_path):
    registry = InventoryManager(str(tmp_path / "registry" / "javascript"))
    writer = JavascriptDatabaseWriter(str(tmp_path / "out"))
    name = "browser-instrumentation"
    for version in ("0.8.1", "0.8.2", "0.9.0"):
        registry.save(name, version, InventoryManager(str(REGISTRY)).load(name, version))

    def release_hashes():
        entry = json.loads((writer.database_dir / "index.json").read_bytes())["packages"][0]
        return {r["version"]: r["hash"] for r in entry["releases"]}

    assert run_javascript_builder(registry, writer) == 0
    assert set(release_hashes().values()) == {"e97a12bd9eee"}
    write_pair(registry.registry_dir.parent / "conformance", [target(artifacts=[artifact()])])
    assert run_javascript_builder(registry, writer) == 0
    hashes = release_hashes()
    assert hashes["0.8.1"] == hashes["0.8.2"] != hashes["0.9.0"]
    package_dir = writer.database_dir / "packages" / name
    assert len(list(package_dir.iterdir())) == 2
    for version, digest in hashes.items():
        package = json.loads((package_dir / f"{name}-{digest}.json").read_bytes())
        assert package["conformance"]["status"] == ("measured" if version == "0.9.0" else "not_measured")


def test_explicit_missing_conformance_fails_build_before_clean(tmp_path):
    writer = JavascriptDatabaseWriter(str(tmp_path / "out"))
    registry = InventoryManager(str(tmp_path / "javascript"))
    registry.save("example", "1.0.0", {"name": "example", "version": "1.0.0"})
    assert run_javascript_builder(registry, writer) == 0
    index_path = writer.database_dir / "index.json"
    original = index_path.read_bytes()
    assert run_javascript_builder(registry, writer, clean=True, conformance_dir=tmp_path / "missing") == 1
    assert index_path.read_bytes() == original
