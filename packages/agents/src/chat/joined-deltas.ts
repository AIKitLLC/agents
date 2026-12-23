import type { UIMessageChunk } from "ai";

type DeltaRun = {
  type: "text-delta" | "reasoning-delta" | "tool-input-delta";
  idKey: "id" | "toolCallId";
  id: string;
  /** The field that holds the delta's text. */
  textKey: "delta" | "inputTextDelta";
  deltas: string[];
  /**
   * The last non-nullish `providerMetadata` seen in the run.
   * Matches the AI SDK reader's `chunk.providerMetadata ?? part.providerMetadata`.
   */
  providerMetadata?: unknown;
  hasProviderMetadata: boolean;
};

function hasOnlyKnownDeltaKeys(
  chunk: Record<string, unknown>,
  idKey: "id" | "toolCallId",
  textKey: "delta" | "inputTextDelta"
): boolean {
  for (const key in chunk) {
    if (!Object.hasOwn(chunk, key)) continue;
    if (
      key !== "type" &&
      key !== idKey &&
      key !== textKey &&
      key !== "providerMetadata"
    ) {
      return false;
    }
  }
  return true;
}

function materializeRun(run: DeltaRun): UIMessageChunk {
  const joined: Record<string, unknown> = {
    type: run.type,
    [run.idKey]: run.id,
    [run.textKey]: run.deltas.join("")
  };
  if (run.hasProviderMetadata) {
    joined.providerMetadata = run.providerMetadata;
  }
  return joined as UIMessageChunk;
}

/**
 * Join each run of one part's text, reasoning or tool input deltas into one delta.
 *
 * The AI SDK's `readUIMessageStream` copies the whole message for every
 * chunk it reads, so a reply fed to it a delta at a time costs the square
 * of its size. A caller that keeps only the last snapshot feeds it the
 * chunks through this: the message built is the same. A run is deltas of
 * one part and kind carrying only the standard delta fields (`type`,
 * `id`/`toolCallId`, `delta`/`inputTextDelta`, and optional
 * `providerMetadata`, where the last non-nullish value wins as in
 * `readUIMessageStream`); it ends at any other chunk, part, kind, or delta
 * carrying an unrecognized extra field.
 *
 * @returns `push`, which returns the chunks to pass on for one more chunk
 *   (none while standard delta runs continue), `peek`, the runs still held
 *   without ending them, and `end`, the runs still held (clearing them).
 * @internal
 */
export function deltaJoiner(): {
  push(chunk: UIMessageChunk): UIMessageChunk[];
  peek(): UIMessageChunk[];
  end(): UIMessageChunk[];
} {
  const runs = new Map<string, DeltaRun>();
  const peek = (): UIMessageChunk[] =>
    runs.size > 0 ? Array.from(runs.values(), materializeRun) : [];
  const end = (): UIMessageChunk[] => {
    if (runs.size === 0) return [];
    const out = Array.from(runs.values(), materializeRun);
    runs.clear();
    return out;
  };
  return {
    push(chunk) {
      const spec =
        chunk.type === "text-delta" || chunk.type === "reasoning-delta"
          ? ({
              type: chunk.type,
              idKey: "id",
              textKey: "delta"
            } as const)
          : chunk.type === "tool-input-delta"
            ? ({
                type: chunk.type,
                idKey: "toolCallId",
                textKey: "inputTextDelta"
              } as const)
            : undefined;
      if (spec) {
        const record = chunk as unknown as Record<string, unknown>;
        const id = record[spec.idKey];
        const delta = record[spec.textKey];
        if (
          typeof id === "string" &&
          typeof delta === "string" &&
          hasOnlyKnownDeltaKeys(record, spec.idKey, spec.textKey)
        ) {
          const key = `${spec.type}\u0000${id}`;
          let run = runs.get(key);
          if (!run) {
            run = {
              type: spec.type,
              idKey: spec.idKey,
              id,
              textKey: spec.textKey,
              deltas: [],
              hasProviderMetadata: false
            };
            runs.set(key, run);
          }
          run.deltas.push(delta);
          const providerMetadata = record.providerMetadata;
          if (providerMetadata != null) {
            run.providerMetadata = providerMetadata;
            run.hasProviderMetadata = true;
          }
          return [];
        }
      }
      const out = end();
      out.push(chunk);
      return out;
    },
    peek,
    end
  };
}

/** {@link deltaJoiner} over a whole list. @internal */
export function joinedDeltas(
  chunks: readonly UIMessageChunk[]
): UIMessageChunk[] {
  const joiner = deltaJoiner();
  return [...chunks.flatMap((chunk) => joiner.push(chunk)), ...joiner.end()];
}
