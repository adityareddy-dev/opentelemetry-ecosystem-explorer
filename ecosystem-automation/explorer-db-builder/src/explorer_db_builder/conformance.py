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
"""Resolve package releases against a digest-verified conformance report."""

import hashlib
import json
from collections import defaultdict
from collections.abc import Iterator
from operator import itemgetter
from pathlib import Path
from typing import Any

import yaml
from conformance_watcher.client import SHA_RE
from conformance_watcher.validator import is_safe_repository_path, validate_report

# Only reports predating artifact coordinates need a language-to-ecosystem lookup.
_LEGACY_ECOSYSTEMS = {
    "js": "npm",
    "python": "pypi",
    "java": "maven",
    "go": "go",
    "dotnet": "nuget",
    "php": "composer",
    "ruby": "gem",
}
_BROWSER_PACKAGE = ("npm", "@opentelemetry/browser-instrumentation")
_BROWSER_MODULES = {"web_vitals": "web-vitals", "console": "console", "errors": "errors"}


def _instrumentation_pins(target: dict[str, Any]) -> Iterator[tuple[str, str, str | None]]:
    if "artifacts" not in target:
        for field in ("language", "instrumentation_library"):
            if target.get(field) is not None and not isinstance(target[field], str):
                raise ValueError(f"Target {target['id']!r}: {field} must be a string")
        ecosystem = _LEGACY_ECOSYSTEMS.get(target.get("language"))
        coordinate = target.get("instrumentation_library")
        if ecosystem and coordinate:
            yield ecosystem, coordinate, None
        return

    artifacts = target["artifacts"]
    if not isinstance(artifacts, list):
        raise ValueError(f"Target {target['id']!r}: artifacts must be an array")
    for artifact in artifacts:
        if not isinstance(artifact, dict) or not all(
            isinstance(artifact.get(field), str) and artifact[field].strip()
            for field in ("role", "ecosystem", "coordinate", "version")
        ):
            raise ValueError(f"Target {target['id']!r}: artifact requires a role, ecosystem, coordinate and version")
        if artifact["role"] == "instrumentation_library":
            yield artifact["ecosystem"], artifact["coordinate"], artifact["version"]


class ConformanceIndex:
    """Index one report by package identity, retaining distinct targets for each pin."""

    def __init__(self, report: dict[str, Any], source_revision: str, source_digest: str) -> None:
        self._revision = source_revision
        self._digest = source_digest
        self._domains = report["domains"]
        self._by_package: dict[tuple[str, str], list[tuple[str | None, dict[str, Any]]]] = defaultdict(list)
        for target in sorted(report["targets"], key=itemgetter("id")):
            classes = target.get("scenario_classes", [])
            if not isinstance(classes, list) or not all(isinstance(name, str) for name in classes):
                raise ValueError(f"Target {target['id']!r}: scenario_classes must be an array of strings")
            # A repeated instrumentation artifact still describes just one target.
            for ecosystem, coordinate, version in set(_instrumentation_pins(target)):
                self._by_package[ecosystem, coordinate].append((version, target))

    def _evidence(self, target: dict[str, Any]) -> dict[str, Any]:
        evidence = target.copy()
        evidence["target_id"] = evidence.pop("id")
        evidence["registry"] = self._domains[target["runner"]]
        evidence["source_revision"] = self._revision
        evidence["source_digest"] = self._digest
        evidence.setdefault("scenarios", target.get("scenario_classes", []))
        return evidence

    def resolve_release(
        self, ecosystem: str, coordinate: str, release_version: str, modules: list[dict[str, Any]] | None = None
    ) -> dict[str, Any] | None:
        """Attach evidence for exact pins. Other pins describe only which releases were measured."""
        key = (ecosystem, coordinate)
        entries = self._by_package.get(key)
        if not entries:
            return None

        exact = [target for version, target in entries if version == release_version]
        if exact:
            result = {
                "status": "measured",
                "measured_version": release_version,
                "targets": [self._evidence(target) for target in exact],
            }
            if modules is not None and key == _BROWSER_PACKAGE:
                measured = {
                    _BROWSER_MODULES[scenario]
                    for target in exact
                    for scenario in target.get("scenario_classes", [])
                    if scenario in _BROWSER_MODULES
                }
                result["modules"] = {
                    m["name"]: {"status": "measured" if m["name"] in measured else "not_measured"} for m in modules
                }
            return result

        by_version: dict[str, list[str]] = defaultdict(list)
        for version, target in entries:
            if version is not None:
                by_version[version].append(target["id"])
        if by_version:
            result = {
                "status": "not_measured",
                "other_measured_releases": [
                    {"version": version, "target_ids": ids, "source_revision": self._revision}
                    for version, ids in sorted(by_version.items())
                ],
            }
            if modules is not None:
                result["modules"] = {m["name"]: {"status": "not_measured"} for m in modules}
            return result
        return {
            "status": "version_unavailable",
            "target_ids": [target["id"] for _, target in entries],
            "source_revision": self._revision,
            "source_digest": self._digest,
        }


def _invalid_json_number(value: str) -> None:
    raise ValueError(f"Invalid JSON number: {value}")


def load_conformance(report_path: Path, source_path: Path) -> ConformanceIndex:
    """Load a watcher report and its provenance, raising ValueError for invalid inputs."""
    try:
        report_bytes = report_path.read_bytes()
        report = json.loads(report_bytes.decode("utf-8"), parse_constant=_invalid_json_number)
        if isinstance(report, dict) and type(report.get("schema_version")) is not int:
            raise ValueError("schema_version must be an integer")
        validate_report(report)
    except (OSError, ValueError) as exc:
        raise ValueError(f"{report_path}: {exc}") from exc

    try:
        source = yaml.safe_load(source_path.read_text(encoding="utf-8"))
        if not isinstance(source, dict):
            raise ValueError("expected a YAML mapping")
        if type(source.get("schema_version")) is not int or source["schema_version"] != report["schema_version"]:
            raise ValueError("schema_version must match the supported report schema_version")
        if not isinstance(source.get("revision"), str) or not SHA_RE.fullmatch(source["revision"]):
            raise ValueError("revision must be a commit SHA")
        if not isinstance(source.get("repository"), str) or not source["repository"].strip():
            raise ValueError("expected a repository name")
        if not is_safe_repository_path(source.get("report_path")):
            raise ValueError("expected a relative report_path")
        digest = "sha256:" + hashlib.sha256(report_bytes).hexdigest()
        if source.get("digest") != digest:
            raise ValueError(f"digest mismatch: expected {digest} for {report_path}")
    except (OSError, ValueError, yaml.YAMLError) as exc:
        raise ValueError(f"{source_path}: {exc}") from exc

    return ConformanceIndex(report, source["revision"], digest)
