/*
 * Copyright The OpenTelemetry Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { describe, expect, it } from "vite-plus/test";
import { stripMarkdownLinks } from "./strip-markdown-links";

describe("stripMarkdownLinks", () => {
  it("replaces a Markdown link with its display text", () => {
    expect(
      stripMarkdownLinks(
        "Exports via [OpenTelemetry Protocol with Apache Arrow](https://github.com/open-telemetry/otel-arrow)."
      )
    ).toBe("Exports via OpenTelemetry Protocol with Apache Arrow.");
  });

  it("replaces every link and image in the text", () => {
    expect(
      stripMarkdownLinks(
        "The [Carbon](https://x.io/carbon) receiver ![logo](logo.png) and [docs](/d)."
      )
    ).toBe("The Carbon receiver logo and docs.");
  });

  it("leaves plain text, brackets and identifiers untouched", () => {
    const plain = "Reads k8s_cluster metrics [beta] from (the) API";
    expect(stripMarkdownLinks(plain)).toBe(plain);
  });
});
