import { useTranslation } from "react-i18next";
import type { GraphModel } from "@myne/editor/host/notes/graphModel";
import type { GraphTag } from "@myne/graph-overlay";
import { WikiGraph } from "../../../../components/WikiGraph";

/** Graph tab — the shared wikilink graph, rendered by the shared canvas
 *  (myne-md/myne#200). The header counts stay: how much of the vault is
 *  actually connected is the question the graph exists to answer. */
export function GraphTab({
  model,
  onOpen,
  tags,
  members,
  /** Status-bar clearance for the header row, from the host: 0 when the
   *  AppHeader renders above it, `LIST_TOP` when this is the top of the page. */
  topInset,
}: {
  model: GraphModel;
  onOpen: (id: string) => void;
  /** Forwarded to the shared overlay builder; see `WikiGraph`. */
  tags: ReadonlyArray<GraphTag>;
  members: ReadonlyMap<string, ReadonlySet<string>>;
  topInset: string | number;
}) {
  const { t } = useTranslation();
  const degree = new Map<string, number>();
  for (const e of model.edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }
  const linked = model.nodes.filter((n) => (degree.get(n.id) ?? 0) > 0).length;
  const links = model.edges.length;
  return (
    <>
      <div
        style={{
          flex: "none",
          // Longhands, never a shorthand built from a variable: one bad part in a
          // shorthand drops the whole declaration and glues the page to the bezel.
          paddingTop: topInset,
          paddingInline: 20,
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <h1 style={{ margin: 0, fontSize: 32, fontWeight: 700, letterSpacing: "-0.025em", color: "var(--fg-display)" }}>{t("editor.chrome.barItems.graph")}</h1>
        <span style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", flexShrink: 0 }}>
          {linked > 0 && (
            <span style={{ fontSize: "var(--text-sm)", color: "var(--fg-3)" }}>
              {t("editor.graphTab.linkedNotes", { count: linked })} · {t("editor.graphTab.links", { count: links })}
            </span>
          )}
        </span>
      </div>
      <WikiGraph model={model} onOpen={onOpen} tags={tags} members={members} />
    </>
  );
}
