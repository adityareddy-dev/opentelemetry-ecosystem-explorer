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

import { useEffect, useState } from "react";
import type {
  JavascriptIndex,
  JavascriptPackage,
  JavascriptPackageConformance,
} from "@/types/javascript";
import * as javascriptData from "@/lib/api/javascript-data";
import type { DataState } from "./data-state";
import { createPackageIndexHooks } from "./use-package-index-data";

const hooks = createPackageIndexHooks<JavascriptIndex, JavascriptPackage>({
  loadIndex: () => javascriptData.loadIndex(),
  loadPackage: (name, version) => javascriptData.loadPackage(name, version),
});

export const useJavascriptIndex = hooks.useIndex;

/** Loads one release of a package, or its latest release when `version` is omitted. */
export const useJavascriptPackage = hooks.usePackage;

const IDLE: DataState<never> = { data: null, loading: false, error: null };
const LOADING: DataState<never> = { data: null, loading: true, error: null };

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Runs `load` whenever `key` changes and returns its result. A null `key` means
 * there is nothing to load yet. Results are tagged with the key that produced
 * them, so the first render after a change never returns the previous result.
 */
function useKeyedLoad<T>(key: string | null, load: () => Promise<T>): DataState<T> {
  const [state, setState] = useState<DataState<T> & { key: string | null }>({
    key,
    ...(key === null ? IDLE : LOADING),
  });

  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    load().then(
      (data) => {
        if (!cancelled) setState({ key, data, loading: false, error: null });
      },
      (error: unknown) => {
        if (!cancelled) setState({ key, data: null, loading: false, error: toError(error) });
      }
    );
    return () => {
      cancelled = true;
    };
    // `load` closes over the values encoded in `key`.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (key === null) return IDLE;
  if (state.key !== key) return LOADING;
  const { data, loading, error } = state;
  return { data, loading, error };
}

/**
 * Loads one release of a package through an index the page already holds, so the
 * release resolves to its content-addressed file without another index lookup.
 * Pass a null `index` to wait (for example while the index is still loading).
 */
export function useJavascriptRelease(
  index: JavascriptIndex | null,
  name: string,
  version: string | undefined
): DataState<JavascriptPackage> {
  const key = index && name ? `${name}@${version ?? ""}` : null;
  return useKeyedLoad(key, () => javascriptData.loadPackage(name, version, index ?? undefined));
}

/**
 * Loads the unversioned scenario-level conformance file for a package. It is the
 * same for every release, so it is keyed by package name only and does not reload
 * when the selected release changes. Resolves to null when the package has none.
 */
export function useJavascriptConformance(
  index: JavascriptIndex | null,
  name: string
): DataState<JavascriptPackageConformance | null> {
  const key = index && name ? name : null;
  return useKeyedLoad(key, () => javascriptData.loadConformance(name, index ?? undefined));
}
